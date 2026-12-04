import { describe, expect, it, vi } from 'vitest';
import { ForbiddenError } from '../roles.js';
import type { Executeur } from '../executeur.js';
import type { Contexte } from './contexte.js';
import { ErreurEntree, ErreurIntrouvable } from './contexte.js';
import { ErreurConflit } from './campagnes.js';
import type { EtatEnvoi } from './aujourdhui.js';
import {
  LONGUEUR_MAX_RETOUCHE,
  peutRetoucher,
  retoucherEnvoi,
  schemaRetouche,
  SQL_RETOUCHER_ENVOI,
  SQL_RETOUCHER_ET_APPROUVER,
  validerTexteRetouche,
} from './retouche-envoi.js';

/** Même convention que `file-du-jour.test.ts`. Ces tests ne prouvent PAS le SQL : les preuves sont sur Postgres réel. */
function faux(rows: Record<string, unknown[]>, role: Contexte['role'] = 'operator'): Contexte {
  const query = vi.fn(async (sql: string) => {
    for (const [motif, r] of Object.entries(rows)) {
      if (new RegExp(motif, 'i').test(sql)) return { rows: r, rowCount: r.length };
    }
    return { rows: [], rowCount: 0 };
  }) as unknown as Executeur['query'];
  return { ex: { query }, organisationId: 'org-1', utilisateurId: 'user-1', role };
}

function appelsDe(ctx: Contexte): unknown[][] {
  return (ctx.ex.query as unknown as ReturnType<typeof vi.fn>).mock.calls as unknown[][];
}

const actionId = '11111111-1111-1111-1111-111111111111';

describe('peutRetoucher', () => {
  const retouchables: EtatEnvoi[] = ['scheduled', 'pending_approval', 'approved'];
  for (const statut of retouchables) {
    for (const canal of ['email', 'linkedin_message']) {
      it(`vrai pour ${statut} / ${canal} non gelé`, () => {
        expect(peutRetoucher({ statut, canal, figeLe: null })).toBe(true);
      });
      it(`faux pour ${statut} / ${canal} gelé`, () => {
        expect(peutRetoucher({ statut, canal, figeLe: new Date('2026-12-02T10:00:00Z') })).toBe(false);
      });
    }
  }
  for (const statut of ['dispatched', 'blocked', 'failed'] satisfies EtatEnvoi[]) {
    it(`faux pour le statut ${statut}`, () => {
      expect(peutRetoucher({ statut, canal: 'email', figeLe: null })).toBe(false);
    });
  }
  for (const canal of ['linkedin_invite', 'letter', 'call']) {
    it(`faux pour le canal ${canal}`, () => {
      expect(peutRetoucher({ statut: 'scheduled', canal, figeLe: null })).toBe(false);
    });
  }
});

describe('peutRetoucher : action bloquée faute d\'accroche', () => {
  const bloquee = { statut: 'blocked' as const, canal: 'email', figeLe: null, motifBlocage: 'missing_variable' };
  it('vrai pour missing_variable avec une accroche sans texte, email ou message LinkedIn', () => {
    expect(peutRetoucher({ ...bloquee, accrocheSansTexte: true })).toBe(true);
    expect(peutRetoucher({ ...bloquee, canal: 'linkedin_message', accrocheSansTexte: true })).toBe(true);
  });
  it('faux pour un prénom manquant (pas d\'accroche sans texte), un autre motif, ou une invitation', () => {
    expect(peutRetoucher({ ...bloquee, accrocheSansTexte: false })).toBe(false);
    expect(peutRetoucher(bloquee)).toBe(false);
    expect(peutRetoucher({ ...bloquee, motifBlocage: 'post_a_relire', accrocheSansTexte: true })).toBe(false);
    expect(peutRetoucher({ ...bloquee, canal: 'linkedin_invite', accrocheSansTexte: true })).toBe(false);
  });
});

describe('retoucherEnvoi : action bloquée faute d\'accroche (aiguillage, SQL prouvé sur Postgres)', () => {
  const etatBloque = (accroche: boolean) => ({
    status: 'blocked', block_reason: 'missing_variable', accroche_sans_texte: accroche, channel: 'email',
    body_frozen_at: null, body_override_version: 0, file_prise: false,
  });
  it('joue le SQL dédié, puis l\'approbation ordinaire pour « retoucher et approuver »', async () => {
    const ctx = faux({ 'jr:retoucher_relire': [etatBloque(true)], 'jr:retoucher_accroche_absente': [{ id: actionId }], 'jr:approuver_envoi': [{ contact_id: 'c1' }] });
    await retoucherEnvoi(ctx, { actionId, texte: 'Texte', version: 0, approuver: true });
    const sqls = appelsDe(ctx).map((a) => String(a[0]));
    expect(sqls.some((q) => q.includes('jr:retoucher_accroche_absente'))).toBe(true);
    expect(sqls.some((q) => q.includes('jr:approuver_envoi'))).toBe(true);
    expect(sqls.some((q) => q.includes('jr:retoucher_et_approuver'))).toBe(false);
  });
  it('sans approbation demandée : pas d\'appel à l\'approbation', async () => {
    const ctx = faux({ 'jr:retoucher_relire': [etatBloque(true)], 'jr:retoucher_accroche_absente': [{ id: actionId }] });
    await retoucherEnvoi(ctx, { actionId, texte: 'Texte', version: 0 });
    expect(appelsDe(ctx).some((a) => String(a[0]).includes('jr:approuver_envoi'))).toBe(false);
  });
  it('un prénom manquant (aucune accroche sans texte) garde l\'aiguillage ordinaire et reste refusé', async () => {
    const ctx = faux({ 'jr:retoucher_relire': [etatBloque(false)] });
    await expect(retoucherEnvoi(ctx, { actionId, texte: 'Texte', version: 0 })).rejects.toMatchObject({ message: 'plus_modifiable' });
    expect(appelsDe(ctx).some((a) => String(a[0]).includes('jr:retoucher_accroche_absente'))).toBe(false);
  });
});

describe('validerTexteRetouche', () => {
  it('refuse une variable', () => {
    expect(validerTexteRetouche('email', 'Bonjour {{prenom}}')).toEqual({ ok: false, motif: 'variable' });
  });
  it('refuse un texte blanc', () => {
    expect(validerTexteRetouche('email', '   \n')).toEqual({ ok: false, motif: 'vide' });
  });
  it('plafonne le message LinkedIn à 8000', () => {
    expect(validerTexteRetouche('linkedin_message', 'a'.repeat(LONGUEUR_MAX_RETOUCHE.linkedin_message))).toEqual({ ok: true });
    expect(validerTexteRetouche('linkedin_message', 'a'.repeat(8001))).toEqual({ ok: false, motif: 'trop_long' });
  });
  it('plafonne l’email à 20000', () => {
    expect(validerTexteRetouche('email', 'a'.repeat(20000))).toEqual({ ok: true });
    expect(validerTexteRetouche('email', 'a'.repeat(20001))).toEqual({ ok: false, motif: 'trop_long' });
  });
  it('refuse l’invitation, le courrier et l’appel', () => {
    for (const canal of ['linkedin_invite', 'letter', 'call']) {
      expect(validerTexteRetouche(canal, 'Bonjour')).toEqual({ ok: false, motif: 'canal' });
    }
  });
});

describe('schemaRetouche', () => {
  it('refuse une version négative', () => {
    expect(schemaRetouche.safeParse({ actionId, texte: 'x', version: -1 }).success).toBe(false);
  });
  it('refuse un actionId qui n’est pas un uuid', () => {
    expect(schemaRetouche.safeParse({ actionId: 'x', texte: 'x', version: 0 }).success).toBe(false);
  });
  it('approuver vaut false par défaut et texte peut être nul', () => {
    expect(schemaRetouche.parse({ actionId, texte: null, version: 0 })).toEqual({ actionId, texte: null, version: 0, approuver: false });
  });
});

describe('constantes SQL', () => {
  it('portent la balise et les gardes de la note', () => {
    for (const sql of [SQL_RETOUCHER_ENVOI, SQL_RETOUCHER_ET_APPROUVER]) {
      expect(sql).toContain('a.organization_id = $2');
      expect(sql).toContain('a.body_frozen_at is null');
      expect(sql).toContain('a.body_override_version = $5');
      expect(sql).toContain('body_override_version = body_override_version + 1');
    }
    expect(SQL_RETOUCHER_ENVOI).toContain('jr:retoucher_envoi');
    expect(SQL_RETOUCHER_ET_APPROUVER).toContain('jr:retoucher_et_approuver');
    expect(SQL_RETOUCHER_ET_APPROUVER).toContain("a.status = 'pending_approval'");
  });
});

describe('retoucherEnvoi (aiguillage et erreurs, SQL non prouvé ici)', () => {
  const ligneEmail = { status: 'scheduled', channel: 'email', body_frozen_at: null, body_override_version: 0, file_prise: false };

  it('refuse un viewer', async () => {
    const ctx = faux({}, 'viewer');
    await expect(retoucherEnvoi(ctx, { actionId, texte: 'x', version: 0 })).rejects.toThrow(ForbiddenError);
  });

  it('rejette une entrée invalide avant tout SQL', async () => {
    const ctx = faux({});
    await expect(retoucherEnvoi(ctx, { actionId, texte: 'x', version: -1 })).rejects.toThrow(ErreurEntree);
    expect(appelsDe(ctx)).toHaveLength(0);
  });

  it('refuse {{ avant d’écrire', async () => {
    const ctx = faux({ 'jr:retoucher_relire': [ligneEmail] });
    await expect(retoucherEnvoi(ctx, { actionId, texte: 'Bonjour {{prenom}}', version: 0 })).rejects.toThrow(ErreurEntree);
    expect(appelsDe(ctx).some(([sql]) => String(sql).includes('jr:retoucher_envoi'))).toBe(false);
  });

  it('refuse 8001 caractères sur un message LinkedIn avant d’écrire', async () => {
    const ctx = faux({ 'jr:retoucher_relire': [{ ...ligneEmail, channel: 'linkedin_message' }] });
    await expect(retoucherEnvoi(ctx, { actionId, texte: 'a'.repeat(8001), version: 0 })).rejects.toThrow(ErreurEntree);
  });

  it('succès : une seule écriture, filtrée par organisation, et version + 1', async () => {
    const ctx = faux({ 'jr:retoucher_relire': [ligneEmail], 'jr:retoucher_envoi': [{ id: actionId }] });
    const r = await retoucherEnvoi(ctx, { actionId, texte: 'Bonjour', version: 3 });
    expect(r).toEqual({ version: 4 });
    const ecritures = appelsDe(ctx).filter(([sql]) => /\bupdate\b/i.test(String(sql)));
    expect(ecritures).toHaveLength(1);
    expect(ecritures[0]?.[1]).toEqual([actionId, 'org-1', 'Bonjour', 'user-1', 3]);
  });

  it('approuver: true joue la requête combinée', async () => {
    const ctx = faux({ 'jr:retoucher_relire': [ligneEmail], 'jr:retoucher_et_approuver': [{ id: actionId }] });
    await retoucherEnvoi(ctx, { actionId, texte: 'Bonjour', version: 0, approuver: true });
    expect(appelsDe(ctx).some(([sql]) => String(sql).includes('jr:retoucher_et_approuver'))).toBe(true);
  });

  it('revenir au modèle : texte nul, aucune lecture préalable', async () => {
    const ctx = faux({ 'jr:retoucher_envoi': [{ id: actionId }] });
    await expect(retoucherEnvoi(ctx, { actionId, texte: null, version: 1 })).resolves.toEqual({ version: 2 });
    expect(appelsDe(ctx)[0]?.[1]).toEqual([actionId, 'org-1', null, 'user-1', 1]);
  });

  it('0 ligne + gelé : trop_tard, sans seconde écriture', async () => {
    const ctx = faux({ 'jr:retoucher_relire': [{ ...ligneEmail, body_frozen_at: new Date('2026-12-02T10:00:00Z') }] });
    const err = await retoucherEnvoi(ctx, { actionId, texte: null, version: 0 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ErreurConflit);
    expect((err as ErreurConflit).message).toBe('trop_tard');
    expect(appelsDe(ctx).filter(([sql]) => /\bupdate\b/i.test(String(sql)))).toHaveLength(1);
  });

  it('0 ligne + version différente : version_perimee', async () => {
    const ctx = faux({ 'jr:retoucher_relire': [{ ...ligneEmail, body_override_version: 5 }] });
    const err = await retoucherEnvoi(ctx, { actionId, texte: null, version: 2 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ErreurConflit);
    expect((err as ErreurConflit).message).toBe('version_perimee');
  });

  it('0 ligne + file LinkedIn déjà réclamée : trop_tard', async () => {
    const ctx = faux({ 'jr:retoucher_relire': [{ ...ligneEmail, channel: 'linkedin_message', file_prise: true }] });
    const err = await retoucherEnvoi(ctx, { actionId, texte: null, version: 0 }).catch((e: unknown) => e);
    expect((err as ErreurConflit).message).toBe('trop_tard');
  });

  for (const statut of ['blocked', 'skipped', 'cancelled', 'dispatched']) {
    it(`0 ligne + statut ${statut} : plus_modifiable, jamais trop_tard`, async () => {
      const ctx = faux({ 'jr:retoucher_relire': [{ ...ligneEmail, status: statut }] });
      const err = await retoucherEnvoi(ctx, { actionId, texte: null, version: 0 }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ErreurConflit);
      expect((err as ErreurConflit).message).toBe('plus_modifiable');
    });
  }

  it('approuver: true écrit aussi l’événement action_approved, en plus de action_body_overridden', async () => {
    const ctx = faux({ 'jr:retoucher_relire': [ligneEmail], 'jr:retoucher_et_approuver': [{ id: actionId }] });
    await retoucherEnvoi(ctx, { actionId, texte: 'Bonjour', version: 0, approuver: true });
    const vus = JSON.stringify(appelsDe(ctx));
    expect(vus).toContain('action_body_overridden');
    expect(vus).toContain('action_approved');
  });

  it('sans approuver : aucun événement action_approved', async () => {
    const ctx = faux({ 'jr:retoucher_relire': [ligneEmail], 'jr:retoucher_envoi': [{ id: actionId }] });
    await retoucherEnvoi(ctx, { actionId, texte: 'Bonjour', version: 0 });
    expect(JSON.stringify(appelsDe(ctx))).not.toContain('action_approved');
  });

  it('0 ligne + action absente : introuvable', async () => {
    const ctx = faux({});
    await expect(retoucherEnvoi(ctx, { actionId, texte: null, version: 0 })).rejects.toThrow(ErreurIntrouvable);
  });

  it('approuver sur une action déjà approuvée (non gelée) : introuvable', async () => {
    const ctx = faux({ 'jr:retoucher_relire': [{ ...ligneEmail, status: 'approved' }] });
    await expect(retoucherEnvoi(ctx, { actionId, texte: null, version: 0, approuver: true })).rejects.toThrow(ErreurIntrouvable);
  });
});
