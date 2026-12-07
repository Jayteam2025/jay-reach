'use server';

import { z } from 'zod';
import {
  exiger,
  lireCampagnePourEtape,
  utiliseAccroche,
  ForbiddenError,
  ErreurIntrouvable,
} from '@jay-reach/core';
import { dependancesExempleReelles, ecrireExempleAccroche, type ResultatExemple } from '@jay-reach/worker/handlers/accroche-exemple';
import { contexteCourant } from '../../lib/contexte';
import { getPool } from '../../lib/db';

export type { ResultatExemple };

export type ExempleAccrocheResult =
  | { ok: true; resultat: ResultatExemple }
  | { ok: false; code: 'droits' | 'entree' | 'introuvable' | 'erreur' };

const schemaExemple = z.object({
  canal: z.enum(['email', 'linkedin_invite', 'linkedin_message']),
  corps: z.string().min(1).max(5000).refine(utiliseAccroche),
  sujet: z.string().max(300).nullable(),
  exclure: z.array(z.string().uuid()).max(50),
});

/**
 * Aperçu d'une accroche IA pour le tiroir d'étape : écrit un exemple sur une
 * vraie personne de la campagne, sans rien persister. Même garde que
 * `actionEnregistrerEtape` : droit administrateur (`exiger`) et campagne lue
 * dans l'organisation du contexte (`lireCampagnePourEtape`). L'organisation
 * transmise au worker vient toujours du contexte. Seuls des codes reviennent
 * à l'écran : jamais le texte d'une exception.
 */
export async function actionVoirExempleAccroche(campagneId: string, input: unknown): Promise<ExempleAccrocheResult> {
  try {
    const ctx = await contexteCourant();
    exiger(ctx, 'admin');
    const entree = schemaExemple.safeParse(input);
    if (!entree.success || !z.string().uuid().safeParse(campagneId).success) return { ok: false, code: 'entree' };
    const campagne = await lireCampagnePourEtape(ctx, campagneId);
    const resultat = await ecrireExempleAccroche(dependancesExempleReelles(getPool(), process.env.ENCRYPTION_KEY), {
      organisationId: ctx.organisationId,
      campagneId,
      canal: entree.data.canal,
      corps: entree.data.corps,
      sujet: entree.data.sujet,
      locale: campagne.locale,
      exclure: entree.data.exclure,
    });
    return { ok: true, resultat };
  } catch (err) {
    if (err instanceof ForbiddenError) return { ok: false, code: 'droits' };
    if (err instanceof ErreurIntrouvable) return { ok: false, code: 'introuvable' };
    console.error(`[accroche-exemple] action_failed ${err instanceof Error ? err.name : typeof err}`);
    return { ok: false, code: 'erreur' };
  }
}
