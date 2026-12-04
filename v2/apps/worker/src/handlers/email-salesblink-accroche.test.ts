/**
 * Accroche IA sur le chemin d'envoi email : blocage `accroche_en_attente`, retouche, objet, gel, état frais.
 *
 * Le pool est un vrai `Pool` (jamais connecté : aucune requête ne part) dont `query` est remplacée par un
 * espion typé par le vrai Pool. Le client SalesBlink est dérivé de `ClientSalesBlink`. Le SQL n'est pas
 * prouvé ici (harnais pg-verify) : ce test prouve QUELLE décision le code prend, et quels appels il fait.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool, type QueryResult } from 'pg';
import { envoyerEmailSalesBlink, type ClientSalesBlink } from './email-salesblink.js';
import type { DispatchJob } from './dispatch.js';

const ORG_ID = 'org-1';
const ACTION_ID = 'action-1';
const ENROLLMENT_ID = 'enrollment-1';
const ACCROCHE = 'Votre post sur le recrutement m’a fait penser à notre échange.';

interface Appel {
  readonly sql: string;
  readonly values: readonly unknown[];
}

interface Gestionnaire {
  readonly motif: RegExp;
  readonly rows: readonly Record<string, unknown>[];
}

function resultat(rows: readonly Record<string, unknown>[]): QueryResult {
  return { rows: [...rows], rowCount: rows.length, command: 'SELECT', oid: 0, fields: [] };
}

function creerPool(gestionnaires: readonly Gestionnaire[]): { pool: Pool; appels: Appel[] } {
  const pool = new Pool();
  const appels: Appel[] = [];
  vi.spyOn(pool, 'query').mockImplementation(async (sql: unknown, values?: unknown) => {
    const texte = typeof sql === 'string' ? sql : '';
    appels.push({ sql: texte, values: Array.isArray(values) ? values : [] });
    const trouve = gestionnaires.find((g) => g.motif.test(texte));
    if (!trouve) throw new Error(`requete non prevue par le test :\n${texte}`);
    return resultat(trouve.rows);
  });
  return { pool, appels };
}

function clientFactice(): ClientSalesBlink {
  return {
    creerGabaritNeutre: vi.fn(async () => 'gabarit-neutre-1'),
    creerListe: vi.fn(async () => 'liste-1'),
    creerSequenceEtape: vi.fn(async () => 'sequence-1'),
    activerEtPlanifier: vi.fn(async () => undefined),
    pousserLeads: vi.fn(async () => undefined),
    repondreDansLeFil: vi.fn(async () => ({ idTache: 'tache-reponse-1' })),
  };
}

const job: DispatchJob = {
  organizationId: ORG_ID,
  channel: 'email',
  actionId: ACTION_ID,
  email: {
    enrollmentId: ENROLLMENT_ID,
    contactId: 'contact-1',
    stepId: 'etape-1',
    campaignId: 'campagne-1',
    templateParentId: 'gabarit-famille-1',
    senderId: 'sender-1',
    locale: null,
  },
};

const ligneInscription = {
  id: ENROLLMENT_ID,
  organization_id: ORG_ID,
  campaign_id: 'campagne-1',
  contact_id: 'contact-1',
  signal_id: null,
  current_step: 1,
  email: 'marie.durand@exemple.fr',
  email_status: 'valid',
  first_name: 'Marie',
  last_name: 'Durand',
  company_name: 'Acme',
  domain: 'acme.fr',
  // L'accroche n'est PAS dans la ligne chargée : l'état frais est lu à part (`jr:accroche_etat`).
  accroche_text: null,
};

const CREDIT = /consume_provider_credit/i;
const RENDRE_CREDIT = /jr:rendre_credit_email/i;
const GEL_CORPS = /set body_frozen_at = coalesce/i;
const RELECTURE = /select body_override from actions where id/i;
const BLOCAGE_APRES_GEL = /block_reason = 'accroche_en_attente'/i;
const BLOCAGE = /update actions set status = 'blocked', block_reason = \$2/i;

/** Socle d'un envoi qui peut partir ; les motifs propres au test passent en tête (premier qui matche gagne). */
function monde(
  corps: string,
  objet: string,
  accroche: { status: string; text: string | null },
  specifiques: readonly Gestionnaire[] = [],
): { pool: Pool; appels: Appel[] } {
  return creerPool([
    ...specifiques,
    { motif: /jr:accroche_etat/i, rows: [accroche] },
    { motif: /select status from actions where id/i, rows: [{ status: 'scheduled' }] },
    { motif: /select en\.status, c\.email, camp\.status as campaign_status from enrollments en/i, rows: [{ status: 'active', email: 'contact@exemple.fr', campaign_status: 'active' }] },
    { motif: /from suppressions/i, rows: [{ n: 0 }] },
    { motif: /select config from credentials/i, rows: [{ config: {} }] },
    { motif: /from organization_settings where organization_id = \$1 and key = 'fuseau'/i, rows: [{ value: 'Europe/Paris' }] },
    { motif: /from senders where id/i, rows: [{ id: 'sender-1', identity: 'expediteur@exemple.fr', provider_ref: 'sb-sender-1', provider_state: { sending_enabled: true }, timezone: 'Europe/Paris', business_hours: null }] },
    { motif: /from senders s where s\.id/i, rows: [{ daily_quota: null, hourly_quota: null, timezone: 'Europe/Paris', business_hours: null, used_today: 0, used_this_hour: 0 }] },
    { motif: /daily_cap/i, rows: [] },
    { motif: CREDIT, rows: [{ ok: true, jour: '2026-12-03' }] },
    { motif: RENDRE_CREDIT, rows: [] },
    { motif: /camp\.id = e\.campaign_id/i, rows: [ligneInscription] },
    { motif: /from domain_patterns/i, rows: [] },
    { motif: /as premier_email/i, rows: [] },
    { motif: /from message_templates/i, rows: [{ id: 'gabarit-1', body: corps, subject: objet, name: 'Gabarit' }] },
    { motif: /jr:envoi_retenu_par_un_post/i, rows: [{ retenu: false }] },
    { motif: /payload ->> 'message_id'/i, rows: [] },
    { motif: /select payload ->> 'mode_force'/i, rows: [{ mode_force: null }] },
    { motif: /select sequence_id, list_id from email_transport_bindings/i, rows: [{ sequence_id: 's', list_id: 'l' }] },
    { motif: /select template_id from email_transport_bindings/i, rows: [] },
    { motif: /jr:bloquer_corps_sans_retouche/i, rows: [{ id: ACTION_ID }] },
    { motif: GEL_CORPS, rows: [{ body_override: null }] },
    { motif: BLOCAGE, rows: [] },
    { motif: BLOCAGE_APRES_GEL, rows: [] },
    { motif: /mark_action_dispatched/i, rows: [{}] },
    { motif: /jr:rang_etape_action/i, rows: [{ rang: 0 }] },
    { motif: /select delay_hours from sequence_steps/i, rows: [{ delay_hours: 48 }] },
    { motif: /update enrollments\s+set next_action_at = \$2\s+where id = \$1/i, rows: [] },
    { motif: /update actions set provider_ref/i, rows: [] },
    { motif: /select id from threads where/i, rows: [{ id: 'fil-1' }] },
    { motif: /insert into thread_messages/i, rows: [] },
    { motif: /update threads set last_message_at/i, rows: [] },
    { motif: /insert into audit_events/i, rows: [] },
  ]);
}

const retouche = (texte: string | null): Gestionnaire => ({ motif: RELECTURE, rows: [{ body_override: texte }] });
const gel = (texte: string | null): Gestionnaire => ({ motif: GEL_CORPS, rows: [{ body_override: texte }] });
const pending = { status: 'pending', text: null };

beforeEach(() => {
  process.env.SALESBLINK_API_KEY = 'cle-de-test';
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  delete process.env.SALESBLINK_API_KEY;
  vi.restoreAllMocks();
});

describe('email : accroche pas encore écrite', () => {
  it('corps sans retouche : bloquée accroche_en_attente, aucun crédit, aucun appel SalesBlink', async () => {
    const { pool, appels } = monde('{{accroche_ia}} Bonjour {{prenom}}', 'Objet fixe', pending, [retouche(null)]);
    const client = clientFactice();
    await envoyerEmailSalesBlink({ pool }, job, client);
    const blocage = appels.find((a) => BLOCAGE.test(a.sql));
    expect(blocage?.values[1]).toBe('accroche_en_attente');
    expect(appels.some((a) => CREDIT.test(a.sql))).toBe(false);
    expect(client.pousserLeads).not.toHaveBeenCalled();
    expect(client.creerListe).not.toHaveBeenCalled();
  });

  it('corps avec retouche : l’envoi part, la retouche remplace le corps', async () => {
    const { pool, appels } = monde('{{accroche_ia}} Bonjour {{prenom}}', 'Objet fixe', pending, [
      retouche('Texte retouché par un humain'),
      gel('Texte retouché par un humain'),
    ]);
    const client = clientFactice();
    await envoyerEmailSalesBlink({ pool }, job, client);
    expect(appels.some((a) => BLOCAGE.test(a.sql))).toBe(false);
    expect(client.pousserLeads).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(client.pousserLeads).mock.calls)).toContain('Texte retouché par un humain');
  });

  it('accroche dans l’objet, même avec une retouche du corps : bloquée, aucun crédit, aucun envoi', async () => {
    const { pool, appels } = monde('Bonjour {{prenom}}', '{{accroche_ia}}', pending, [retouche('Texte retouché')]);
    const client = clientFactice();
    await envoyerEmailSalesBlink({ pool }, job, client);
    expect(appels.find((a) => BLOCAGE.test(a.sql))?.values[1]).toBe('accroche_en_attente');
    expect(appels.some((a) => CREDIT.test(a.sql))).toBe(false);
    expect(client.pousserLeads).not.toHaveBeenCalled();
  });

  it('retouche retirée entre le contrôle et le gel : bloquée, crédit rendu une fois, aucun envoi', async () => {
    const { pool, appels } = monde('{{accroche_ia}} Bonjour', 'Objet fixe', pending, [retouche('Retouche'), gel(null)]);
    const client = clientFactice();
    await envoyerEmailSalesBlink({ pool }, job, client);
    expect(appels.some((a) => CREDIT.test(a.sql))).toBe(true);
    expect(appels.filter((a) => BLOCAGE_APRES_GEL.test(a.sql))).toHaveLength(1);
    expect(appels.filter((a) => RENDRE_CREDIT.test(a.sql))).toHaveLength(1);
    expect(client.pousserLeads).not.toHaveBeenCalled();
  });
});

describe('email : l’accroche se lit au moment du rendu', () => {
  it('chargée sans texte, écrite avant l’envoi : part avec le texte frais, rien ne manque', async () => {
    const { pool, appels } = monde('{{accroche_ia}} Bonjour {{prenom}}', 'Objet fixe', { status: 'written', text: ACCROCHE });
    const client = clientFactice();
    await envoyerEmailSalesBlink({ pool }, job, client);
    expect(appels.some((a) => BLOCAGE.test(a.sql))).toBe(false);
    expect(appels.some((a) => /jr:bloquer_corps_sans_retouche/i.test(a.sql))).toBe(false);
    expect(client.pousserLeads).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(client.pousserLeads).mock.calls)).toContain(ACCROCHE);
  });

  it('accroche failed : missing_variable nommant accroche_ia, aucun envoi', async () => {
    const { pool, appels } = monde('{{accroche_ia}} Bonjour', 'Objet fixe', { status: 'failed', text: null }, [retouche(null)]);
    const client = clientFactice();
    await envoyerEmailSalesBlink({ pool }, job, client);
    const blocage = appels.find((a) => /jr:bloquer_corps_sans_retouche/i.test(a.sql));
    expect(blocage?.values[2]).toContain('accroche_ia');
    expect(appels.some((a) => CREDIT.test(a.sql))).toBe(false);
    expect(client.pousserLeads).not.toHaveBeenCalled();
  });

  it('gabarit sans la variable : l’accroche n’est jamais lue ni créée', async () => {
    const { pool, appels } = monde('Bonjour {{prenom}}', 'Objet fixe', pending, [gel(null)]);
    await envoyerEmailSalesBlink({ pool }, job, clientFactice());
    expect(appels.some((a) => /jr:accroche_etat/i.test(a.sql))).toBe(false);
  });
});
