/**
 * Retouche d'un envoi par l'opérateur (message LinkedIn, email) avant son départ.
 *
 * Le SQL et les règles de concurrence sont FIXÉS par la note
 * `docs/superpowers/specs/2026-12-02-retouche-envoi-concurrence.md` (section « Écriture côté app ») :
 * une seule instruction en autocommit, jamais de seconde écriture après un résultat à 0 ligne.
 * Les deux constantes SQL sont exportées pour que les preuves sur Postgres réel les rejouent telles quelles.
 */
import { z } from 'zod';
import type { Contexte } from './contexte.js';
import { exiger, valider, ErreurEntree, ErreurIntrouvable } from './contexte.js';
import { ErreurConflit } from './campagnes.js';
import { ecrireEvenement } from '../journal.js';
import type { EtatEnvoi } from './aujourdhui.js';

export const LONGUEUR_MAX_RETOUCHE = { linkedin_message: 8000, email: 20000 } as const;

export type CanalRetouchable = keyof typeof LONGUEUR_MAX_RETOUCHE;

/** Codes portés par `ErreurConflit.message` : l'écran les traduit, le cœur ne produit aucune chaîne visible. */
export const CODE_TROP_TARD = 'trop_tard';
export const CODE_VERSION_PERIMEE = 'version_perimee';
export const CODE_PLUS_MODIFIABLE = 'plus_modifiable';

const STATUTS_RETOUCHABLES: readonly EtatEnvoi[] = ['scheduled', 'pending_approval', 'approved'];

function estCanalRetouchable(canal: string): canal is CanalRetouchable {
  return canal === 'linkedin_message' || canal === 'email';
}

/** Prédicat informatif (l'aperçu) : la garantie réelle est le `where` du SQL. */
export function peutRetoucher(e: { statut: EtatEnvoi; canal: string; figeLe: Date | null }): boolean {
  return estCanalRetouchable(e.canal) && STATUTS_RETOUCHABLES.includes(e.statut) && e.figeLe === null;
}

export type MotifRefusTexte = 'canal' | 'variable' | 'vide' | 'trop_long';

export function validerTexteRetouche(canal: string, texte: string): { ok: true } | { ok: false; motif: MotifRefusTexte } {
  if (!estCanalRetouchable(canal)) return { ok: false, motif: 'canal' };
  if (texte.includes('{{')) return { ok: false, motif: 'variable' };
  if (texte.trim() === '') return { ok: false, motif: 'vide' };
  if (texte.length > LONGUEUR_MAX_RETOUCHE[canal]) return { ok: false, motif: 'trop_long' };
  return { ok: true };
}

export const SQL_RETOUCHER_ENVOI = `update actions a /* jr:retoucher_envoi */
   set body_override = $3, body_override_by = $4, body_override_at = now(), body_override_version = body_override_version + 1
 where a.id = $1 and a.organization_id = $2
   and a.channel in ('email', 'linkedin_message')
   and a.status in ('pending_approval', 'scheduled', 'approved')
   and a.body_frozen_at is null
   and a.body_override_version = $5                      -- version vue par le tiroir (deux opérateurs)
   and not exists (select 1 from linkedin_action_queue q  -- filet : lignes réclamées avant le déploiement
                    where q.action_id = a.id and q.organization_id = a.organization_id
                      and (q.status in ('processing','sent') or (q.status = 'failed' and q.error_code = 'resultat_indetermine')))
returning a.id`;

/** « Enregistrer et envoyer » : retouche et accord atomiques (exige `pending_approval`, pose `approved`). */
export const SQL_RETOUCHER_ET_APPROUVER = `update actions a /* jr:retoucher_et_approuver */
   set body_override = $3, body_override_by = $4, body_override_at = now(), body_override_version = body_override_version + 1,
       status = 'approved', approved_at = now(), approved_by = $4
 where a.id = $1 and a.organization_id = $2
   and a.channel in ('email', 'linkedin_message')
   and a.status = 'pending_approval'
   and a.body_frozen_at is null
   and a.body_override_version = $5                      -- version vue par le tiroir (deux opérateurs)
   and not exists (select 1 from linkedin_action_queue q  -- filet : lignes réclamées avant le déploiement
                    where q.action_id = a.id and q.organization_id = a.organization_id
                      and (q.status in ('processing','sent') or (q.status = 'failed' and q.error_code = 'resultat_indetermine')))
returning a.id`;

export const schemaRetouche = z.object({
  actionId: z.string().uuid(),
  texte: z.string().nullable(),
  version: z.number().int().min(0),
  approuver: z.boolean().default(false),
});

interface LigneEtat {
  status: EtatEnvoi;
  channel: string;
  body_frozen_at: Date | null;
  body_override_version: number;
  file_prise: boolean;
}

/** Lecture seule, informative : jamais une seconde écriture. */
async function lireEtat(ctx: Contexte, actionId: string): Promise<LigneEtat | undefined> {
  const res = await ctx.ex.query<LigneEtat>(
    `select a.status, a.channel, a.body_frozen_at, a.body_override_version,
            exists (select 1 from linkedin_action_queue q
                     where q.action_id = a.id and q.organization_id = a.organization_id
                       and (q.status in ('processing','sent') or (q.status = 'failed' and q.error_code = 'resultat_indetermine'))) as file_prise
       from actions a /* jr:retoucher_relire */
      where a.id = $1 and a.organization_id = $2`,
    [actionId, ctx.organisationId],
  );
  return res.rows[0];
}

/**
 * Pose (ou, avec `texte = null`, retire) la retouche d'un envoi. Retourne la nouvelle version.
 * Lève `ErreurConflit('trop_tard')` si le texte est déjà figé, `ErreurConflit('version_perimee')` si un autre
 * opérateur est passé avant, `ErreurIntrouvable` si l'envoi n'existe pas (ou n'attend pas d'approbation).
 */
export async function retoucherEnvoi(ctx: Contexte, entree: unknown): Promise<{ version: number }> {
  exiger(ctx, 'operator');
  const { actionId, texte, version, approuver } = valider(schemaRetouche, entree);

  // Lecture préalable : la longueur maximale dépend du canal, connu seulement en base.
  if (texte !== null) {
    const avant = await lireEtat(ctx, actionId);
    if (!avant) throw new ErreurIntrouvable('Envoi');
    const verdict = validerTexteRetouche(avant.channel, texte);
    if (!verdict.ok) throw new ErreurEntree({ texte: verdict.motif });
  }

  const res = await ctx.ex.query<{ id: string }>(approuver ? SQL_RETOUCHER_ET_APPROUVER : SQL_RETOUCHER_ENVOI, [
    actionId,
    ctx.organisationId,
    texte,
    ctx.utilisateurId,
    version,
  ]);

  if (res.rows.length === 0) {
    const etat = await lireEtat(ctx, actionId);
    if (!etat) throw new ErreurIntrouvable('Envoi');
    if (!estCanalRetouchable(etat.channel)) throw new ErreurEntree({ texte: 'canal' });
    // `trop_tard` est réservé au texte figé (gel posé ou file prise) ; un autre statut (blocked, skipped,
    // cancelled, dispatched...) n'est simplement plus modifiable.
    if (!STATUTS_RETOUCHABLES.includes(etat.status)) throw new ErreurConflit(CODE_PLUS_MODIFIABLE);
    if (etat.body_frozen_at !== null || etat.file_prise) throw new ErreurConflit(CODE_TROP_TARD);
    if (approuver && etat.status !== 'pending_approval') throw new ErreurIntrouvable('Envoi en attente d’approbation');
    if (etat.body_override_version !== version) throw new ErreurConflit(CODE_VERSION_PERIMEE);
    throw new ErreurConflit(CODE_TROP_TARD);
  }

  await ecrireEvenementsRetouche(ctx, actionId, texte === null ? 'reverted' : approuver ? 'edited_and_approved' : 'edited', approuver === true);
  return { version: version + 1 };
}

async function ecrireEvenementsRetouche(ctx: Contexte, actionId: string, nature: string, approuve: boolean): Promise<void> {
  try {
    const c = await ctx.ex.query<{ contact_id: string | null }>(
      `select e.contact_id from actions a /* jr:retoucher_contact */
         join enrollments e on e.id = a.enrollment_id
        where a.id = $1 and a.organization_id = $2`,
      [actionId, ctx.organisationId],
    );
    await ecrireEvenement(ctx.ex, {
      organisationId: ctx.organisationId,
      entityType: 'contact',
      entityId: c.rows[0]?.contact_id ?? null,
      action: 'action_body_overridden',
      diff: { libelle: 'Message retouché par l’opérateur.', actionId, nature },
      actorId: ctx.utilisateurId,
    });
    // « Enregistrer et envoyer » : même événement que `approuverEnvoi`, pour que le journal garde l'accord.
    if (approuve) {
      await ecrireEvenement(ctx.ex, {
        organisationId: ctx.organisationId,
        entityType: 'contact',
        entityId: c.rows[0]?.contact_id ?? null,
        action: 'action_approved',
        diff: { libelle: 'Envoi validé par l’opérateur.' },
        actorId: ctx.utilisateurId,
      });
    }
  } catch (err) {
    console.warn('[journal] action_body_overridden', err);
  }
}
