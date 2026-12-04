import { champsDisponibles } from './entrees.js';
import type { EntreesAccroche, SortieAccroche } from './types.js';

/** Heuristique, à ajuster sur les premiers envois. */
export const LISTE_NOIRE_DEFAUT: readonly string[] = [
  'je me permets',
  'sujet que je connais bien',
  "n'hésitez pas",
  "j'espère que vous allez bien",
  'je serais ravi',
  '—',
];

export type MotifGarde = 'longueur' | 'fait_absent' | 'nom_propre' | 'liste_noire';

function normaliser(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[’‘]/g, "'")
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const MOT = /[\p{L}\p{N}]+/gu;

function mots(s: string): string[] {
  return (s.match(MOT) ?? []).map(normaliser);
}

const NOMBRE = /\d+(?:[.,]\d+)*/g;

function nombres(s: string): string[] {
  return (s.match(NOMBRE) ?? []).map((n) => n.replace(',', '.'));
}

function contientSuite(source: string[], valeur: string[]): boolean {
  if (valeur.length === 0) return false;
  for (let i = 0; i + valeur.length <= source.length; i++) {
    if (valeur.every((m, j) => source[i + j] === m)) return true;
  }
  return false;
}

/** Début de phrase : début du texte, saut de ligne, « ouvrant, ou . ! ? + blanc après un mot de plus de 3 lettres (« M. » n'en est pas une). */
function ouvreUnePhrase(avant: string, ecart: string): boolean {
  if (avant === '' || ecart.includes('\n') || avant.endsWith('«')) return true;
  if (ecart === '' || !/[.!?]$/.test(avant)) return false;
  const mot = /(\p{L}+)[.!?]+$/u.exec(avant)?.[1];
  return mot !== undefined && mot.length > 3;
}

function nomsPropresDe(phrase: string): string[] {
  const trouves: string[] = [];
  for (const m of phrase.matchAll(MOT)) {
    const mot = m[0];
    const avant = phrase.slice(0, m.index).trimEnd();
    const debutDePhrase = ouvreUnePhrase(avant, phrase.slice(avant.length, m.index));
    const sigle = mot.length >= 2 && /^\p{Lu}+$/u.test(mot);
    const majuscule = /^\p{Lu}/u.test(mot) && !debutDePhrase;
    if (sigle || majuscule) trouves.push(mot);
  }
  return trouves;
}

export function garder(
  sortie: SortieAccroche,
  e: EntreesAccroche,
  opts: { plafond: number; listeBlanche: string[]; listeNoire: string[] },
): { ok: true } | { ok: false; motif: MotifGarde } {
  if (!('phrase' in sortie)) return { ok: true };
  const { phrase, faits } = sortie;
  if (phrase.length > opts.plafond) return { ok: false, motif: 'longueur' };

  const champs = champsDisponibles(e);
  if (faits.length === 0) return { ok: false, motif: 'fait_absent' };
  for (const f of faits) {
    const source = champs[f.champ];
    if (source === undefined || !contientSuite(mots(source), mots(f.valeur))) {
      return { ok: false, motif: 'fait_absent' };
    }
  }
  const sources = [...Object.values(champs), ...opts.listeBlanche];
  const nombresConnus = new Set(sources.flatMap(nombres));
  if (nombres(phrase).some((n) => !nombresConnus.has(n))) return { ok: false, motif: 'fait_absent' };

  const connus = new Set(sources.flatMap(mots));
  if (nomsPropresDe(phrase).some((n) => !connus.has(normaliser(n)))) {
    return { ok: false, motif: 'nom_propre' };
  }

  const texte = normaliser(phrase);
  if (opts.listeNoire.some((x) => texte.includes(normaliser(x)))) {
    return { ok: false, motif: 'liste_noire' };
  }
  return { ok: true };
}
