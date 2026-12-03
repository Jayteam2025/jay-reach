'use server';

import { revalidatePath } from 'next/cache';

import {
  ajouterManuellement,
  apercuAjoutManuel,
  ErreurEntree,
  ErreurIntrouvable,
  ForbiddenError,
  retirerDemandeAjout,
} from '@jay-reach/core';
import { contexteCourant } from '../../lib/contexte';

// ---------------------------------------------------------------------------
// Ajout manuel de leads (tiroir « Ajouter des personnes » de l'onglet Contacts d'une campagne).
// Façades fines sur le cœur (`packages/core/src/fonctions/ajout-manuel.ts`), mêmes erreurs que
// `actionImporterCsvDansCampagne`. Les messages bruts de la base ne partent jamais au client : chaque
// échec de lead est rendu avec une clé de libellé `ajoutManuel.*` et la cause reste dans le journal serveur.
// ---------------------------------------------------------------------------

type Apercu = Awaited<ReturnType<typeof apercuAjoutManuel>>;
type Ajout = Awaited<ReturnType<typeof ajouterManuellement>>;

export type ResultatApercuAjout = ({ ok: true } & Apercu) | { ok: false; error: string; issues?: string[] };

export type ResultatAjoutPersonnes =
  | ({ ok: true } & Omit<Ajout, 'erreurs'> & { erreurs: { cle: string; messageKey: 'ajoutManuel.erreurLead' }[] })
  | { ok: false; error: string; issues?: string[] };

export type ResultatRetraitDemande =
  | { ok: true }
  | { ok: false; error: string; messageKey?: 'ajoutManuel.retraitEnAttente' | 'ajoutManuel.demandeIntrouvable' };

type Echec = { ok: false; error: string; issues?: string[] };

function echec(err: unknown): Echec {
  if (err instanceof ForbiddenError) return { ok: false, error: 'Droit opérateur requis.' };
  if (err instanceof ErreurEntree) {
    const details = err.details as {
      formErrors?: string[];
      fieldErrors?: Record<string, string[] | undefined>;
    };
    const issues = [
      ...(details.formErrors ?? []),
      ...Object.values(details.fieldErrors ?? {}).flat(),
    ].filter((m): m is string => typeof m === 'string');
    return { ok: false, error: 'Entrée invalide.', issues: issues.length > 0 ? issues : undefined };
  }
  if (err instanceof ErreurIntrouvable) return { ok: false, error: err.message };
  return { ok: false, error: err instanceof Error ? err.message : 'Erreur inconnue.' };
}

export async function actionApercuAjout(campagneId: string, leads: unknown): Promise<ResultatApercuAjout> {
  try {
    const ctx = await contexteCourant();
    const r = await apercuAjoutManuel(ctx, { campagneId, leads });
    return { ok: true, ...r };
  } catch (err) {
    return echec(err);
  }
}

export async function actionAjouterPersonnes(
  campagneId: string,
  leads: unknown,
  forcer: boolean,
): Promise<ResultatAjoutPersonnes> {
  try {
    const ctx = await contexteCourant();
    const r = await ajouterManuellement(ctx, { campagneId, leads, forcer });
    revalidatePath(`/campaigns/${campagneId}/contacts`);
    return {
      ok: true,
      ...r,
      erreurs: r.erreurs.map((e) => {
        console.error('[ajout-manuel] échec d\'un lead', e.cle, e.message);
        return { cle: e.cle, messageKey: 'ajoutManuel.erreurLead' as const };
      }),
    };
  } catch (err) {
    return echec(err);
  }
}

export async function actionRetirerDemandeAjout(campagneId: string, demandeId: string): Promise<ResultatRetraitDemande> {
  try {
    const ctx = await contexteCourant();
    const r = await retirerDemandeAjout(ctx, demandeId);
    if (!r.retiree) {
      return r.motif === 'en_attente'
        ? { ok: false, error: 'En attente.', messageKey: 'ajoutManuel.retraitEnAttente' }
        : { ok: false, error: 'Introuvable.', messageKey: 'ajoutManuel.demandeIntrouvable' };
    }
    revalidatePath(`/campaigns/${campagneId}/contacts`);
    return { ok: true };
  } catch (err) {
    return echec(err);
  }
}
