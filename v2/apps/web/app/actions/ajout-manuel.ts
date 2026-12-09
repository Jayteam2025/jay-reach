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

/**
 * Un échec ne porte jamais de texte : `error` est un code stable et `messageKey` la clé `ajoutManuel.*` que l'écran
 * traduit (les trois langues). Les messages de validation du cœur (zod) ne partent pas non plus au client.
 */
type CleErreur =
  | 'ajoutManuel.droitRequis'
  | 'ajoutManuel.entreeInvalide'
  | 'ajoutManuel.campagneIntrouvable'
  | 'ajoutManuel.erreurInattendue';
type Echec = { ok: false; error: 'forbidden' | 'invalid' | 'not_found' | 'unexpected'; messageKey: CleErreur };

export type ResultatApercuAjout = ({ ok: true } & Apercu) | Echec;

export type ResultatAjoutPersonnes =
  | ({ ok: true } & Omit<Ajout, 'erreurs'> & { erreurs: { cle: string; messageKey: 'ajoutManuel.erreurLead' }[] })
  | Echec;

export type ResultatRetraitDemande =
  | { ok: true }
  | Echec
  | { ok: false; error: 'pending' | 'not_found'; messageKey: 'ajoutManuel.retraitEnAttente' | 'ajoutManuel.demandeIntrouvable' };

function echec(err: unknown): Echec {
  if (err instanceof ForbiddenError) return { ok: false, error: 'forbidden', messageKey: 'ajoutManuel.droitRequis' };
  if (err instanceof ErreurEntree) return { ok: false, error: 'invalid', messageKey: 'ajoutManuel.entreeInvalide' };
  if (err instanceof ErreurIntrouvable) return { ok: false, error: 'not_found', messageKey: 'ajoutManuel.campagneIntrouvable' };
  // Erreur imprévue : jamais le message brut au client (il peut porter le DETAIL de la base) ; code et contrainte seulement.
  const pg = err as { code?: unknown; constraint?: unknown };
  console.error('[ajout-manuel] erreur imprévue', { code: pg?.code, contrainte: pg?.constraint });
  return { ok: false, error: 'unexpected', messageKey: 'ajoutManuel.erreurInattendue' };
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
  /** Clés `deja_ailleurs` que l'opérateur a acceptées (le cœur refait le classement). */
  forcer: string[],
  /** Case « Faire vérifier ces adresses » du tiroir ; `undefined` laisse le réglage de l'organisation décider. */
  verifierAdresses?: boolean,
): Promise<ResultatAjoutPersonnes> {
  try {
    const ctx = await contexteCourant();
    const r = await ajouterManuellement(ctx, { campagneId, leads, forcer, verifierAdresses });
    revalidatePath(`/campaigns/${campagneId}/contacts`);
    return {
      ok: true,
      ...r,
      erreurs: r.erreurs.map((e, i) => {
        // Jamais la clé (une adresse de profil ou un email) dans le journal : le rang de la ligne suffit.
        console.error('[ajout-manuel] échec d\'un lead', { ligne: i, code: e.code, contrainte: e.contrainte });
        return { cle: e.cle, messageKey: 'ajoutManuel.erreurLead' as const };
      }),
    };
  } catch (err) {
    return echec(err);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function actionRetirerDemandeAjout(campagneId: string, demandeId: string): Promise<ResultatRetraitDemande> {
  try {
    // Contrôle de forme avant tout accès à la base ; le cœur revalide (zod) de son côté.
    if (!UUID.test(campagneId) || !UUID.test(demandeId)) return { ok: false, error: 'invalid', messageKey: 'ajoutManuel.entreeInvalide' };
    const ctx = await contexteCourant();
    const r = await retirerDemandeAjout(ctx, campagneId, demandeId);
    if (!r.retiree) {
      return r.motif === 'en_attente'
        ? { ok: false, error: 'pending', messageKey: 'ajoutManuel.retraitEnAttente' }
        : { ok: false, error: 'not_found', messageKey: 'ajoutManuel.demandeIntrouvable' };
    }
    revalidatePath(`/campaigns/${campagneId}/contacts`);
    return { ok: true };
  } catch (err) {
    return echec(err);
  }
}
