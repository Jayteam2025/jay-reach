/**
 * Un interblocage Postgres (40P01) : la suppression d'une étape, une reprise ou une relance a croisé un envoi
 * en cours. Postgres a annulé notre transaction, rien n'a été écrit : l'écran propose de réessayer
 * (`_internal/2026-12-08-conception-suppression-etape.md` §7.B).
 */
export function estInterblocage(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '40P01';
}

/** Texte des façades qui renvoient un message déjà rédigé (reprise d'inscription, relance d'un envoi). */
export const MESSAGE_INTERBLOCAGE = "Un envoi était en cours au même moment. Réessayez dans un instant : rien n'a été modifié.";
