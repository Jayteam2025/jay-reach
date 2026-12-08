'use server';

/**
 * Façade fine sur `reporterEnvoi`/`ecarterDuneCampagne`
 * (`packages/core/src/fonctions/file-du-jour.ts`, tâche 10) pour les boutons
 * Reporter/Écarter des onglets Contacts et File du jour d'une campagne, et
 * pour le tiroir « Relire avant envoi » (bouton Écarter) — même motif que
 * `campagne-cycle.ts` : un fichier séparé, pas un ajout à `campaigns.ts`.
 */
import { revalidatePath } from 'next/cache';
import { getTranslations } from 'next-intl/server';
import {
  reporterEnvoi,
  ecarterDuneCampagne,
  relancerEnvoi,
  retoucherEnvoi,
  ErreurConflit,
  ErreurEntree,
  ErreurIntrouvable,
  ForbiddenError,
} from '@jay-reach/core';
import { contexteCourant } from '../../lib/contexte';
import { estInterblocage, MESSAGE_INTERBLOCAGE } from '../../lib/interblocage';
import { revaliderCoquille, revaliderLayoutCampagne } from '../../lib/revalidation-layouts';

export type ResultatFileDuJour = { ok: true } | { ok: false; error: string };

function messageDErreur(err: unknown): string {
  if (estInterblocage(err)) return MESSAGE_INTERBLOCAGE;
  if (err instanceof ForbiddenError) return 'Droit opérateur requis.';
  if (err instanceof ErreurIntrouvable) return err.message;
  return err instanceof Error ? err.message : 'Erreur inconnue.';
}

export async function actionReporterEnvoi(actionId: string, campagneId: string): Promise<ResultatFileDuJour> {
  try {
    const ctx = await contexteCourant();
    await reporterEnvoi(ctx, { actionId });
    revalidatePath(`/campaigns/${campagneId}/queue`);
    revalidatePath(`/campaigns/${campagneId}`);
    revaliderLayoutCampagne(campagneId);
    revaliderCoquille();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: messageDErreur(err) };
  }
}

export async function actionEcarterDuneCampagne(contactId: string, campagneId: string): Promise<ResultatFileDuJour> {
  try {
    const ctx = await contexteCourant();
    await ecarterDuneCampagne(ctx, { contactId, campagneId });
    revalidatePath(`/campaigns/${campagneId}/queue`);
    revalidatePath(`/campaigns/${campagneId}/contacts`);
    revalidatePath(`/campaigns/${campagneId}`);
    revaliderLayoutCampagne(campagneId);
    revaliderCoquille();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: messageDErreur(err) };
  }
}

/**
 * Façade fine sur `relancerEnvoi` (R34, tour de correction 1) pour le bouton
 * « Réessayer » d'une ligne en échec de la file du jour (E3).
 */
export async function actionRelancerEnvoi(actionId: string, campagneId: string): Promise<ResultatFileDuJour> {
  try {
    const ctx = await contexteCourant();
    await relancerEnvoi(ctx, { actionId });
    revalidatePath(`/campaigns/${campagneId}/queue`);
    revalidatePath(`/campaigns/${campagneId}`);
    revaliderLayoutCampagne(campagneId);
    revaliderCoquille();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: messageDErreur(err) };
  }
}

export type ResultatRetouche = { ok: true; version: number } | { ok: false; error: string };

/** Le motif de refus du texte (`ErreurEntree({ texte: motif })`), en clair dans la langue de l'opérateur. */
async function messageDeRefusDeTexte(err: ErreurEntree): Promise<string> {
  const details = err.details;
  const motif = typeof details === 'object' && details !== null && 'texte' in details ? details.texte : null;
  const t = await getTranslations('campagne.file.drawer.invalidText');
  if (motif === 'variable') return t('variable');
  if (motif === 'vide') return t('empty');
  if (motif === 'trop_long') return t('tooLong');
  if (motif === 'canal') return t('channel');
  // Échec de validation Zod ou motif inconnu : jamais un `err.message` brut à l'écran.
  return t('invalid');
}

/**
 * Façade fine sur `retoucherEnvoi` : pose (ou, avec `texte = null`, retire) la retouche d'un envoi, et avec
 * `approuver` donne l'accord dans la même écriture (« Enregistrer et envoyer »).
 */
export async function actionRetoucherEnvoi(
  actionId: string,
  campagneId: string,
  texte: string | null,
  version: number,
  approuver: boolean,
): Promise<ResultatRetouche> {
  try {
    const ctx = await contexteCourant();
    const res = await retoucherEnvoi(ctx, { actionId, texte, version, approuver });
    revalidatePath(`/campaigns/${campagneId}/queue`);
    revalidatePath(`/campaigns/${campagneId}`);
    revaliderLayoutCampagne(campagneId);
    revaliderCoquille();
    return { ok: true, version: res.version };
  } catch (err) {
    if (err instanceof ErreurConflit) {
      const t = await getTranslations('campagne.file.drawer');
      if (err.message === 'trop_tard') return { ok: false, error: t('tooLate') };
      if (err.message === 'version_perimee') return { ok: false, error: t('staleVersion') };
      if (err.message === 'plus_modifiable') return { ok: false, error: t('notEditable') };
    }
    if (err instanceof ErreurEntree) {
      return { ok: false, error: await messageDeRefusDeTexte(err) };
    }
    return { ok: false, error: messageDErreur(err) };
  }
}
