import type { Angle, Famille } from './types.js';

export interface CompteAngle {
  famille: Famille;
  angle: Angle;
  envois: number;
  reponses: number;
}

export const SEUIL_MESURE = 30;
export const PART_EXPLORATION = 0.2;

const PAR_CASE = 2;
const TOTAL_APPRIS_MAX = 5;

/** Cases angle × famille assez envoyées pour être mesurées, meilleur taux d'abord. */
export function tauxMesures(
  comptes: CompteAngle[],
  famille: Famille,
): { angle: Angle; taux: number; envois: number }[] {
  return comptes
    .filter((c) => c.famille === famille && c.envois >= SEUIL_MESURE)
    .map((c) => ({ angle: c.angle, taux: c.reponses / c.envois, envois: c.envois }))
    .sort((a, b) => b.taux - a.taux);
}

/** Dans `PART_EXPLORATION` des cas, impose l'angle permis le moins envoyé de la famille. */
export function choisirAngleImpose(
  alea: () => number,
  permis: Angle[],
  comptes: CompteAngle[],
  famille: Famille,
): Angle | null {
  if (alea() >= PART_EXPLORATION || permis.length === 0) return null;
  const envoisDe = (angle: Angle) =>
    comptes.filter((c) => c.famille === famille && c.angle === angle).reduce((s, c) => s + c.envois, 0);
  const minimum = Math.min(...permis.map(envoisDe));
  const moinsEnvoyes = permis.filter((a) => envoisDe(a) === minimum);
  return moinsEnvoyes[Math.floor(alea() * moinsEnvoyes.length)] ?? null;
}

/** `appris` arrive trié du plus récent au plus ancien. */
export function selectionnerExemplesAppris(
  appris: { body: string; angle: Angle; famille: Famille }[],
): string[] {
  const parCase = new Map<string, number>();
  const retenus: string[] = [];
  for (const a of appris) {
    if (retenus.length >= TOTAL_APPRIS_MAX) break;
    const cle = `${a.famille}:${a.angle}`;
    const n = parCase.get(cle) ?? 0;
    if (n >= PAR_CASE) continue;
    parCase.set(cle, n + 1);
    retenus.push(a.body);
  }
  return retenus;
}
