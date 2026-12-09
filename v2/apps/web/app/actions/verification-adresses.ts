'use server';

/**
 * Façades fines sur `lireVerificationAdresses` / `ecrireVerificationAdresses`
 * (`packages/core/src/fonctions/verification-adresses.ts`) pour l'interrupteur
 * de Réglages › Fournisseurs — même motif que `actions/plafonds.ts`.
 */
import { revalidatePath } from 'next/cache';
import { ecrireVerificationAdresses, ErreurEntree, ForbiddenError, lireVerificationAdresses } from '@jay-reach/core';
import { contexteCourant } from '../../lib/contexte';

export type ResultatVerificationAdresses = { ok: true } | { ok: false; error: string };
export type ResultatLectureVerificationAdresses =
  | { ok: true; active: boolean; cleReoon: boolean; plafondJour: number }
  | { ok: false; error: string };

function messageDErreur(err: unknown): string {
  if (err instanceof ForbiddenError) return 'Droit opérateur requis.';
  if (err instanceof ErreurEntree) {
    const details = err.details as { formErrors?: string[]; fieldErrors?: Record<string, string[] | undefined> };
    const issues = [...(details.formErrors ?? []), ...Object.values(details.fieldErrors ?? {}).flat()].filter(
      (m): m is string => typeof m === 'string',
    );
    return issues[0] ?? 'Entrée invalide.';
  }
  return err instanceof Error ? err.message : 'Erreur inconnue.';
}

export async function actionLireVerificationAdresses(): Promise<ResultatLectureVerificationAdresses> {
  try {
    const ctx = await contexteCourant();
    return { ok: true, ...(await lireVerificationAdresses(ctx)) };
  } catch (err) {
    return { ok: false, error: messageDErreur(err) };
  }
}

export async function actionEcrireVerificationAdresses(active: boolean): Promise<ResultatVerificationAdresses> {
  try {
    const ctx = await contexteCourant();
    await ecrireVerificationAdresses(ctx, { active });
    revalidatePath('/settings/providers');
    // Les tiroirs d'import et d'ajout lisent le réglage pour pré-cocher leur case.
    revalidatePath('/contacts');
    revalidatePath('/campaigns/[id]/contacts', 'page');
    revalidatePath('/campaigns/[id]/sources', 'page');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: messageDErreur(err) };
  }
}
