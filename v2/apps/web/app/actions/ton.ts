'use server';

/**
 * Façade fine sur les fonctions de `packages/core/src/fonctions/ton.ts` pour l'écran Réglages › Ton
 * des messages. Le rôle est vérifié par ces fonctions, pas ici. L'action rend un CODE d'erreur et non
 * une phrase : c'est le composant qui le traduit dans la langue de l'utilisateur.
 */
import { revalidatePath } from 'next/cache';
import {
  ajouterExemple,
  basculerExemple,
  ecrireReglage,
  ErreurEntree,
  ErreurIntrouvable,
  ForbiddenError,
  modifierExemple,
} from '@jay-reach/core';
import { contexteCourant } from '../../lib/contexte';

export type CodeErreurTon = 'forbidden' | 'invalid' | 'notFound' | 'unknown';
export type ResultatTon = { ok: true } | { ok: false; error: CodeErreurTon };

function codeDErreur(err: unknown): CodeErreurTon {
  if (err instanceof ForbiddenError) return 'forbidden';
  if (err instanceof ErreurEntree) return 'invalid';
  if (err instanceof ErreurIntrouvable) return 'notFound';
  return 'unknown';
}

async function ecrire(operation: () => Promise<unknown>): Promise<ResultatTon> {
  try {
    await operation();
    revalidatePath('/settings/tone');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: codeDErreur(err) };
  }
}

export async function actionAjouterExemple(body: string): Promise<ResultatTon> {
  return ecrire(async () => ajouterExemple(await contexteCourant(), { body }));
}

export async function actionModifierExemple(id: string, body: string): Promise<ResultatTon> {
  return ecrire(async () => modifierExemple(await contexteCourant(), id, { body }));
}

export async function actionBasculerExemple(id: string, actif: boolean): Promise<ResultatTon> {
  return ecrire(async () => basculerExemple(await contexteCourant(), id, actif));
}

/** Les règles de style : un réglage texte de l'organisation (chaîne vide = aucune règle). */
export async function actionEcrireRegles(regles: string): Promise<ResultatTon> {
  return ecrire(async () => ecrireReglage(await contexteCourant(), { cle: 'ton_regles', valeur: regles }));
}
