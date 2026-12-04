/**
 * Mise en forme de l'écran Ton des messages. Types seuls depuis `@jay-reach/core` : un composant
 * client n'importe jamais le baril (zod n'est pas une dépendance de l'app).
 */
import type { Angle, CompteAngle, Famille } from '@jay-reach/core';

export interface LigneMesure {
  angle: Angle;
  envois: number;
  reponses: number;
  /** Pourcentage entier, `null` tant que l'angle n'a pas atteint le seuil de mesure. */
  taux: number | null;
}

export interface FamilleMesure {
  famille: Famille;
  envois: number;
  lignes: LigneMesure[];
}

const ORDRE_FAMILLES: readonly Famille[] = ['engageur', 'autre'];

/**
 * Regroupe les comptes par famille (engageurs d'abord) et par angle (les plus envoyés d'abord).
 * Un angle n'a de taux qu'à partir de `seuil` envois, comme dans le choix de l'angle côté moteur :
 * en dessous, on montre les comptes et jamais un pourcentage.
 */
export function grouperMesures(comptes: readonly CompteAngle[], seuil: number): FamilleMesure[] {
  return ORDRE_FAMILLES.flatMap((famille) => {
    const lignes = comptes
      .filter((c) => c.famille === famille)
      .map((c): LigneMesure => ({
        angle: c.angle,
        envois: c.envois,
        reponses: c.reponses,
        taux: c.envois >= seuil ? Math.round((c.reponses * 100) / c.envois) : null,
      }))
      .sort((a, b) => b.envois - a.envois || a.angle.localeCompare(b.angle));
    if (lignes.length === 0) return [];
    return [{ famille, envois: lignes.reduce((s, l) => s + l.envois, 0), lignes }];
  });
}

/** Remplit un gabarit `{nom}` ; un nom absent reste tel quel. */
export function remplir(gabarit: string, valeurs: Record<string, string | number>): string {
  return gabarit.replace(/\{(\w+)\}/g, (brut, nom: string) => {
    const v = valeurs[nom];
    return v === undefined ? brut : String(v);
  });
}
