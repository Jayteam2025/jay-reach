// Règles de taille d'entreprise : feuille pure, n'importe rien de `sources.ts` (sources.ts l'importe).
import { z } from 'zod';

export const CATEGORIES_TAILLE = ['tpe', 'pme', 'eti', 'grand_compte'] as const;
export type CategorieTaille = (typeof CATEGORIES_TAILLE)[number];

/** Réglage par source : au moins un critère pour être actif. `minCommerciaux` compte les commerciaux de l'entreprise. */
/** Borne haute du minimum de commerciaux, partagée par le schéma serveur et la saisie du tiroir. */
export const MIN_COMMERCIAUX_MAX = 100000;

export const reglageTaille = z
  .object({
    categories: z.array(z.enum(CATEGORIES_TAILLE)).min(1).optional(),
    minCommerciaux: z.number().int().min(1).max(MIN_COMMERCIAUX_MAX).optional(),
  })
  .strict();
export type ReglageTaille = z.infer<typeof reglageTaille>;

export function reglageTailleActif(r: ReglageTaille | undefined): boolean {
  return r !== undefined && (r.categories !== undefined || r.minCommerciaux !== undefined);
}

/** Tranche de salariés telle que LinkedIn la publie (`max` nul = sans plafond). */
export interface TrancheTaille {
  readonly min: number;
  readonly max: number | null;
}

/** Catégorie d'après la BORNE BASSE de la tranche : min <= 10 TPE, <= 200 PME, <= 5000 ETI, au-delà grand compte. */
export function categorieDeTranche(t: TrancheTaille): CategorieTaille {
  if (t.min <= 10) return 'tpe';
  if (t.min <= 200) return 'pme';
  if (t.min <= 5000) return 'eti';
  return 'grand_compte';
}

export interface MesureTaille {
  readonly tranche: TrancheTaille | null;
  readonly commerciaux: number | null;
}

export type DecisionTaille = { garder: true } | { garder: false; critere: 'categorie' | 'commerciaux' };

/**
 * Une mesure inconnue (absente, tranche ou effectif commercial illisible) garde la personne :
 * on n'écarte jamais sur une donnée qu'on n'a pas. Catégorie vérifiée avant commerciaux.
 */
export function deciderTaille(r: ReglageTaille | undefined, m: MesureTaille | null): DecisionTaille {
  if (r === undefined || m === null) return { garder: true };
  if (r.categories !== undefined && m.tranche !== null && !r.categories.includes(categorieDeTranche(m.tranche))) {
    return { garder: false, critere: 'categorie' };
  }
  if (r.minCommerciaux !== undefined && m.commerciaux !== null && m.commerciaux < r.minCommerciaux) {
    return { garder: false, critere: 'commerciaux' };
  }
  return { garder: true };
}

/** Durée de validité d'une mesure en cache, nombre de tentatives de lecture, délai au-delà duquel on abandonne. */
export const DUREE_CACHE_TAILLE_JOURS = 90;
export const TENTATIVES_MAX_TAILLE = 3;
export const DELAI_MAX_TAILLE_JOURS = 5;

/** Lecture tolérante de `config.taille` (jsonb) : illisible = pas de filtre, jamais une erreur. */
export function lireReglageTaille(config: unknown): ReglageTaille | undefined {
  if (typeof config !== 'object' || config === null || !('taille' in config)) return undefined;
  const lu = reglageTaille.safeParse(config.taille);
  return lu.success ? lu.data : undefined;
}

/**
 * Le réglage de taille de la source est actif (`categories` non vide OU `minCommerciaux` posé) ET le signal
 * n'est pas résolu : la SÉLECTION du job de mesure, sans statut ni âge. Le job lit aussi les signaux périmés
 * pour les résoudre ; un réglage que Zod refuse est résolu par lui, pas laissé en attente.
 * Les alias sont ceux de la requête appelante ; une source absente (jointure à gauche) ne retient personne.
 */
export function sqlReglageDeTailleSansResolution(signal: string, source: string): string {
  const reglage = `${source}.config -> 'taille'`;
  return `(${signal}.taille_resolue_le is null
      and coalesce(jsonb_typeof(${reglage}) = 'object'
        and ((jsonb_typeof(${reglage} -> 'categories') = 'array' and ${reglage} -> 'categories' <> '[]'::jsonb)
             or coalesce(jsonb_typeof(${reglage} -> 'minCommerciaux'), 'null') <> 'null'), false))`;
}

/**
 * « Cette personne attend la mesure de sa taille » : le réglage de sa source est actif, son signal n'est pas
 * résolu, il est `qualified` ET noté depuis moins de `DELAI_MAX_TAILLE_JOURS` jours. Passé ce délai, ou hors
 * `qualified`, le producteur d'inscriptions la libère SEUL, sans attendre le job (qui résout le signal périmé
 * de son côté). Une personne sans adresse de profil
 * n'est pas mesurable par le job : elle n'attend rien et passe tout de suite. Les alias (signal, source, contact)
 * sont ceux de la requête appelante.
 */
export function sqlAttendLaMesureDeTaille(signal: string, source: string, contact: string): string {
  return `(${sqlReglageDeTailleSansResolution(signal, source)}
      and ${signal}.status = 'qualified'
      and ${contact}.linkedin_url is not null
      and coalesce(${signal}.scored_at, ${signal}.created_at) >= now() - make_interval(days => ${DELAI_MAX_TAILLE_JOURS}))`;
}
