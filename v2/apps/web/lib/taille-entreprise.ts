import { urlLinkedinSure, type FicheTaille } from '@jay-reach/core';

/** Motifs que la mesure sait poser (`taille_motif`) ; tout autre texte n'est jamais affiché tel quel. */
export const MOTIFS_TAILLE = ['sans_poste_en_cours', 'entreprise_sans_page', 'mesure_impossible', 'comptage_illisible'] as const;
export type MotifTaille = (typeof MOTIFS_TAILLE)[number];

export function motifTailleConnu(motif: string | null): MotifTaille | null {
  return MOTIFS_TAILLE.find((m) => m === motif) ?? null;
}

export interface TailleAffichee {
  readonly inconnue: boolean;
  /** Adresse LinkedIn revalidée (https, linkedin.com) : `null` = nom en texte simple. */
  readonly urlEntreprise: string | null;
  readonly categorie: FicheTaille['categorie'];
  /** `ouverte` : « et plus » (borne haute nulle). `null` : aucune ligne de tranche. */
  readonly tranche: { readonly min: number; readonly max: number | null; readonly ouverte: boolean } | null;
  /** `null` = non mesuré : aucune ligne « en Ventes », jamais 0. */
  readonly commerciaux: number | null;
  readonly commerciauxNonMesures: boolean;
  readonly motif: MotifTaille | null;
  readonly mesureeLe: Date | null;
}

/** Décide quelles lignes montrer : une donnée nulle n'a jamais de ligne. */
export function decrireTaille(taille: FicheTaille): TailleAffichee {
  const inconnue = taille.statut === 'inconnue';
  const tranche = !inconnue && taille.tranche ? { min: taille.tranche.min, max: taille.tranche.max, ouverte: taille.tranche.max === null } : null;
  const motif = motifTailleConnu(taille.motif);
  const date = taille.mesureeLe ? new Date(taille.mesureeLe) : null;
  return {
    inconnue,
    urlEntreprise: urlLinkedinSure(taille.entreprise?.urlLinkedIn ?? null),
    categorie: inconnue ? null : taille.categorie,
    tranche,
    commerciaux: inconnue ? null : taille.commerciaux,
    commerciauxNonMesures: !inconnue && tranche !== null && taille.commerciaux === null && motif === 'comptage_illisible',
    motif: inconnue || motif === 'comptage_illisible' ? motif : null,
    mesureeLe: date && !Number.isNaN(date.getTime()) ? date : null,
  };
}
