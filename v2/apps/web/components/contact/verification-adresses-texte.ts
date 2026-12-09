/**
 * Phrase « N adresses en cours de vérification [, environ J jours au plafond actuel] » d'un résultat
 * d'import ou d'ajout. `null` quand rien n'est en vérification (champs absents ou à zéro).
 */
export function texteVerificationEnCours(
  t: (cle: 'enCours' | 'enCoursAvecDelai', valeurs: { n: number; j?: number }) => string,
  adressesEnVerification: number | undefined,
  delaiVerificationJours: number | null | undefined,
): string | null {
  const n = adressesEnVerification ?? 0;
  if (n <= 0) return null;
  if (delaiVerificationJours == null) return t('enCours', { n });
  return t('enCoursAvecDelai', { n, j: delaiVerificationJours });
}
