import { z } from 'zod';
import type { Executeur } from '../executeur.js';
import { ErreurEntree, exiger, valider, type Contexte } from './contexte.js';

/** Clé `organization_settings` du réglage « faire vérifier par Reoon les adresses saisies ou importées ». */
export const CLE_VERIFICATION_ADRESSES = 'verification_adresses_saisies';

/** Même défaut que le worker (`PLAFOND_REOON_PAR_DEFAUT`) : offre gratuite Reoon. */
const PLAFOND_REOON_PAR_DEFAUT = 20;

const MESSAGE_SANS_CLE = 'Ajoutez une clé Reoon pour faire vérifier les adresses, ou décochez la vérification.';

export interface EtatVerificationAdresses {
  active: boolean;
  cleReoon: boolean;
  plafondJour: number;
}

const schemaEcrire = z.object({ active: z.boolean() });

interface LigneReoon {
  daily_cap: unknown;
}

/** Ligne de la clé Reoon de l'organisation (`null` si absente ou `unconfigured` : la migration de config pose une ligne sans clé) ; `daily_cap` vient de `credentials.config`. */
async function lireCleReoon(ex: Executeur, organisationId: string): Promise<LigneReoon | null> {
  const res = await ex.query<LigneReoon>(
    `/* jr:verif_adresses_cle */
     select config->>'daily_cap' as daily_cap
       from credentials
      where organization_id = $1 and provider_id = 'reoon' and status = 'configured'
      limit 1`,
    [organisationId],
  );
  return res.rows[0] ?? null;
}

async function lireReglageActif(ex: Executeur, organisationId: string): Promise<boolean> {
  const res = await ex.query<{ value: unknown }>(
    `/* jr:verif_adresses_reglage */
     select value from organization_settings where organization_id = $1 and key = $2`,
    [organisationId, CLE_VERIFICATION_ADRESSES],
  );
  // Une valeur stockée qui n'est pas exactement « vrai » (booléen ou chaîne 'true') vaut false.
  const v = res.rows[0]?.value;
  return v === true || v === 'true';
}

/** Même règle que le worker : un `daily_cap` numérique > 0 relève le plafond, sinon 20. */
function plafondDe(ligne: LigneReoon | null): number {
  const configure = Number(ligne?.daily_cap);
  return Number.isFinite(configure) && configure > 0 ? configure : PLAFOND_REOON_PAR_DEFAUT;
}

export async function lireVerificationAdresses(ctx: Contexte): Promise<EtatVerificationAdresses> {
  exiger(ctx, 'viewer');
  const [active, cle] = await Promise.all([
    lireReglageActif(ctx.ex, ctx.organisationId),
    lireCleReoon(ctx.ex, ctx.organisationId),
  ]);
  return { active, cleReoon: cle !== null, plafondJour: plafondDe(cle) };
}

function erreurSansCle(): ErreurEntree {
  return new ErreurEntree({ formErrors: [MESSAGE_SANS_CLE], fieldErrors: {} });
}

export async function ecrireVerificationAdresses(ctx: Contexte, entree: unknown): Promise<void> {
  exiger(ctx, 'operator');
  const { active } = valider(schemaEcrire, entree);
  if (active && (await lireCleReoon(ctx.ex, ctx.organisationId)) === null) throw erreurSansCle();
  await ctx.ex.query(
    `/* jr:verif_adresses_ecrire */
     insert into organization_settings (organization_id, key, value, updated_at, updated_by)
     values ($1, $2, $3::jsonb, now(), $4)
     on conflict (organization_id, key) do update
       set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
    [ctx.organisationId, CLE_VERIFICATION_ADRESSES, JSON.stringify(active), ctx.utilisateurId],
  );
}

/**
 * Décide si un import ou un ajout fait vérifier ses adresses : la demande explicite d'abord, sinon le
 * réglage de l'organisation, sinon non. Vérification voulue sans clé Reoon : refus net (une adresse
 * `unknown` ne serait jamais relevée).
 */
export async function resoudreVerificationAdresses(
  ex: Executeur,
  organisationId: string,
  demande: boolean | undefined,
): Promise<boolean> {
  const voulue = demande ?? (await lireReglageActif(ex, organisationId));
  if (!voulue) return false;
  if ((await lireCleReoon(ex, organisationId)) === null) throw erreurSansCle();
  return true;
}

/** Jours nécessaires pour vérifier `adresses` au rythme du plafond ; `null` si tout passe dans la journée. */
export function delaiVerificationJours(adresses: number, plafondJour: number): number | null {
  if (adresses <= plafondJour) return null;
  return Math.ceil(adresses / plafondJour);
}
