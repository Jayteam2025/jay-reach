import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError } from '../roles.js';
import type { Executeur } from '../executeur.js';
import type { Contexte } from './contexte.js';
import { ErreurIntrouvable } from './contexte.js';
import { ErreurConflit } from './campagnes.js';
import {
  apercuEnvoi,
  approuverEnvoi,
  ecarterDuneCampagne,
  rejeterEnvoi,
  relancerEnvoi,
  reporterEnvoi,
  type LigneActionRelancee,
  type LigneEnvoiAReporter,
  type LigneFenetreEnfilage,
  type LigneFilePrise,
  type LigneFileRelance,
  type LigneInscriptionReactivee,
  type LigneInscriptionRelance,
} from './file-du-jour.js';

/** Même convention que `campagnes.test.ts` : un motif (le tag `/* jr:nom *\/`) associé aux lignes à renvoyer. */
function faux(rows: Record<string, unknown[]>, role: Contexte['role'] = 'operator'): Contexte {
  const query = vi.fn(async (sql: string) => {
    for (const [motif, r] of Object.entries(rows)) {
      if (new RegExp(motif, 'i').test(sql)) return { rows: r, rowCount: r.length };
    }
    // Verrou de séquence (#219) : la campagne est lue, puis verrouillée, avant tout le reste.
    if (/jr:relancer_campagne/i.test(sql)) return { rows: [{ campaign_id: 'camp-1' }], rowCount: 1 };
    if (/jr:sequence_verrou_partage/i.test(sql)) return { rows: [{ '?column?': 1 }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  }) as unknown as Executeur['query'];
  return { ex: { query }, organisationId: 'org-1', utilisateurId: 'user-1', role };
}

function appelsDe(ctx: Contexte): unknown[][] {
  return (ctx.ex.query as unknown as ReturnType<typeof vi.fn>).mock.calls as unknown[][];
}

const actionId = '11111111-1111-1111-1111-111111111111';
const contactId = '22222222-2222-2222-2222-222222222222';
const campagneId = '33333333-3333-3333-3333-333333333333';

/** Ligne de `jr:reporter_lire` : typée par la requête réelle, un email par défaut. */
const ligneReport = (o: Partial<LigneEnvoiAReporter> = {}): LigneEnvoiAReporter => ({
  id: actionId,
  scheduled_for: '2026-09-14T09:00:00.000Z',
  dispatch_after: null,
  sender_id: null,
  contact_id: contactId,
  channel: 'email',
  ...o,
});

describe('reporterEnvoi', () => {
  // Le report part de max(heure prévue, maintenant) (#196) : l'horloge est figée AVANT les heures prévues des
  // tests, sinon « maintenant » les écraserait.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-09-10T08:00:00.000Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuse un viewer', async () => {
    await expect(reporterEnvoi(faux({}, 'viewer'), { actionId })).rejects.toThrow(ForbiddenError);
  });

  it('lève ErreurIntrouvable quand l’action n’existe pas ou n’est plus reportable', async () => {
    const ctx = faux({ 'jr:reporter_lire': [] });
    await expect(reporterEnvoi(ctx, { actionId })).rejects.toThrow(ErreurIntrouvable);
  });

  it('décale scheduled_for d’un jour (déjà dans les heures ouvrées de l’expéditeur)', async () => {
    const ctx = faux({
      'jr:reporter_lire': [
        ligneReport({ dispatch_after: '2026-09-14T09:00:00.000Z', sender_id: 'send-1' }),
      ],
      'jr:reporter_expediteur': [{ timezone: 'UTC', business_hours: { startHour: 8, endHour: 19, days: [1, 2, 3, 4, 5] } }],
      'jr:reporter_ecrire': [{}],
    });
    await reporterEnvoi(ctx, { actionId });
    const ecriture = appelsDe(ctx).find((a) => /jr:reporter_ecrire/i.test(String(a[0])));
    expect(ecriture?.[1]).toEqual([actionId, '2026-09-15T09:00:00.000Z', '2026-09-15T09:00:00.000Z', 'org-1']);
  });

  it('conserve l’écart entre dispatch_after et scheduled_for (lead time du canal)', async () => {
    const ctx = faux({
      'jr:reporter_lire': [
        ligneReport({ dispatch_after: '2026-09-11T09:00:00.000Z' }), // 72h de lead time (courrier)
      ],
      'jr:reporter_ecrire': [{}],
    });
    await reporterEnvoi(ctx, { actionId });
    const ecriture = appelsDe(ctx).find((a) => /jr:reporter_ecrire/i.test(String(a[0])));
    expect(ecriture?.[1]).toEqual([actionId, '2026-09-15T09:00:00.000Z', '2026-09-12T09:00:00.000Z', 'org-1']);
  });

  it('sans expéditeur lié, retombe sur les heures ouvrées par défaut (9-18, lun-ven)', async () => {
    const ctx = faux({
      'jr:reporter_lire': [
        ligneReport({ scheduled_for: '2026-09-14T20:00:00.000Z' }),
      ],
      'jr:reporter_ecrire': [{}],
    });
    await reporterEnvoi(ctx, { actionId });
    const ecriture = appelsDe(ctx).find((a) => /jr:reporter_ecrire/i.test(String(a[0])));
    // + 1 jour -> 15/09 20h, hors 9-18 -> recalé au lendemain (16/09) 9h.
    expect((ecriture?.[1] as unknown[] | undefined)?.[1]).toBe('2026-09-16T09:00:00.000Z');
  });

  it('écrit action_rescheduled avec le contact', async () => {
    const ctx = faux({
      'jr:reporter_lire': [
        ligneReport(),
      ],
      'jr:reporter_ecrire': [{}],
    });
    await reporterEnvoi(ctx, { actionId });
    const journal = appelsDe(ctx).find((a) => /insert into audit_events/i.test(String(a[0])));
    expect(journal?.[1]).toEqual([
      'org-1',
      'user-1',
      'contact',
      contactId,
      'action_rescheduled',
      JSON.stringify({ libelle: 'Envoi reporté d’un jour par l’opérateur.' }),
    ]);
  });

  it('un échec du journal n’empêche jamais le report de réussir', async () => {
    const query = vi.fn(async (sql: string) => {
      if (/jr:reporter_lire/i.test(sql)) {
        return {
          rows: [ligneReport()],
          rowCount: 1,
        };
      }
      if (/jr:reporter_ecrire/i.test(sql)) return { rows: [{}], rowCount: 1 };
      if (/insert into audit_events/i.test(sql)) throw new Error('table audit_events indisponible');
      return { rows: [], rowCount: 0 };
    }) as unknown as Executeur['query'];
    const ctx: Contexte = { ex: { query }, organisationId: 'org-1', utilisateurId: 'user-1', role: 'operator' };
    const avertissement = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(reporterEnvoi(ctx, { actionId })).resolves.toBeUndefined();
    expect(avertissement).toHaveBeenCalledWith('[journal] action_rescheduled', expect.any(Error));
    avertissement.mockRestore();
  });

  it("l'écriture filtre par organisation et par statut (A1, tour de correction 1)", async () => {
    const ctx = faux({
      'jr:reporter_lire': [
        ligneReport(),
      ],
      'jr:reporter_ecrire': [{}],
    });
    await reporterEnvoi(ctx, { actionId });
    const ecriture = appelsDe(ctx).find((a) => /jr:reporter_ecrire/i.test(String(a[0])));
    expect(String(ecriture?.[0])).toMatch(/organization_id = \$4/);
    // `approved` compte comme `scheduled` : c'est un envoi à venir, et l'écran le range déjà là.
    expect(String(ecriture?.[0])).toMatch(/status in \('scheduled', 'approved', 'pending_approval'\)/);
  });

  it('lève ErreurIntrouvable si l’écriture ne touche aucune ligne (organisation ou statut divergents entre temps)', async () => {
    const ctx = faux({
      'jr:reporter_lire': [
        ligneReport(),
      ],
      'jr:reporter_ecrire': [],
    });
    await expect(reporterEnvoi(ctx, { actionId })).rejects.toThrow(ErreurIntrouvable);
  });
});

describe('reporterEnvoi : LinkedIn (#196)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-09-10T08:00:00.000Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const lire = (channel: string, scheduled_for: string): LigneEnvoiAReporter => ligneReport({ channel, scheduled_for });
  const prise = (prise: boolean): LigneFilePrise[] => [{ prise }];
  const fenetre = (fenetre: boolean): LigneFenetreEnfilage[] => [{ fenetre }];
  const ordre = (ctx: Contexte) => appelsDe(ctx).map((a) => (/jr:(\w+)/.exec(String(a[0])) ?? [])[1]);

  it('décale la ligne de file AVANT l\u2019action, puis relit la fenêtre d\u2019enfilage', async () => {
    const ctx = faux({
      'jr:reporter_lire': [lire('linkedin_message', '2026-09-14T09:00:00.000Z')],
      'jr:reporter_ecrire': [{}],
      'jr:reporter_file_prise': prise(false),
      'jr:reporter_fenetre_enfilage': fenetre(false),
    });
    await reporterEnvoi(ctx, { actionId });
    const o = ordre(ctx);
    expect(o.indexOf('reporter_file')).toBeGreaterThan(o.indexOf('reporter_lire'));
    expect(o.indexOf('reporter_file')).toBeLessThan(o.indexOf('reporter_ecrire'));
    expect(o.indexOf('reporter_fenetre_enfilage')).toBeGreaterThan(o.indexOf('reporter_ecrire'));
    const file = appelsDe(ctx).find((a) => /jr:reporter_file \*\//i.test(String(a[0])));
    expect(String(file?.[0])).toMatch(/greatest\(scheduled_for, \$3\)/);
    expect(file?.[1]).toEqual([actionId, 'org-1', '2026-09-15T09:00:00.000Z']);
  });

  it('un message déjà réclamé : « Trop tard », l\u2019action n\u2019est pas écrite', async () => {
    const ctx = faux({
      'jr:reporter_lire': [lire('linkedin_message', '2026-09-14T09:00:00.000Z')],
      'jr:reporter_ecrire': [{}],
      'jr:reporter_file_prise': prise(true),
    });
    await expect(reporterEnvoi(ctx, { actionId })).rejects.toThrow(ErreurConflit);
    expect(ordre(ctx)).not.toContain('reporter_ecrire');
  });

  it('un enfilage a lu l\u2019ancienne heure : conflit à réessayer', async () => {
    const ctx = faux({
      'jr:reporter_lire': [lire('linkedin_invite', '2026-09-14T09:00:00.000Z')],
      'jr:reporter_ecrire': [{}],
      'jr:reporter_file_prise': prise(false),
      'jr:reporter_fenetre_enfilage': fenetre(true),
    });
    await expect(reporterEnvoi(ctx, { actionId })).rejects.toThrow(/réessayez/);
  });

  it('une heure prévue passée depuis hier : le report part de maintenant, jamais du passé', async () => {
    const ctx = faux({
      'jr:reporter_lire': [lire('linkedin_message', '2026-09-08T09:00:00.000Z')],
      'jr:reporter_ecrire': [{}],
      'jr:reporter_file_prise': prise(false),
      'jr:reporter_fenetre_enfilage': fenetre(false),
    });
    await reporterEnvoi(ctx, { actionId });
    const ecriture = appelsDe(ctx).find((a) => /jr:reporter_ecrire/i.test(String(a[0])));
    // maintenant = 10/09 08h, + 1 jour = 11/09 08h, hors 9-18 -> recalé à 9h.
    expect(ecriture?.[1]).toEqual([actionId, '2026-09-11T09:00:00.000Z', '2026-09-11T09:00:00.000Z', 'org-1']);
  });

  it('un email ne touche pas la file', async () => {
    const ctx = faux({
      'jr:reporter_lire': [lire('email', '2026-09-14T09:00:00.000Z')],
      'jr:reporter_ecrire': [{}],
    });
    await reporterEnvoi(ctx, { actionId });
    expect(ordre(ctx).some((n) => n?.startsWith('reporter_file'))).toBe(false);
  });
});

describe('ecarterDuneCampagne', () => {
  it('refuse un viewer', async () => {
    await expect(ecarterDuneCampagne(faux({}, 'viewer'), { contactId, campagneId })).rejects.toThrow(ForbiddenError);
  });

  it('lève ErreurIntrouvable si la campagne n’existe pas', async () => {
    const ctx = faux({ 'jr:ecarter_campagne': [] });
    await expect(ecarterDuneCampagne(ctx, { contactId, campagneId })).rejects.toThrow(ErreurIntrouvable);
  });

  it('marque le signal d’origine du contact comme écarté, avec les bons paramètres', async () => {
    const ctx = faux({ 'jr:ecarter_campagne': [{ id: campagneId }] });
    await ecarterDuneCampagne(ctx, { contactId, campagneId });
    const ecritureSignal = appelsDe(ctx).find((a) => /jr:ecarter_signal/i.test(String(a[0])));
    expect(ecritureSignal?.[1]).toEqual([contactId, campagneId, 'org-1']);
  });

  it('arrête les inscriptions actives et écarte leurs envois pas encore partis', async () => {
    const ctx = faux({
      'jr:ecarter_campagne': [{ id: campagneId }],
      'jr:ecarter_inscriptions': [{ id: 'enr-1' }, { id: 'enr-2' }],
    });
    await ecarterDuneCampagne(ctx, { contactId, campagneId });
    const ecritureActions = appelsDe(ctx).find((a) => /jr:ecarter_actions/i.test(String(a[0])));
    expect(ecritureActions?.[1]).toEqual([['enr-1', 'enr-2'], 'org-1']);
    expect(String(ecritureActions?.[0])).toMatch(/organization_id = \$2/);
  });

  it('arrête aussi une inscription déjà arrêtée faute de coordonnée, et lui donne le motif `operator_skip` (#179)', async () => {
    // La forme du SQL seule : la preuve sur Postgres est dans le harnais accroche-post (contrôles 60 à 60c).
    const ctx = faux({ 'jr:ecarter_campagne': [{ id: campagneId }], 'jr:ecarter_inscriptions': [] });
    await ecarterDuneCampagne(ctx, { contactId, campagneId });
    const sql = String(appelsDe(ctx).find((a) => /jr:ecarter_inscriptions/i.test(String(a[0])))?.[0]);
    expect(sql).toMatch(/status = 'stopped' and stop_reason = 'not_sendable'/);
    expect(sql).toMatch(/case when status = 'stopped' then 'operator_skip'/);
    expect(sql).toMatch(/organization_id = \$3/);
  });

  it('annule les lignes LinkedIn encore en attente de la personne pour CETTE campagne, et écarte leurs actions, filtrées par organisation', async () => {
    // La forme du SQL seule : sa preuve sur Postgres est la section 10 du harnais linkedin-attente-acceptation.
    const ctx = faux({ 'jr:ecarter_campagne': [{ id: campagneId }], 'jr:ecarter_file_linkedin': [{ action_id: actionId }] });
    await ecarterDuneCampagne(ctx, { contactId, campagneId });
    const ecriture = appelsDe(ctx).find((a) => /jr:ecarter_file_linkedin/i.test(String(a[0])));
    expect(ecriture?.[1]).toEqual([contactId, campagneId, 'org-1']);
    const sql = String(ecriture?.[0]);
    expect(sql).toMatch(/status = 'cancelled'/);
    expect(sql).toMatch(/q\.status = 'pending'/);
    expect(sql).toMatch(/q\.organization_id = \$3/);
    expect(sql).toMatch(/e\.campaign_id = \$2/);
  });

  it('n’écrit aucune annulation d’action quand le contact n’a aucune inscription active', async () => {
    const ctx = faux({ 'jr:ecarter_campagne': [{ id: campagneId }], 'jr:ecarter_inscriptions': [] });
    await ecarterDuneCampagne(ctx, { contactId, campagneId });
    expect(appelsDe(ctx).some((a) => /jr:ecarter_actions/i.test(String(a[0])))).toBe(false);
  });

  it('écrit action_skipped avec la campagne en détail', async () => {
    const ctx = faux({ 'jr:ecarter_campagne': [{ id: campagneId }] });
    await ecarterDuneCampagne(ctx, { contactId, campagneId });
    const journal = appelsDe(ctx).find((a) => /insert into audit_events/i.test(String(a[0])));
    expect(journal?.[1]).toEqual([
      'org-1',
      'user-1',
      'contact',
      contactId,
      'action_skipped',
      JSON.stringify({ libelle: 'Contact écarté de la campagne.', campagneId }),
    ]);
  });

  it('un échec du journal n’empêche jamais l’écart de réussir', async () => {
    const query = vi.fn(async (sql: string) => {
      if (/jr:ecarter_campagne/i.test(sql)) return { rows: [{ id: campagneId }], rowCount: 1 };
      if (/insert into audit_events/i.test(sql)) throw new Error('table audit_events indisponible');
      return { rows: [], rowCount: 0 };
    }) as unknown as Executeur['query'];
    const ctx: Contexte = { ex: { query }, organisationId: 'org-1', utilisateurId: 'user-1', role: 'operator' };
    const avertissement = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(ecarterDuneCampagne(ctx, { contactId, campagneId })).resolves.toBeUndefined();
    expect(avertissement).toHaveBeenCalledWith('[journal] action_skipped', expect.any(Error));
    avertissement.mockRestore();
  });
});

describe('relancerEnvoi', () => {
  it('refuse un viewer', async () => {
    await expect(relancerEnvoi(faux({}, 'viewer'), { actionId })).rejects.toThrow(ForbiddenError);
  });

  it('lève ErreurIntrouvable quand l’action n’est pas en échec (ou introuvable)', async () => {
    const ctx = faux({ 'jr:relancer_envoi': [] });
    await expect(relancerEnvoi(ctx, { actionId })).rejects.toThrow(ErreurIntrouvable);
  });

  it('repasse l’action à scheduled, efface l’erreur et filtre par organisation', async () => {
    const ctx = faux({ 'jr:relancer_envoi': [{ contact_id: contactId }] });
    await relancerEnvoi(ctx, { actionId });
    const ecriture = appelsDe(ctx).find((a) => /jr:relancer_envoi/i.test(String(a[0])));
    expect(String(ecriture?.[0])).toMatch(/set status = 'scheduled', scheduled_for = now\(\), error = null/);
    expect(String(ecriture?.[0])).toMatch(/a\.organization_id = \$2/);
    expect(String(ecriture?.[0])).toMatch(/a\.status = 'failed'/);
    expect(String(ecriture?.[0])).toMatch(/body_frozen_at = null/);
    expect(ecriture?.[1]).toEqual([actionId, 'org-1']);
  });

  it('écrit action_retried', async () => {
    const ctx = faux({ 'jr:relancer_envoi': [{ contact_id: contactId }] });
    await relancerEnvoi(ctx, { actionId });
    const journal = appelsDe(ctx).find((a) => /insert into audit_events/i.test(String(a[0])));
    expect(journal?.[1]).toEqual([
      'org-1',
      'user-1',
      'contact',
      contactId,
      'action_retried',
      JSON.stringify({ libelle: 'Envoi relancé.' }),
    ]);
  });

  // M3 (Mineur, revue finale du 14/09) : rejouer une action qui porte déjà
  // une preuve d'envoi (`payload->>'message_id'`, posée par la relève une
  // fois SalesBlink confirmé) peut doubler l'email — issue #114. La requête
  // de relance exclut donc ces actions, et une action trouvée mais déjà
  // partie lève une erreur dédiée plutôt qu'ErreurIntrouvable (qui dirait
  // à tort qu'il n'y a rien à relancer).
  it('exclut du critère de relance une action qui porte déjà une preuve d’envoi', async () => {
    const ctx = faux({ 'jr:relancer_envoi': [{ contact_id: contactId }] });
    await relancerEnvoi(ctx, { actionId });
    const ecriture = appelsDe(ctx).find((a) => /jr:relancer_envoi/i.test(String(a[0])));
    expect(String(ecriture?.[0])).toMatch(/\(a\.payload ->> 'message_id'\) is null/);
  });

  it('lève ErreurConflit quand l’action trouvée porte déjà une preuve d’envoi', async () => {
    const ctx = faux({
      'jr:relancer_envoi': [], // exclue par le filtre payload->>message_id is null
      'jr:relancer_deja_parti': [{ id: actionId }],
    });
    await expect(relancerEnvoi(ctx, { actionId })).rejects.toThrow(ErreurConflit);
  });

  it('lève toujours ErreurIntrouvable quand l’action n’existe vraiment pas (pas de preuve d’envoi non plus)', async () => {
    const ctx = faux({ 'jr:relancer_envoi': [], 'jr:relancer_deja_parti': [] });
    await expect(relancerEnvoi(ctx, { actionId })).rejects.toThrow(ErreurIntrouvable);
  });
});

describe('relancerEnvoi : LinkedIn (#197)', () => {
  const file = (...lignes: Array<{ status: string; error_code?: string | null }>): LigneFileRelance[] =>
    lignes.map((l, i) => ({ id: `q-${i}`, status: l.status, error_code: l.error_code ?? null }));
  const insc = (o: Partial<LigneInscriptionRelance> = {}): LigneInscriptionRelance[] => [
    { id: 'insc-1', status: 'paused', stop_reason: 'linkedin_refus:profil_introuvable', current_step: 1, rang: 1, ...o },
  ];
  const actionRelancee: LigneActionRelancee[] = [{ contact_id: contactId }];
  const reactivee: LigneInscriptionReactivee[] = [{ contact_id: contactId, campaign_id: campagneId }];
  const monde = (extra: Record<string, unknown[]> = {}) =>
    faux({
      'jr:relancer_canal': [{ channel: 'linkedin_message' }],
      'jr:relancer_file_lire': file({ status: 'failed', error_code: 'profil_introuvable' }),
      'jr:relancer_envoi_linkedin': actionRelancee,
      'jr:relancer_inscription_lire': insc(),
      'jr:relancer_inscription_reactiver': reactivee,
      ...extra,
    });
  const noms = (ctx: Contexte) => appelsDe(ctx).map((a) => (/jr:(\w+)/.exec(String(a[0])) ?? [])[1]);

  it('verrou de séquence (#219) : campagne lue puis verrouillée AVANT la file, la lecture du rang et toute écriture', async () => {
    const ctx = monde();
    await relancerEnvoi(ctx, { actionId });
    const n = noms(ctx);
    const v = n.indexOf('sequence_verrou_partage');
    expect(n.indexOf('relancer_campagne')).toBeLessThan(v);
    expect(v).toBeGreaterThanOrEqual(0);
    for (const apres of ['relancer_file_lire', 'relancer_envoi_linkedin', 'relancer_inscription_lire', 'relancer_inscription_reactiver']) {
      expect(v).toBeLessThan(n.indexOf(apres));
    }
    const verrou = appelsDe(ctx).find((a) => /jr:sequence_verrou_partage/.test(String(a[0])));
    expect(verrou?.[1]).toEqual(['camp-1', 'org-1']);
  });

  it('étape supprimée (rang illisible) : refus, la réactivation de l\u2019action n\u2019est jamais suivie d\u2019un marquage', async () => {
    const ctx = monde({ 'jr:relancer_inscription_lire': insc({ rang: null }) });
    await expect(relancerEnvoi(ctx, { actionId })).rejects.toThrow(ErreurConflit);
    const n = noms(ctx);
    expect(n).not.toContain('relancer_inscription_reactiver');
    expect(n).not.toContain('relancer_marque_file');
  });

  it('verrous file, action, inscription ; réactive l\u2019inscription puis marque la ligne', async () => {
    const ctx = monde();
    await relancerEnvoi(ctx, { actionId });
    const n = noms(ctx);
    const pos = (x: string) => n.indexOf(x);
    expect(pos('relancer_file_lire')).toBeLessThan(pos('relancer_envoi_linkedin'));
    expect(pos('relancer_envoi_linkedin')).toBeLessThan(pos('relancer_inscription_lire'));
    expect(pos('relancer_inscription_lire')).toBeLessThan(pos('relancer_inscription_reactiver'));
    expect(pos('relancer_inscription_reactiver')).toBeLessThan(pos('relancer_marque_file'));
    const action = appelsDe(ctx).find((a) => /jr:relancer_envoi_linkedin/.test(String(a[0])));
    expect(String(action?.[0])).toMatch(/'pending_approval'::action_status else 'scheduled'::action_status/);
    const marque = appelsDe(ctx).find((a) => /jr:relancer_marque_file/.test(String(a[0])));
    expect(marque?.[1]).toEqual(['q-0', 'org-1']);
  });

  it('écrit enrollment_resumed une seule fois, après le commit, comme action_retried', async () => {
    const ctx = monde();
    await relancerEnvoi(ctx, { actionId });
    const journal = appelsDe(ctx).filter((a) => /insert into audit_events/i.test(String(a[0])));
    expect(journal.map((a) => (a[1] as string[])[4])).toEqual(['action_retried', 'enrollment_resumed']);
    expect(journal[1]?.[1]).toEqual([
      'org-1', 'user-1', 'contact', contactId, 'enrollment_resumed', JSON.stringify({ libelle: 'Inscription reprise.', campagneId }),
    ]);
  });

  it('inscription laissée terminée : pas d\u2019enrollment_resumed', async () => {
    const ctx = monde({ 'jr:relancer_inscription_lire': insc({ status: 'completed', stop_reason: null, current_step: 2, rang: 1 }) });
    await relancerEnvoi(ctx, { actionId });
    expect(appelsDe(ctx).some((a) => /enrollment_resumed/.test(JSON.stringify(a[1] ?? [])))).toBe(false);
  });

  it.each([
    ['une ligne pending', file({ status: 'pending' })],
    ['une ligne processing', file({ status: 'processing' })],
    ['une ligne sent', file({ status: 'sent' }, { status: 'failed' })],
    ['un résultat indéterminé', file({ status: 'failed', error_code: 'resultat_indetermine' })],
  ])('refuse %s sans rien écrire', async (_nom, lignes) => {
    const ctx = monde({ 'jr:relancer_file_lire': lignes });
    await expect(relancerEnvoi(ctx, { actionId })).rejects.toThrow(/peut-être déjà parti/);
    expect(noms(ctx)).not.toContain('relancer_envoi_linkedin');
  });

  it('refuse une ligne la plus récente annulée, avec un message qui le dit', async () => {
    const ctx = monde({ 'jr:relancer_file_lire': file({ status: 'cancelled' }, { status: 'failed' }) });
    await expect(relancerEnvoi(ctx, { actionId })).rejects.toThrow('Cet envoi a été annulé : il ne peut pas être relancé.');
    expect(noms(ctx)).not.toContain('relancer_envoi_linkedin');
  });

  it.each([
    ['en pause d\u2019absence', { status: 'paused_absence' }],
    ['en pause pour un autre motif', { stop_reason: 'gate_variable' }],
  ])('refuse une inscription %s : la reprendre depuis sa fiche', async (_nom, o) => {
    const ctx = monde({ 'jr:relancer_inscription_lire': insc(o) });
    await expect(relancerEnvoi(ctx, { actionId })).rejects.toThrow(
      'La séquence de ce contact est en pause : reprenez-la depuis sa fiche.',
    );
    expect(noms(ctx)).not.toContain('relancer_marque_file');
  });

  it.each([
    ['active', { status: 'active' }],
    ['sur une autre étape', { current_step: 3 }],
    ['étape supprimée (rang illisible)', { rang: null }],
    ['ayant répondu', { status: 'replied' }],
    ['arrêtée', { status: 'stopped' }],
    ['terminée mais pas sur cette étape', { status: 'completed', current_step: 3, rang: 1 }],
  ])('refuse une inscription %s', async (_nom, o) => {
    const ctx = monde({ 'jr:relancer_inscription_lire': insc(o) });
    await expect(relancerEnvoi(ctx, { actionId })).rejects.toThrow(
      'La séquence de ce contact est arrêtée : l’envoi ne peut pas repartir.',
    );
    expect(noms(ctx)).not.toContain('relancer_marque_file');
  });

  it('inscription terminée sur sa dernière étape : laissée telle quelle, ligne marquée', async () => {
    const ctx = monde({ 'jr:relancer_inscription_lire': insc({ status: 'completed', stop_reason: null, current_step: 2, rang: 1 }) });
    await relancerEnvoi(ctx, { actionId });
    expect(noms(ctx)).not.toContain('relancer_inscription_reactiver');
    expect(noms(ctx)).toContain('relancer_marque_file');
  });

  it('aucune ligne de file : pas de marque, le rejeu des attentes la reprendra', async () => {
    const ctx = monde({ 'jr:relancer_file_lire': [] });
    await relancerEnvoi(ctx, { actionId });
    expect(noms(ctx)).not.toContain('relancer_marque_file');
  });

  it('un email garde le chemin d\u2019avant : aucune lecture de la file', async () => {
    const ctx = faux({ 'jr:relancer_canal': [{ channel: 'email' }], 'jr:relancer_envoi': [{ contact_id: contactId }] });
    await relancerEnvoi(ctx, { actionId });
    expect(noms(ctx)).not.toContain('relancer_file_lire');
  });
});

describe('approuverEnvoi', () => {
  it('refuse un viewer', async () => {
    await expect(approuverEnvoi(faux({}, 'viewer'), { actionId })).rejects.toThrow(ForbiddenError);
  });

  it('lève ErreurIntrouvable si aucun envoi en attente ne correspond', async () => {
    const ctx = faux({ 'jr:approuver_envoi': [] });
    await expect(approuverEnvoi(ctx, { actionId })).rejects.toThrow(ErreurIntrouvable);
  });

  it('passe l’action à approved et écrit action_approved', async () => {
    const ctx = faux({ 'jr:approuver_envoi': [{ contact_id: contactId }] });
    await approuverEnvoi(ctx, { actionId });
    const ecriture = appelsDe(ctx).find((a) => /jr:approuver_envoi/i.test(String(a[0])));
    expect(ecriture?.[1]).toEqual([actionId, 'org-1', 'user-1']);
    const journal = appelsDe(ctx).find((a) => /insert into audit_events/i.test(String(a[0])));
    expect(journal?.[1]).toEqual([
      'org-1',
      'user-1',
      'contact',
      contactId,
      'action_approved',
      JSON.stringify({ libelle: 'Envoi validé par l’opérateur.' }),
    ]);
  });
});

describe('rejeterEnvoi', () => {
  it('refuse un viewer', async () => {
    await expect(rejeterEnvoi(faux({}, 'viewer'), { actionId })).rejects.toThrow(ForbiddenError);
  });

  it('lève ErreurIntrouvable si aucun envoi en attente ne correspond', async () => {
    const ctx = faux({ 'jr:rejeter_envoi': [] });
    await expect(rejeterEnvoi(ctx, { actionId })).rejects.toThrow(ErreurIntrouvable);
  });

  it('passe l’action à cancelled et écrit action_rejected', async () => {
    const ctx = faux({ 'jr:rejeter_envoi': [{ contact_id: contactId }] });
    await rejeterEnvoi(ctx, { actionId });
    const journal = appelsDe(ctx).find((a) => /insert into audit_events/i.test(String(a[0])));
    expect(journal?.[1]).toEqual([
      'org-1',
      'user-1',
      'contact',
      contactId,
      'action_rejected',
      JSON.stringify({ libelle: 'Envoi rejeté par l’opérateur.' }),
    ]);
  });
});

describe('apercuEnvoi', () => {
  it('accepte un viewer (lecture)', async () => {
    const ctx = faux({ 'jr:apercu_lire': [] }, 'viewer');
    await expect(apercuEnvoi(ctx, { actionId })).rejects.toThrow(ErreurIntrouvable);
  });

  it('lève ErreurIntrouvable quand l’action n’existe pas', async () => {
    const ctx = faux({ 'jr:apercu_lire': [] });
    await expect(apercuEnvoi(ctx, { actionId })).rejects.toThrow(ErreurIntrouvable);
  });

  it('rend l’objet et le corps avec les valeurs du contact, destinataire complet (R38), score et pourquoi', async () => {
    const ctx = faux({
      'jr:apercu_lire': [
        {
          id: actionId,
          status: 'pending_approval',
          scheduled_for: '2026-09-15T09:40:00.000Z',
          contact_id: contactId,
          campaign_id: campagneId,
          template_parent_id: 'tpl-1',
          rang: 0,
          channel: 'email',
          locale: 'fr',
          first_name: 'Nadia',
          last_name: 'Lemaire',
          job_title: 'Directrice du développement',
          entreprise: 'Kairn',
          expediteur: 'julien@exemple.fr',
          score: 88,
          signal_titre: 'A commenté un post',
          score_reason: 'Correspond au persona cible',
          body_override: null,
          body_override_version: 0,
          body_frozen_at: null,
          message_body: null,
        },
      ],
      'jr:valeurs_contact\\b': [
        {
          first_name: 'Nadia',
          last_name: 'Lemaire',
          job_title: null,
          email: 'n.lemaire@kairn.example',
          locale: 'fr',
          company_name: 'Kairn',
          domain: null,
          city: null,
          headcount: null,
          postal_code: null,
          country: null,
          persona_angle: null,
          signal_title: null,
          signal_location: null,
          signal_url: null,
          signal_occurred_at: null,
          context_note: null,
        },
      ],
      'jr:valeurs_contact_extraits': [],
      'jr:apercu_gabarit': [{ body: 'Bonjour {{prenom}}, chez {{entreprise}}.', subject: 'Objet pour {{prenom}}', name: 'Gabarit' }],
    });
    const r = await apercuEnvoi(ctx, { actionId });
    expect(r).toEqual({
      objet: 'Objet pour Nadia',
      corps: 'Bonjour Nadia, chez Kairn.',
      expediteur: 'julien@exemple.fr',
      destinataire: 'n.lemaire@kairn.example',
      variablesManquantes: [],
      contactNom: 'Nadia Lemaire',
      contactPoste: 'Directrice du développement',
      contactEntreprise: 'Kairn',
      score: 88,
      pourquoi: { titre: 'A commenté un post', detail: 'Correspond au persona cible' },
      etapePosition: 1,
      etapeCode: 'premier_email',
      canal: 'email',
      heurePrevue: '2026-09-15T09:40:00.000Z',
      statut: 'pending_approval',
      texteModifie: false,
      retouchable: true,
      version: 0,
      mentionOrigine: null,
    });
  });

  for (const [filePrise, attendu] of [[true, false], [false, true], [undefined, true]] as const) {
    it(`retouchable suit la file prise : file_prise = ${String(filePrise)} -> ${String(attendu)}`, async () => {
      const ctx = faux({
        'jr:apercu_lire': [
          {
            id: actionId, status: 'scheduled', scheduled_for: null, contact_id: contactId, campaign_id: campagneId,
            template_parent_id: null, rang: 0, channel: 'linkedin_message', locale: null, first_name: 'Karim', last_name: null,
            job_title: null, entreprise: null, expediteur: null, score: null, signal_titre: null, score_reason: null,
            body_override: null, body_override_version: 0, body_frozen_at: null, message_body: 'Bonjour',
            ...(filePrise === undefined ? {} : { file_prise: filePrise }),
          },
        ],
      });
      const r = await apercuEnvoi(ctx, { actionId });
      expect(r.retouchable).toBe(attendu);
    });
  }

  it('signale les variables sans valeur (C5) sans bloquer l’aperçu', async () => {
    const ctx = faux({
      'jr:apercu_lire': [
        {
          id: actionId,
          status: 'scheduled',
          scheduled_for: null,
          contact_id: contactId,
          campaign_id: campagneId,
          template_parent_id: 'tpl-1',
          rang: 1,
          channel: 'email',
          locale: null,
          first_name: 'Karim',
          last_name: null,
          job_title: null,
          entreprise: null,
          expediteur: null,
          score: null,
          signal_titre: null,
          score_reason: null,
          body_override: null,
          body_override_version: 0,
          body_frozen_at: null,
          message_body: null,
        },
      ],
      'jr:valeurs_contact\\b': [
        {
          first_name: 'Karim',
          last_name: null,
          job_title: null,
          email: 'karim@exemple.fr',
          locale: null,
          company_name: null,
          domain: null,
          city: null,
          headcount: null,
          postal_code: null,
          country: null,
          persona_angle: null,
          signal_title: null,
          signal_location: null,
          signal_url: null,
          signal_occurred_at: null,
          context_note: null,
        },
      ],
      'jr:valeurs_contact_extraits': [],
      'jr:apercu_gabarit': [{ body: 'Contexte : {{contexte}}.', subject: 'Objet {{signal_titre}}', name: 'Gabarit' }],
    });
    const r = await apercuEnvoi(ctx, { actionId });
    expect(r.variablesManquantes.sort()).toEqual(['contexte', 'signal_titre']);
    expect(r.pourquoi).toBeNull();
    expect(r.etapePosition).toBe(2);
    expect(r.etapeCode).toBe('relance');
  });

  it('sans gabarit relié à l’étape, renvoie un objet et un corps vides plutôt que d’échouer', async () => {
    const ctx = faux({
      'jr:apercu_lire': [
        {
          id: actionId,
          status: 'blocked',
          scheduled_for: null,
          contact_id: contactId,
          campaign_id: campagneId,
          template_parent_id: null,
          rang: 0,
          channel: 'email',
          locale: null,
          first_name: null,
          last_name: null,
          job_title: null,
          entreprise: null,
          expediteur: null,
          score: null,
          signal_titre: null,
          score_reason: null,
          body_override: null,
          body_override_version: 0,
          body_frozen_at: null,
          message_body: null,
        },
      ],
      'jr:valeurs_contact\\b': [],
    });
    const r = await apercuEnvoi(ctx, { actionId });
    expect(r.objet).toBe('');
    expect(r.corps).toBe('');
    expect(r.destinataire).toBeNull();
    expect(r.variablesManquantes).toEqual([]);
    expect(r.statut).toBe('blocked');
  });

  it('une action LinkedIn se présente comme telle : canal et nom d’étape, jamais « Premier email »', async () => {
    const ctx = faux({
      'jr:apercu_lire': [
        {
          id: actionId,
          status: 'scheduled',
          scheduled_for: null,
          contact_id: contactId,
          campaign_id: campagneId,
          template_parent_id: null,
          rang: 0,
          channel: 'linkedin_invite',
          locale: null,
          first_name: 'Karim',
          last_name: null,
          job_title: null,
          entreprise: null,
          expediteur: null,
          score: null,
          signal_titre: null,
          score_reason: null,
          body_override: null,
          body_override_version: 0,
          body_frozen_at: null,
          message_body: null,
        },
      ],
      'jr:valeurs_contact\\b': [],
    });
    const r = await apercuEnvoi(ctx, { actionId });
    expect(r.canal).toBe('linkedin_invite');
    expect(r.etapeCode).toBe('invitation_linkedin');
    expect(r.etapePosition).toBe(1);
  });

  const ligneRetouche = {
    id: actionId,
    enrollment_id: '44444444-4444-4444-4444-444444444444',
    status: 'scheduled',
    scheduled_for: null,
    contact_id: contactId,
    campaign_id: campagneId,
    template_parent_id: 'tpl-1',
    rang: 0,
    channel: 'email',
    locale: 'fr',
    first_name: 'Nadia',
    last_name: null,
    job_title: null,
    entreprise: null,
    expediteur: null,
    score: null,
    signal_titre: null,
    score_reason: null,
    body_override: null,
    body_override_version: 0,
    body_frozen_at: null,
    message_body: null,
  };
  const gabaritRetouche = {
    'jr:apercu_gabarit': [{ body: 'Corps du modèle.', subject: 'Objet', name: 'Gabarit' }],
    'jr:valeurs_contact\\b': [],
  };

  it('rend la retouche à la place du modèle et signale texteModifie, version, retouchable', async () => {
    const ctx = faux({
      ...gabaritRetouche,
      'jr:apercu_lire': [{ ...ligneRetouche, body_override: 'Texte retouché.', body_override_version: 2 }],
    });
    const r = await apercuEnvoi(ctx, { actionId });
    expect(r.corps).toBe('Texte retouché.');
    expect(r.texteModifie).toBe(true);
    expect(r.version).toBe(2);
    expect(r.retouchable).toBe(true);
  });

  it('un envoi gelé n’est pas retouchable', async () => {
    const ctx = faux({
      ...gabaritRetouche,
      'jr:apercu_lire': [{ ...ligneRetouche, body_frozen_at: new Date('2026-12-02T10:00:00Z') }],
    });
    const r = await apercuEnvoi(ctx, { actionId });
    expect(r.retouchable).toBe(false);
    expect(r.texteModifie).toBe(false);
    expect(r.corps).toBe('Corps du modèle.');
  });

  it('message LinkedIn : sans retouche, le corps est payload.messageBody déjà rendu', async () => {
    const ctx = faux({
      ...gabaritRetouche,
      'jr:apercu_lire': [{ ...ligneRetouche, channel: 'linkedin_message', message_body: 'Message déjà rendu.' }],
    });
    const r = await apercuEnvoi(ctx, { actionId });
    expect(r.corps).toBe('Message déjà rendu.');
    expect(r.texteModifie).toBe(false);
    expect(r.mentionOrigine).toBeNull();
  });

  it('message LinkedIn : la retouche l’emporte sur payload.messageBody', async () => {
    const ctx = faux({
      ...gabaritRetouche,
      'jr:apercu_lire': [{ ...ligneRetouche, channel: 'linkedin_message', message_body: 'Déjà rendu.', body_override: 'Retouché.' }],
    });
    expect((await apercuEnvoi(ctx, { actionId })).corps).toBe('Retouché.');
  });

  it('email : la mention d’origine s’applique (premier email, personne née d’un engageur), dans la langue du corps', async () => {
    const ctx = faux({
      ...gabaritRetouche,
      'jr:apercu_lire': [ligneRetouche],
      premier_email: [{ locale: 'nl', ne_de_l_engageur: true, premier_email: true }],
    });
    const r = await apercuEnvoi(ctx, { actionId });
    expect(r.mentionOrigine).toEqual({ locale: 'fr' });
    const appel = appelsDe(ctx).find((a) => /premier_email/.test(String(a[0])));
    expect(appel?.[1]).toEqual(['org-1', ligneRetouche.enrollment_id]);
  });

  it('email : pas de mention quand un email est déjà parti ou que la fiche n’est pas née de l’engageur', async () => {
    for (const ligneMention of [
      { locale: 'fr', ne_de_l_engageur: true, premier_email: false },
      { locale: 'fr', ne_de_l_engageur: false, premier_email: true },
      { locale: 'fr', ne_de_l_engageur: null, premier_email: true },
    ]) {
      const ctx = faux({ ...gabaritRetouche, 'jr:apercu_lire': [ligneRetouche], premier_email: [ligneMention] });
      expect((await apercuEnvoi(ctx, { actionId })).mentionOrigine).toBeNull();
    }
  });

  it('un email ignore payload.messageBody et rend le modèle', async () => {
    const ctx = faux({
      ...gabaritRetouche,
      'jr:apercu_lire': [{ ...ligneRetouche, message_body: 'Ne doit pas servir.' }],
    });
    expect((await apercuEnvoi(ctx, { actionId })).corps).toBe('Corps du modèle.');
  });
});
