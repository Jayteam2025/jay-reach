import type { Angle, EntreesAccroche, Famille } from './types.js';

const rempli = (v: string | undefined): v is string => v !== undefined && v.trim() !== '';

export function familleDe(e: EntreesAccroche): Famille {
  return e.post ? 'engageur' : 'autre';
}

/** Angles offerts au modèle ; `autre` est réservé à son choix libre. */
export function anglesPermis(e: EntreesAccroche): Angle[] {
  const angles: Angle[] = [];
  if (e.post?.relu && rempli(e.post.sujet)) angles.push('post_reagi');
  if (rempli(e.titre)) angles.push('titre');
  if (e.signal?.kind === 'appointment') angles.push('nomination');
  if (e.signal?.kind === 'job_posting') angles.push('offre_emploi');
  if (rempli(e.entreprise)) angles.push('entreprise');
  return angles;
}

/** Valeurs citables, clés plates. Un post non relu n'est pas citable. */
export function champsDisponibles(e: EntreesAccroche): Record<string, string> {
  const brut: [string, string | undefined][] = [
    ['prenom', e.prenom],
    ['titre', e.titre],
    ['entreprise', e.entreprise],
    ['tailleEntreprise', e.tailleEntreprise],
    ['categorieEntreprise', e.categorieEntreprise],
    ['signal.titre', e.signal?.titre],
    ['signal.date', e.signal?.date],
    ['post.sujet', e.post?.relu ? e.post.sujet : undefined],
    ['post.auteur', e.post?.relu ? e.post.auteur : undefined],
  ];
  const champs: Record<string, string> = {};
  for (const [cle, valeur] of brut) if (rempli(valeur)) champs[cle] = valeur;
  return champs;
}
