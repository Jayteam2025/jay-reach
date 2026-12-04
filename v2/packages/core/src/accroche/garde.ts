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

function nomsPropresDe(phrase: string): string[] {
  const trouves: string[] = [];
  for (const m of phrase.matchAll(MOT)) {
    const mot = m[0];
    const avant = phrase.slice(0, m.index).trimEnd();
    const debutDePhrase = avant === '' || /[.!?…]$/.test(avant);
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
  for (const f of faits) {
    const source = champs[f.champ];
    const valeur = normaliser(f.valeur);
    if (source === undefined || valeur === '' || !normaliser(source).includes(valeur)) {
      return { ok: false, motif: 'fait_absent' };
    }
  }

  const connus = new Set([...Object.values(champs), ...opts.listeBlanche].flatMap(mots));
  if (nomsPropresDe(phrase).some((n) => !connus.has(normaliser(n)))) {
    return { ok: false, motif: 'nom_propre' };
  }

  const texte = normaliser(phrase);
  if (opts.listeNoire.some((x) => texte.includes(normaliser(x)))) {
    return { ok: false, motif: 'liste_noire' };
  }
  return { ok: true };
}
