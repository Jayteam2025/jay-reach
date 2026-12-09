/**
 * Sources d'une campagne (onglet Sources, tâche 11, lot 2). Spec « une
 * fonction, deux façades » : l'écran (`apps/web/app/actions/sources.ts`) et
 * le futur serveur MCP appellent les mêmes fonctions avec le même `Contexte`.
 *
 * Une source est un THÈME DE VEILLE (`sources`, migration
 * `20260831140000_sources_themes_de_veille`) : nom et critères (mots-clés,
 * zone…) dans `config`, rattaché à zéro ou plusieurs fournisseurs
 * (`source_providers`) et à une ou plusieurs campagnes (`campaign_sources`).
 * Le worker (`apps/worker/src/producer.ts`, `enqueueDiscoverForActiveSources`)
 * enfile une collecte par (thème, fournisseur) actifs, en lisant
 * `sources.config.keywords`/`config.location` — PAS `source_providers.config`.
 *
 * Dans CET onglet, une carte = un thème créé pour CETTE campagne avec AU PLUS
 * un fournisseur rattaché (`creerSource` couvre ce cas simple ; le modèle
 * multi-fournisseurs reste pertinent pour une veille partagée entre
 * campagnes, mais aucun écran de ce lot ne le pilote). Les trois derniers
 * types (`csv`, `list`, `directory`) sont des ACTIONS PONCTUELLES : elles ne
 * créent jamais de ligne `sources`/`campaign_sources` — pas de carte, pas de
 * passage périodique, cohérent avec la maquette qui n'affiche que les cartes
 * de veille même après plusieurs imports CSV déjà faits. Elles ont leurs
 * propres fonctions (`importerCsv`, `ajouterDepuisAnnuaire`,
 * `ajouterDepuisListe`), proposées par le même menu « Ajouter une source »
 * mais jamais par `creerSource`.
 */
import { z } from 'zod';
import type { Contexte } from './contexte.js';
import { exiger, valider, ErreurIntrouvable, ErreurEntree } from './contexte.js';
import { ecrireEvenement } from '../journal.js';
import { creerDemandeAjout, urlDePostLinkedin } from './ajout-manuel-demande.js';
import { lireReglages } from './plafonds.js';
import { reglageTaille } from './taille-entreprise.js';
import { delaiVerificationJours, lireVerificationAdresses, resoudreVerificationAdresses } from './verification-adresses.js';
import { sourcesNonScorables, type MotifNonScorable } from './scorabilite.js';
import { LONGUEUR_MIN_CONSIGNE_NOTATION, sqlEstSourceOffres, TYPES_LINKEDIN_COLLECTES } from './sources-offres.js';

export { LONGUEUR_MIN_CONSIGNE_NOTATION, sqlEstSourceOffres, TYPES_LINKEDIN_COLLECTES };
import {
  processImport,
  type ParsedRows,
  type ColumnMapping,
  type MappedRow,
} from '../import/index.js';

/**
 * Jour calendaire (AAAA-MM-JJ) d'un instant DANS un fuseau donné, pas dans
 * celui du process qui exécute le rendu (I5, revue finale — copie locale de
 * `cleJourDansFuseau`, `apps/web/lib/dates.ts`, même utilitaire que
 * `campagnes.ts` : pas de couplage cross-fichier pour une ligne).
 */
function jourDansFuseau(date: Date, fuseau: string): string {
  return new Intl.DateTimeFormat('fr-CA', { timeZone: fuseau, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

// ---------------------------------------------------------------------------
// Types de source
// ---------------------------------------------------------------------------

export const TYPES_SOURCES = [
  'adzuna',
  'france_travail',
  'linkedin_post_engagers',
  'linkedin_competitor_posts',
  'linkedin_creator_posts',
  'linkedin_keywords',
  'linkedin_job_change',
  'csv',
  'list',
  'directory',
] as const;
export type TypeSource = (typeof TYPES_SOURCES)[number];

/**
 * Types qui créent une veille persistante (`sources` + `campaign_sources`),
 * seuls acceptés par `creerSource`. Exporté (tâche 14) pour l'assistant de
 * création de campagne, qui ne propose que ces types dans son étape Sources.
 */
export const TYPES_VEILLE = [
  'adzuna',
  'france_travail',
  'linkedin_post_engagers',
  'linkedin_competitor_posts',
  'linkedin_creator_posts',
  'linkedin_keywords',
  'linkedin_job_change',
] as const;
export type TypeVeille = (typeof TYPES_VEILLE)[number];

const TYPES_LINKEDIN = [
  'linkedin_post_engagers',
  'linkedin_competitor_posts',
  'linkedin_creator_posts',
  'linkedin_keywords',
  'linkedin_job_change',
] as const;

/**
 * `provider_id` réel écrit dans `source_providers`, tel que le worker le
 * route (`SCRAPERS`, `apps/worker/src/handlers/discover.ts`) — `francetravail`
 * SANS underscore, alors que le type UI garde l'underscore (vocabulaire
 * d'affichage). Un mauvais `provider_id` ferait échouer silencieusement toute
 * collecte France Travail : aucun scraper enregistré à cette clé.
 */
const PROVIDER_ID_REEL: Record<'adzuna' | 'france_travail', string> = {
  adzuna: 'adzuna',
  france_travail: 'francetravail',
};
const PROVIDER_ID_INVERSE: Record<string, 'adzuna' | 'france_travail'> = {
  adzuna: 'adzuna',
  francetravail: 'france_travail',
};

function estTypeVeille(v: string): v is TypeVeille {
  return (TYPES_VEILLE as readonly string[]).includes(v);
}
function estTypeLinkedIn(v: string): v is (typeof TYPES_LINKEDIN)[number] {
  return (TYPES_LINKEDIN as readonly string[]).includes(v);
}

/**
 * Décision d'AFFICHAGE : la carte montre-t-elle l'interrupteur actif/pause (vrai) ou la puce
 * « en attente » (faux) ? Lot 4a : le serveur collecte les engageurs d'un post ; les trois
 * autres types LinkedIn n'ont pas de collecteur.
 *
 * Ne décide PAS d'écrire dans `source_providers` : voir `providerIdReel`. Les deux questions
 * n'ont rien à voir, et les confondre en une seule donnée a failli écrire une ligne au
 * `provider_id` nul pour une source LinkedIn.
 */
export function collecteImplementee(providerId: string): boolean {
  return !estTypeLinkedIn(providerId) || TYPES_LINKEDIN_COLLECTES.includes(providerId);
}

/**
 * Types de source dont les signaux portent une fiche de post (`signals.linkedin_post_id`) : les
 * trois qui partent d'un post. Seule la boucle des posts de `collecte-linkedin.ts` capture une
 * fiche et la passe à `enregistrerEngageur`. Les personnes d'une recherche par mots-clés sont
 * enregistrées ailleurs (`identiteDeRecherche`, sans fiche), le changement de poste réveille un
 * contact sans post : proposer les variables `post_*` à une telle campagne la verrait retenir
 * toutes ses personnes, sans erreur visible.
 */
export const TYPES_SOURCES_DE_POST: readonly string[] = [
  'linkedin_post_engagers',
  'linkedin_competitor_posts',
  'linkedin_creator_posts',
];

/**
 * Décision MÉTIER : le `provider_id` à écrire dans `source_providers`, ou `null` quand le type
 * n'en a pas (une source LinkedIn se repère par `config.sourceType`, jamais par cette table).
 */
export function providerIdReel(providerId: TypeSource): string | null {
  return providerId === 'adzuna' || providerId === 'france_travail' ? PROVIDER_ID_REEL[providerId] : null;
}

// ---------------------------------------------------------------------------
// Schémas de `config` par type (formulaires des tiroirs)
// ---------------------------------------------------------------------------

/**
 * `.strict()` sur les six schémas de `config` (tour de correction 1, R58) :
 * aucun autre appelant dans le dépôt ne construit ces objets à la main
 * (grep fait avant d'ajouter — seul `sources.ts` importe ces schémas), et
 * chaque formulaire (tiroirs tâche 11, assistant tâche 14) reconstruit un
 * objet neuf à la soumission plutôt que de renvoyer la config stockée
 * (qui, elle, porte des clés dérivées comme `sourceType`/`keywords` —
 * ajoutées APRÈS validation par `construireConfigStocke`, jamais avant).
 * Une clé du mauvais fournisseur (ex. `contrat` envoyé à France Travail,
 * qui attend `typeContrat`) est donc désormais rejetée avec une
 * `ErreurEntree` au lieu d'être ignorée en silence.
 */
export const configAdzuna = z
  .object({
    motsCles: z.array(z.string().min(1)).min(1),
    lieux: z.array(z.string().min(1)).default([]),
    contrat: z.enum(['cdi', 'tous']).default('tous'),
    taille: z.string().max(60).optional(),
    exclusions: z.array(z.string()).default([]),
    /** Repli : réglage de l'organisation (`AGE_MAX_SIGNAL_JOURS_PAR_DEFAUT`, `apps/worker/src/producer.ts` = 14 jours). */
    ageMaxJours: z.number().int().positive().max(365).optional(),
    /** Stockée dans `config.scoring_prompt`. Absente : la consigne stockée n'est pas touchée ; blanche : effacée. */
    consigneNotation: z.string().max(10000).optional(),
  })
  .strict();
export type ConfigAdzuna = z.infer<typeof configAdzuna>;

export const configFranceTravail = z
  .object({
    motsCles: z.array(z.string().min(1)).min(1),
    lieux: z.array(z.string().min(1)).default([]),
    typeContrat: z.enum(['cdi', 'tous']).default('tous'),
    departement: z.string().max(60).optional(),
    exclusions: z.array(z.string()).default([]),
    ageMaxJours: z.number().int().positive().max(365).optional(),
    consigneNotation: z.string().max(10000).optional(),
  })
  .strict();
export type ConfigFranceTravail = z.infer<typeof configFranceTravail>;

/**
 * Filtre d'intitulé des sources LinkedIn, appliqué à la collecte AVANT le scoring (issue #164) :
 * ce qu'une règle écarte gratuitement ne doit pas coûter un appel de modèle par personne. Les deux
 * listes valent `[]` par défaut ; la règle elle-même vit dans `linkedin/exclusions.ts`.
 */
export const exclusionsSource = z
  .object({
    intitulesExclus: z.array(z.string()).default([]),
    intitulesObligatoires: z.array(z.string()).default([]),
  })
  .strict();
export type ExclusionsSource = z.infer<typeof exclusionsSource>;

/**
 * Pré-remplissage à la création d'une source LinkedIn. Ce sont les mentions que les gens en
 * recherche d'emploi, ou qui ne sont pas des décideurs salariés, écrivent eux-mêmes dans leur
 * intitulé LinkedIn (bandeau « Open to Work », « Freelance », « Étudiant »...) : on ne devine rien,
 * on lit ce qu'ils déclarent.
 *
 * Une seule graphie par terme, accentuée quand le mot l'est : `jugerIntitule` compare sans
 * accents, donc « etudiant » et « étudiant » sont déjà le même terme. Les doubler n'ajouterait
 * aucune personne écartée, et l'opérateur qui relit sa liste à l'écran y verrait des doublons
 * qu'il croirait devoir entretenir.
 *
 * Liste volontairement courte et précise : « consultant indépendant » plutôt que « consultant »,
 * qui emporterait « Directeur, ancien consultant ». Elle est éditable à l'écran, source par
 * source — c'est le marché de l'opérateur qui décide, pas nous.
 */
export const EXCLUSIONS_INTITULE_PAR_DEFAUT: readonly string[] = [
  'open to work',
  'opentowork',
  'en recherche',
  "à l'écoute",
  'disponible immédiatement',
  'freelance',
  'indépendant',
  'auto-entrepreneur',
  'étudiant',
  'stagiaire',
  'alternant',
  'en reconversion',
  'retraité',
];

export const configLinkedInPost = z
  .object({
    urlPost: z.string().min(1),
    garder: z.array(z.enum(['commente', 'reagi'])).min(1),
    /** Présent seulement si la campagne porte plusieurs personas (obligatoire alors, vérifié par `creerSource`). */
    personaId: z.string().min(1).optional(),
    exclusions: exclusionsSource.optional(),
    taille: reglageTaille.optional(),
  })
  .strict();
export type ConfigLinkedInPost = z.infer<typeof configLinkedInPost>;

/**
 * `compteId` et `profilsParJour` ont été retirés en branchant la collecte (lot 4b, étape 2).
 *
 * `compteId` venait d'une conception où l'opérateur choisissait son compte LinkedIn parmi
 * plusieurs : il y en a UN par instance, ouvert côté serveur. `profilsParJour` annonçait un
 * quota que rien ne lisait — les plafonds réels vivent dans `linkedin_settings`
 * (`linkedin_posts_par_jour`, `linkedin_personnes_par_passage`) et se règlent à l'écran. Deux
 * plafonds dont un seul mord, c'est un chiffre affiché que le produit ne mesure pas.
 *
 * `garder` et `personaId` les remplacent : ce sont ceux dont la collecte a besoin, exactement
 * comme pour un post isolé — le collecteur d'engageurs est le même.
 */
export const configLinkedInConcurrent = z
  .object({
    pagesConcurrentes: z.array(z.string().min(1)).min(1),
    garder: z.array(z.enum(['commente', 'reagi'])).min(1),
    /** Présent seulement si la campagne porte plusieurs personas (obligatoire alors, vérifié par `creerSource`). */
    personaId: z.string().min(1).optional(),
    exclusions: exclusionsSource.optional(),
    taille: reglageTaille.optional(),
  })
  .strict();
export type ConfigLinkedInConcurrent = z.infer<typeof configLinkedInConcurrent>;

/**
 * Posts d'un créateur : l'opérateur donne des adresses de PROFILS de personnes, le serveur trouve
 * leurs posts récents puis lit leurs engageurs. Même aval que `configLinkedInConcurrent`, d'où
 * les mêmes `garder` et `personaId`.
 */
export const configLinkedInCreateur = z
  .object({
    profilsCreateurs: z.array(z.string().min(1)).min(1),
    garder: z.array(z.enum(['commente', 'reagi'])).min(1),
    /** Présent seulement si la campagne porte plusieurs personas (obligatoire alors, vérifié par `creerSource`). */
    personaId: z.string().min(1).optional(),
    exclusions: exclusionsSource.optional(),
    taille: reglageTaille.optional(),
  })
  .strict();
export type ConfigLinkedInCreateur = z.infer<typeof configLinkedInCreateur>;

/**
 * Recherche par mot-clé : aucun post, le serveur cherche des PERSONNES et les enregistre. Chaque
 * sujet est une recherche à part. `compteId` et `profilsParJour` sont retirés comme pour les
 * autres sources collectées : un seul compte par instance, et les plafonds vivent dans
 * `linkedin_settings`.
 */
export const configLinkedInMotsCles = z
  .object({
    sujets: z.array(z.string().min(1)).min(1),
    /** Présent seulement si la campagne porte plusieurs personas (obligatoire alors, vérifié par `creerSource`). */
    personaId: z.string().min(1).optional(),
    exclusions: exclusionsSource.optional(),
    taille: reglageTaille.optional(),
  })
  .strict();
export type ConfigLinkedInMotsCles = z.infer<typeof configLinkedInMotsCles>;

/**
 * Changement de poste : la seule source qui ne DÉCOUVRE personne. Sans Sales Navigator, LinkedIn
 * n'offre aucun filtre « a changé de poste » : le serveur relit, par roulement, le profil des
 * contacts de l'organisation qu'il connaît déjà et compare l'intitulé. Elle RÉVEILLE des contacts
 * existants. Aucun réglage propre : le rythme est celui des plafonds (`linkedin_settings`), et
 * `depuisJours` (« poste pris depuis N jours ») est retiré : la page lue ne livre que l'intitulé,
 * jamais une date de prise de poste, donc rien n'aurait pu l'appliquer — seule la comparaison avec
 * l'intitulé déjà connu décide.
 */
export const configLinkedInChangementPoste = z
  .object({
    /** Présent seulement si la campagne porte plusieurs personas (obligatoire alors, vérifié par `creerSource`). */
    personaId: z.string().min(1).optional(),
    exclusions: exclusionsSource.optional(),
    taille: reglageTaille.optional(),
  })
  .strict();
export type ConfigLinkedInChangementPoste = z.infer<typeof configLinkedInChangementPoste>;

/** Bloc « collecte au lot 4 » (maquette `tiroir-source-linkedin.html`) : réglable, mais rien ne l'exécute avant le lot LinkedIn. */
function schemaConfigDuType(providerId: TypeVeille): z.ZodTypeAny {
  switch (providerId) {
    case 'adzuna':
      return configAdzuna;
    case 'france_travail':
      return configFranceTravail;
    case 'linkedin_post_engagers':
      return configLinkedInPost;
    case 'linkedin_competitor_posts':
      return configLinkedInConcurrent;
    case 'linkedin_creator_posts':
      return configLinkedInCreateur;
    case 'linkedin_keywords':
      return configLinkedInMotsCles;
    case 'linkedin_job_change':
      return configLinkedInChangementPoste;
  }
}

/**
 * `config` réellement stockée en base : les champs du formulaire, PLUS
 * `sourceType` (marqueur interne — seul moyen de retrouver le type d'une
 * source `linkedin_*`, qui n'a pas de ligne `source_providers`) et, pour
 * `adzuna`/`france_travail`, `keywords`/`location` en miroir — les deux clés
 * que `enqueueDiscoverForActiveSources` lit réellement sur `sources.config`.
 * `location` est le seul champ que le connecteur accepte (une chaîne) : les
 * lieux choisis sont joints par « , » (ex. « Île-de-France, Lyon », comme
 * l'affiche la maquette).
 */
export function construireConfigStocke(
  providerId: TypeVeille,
  config: Record<string, unknown>,
): Record<string, unknown> {
  if (providerId === 'adzuna' || providerId === 'france_travail') {
    const { consigneNotation, ...reste } = config as Record<string, unknown> & {
      consigneNotation?: string;
    };
    const c = config as ConfigAdzuna | ConfigFranceTravail;
    return {
      ...reste,
      ...(consigneNotation === undefined
        ? {}
        : { scoring_prompt: consigneNotation.trim() === '' ? null : consigneNotation.trim() }),
      sourceType: providerId,
      keywords: c.motsCles,
      ...(c.lieux.length > 0 ? { location: c.lieux.join(', ') } : {}),
    };
  }
  return { ...config, sourceType: providerId };
}

export type ConfigFormulaire =
  | ConfigAdzuna
  | ConfigFranceTravail
  | ConfigLinkedInPost
  | ConfigLinkedInConcurrent
  | ConfigLinkedInCreateur
  | ConfigLinkedInMotsCles
  | ConfigLinkedInChangementPoste;

function tableauDeChaines(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}
function nombreOuIndefini(v: unknown): number | undefined {
  return typeof v === 'number' ? v : undefined;
}
function chaineOuIndefinie(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
function chaineOuVide(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/**
 * Config de formulaire à partir de la config STOCKÉE en base — inverse exact
 * de `construireConfigStocke` (R43, tour de correction 2) : le tiroir de
 * réglages ET la carte doivent lire une source existante par cette seule
 * fonction, jamais directement les clés du formulaire dans `config`. Une
 * source migrée avant ce lot (R30, vérifiée sur la base OSS) ne porte QUE les
 * clés du worker (`keywords`, `location`, `exclude_keywords` — jamais
 * `motsCles`/`lieux`/`exclusions`) : les lire directement y renvoyait un
 * formulaire vide, obligeant à tout retaper pour pouvoir enregistrer.
 * `scoring_prompt`/`match_threshold` (posés par un autre chantier) restent
 * ignorés ici — non représentés dans `ConfigFormulaire` — mais jamais perdus
 * à l'écriture (`modifierSource` fusionne à la config existante).
 */
export function configFormulaireDepuisStockee(
  providerId: TypeVeille,
  configStockee: Record<string, unknown>,
): ConfigFormulaire {
  const c = configStockee ?? {};
  if (providerId === 'adzuna' || providerId === 'france_travail') {
    const motsCles = tableauDeChaines(c.keywords ?? c.motsCles);
    const location = typeof c.location === 'string' ? c.location : null;
    const lieux =
      location !== null
        ? location
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : tableauDeChaines(c.lieux);
    // `exclude_keywords` : nom réel sur une source migrée avant ce lot ;
    // `exclusions` : nom que ce formulaire écrit lui-même (spread inchangé
    // par `construireConfigStocke`, jamais renommé).
    const exclusions = tableauDeChaines(c.exclusions ?? c.exclude_keywords);
    const ageMaxJours = nombreOuIndefini(c.ageMaxJours ?? c.max_age_days);
    if (providerId === 'adzuna') {
      return {
        motsCles,
        lieux,
        contrat: c.contrat === 'cdi' ? 'cdi' : 'tous',
        taille: chaineOuIndefinie(c.taille),
        exclusions,
        ageMaxJours,
        consigneNotation: chaineOuIndefinie(c.scoring_prompt),
      };
    }
    return {
      motsCles,
      lieux,
      typeContrat: c.typeContrat === 'cdi' ? 'cdi' : 'tous',
      departement: chaineOuIndefinie(c.departement),
      exclusions,
      ageMaxJours,
      consigneNotation: chaineOuIndefinie(c.scoring_prompt),
    };
  }
  if (providerId === 'linkedin_post_engagers') {
    return {
      urlPost: chaineOuVide(c.urlPost),
      garder: tableauDeChaines(c.garder).filter(
        (v): v is 'commente' | 'reagi' => v === 'commente' || v === 'reagi',
      ),
      personaId: chaineOuIndefinie(c.personaId),
    };
  }
  if (providerId === 'linkedin_competitor_posts') {
    return {
      pagesConcurrentes: tableauDeChaines(c.pagesConcurrentes),
      garder: tableauDeChaines(c.garder).filter(
        (v): v is 'commente' | 'reagi' => v === 'commente' || v === 'reagi',
      ),
      personaId: chaineOuIndefinie(c.personaId),
    };
  }
  if (providerId === 'linkedin_creator_posts') {
    return {
      profilsCreateurs: tableauDeChaines(c.profilsCreateurs),
      garder: tableauDeChaines(c.garder).filter(
        (v): v is 'commente' | 'reagi' => v === 'commente' || v === 'reagi',
      ),
      personaId: chaineOuIndefinie(c.personaId),
    };
  }
  if (providerId === 'linkedin_keywords') {
    return {
      sujets: tableauDeChaines(c.sujets),
      personaId: chaineOuIndefinie(c.personaId),
    };
  }
  return { personaId: chaineOuIndefinie(c.personaId) };
}

function lireSourceType(config: Record<string, unknown> | null): TypeVeille {
  const brut = config?.sourceType;
  if (typeof brut === 'string' && estTypeVeille(brut)) return brut;
  // Une `config` sans marqueur reconnu est traitée comme une source disparue
  // plutôt que de faire planter tout l'onglet sur une ligne incohérente.
  throw new ErreurIntrouvable('Source');
}

/**
 * Fragment SQL du fournisseur réel d'une source, pour un simple LOGO (pas la
 * priorité par nom de `resoudreProviders`, réservée à l'onglet Sources) :
 * `source_providers` d'abord (une source peut en avoir plusieurs, R30 — un
 * choix déterministe suffit ici), sinon `config.sourceType` (types
 * `linkedin_*`, jamais de ligne `source_providers`), sinon la colonne héritée
 * `sources.provider_id` (plus jamais écrite depuis `creerSource`, tâche 11 —
 * seules deux sources antérieures à ce lot la portent encore). `null` si
 * aucun des trois n'a de valeur : jamais une erreur (tour de correction 4,
 * R70 — `column "provider_id" est toujours NULL` a fait planter la page
 * d'ensemble d'une campagne, `campaigns/[id]/page.tsx`, sur `null.includes`).
 *
 * S'insère dans une requête qui alias `sources` en `so` (les quatre requêtes
 * qui l'utilisent le font déjà) ; fragment plutôt que fonction TS, ces
 * requêtes restent du SQL brut (`ctx.ex.query`), pas un query builder.
 */
export const SQL_PROVIDER_ID_AFFICHAGE = `coalesce(
  (select sp.provider_id from source_providers sp where sp.source_id = so.id order by sp.provider_id limit 1),
  so.config->>'sourceType',
  so.provider_id
)`;

/** Libellé affiché d'un fournisseur réel, pour la règle de priorité par le nom (R44). */
const LIBELLE_PROVIDER: Record<'adzuna' | 'france_travail', string> = {
  adzuna: 'Adzuna',
  france_travail: 'France Travail',
};

/**
 * Tous les fournisseurs UI d'une source, dans l'ordre d'affichage (R44, tour
 * de correction 2) : le premier est le PRINCIPAL — celui dont le libellé
 * apparaît dans le NOM de la source (ex. thème nommé « France Travail »,
 * rattaché à `adzuna` ET `francetravail` → principal `france_travail`, pas
 * le premier alphabétique) — puis les autres, par ordre alphabétique de
 * `provider_id` pour rester stable. Sans correspondance de nom, l'ordre
 * alphabétique fait foi pour tous.
 *
 * R30 (vérifié sur la base OSS, campagne « Directeur commercial ») : une
 * source peut être rattachée à PLUSIEURS fournisseurs — un thème créé avant
 * ce lot, quand une source valait pour plusieurs veilles (`creerSource` n'en
 * attache jamais qu'un). Sans fournisseur réel (type `linkedin_*`, qui n'a
 * jamais de ligne `source_providers`), le seul repère est `config.sourceType`.
 */
function resoudreProviders(
  nom: string,
  providerIdsReels: string[],
  config: Record<string, unknown> | null,
): TypeVeille[] {
  const traduits = providerIdsReels
    .map((p) => PROVIDER_ID_INVERSE[p])
    .filter((p): p is 'adzuna' | 'france_travail' => Boolean(p))
    .sort();
  if (traduits.length === 0) return [lireSourceType(config)];
  const nomNormalise = nom.toLowerCase();
  const estPrincipal = (p: 'adzuna' | 'france_travail') =>
    nomNormalise.includes(LIBELLE_PROVIDER[p].toLowerCase());
  return [...traduits.filter(estPrincipal), ...traduits.filter((p) => !estPrincipal(p))];
}

// ---------------------------------------------------------------------------
// Consigne de notation des sources d'offres
// ---------------------------------------------------------------------------

const schemaConsigneParDefaut = z.object({
  providerId: z.enum(['adzuna', 'france_travail']).optional(),
});

/**
 * Consigne de notation (>= `LONGUEUR_MIN_CONSIGNE_NOTATION` après trim) à proposer pour une
 * nouvelle source d'offres : d'abord celles du MÊME type que `providerId` (par `sourceType` ou
 * par `source_providers`), puis la plus récente. Rend aussi le nom de la source d'origine.
 */
export async function consigneParDefautOffres(
  ctx: Contexte,
  entree: unknown,
): Promise<{ consigne: string; sourceNom: string } | null> {
  exiger(ctx, 'viewer');
  const { providerId } = valider(schemaConsigneParDefaut, entree ?? {});
  // Le rang doit être STRICTEMENT booléen : une source v1 sans `sourceType` donne
  // `null = $3` = NULL, et `NULL or false` = NULL, que Postgres trie en PREMIER sous `desc`
  // (une source d'un autre type passait alors devant). D'où les `coalesce` et `nulls last`.
  const res = await ctx.ex.query<{ consigne: string; nom: string }>(
    `select trim(so.config->>'scoring_prompt') as consigne, so.name as nom
       from sources so /* jr:sources_consigne_defaut */
      where so.organization_id = $1
        and ${sqlEstSourceOffres('so')}
        and length(trim(so.config->>'scoring_prompt')) >= $2
      order by coalesce(
        $3::text is not null
        and (coalesce(so.config->>'sourceType' = $3, false)
             or exists (select 1 from source_providers spm
                         where spm.source_id = so.id and spm.provider_id = $4)),
        false) desc nulls last,
      so.created_at desc
      limit 1`,
    [
      ctx.organisationId,
      LONGUEUR_MIN_CONSIGNE_NOTATION,
      providerId ?? null,
      providerId ? PROVIDER_ID_REEL[providerId] : null,
    ],
  );
  const ligne = res.rows[0];
  return ligne ? { consigne: ligne.consigne, sourceNom: ligne.nom } : null;
}

// ---------------------------------------------------------------------------
// listerSourcesCampagne
// ---------------------------------------------------------------------------

export const schemaCampagneIdSource = z.object({ campagneId: z.string().uuid() });

/** Le bilan d'un passage de collecte : les quatre issues de la spec §5.4 et ce qu'il faut pour les lire. */
export interface BilanCollecte {
  readonly quand: string;
  /** `running` tant que le passage n'est pas clos. */
  readonly statut: 'running' | 'success' | 'error';
  /** Message du passage (cause d'un échec, ou plafond atteint sur un passage réussi) ; jamais de clé ni d'URL de proxy. */
  readonly erreur: string | null;
  readonly requetes: number;
  readonly vus: number;
  readonly nouveaux: number;
  readonly doublons: number;
  readonly dejaEnCampagne: number;
  /** Écartées par le scoring depuis la collecte (le scoring juge souvent des passages plus tard). */
  readonly ecartes: number;
  /** Profils que la réponse Voyager n'a pas renseignés assez. */
  readonly ignores: number;
  /** Personnes laissées de côté parce qu'elles se sont opposées. */
  readonly opposes: number;
  /** Écartées à la collecte par le filtre d'intitulé de la source, avant tout scoring (distinct de `ecartes`). */
  readonly ecartesFiltre: number;
  /** Nouvelles personnes enregistrées sous une adresse déduite : ni cherchables ni enrichissables. */
  readonly adressesDeduites: number;
  readonly plafondPersonnesAtteint: boolean;
}

export interface SourceCarte {
  readonly id: string;
  /** Principal (R44) : celui dont le libellé apparaît dans le nom de la source, sinon le premier alphabétique. */
  readonly providerId: TypeVeille;
  /** Tous les fournisseurs réels rattachés (`source_providers`), dans l'ordre d'affichage — `[providerId]` hors thème hérité multi-fournisseurs (R30). */
  readonly providerIds: TypeVeille[];
  readonly nom: string;
  readonly config: Record<string, unknown>;
  /** Brut (`every 6h`), pour préremplir le sélecteur du tiroir de réglages sans reparser `prochainPassage`. */
  readonly schedule: string;
  readonly active: boolean;
  readonly dernierPassage: { quand: string; lus: number; retenus: number; ignores: number } | null;
  /**
   * Le bilan du dernier passage d'une source LinkedIn (`source_runs`, migrations 130310 et du bilan),
   * `null` hors LinkedIn ou sans passage. `erreur` y dit POURQUOI un passage n'a rien produit : c'est le seul
   * endroit où l'opérateur le lit, sans passer par les journaux du VPS.
   */
  readonly derniereCollecte: BilanCollecte | null;
  readonly prochainPassage: string | null;
  /** Sept valeurs, la plus ancienne d'abord (aujourd'hui inclus en dernier). */
  readonly retenus7j: number[];
  /** Offres distinctes trouvées par la source depuis son premier passage (signaux) — puce d'en-tête du tiroir. */
  readonly totalLu: number;
  /** Date du tout premier passage, `null` si la source n'a jamais tourné (masque la puce). */
  readonly premierPassage: string | null;
  /** Faux pour les types `linkedin_*` que le serveur ne collecte pas encore (tout sauf les engageurs d'un post, lot 4a). */
  readonly collecteDisponible: boolean;
  /**
   * R72 : vrai si au moins une campagne rattachée (`campaign_sources`, toutes
   * campagnes confondues, pas seulement celle de cet écran) est `active`.
   * Faux → le producteur du worker ignore la source malgré `active` ; l'écran
   * s'en sert pour ne jamais annoncer une heure de prochain passage qui ne
   * viendra pas.
   */
  readonly campagneActive: boolean;
  /** Pourquoi les signaux de cette source ne seront jamais notés (source active seulement), `null` si elle est notable. */
  readonly nonScorable: MotifNonScorable | null;
}

interface LigneSourceCarte {
  id: string;
  name: string;
  config: Record<string, unknown> | null;
  is_active: boolean;
  schedule: string | null;
}

/**
 * `schedule` accepte aussi la valeur historique `daily` (R30 : vérifiée sur
 * la base OSS, campagne « Directeur commercial » — ses deux sources datent
 * d'avant ce lot et portent `daily`, pas `every Xh`) : 24 heures pour
 * l'affichage, jamais reformatée de force en `every 24h` par une simple
 * lecture ou un enregistrement qui ne touche pas ce champ.
 */
export function heuresDeSchedule(schedule: string | null): number {
  if (schedule === 'daily') return 24;
  const m = /^every (\d+)h$/.exec(schedule ?? '');
  return m ? Number(m[1]) : 6;
}

const NOMBRE_JOURS_TENDANCE = 7;

export async function listerSourcesCampagne(
  ctx: Contexte,
  entree: unknown,
): Promise<SourceCarte[]> {
  exiger(ctx, 'viewer');
  const { campagneId } = valider(schemaCampagneIdSource, entree);

  const res = await ctx.ex.query<LigneSourceCarte>(
    `select s.id, s.name, s.config, s.is_active, s.schedule
       from campaign_sources cs /* jr:sources_lister */
       join sources s on s.id = cs.source_id
      where cs.campaign_id = $1 and s.organization_id = $2
      order by s.created_at asc`,
    [campagneId, ctx.organisationId],
  );
  // Court-circuite avant `lireReglages` (deuxième requête) quand il n'y a rien à enrichir —
  // même contrat qu'avant ce correctif (I5, revue finale) : aucune source, aucune requête de plus.
  if (res.rows.length === 0) return [];
  const ids = res.rows.map((r) => r.id);
  const fuseau = String((await lireReglages(ctx)).fuseau);

  const [passages, resumes, tendances, providers, campagnesActives, nonScorables] = await Promise.all([
    ctx.ex.query<{
      source_id: string;
      started_at: string;
      items_found: number;
      items_new: number;
      status: string;
      error: string | null;
      requetes: number;
      vus: number;
      nouveaux: number;
      doublons: number;
      deja_en_campagne: number;
      ecartes: number;
      ignores: number;
      opposes: number;
      ecartes_filtre: number;
      adresses_deduites: number;
      plafond_personnes_atteint: boolean;
    }>(
      // Un seul run par source (`distinct on`, le plus récent) : les runs plus
      // anciens ne sont pas rattachés à un fournisseur avant la bascule vers
      // les thèmes (commentaire de la migration), `source_id` reste donc la
      // seule clé fiable pour « le dernier passage de cette carte ».
      `select distinct on (source_id) source_id, started_at, items_found, items_new,
              status, error, requetes, vus, nouveaux, doublons, deja_en_campagne, ecartes,
              ignores, opposes, ecartes_filtre, adresses_deduites, plafond_personnes_atteint
         from source_runs /* jr:sources_dernier_passage */
        where source_id = any($1::uuid[])
        order by source_id, started_at desc`,
      [ids],
    ),
    // Résumé depuis le premier passage : puce d'en-tête du tiroir « {n} offres
    // trouvées depuis le {date} ». Le total compte les signaux distincts de la
    // source, pas la somme de `items_found` : un passage toutes les quinze
    // minutes relit les mêmes offres (R45 : 2 259 passages donnaient
    // « 1 667 653 offres lues » pour 38 000 offres réelles).
    ctx.ex.query<{ source_id: string; total: number; premier: string | null }>(
      `select src.id as source_id,
              (select count(*)::int from signals s where s.source_id = src.id) as total,
              (select min(r.started_at) from source_runs r where r.source_id = src.id) as premier
         from sources src /* jr:sources_resume_passages */
        where src.id = any($1::uuid[])`,
      [ids],
    ),
    // Groupé par jour DANS le fuseau de l'organisation, pas en UTC (I5, revue finale).
    ctx.ex.query<{ source_id: string; jour: string; n: number }>(
      `select source_id, to_char(occurred_at at time zone $2, 'YYYY-MM-DD') as jour, count(*)::int as n
         from signals /* jr:sources_retenus_7j */
        where source_id = any($1::uuid[]) and status in ('qualified', 'enrolled')
          and occurred_at >= now() - interval '7 days'
        group by source_id, jour`,
      [ids, fuseau],
    ),
    // Requête à part (pas de jointure sur la sélection principale) : un thème
    // rattaché à plusieurs fournisseurs (R30 — cf. `resoudreProviders`)
    // multiplierait sinon les lignes de `res`, dupliquant sa carte.
    ctx.ex.query<{ source_id: string; provider_id: string }>(
      `select source_id, provider_id from source_providers /* jr:sources_providers_rattaches */
        where source_id = any($1::uuid[])
        order by source_id, provider_id`,
      [ids],
    ),
    // R72 : toutes campagnes confondues (pas seulement `campagneId` de cet
    // écran) — une source partagée peut rester due grâce à une AUTRE
    // campagne active que celle affichée ici.
    ctx.ex.query<{ source_id: string }>(
      `select distinct cs.source_id from campaign_sources cs /* jr:sources_campagnes_actives */
         join campaigns c on c.id = cs.campaign_id
        where cs.source_id = any($1::uuid[]) and c.status = 'active'`,
      [ids],
    ),
    sourcesNonScorables(ctx, campagneId),
  ]);
  const motifParSource = new Map(nonScorables.map((n) => [n.sourceId, n.motif]));

  const parPassage = new Map(passages.rows.map((r) => [r.source_id, r]));
  const parResume = new Map(resumes.rows.map((r) => [r.source_id, r]));
  const parTendance = new Map<string, Map<string, number>>();
  for (const r of tendances.rows) {
    if (!parTendance.has(r.source_id)) parTendance.set(r.source_id, new Map());
    parTendance.get(r.source_id)!.set(r.jour, r.n);
  }
  const parProvider = new Map<string, string[]>();
  for (const r of providers.rows) {
    if (!parProvider.has(r.source_id)) parProvider.set(r.source_id, []);
    parProvider.get(r.source_id)!.push(r.provider_id);
  }
  const idsAvecCampagneActive = new Set(campagnesActives.rows.map((r) => r.source_id));
  // Ancré sur le jour calendaire du fuseau de l'organisation (I5, revue finale), pas
  // `Date.now()` nu en UTC ; l'arithmétique en jours entiers qui suit reste ensuite en UTC pur,
  // sans nouveau risque de décalage puisque l'ancre porte déjà le bon jour.
  const ancreTendance = new Date(`${jourDansFuseau(new Date(), fuseau)}T00:00:00Z`);

  return res.rows.map((row) => {
    const config = (row.config ?? {}) as Record<string, unknown>;
    const providerIds = resoudreProviders(row.name, parProvider.get(row.id) ?? [], config);
    const providerId = providerIds[0]!;
    const resume = parResume.get(row.id);
    const passage = parPassage.get(row.id);
    const dernierPassage = passage
      ? {
          quand: passage.started_at,
          lus: passage.items_found,
          retenus: passage.items_new,
          ignores: Math.max(0, passage.items_found - passage.items_new),
        }
      : null;
    const derniereCollecte: BilanCollecte | null =
      passage && providerId.startsWith('linkedin_')
        ? {
            quand: passage.started_at,
            statut: passage.status === 'success' || passage.status === 'error' ? passage.status : 'running',
            erreur: passage.error,
            requetes: passage.requetes,
            vus: passage.vus,
            nouveaux: passage.nouveaux,
            doublons: passage.doublons,
            dejaEnCampagne: passage.deja_en_campagne,
            ecartes: passage.ecartes,
            ignores: passage.ignores,
            opposes: passage.opposes,
            ecartesFiltre: passage.ecartes_filtre,
            adressesDeduites: passage.adresses_deduites,
            plafondPersonnesAtteint: passage.plafond_personnes_atteint,
          }
        : null;
    const prochainPassage = dernierPassage
      ? new Date(
          new Date(dernierPassage.quand).getTime() + heuresDeSchedule(row.schedule) * 3_600_000,
        ).toISOString()
      : null;

    const jours = parTendance.get(row.id) ?? new Map<string, number>();
    const retenus7j: number[] = [];
    for (let i = NOMBRE_JOURS_TENDANCE - 1; i >= 0; i -= 1) {
      const jour = new Date(ancreTendance);
      jour.setUTCDate(jour.getUTCDate() - i);
      retenus7j.push(jours.get(jour.toISOString().slice(0, 10)) ?? 0);
    }

    return {
      id: row.id,
      providerId,
      providerIds,
      nom: row.name,
      config,
      schedule: row.schedule ?? 'every 6h',
      active: row.is_active,
      dernierPassage,
      derniereCollecte,
      prochainPassage,
      retenus7j,
      totalLu: resume?.total ?? 0,
      premierPassage: resume?.premier ?? null,
      collecteDisponible: collecteImplementee(providerId),
      campagneActive: idsAvecCampagneActive.has(row.id),
      nonScorable: motifParSource.get(row.id) ?? null,
    };
  });
}

// ---------------------------------------------------------------------------
// creerSource / modifierSource / activerSource / lancerPassage
// ---------------------------------------------------------------------------

/**
 * `every Nh` (nouvelle convention) ou `daily` (valeur historique — R30 :
 * les deux sources de la campagne « Directeur commercial » sur la base OSS
 * en portent une, créées avant ce lot). Un enregistrement qui ne touche pas
 * la cadence doit pouvoir la renvoyer telle quelle sans être rejeté.
 */
const schemaSchedule = z.string().regex(/^(every \d+h|daily)$/);

export const schemaCreerSource = z.object({
  campagneId: z.string().uuid(),
  providerId: z.enum(TYPES_SOURCES),
  nom: z.string().min(1).max(120),
  config: z.record(z.unknown()),
  schedule: schemaSchedule.default('every 6h'),
});

async function verifierCampagne(ctx: Contexte, campagneId: string): Promise<{ personas: string[] }> {
  const res = await ctx.ex.query<{ id: string; entry_rules: { personas?: unknown } | null }>(
    `select id, entry_rules from campaigns /* jr:sources_campagne */ where id = $1 and organization_id = $2`,
    [campagneId, ctx.organisationId],
  );
  if (res.rowCount === 0) throw new ErreurIntrouvable('Campagne');
  const personas = res.rows[0]?.entry_rules?.personas;
  return { personas: Array.isArray(personas) ? personas.filter((p): p is string => typeof p === 'string') : [] };
}

/**
 * Forme canonique d'une adresse de profil LinkedIn (hôte `www.linkedin.com`,
 * sans paramètres, ancre ni barre finale), pour que deux écritures de la même
 * adresse soient reconnues comme la même personne — par l'index unique
 * `contacts_org_linkedin_url_uidx` comme par une recherche. Une adresse qui
 * n'est pas un profil LinkedIn est refusée (null) : elle ne doit pas devenir
 * l'identité d'un contact.
 *
 * Vit ICI, et non dans le worker, parce que les TROIS chemins qui écrivent une
 * adresse de profil doivent s'accorder : le collecteur d'engageurs,
 * l'enrichissement, et l'import de fichier. Deux graphies non réconciliées ne
 * lèvent aucun conflit — elles produisent deux fiches pour une seule personne,
 * un défaut plus silencieux et plus durable qu'une erreur d'insertion.
 */
export function normaliserUrlProfil(url: string): string | null {
  const brut = url.trim();
  // Un fichier porte souvent l'adresse sans schéma (`linkedin.com/in/jdoe`), que
  // `new URL` refuse — alors que `normalizeLinkedin`, qui dédoublonne DANS le
  // fichier, l'accepte. Sans ce préfixe, la même personne passe deux fois.
  const avecSchema = brut.includes('://') ? brut : `https://${brut}`;
  try {
    const u = new URL(avecSchema);
    const hote = u.hostname.toLowerCase();
    if (hote !== 'linkedin.com' && !hote.endsWith('.linkedin.com')) return null;
    const m = /^\/in\/([^/]+)/.exec(u.pathname);
    // La CASSE du slug est conservée, volontairement. Cette fonction ne sert pas
    // qu'à écrire : elle sert aussi à RETROUVER une fiche par son adresse, et
    // elle ne peut pas savoir si l'adresse qu'on lui passe est publique (casse
    // non signifiante) ou fabriquée à partir d'un URN par `lienProfilDeduit`
    // (`/in/ACoAA…`, casse signifiante). Minusculiser ici romprait le second cas :
    // mesuré, cinq contrôles du harnais passent au rouge. L'alignement de casse
    // se fait donc là où l'on SAIT que la valeur a été saisie à la main, dans
    // l'import de fichier.
    return m?.[1] ? `https://www.linkedin.com/in/${m[1]}` : null;
  } catch {
    return null;
  }
}

/** La partie stable d'un URN (`urn:li:fsd_profile:ACoAA…` -> `ACoAA…`). */
export function identifiantMembre(urn: string): string {
  const morceaux = urn.split(':');
  return morceaux[morceaux.length - 1] ?? urn;
}

/**
 * Adresse de profil déduite de l'URN : REPLI, et HYPOTHÈSE non vérifiée. Le
 * dernier segment d'un URN de profil est un identifiant interne, pas le nom
 * public qui compose d'ordinaire les adresses `/in/` : LinkedIn peut ne pas la
 * résoudre. Elle reste stable d'un passage à l'autre, ce qui suffit à l'index
 * unique des contacts, mais l'enrichissement ne doit pas compter dessus : le
 * collecteur fournit `urlProfil` dès qu'il le peut.
 *
 * Accepte aussi un identifiant de membre nu (`ACoAA…`, tel que `contacts.linkedin_provider_id`
 * le garde) : le dernier segment d'une chaîne sans `:` est la chaîne elle-même. Vit dans
 * le cœur parce que la collecte (worker) ET l'opposition (`nePlusContacter`) doivent
 * fabriquer LA MÊME graphie : une opposition posée sur une seule des deux ne tient pas.
 */
export function lienProfilDeduit(urn: string): string {
  return `https://www.linkedin.com/in/${identifiantMembre(urn)}`;
}

/**
 * Identité d'un post, pour les comparer. LinkedIn sert le même post sous
 * plusieurs formes (`/posts/…_activity-7271…`, `/feed/update/urn:li:activity:7271…`,
 * `fr.linkedin.com`, `www.linkedin.com`) : quand l'adresse porte un identifiant
 * d'activité, c'est lui qui fait foi. À défaut, adresse normalisée : hôte en
 * minuscules sans `www.` (ni sous-domaine de pays pour LinkedIn), sans paramètres
 * de partage, sans ancre, sans barre finale ; chemin et casse conservés, donc
 * deux posts réellement distincts le restent.
 */
export function normaliserUrlPost(url: string): string {
  const brut = url.trim();
  let lisible = brut;
  try {
    lisible = decodeURIComponent(brut);
  } catch {
    // adresse mal encodée : on compare telle quelle
  }
  try {
    const u = new URL(brut);
    const hote = u.host.toLowerCase().replace(/^www\./, '');
    const linkedin = hote === 'linkedin.com' || hote.endsWith('.linkedin.com');
    if (linkedin) {
      const activite = /(?:activity|ugcPost|share)[-:](\d+)/i.exec(lisible);
      if (activite) return `linkedin:${activite[1]}`;
    }
    const hoteCanonique = linkedin ? 'linkedin.com' : hote;
    return `${u.protocol}//${hoteCanonique}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return brut.toLowerCase().replace(/\/+$/, '');
  }
}

/** Plusieurs personas : on demande lequel ; un persona donné doit toujours appartenir à la campagne (création, modification, réglages). */
export function personaSourceValide(personas: readonly string[], personaId: string | undefined): boolean {
  const manquant = personas.length > 1 && !personaId;
  const etranger = personaId !== undefined && !personas.includes(personaId);
  return !manquant && !etranger;
}

export function exigerPersonaSource(personas: readonly string[], personaId: string | undefined): void {
  if (!personaSourceValide(personas, personaId)) {
    const manquant = personas.length > 1 && !personaId;
    throw new ErreurEntree({
      formErrors: [],
      fieldErrors: {
        personaId: [
          manquant
            ? 'Cette campagne porte plusieurs personas : choisissez celui de la source.'
            : 'Ce persona ne fait pas partie de la campagne.',
        ],
      },
    });
  }
}

/**
 * Règle « un post ne sert qu'à une seule campagne » : sans elle,
 * `enqueueEnrollments` fait entrer la personne dans la campagne la plus
 * ancienne, sans trace, et l'autre campagne affiche « 0 nouveau ».
 * Les sources sont en N-N avec les campagnes (`campaign_sources`) : la règle
 * se pose donc ici, dans les fonctions qui écrivent le lien, jamais dans l'écran.
 *
 * Refuse si une AUTRE source de l'organisation (`sourceIgnoree` : la source
 * qu'on modifie) porte le même post et est reliée à une campagne, quelle
 * qu'elle soit, la même comprise : même règle à la création et à la modification.
 */
export async function exigerPostLibre(
  ctx: Contexte,
  urlPost: string,
  sourceIgnoree: string | null,
): Promise<void> {
  const res = await ctx.ex.query<{ url: string | null }>(
    `select s.config->>'urlPost' as url
       from sources s join campaign_sources cs on cs.source_id = s.id /* jr:post_deja_pris */
      where s.organization_id = $1
        and s.config->>'sourceType' = 'linkedin_post_engagers'
        and ($2::uuid is null or s.id <> $2::uuid)`,
    [ctx.organisationId, sourceIgnoree],
  );
  const cible = normaliserUrlPost(urlPost);
  if (res.rows.some((r) => r.url !== null && normaliserUrlPost(r.url) === cible)) {
    throw new ErreurEntree({
      formErrors: [],
      fieldErrors: { urlPost: ['Un post ne peut servir qu’à une seule campagne.'] },
    });
  }
}

/**
 * Crée un thème de veille pour une campagne : `sources` puis `campaign_sources`,
 * et — hors `linkedin_*` — le rattachement `source_providers` qui rend la
 * collecte réellement exécutable par le worker. `providerId` accepte
 * `TYPES_SOURCES` au complet dans le schéma (signature de la tâche), mais
 * `csv`/`list`/`directory` sont refusés ici : ces trois-là passent par leurs
 * propres fonctions (`importerCsv`, `ajouterDepuisListe`, `ajouterDepuisAnnuaire`),
 * qui ne créent pas de veille persistante.
 */
export async function creerSource(ctx: Contexte, entree: unknown): Promise<{ id: string }> {
  exiger(ctx, 'operator');
  const { campagneId, providerId, nom, config, schedule } = valider(schemaCreerSource, entree);
  if (!estTypeVeille(providerId)) {
    throw new ErreurEntree({
      formErrors: [],
      fieldErrors: { providerId: ['Ce type de source ne se crée pas par ce formulaire.'] },
    });
  }
  const { personas } = await verifierCampagne(ctx, campagneId);

  const configValide = valider(schemaConfigDuType(providerId), config) as Record<string, unknown>;
  if (TYPES_LINKEDIN_COLLECTES.includes(providerId)) {
    // Le persona vaut pour les deux : la collecte juge les personnes avec sa consigne, qu'elles
    // viennent d'un post donné ou d'un post trouvé.
    exigerPersonaSource(personas, (configValide as { personaId?: string }).personaId);
    // L'unicité, elle, ne concerne que le post : une page concurrente peut nourrir plusieurs
    // campagnes, un post nommé une seule.
    if (providerId === 'linkedin_post_engagers') {
      await exigerPostLibre(ctx, (configValide as ConfigLinkedInPost).urlPost, null);
    }
  }
  const configStocke = construireConfigStocke(providerId, configValide);
  const sourceRes = await ctx.ex.query<{ id: string }>(
    `insert into sources (organization_id, name, config, schedule, is_active) /* jr:sources_creer */
     values ($1, $2, $3::jsonb, $4, true) returning id`,
    [ctx.organisationId, nom, JSON.stringify(configStocke), schedule],
  );
  const sourceId = sourceRes.rows[0]!.id;

  await ctx.ex.query(
    `insert into campaign_sources (campaign_id, source_id) /* jr:sources_rattacher */ values ($1, $2)`,
    [campagneId, sourceId],
  );

  const providerReel = providerIdReel(providerId);
  if (providerReel !== null) {
    await ctx.ex.query(
      `insert into source_providers (source_id, provider_id, is_active) /* jr:sources_provider_creer */ values ($1, $2, true)`,
      [sourceId, providerReel],
    );
  }

  try {
    await ecrireEvenement(ctx.ex, {
      organisationId: ctx.organisationId,
      entityType: 'source',
      entityId: sourceId,
      action: 'source.created',
      diff: { libelle: `Source « ${nom} » créée.`, campagneId },
      actorId: ctx.utilisateurId,
    });
  } catch (err) {
    console.warn('[journal] source.created', err);
  }

  return { id: sourceId };
}

export const schemaModifierSource = z.object({
  sourceId: z.string().uuid(),
  nom: z.string().min(1).max(120),
  config: z.record(z.unknown()),
  schedule: schemaSchedule,
});

/** Modifie une source existante : le type (`sourceType`) ne change jamais, il vient de la config déjà stockée. */
export async function modifierSource(ctx: Contexte, entree: unknown): Promise<void> {
  exiger(ctx, 'operator');
  const { sourceId, nom, config, schedule } = valider(schemaModifierSource, entree);

  const [res, providersRes] = await Promise.all([
    ctx.ex.query<{ name: string; config: Record<string, unknown> | null }>(
      `select name, config from sources /* jr:sources_lire_pour_modifier */ where id = $1 and organization_id = $2`,
      [sourceId, ctx.organisationId],
    ),
    ctx.ex.query<{ provider_id: string }>(
      `select provider_id from source_providers /* jr:sources_provider_pour_modifier */
        where source_id = $1 order by provider_id`,
      [sourceId],
    ),
  ]);
  const ligne = res.rows[0];
  if (!ligne) throw new ErreurIntrouvable('Source');
  const providerId = resoudreProviders(
    ligne.name ?? '',
    providersRes.rows.map((r) => r.provider_id),
    ligne.config,
  )[0]!;

  const configValide = valider(schemaConfigDuType(providerId), config) as Record<string, unknown>;
  if (TYPES_LINKEDIN_COLLECTES.includes(providerId)) {
    const { personaId } = configValide as { personaId?: string };
    const campagnesRes = await ctx.ex.query<{ personas: unknown }>(
      `select c.entry_rules->'personas' as personas
         from campaign_sources cs join campaigns c on c.id = cs.campaign_id /* jr:sources_personas_campagnes */
        where cs.source_id = $1 and c.organization_id = $2`,
      [sourceId, ctx.organisationId],
    );
    for (const c of campagnesRes.rows) {
      exigerPersonaSource(
        Array.isArray(c.personas) ? c.personas.filter((p): p is string => typeof p === 'string') : [],
        personaId,
      );
    }
    // L'unicité ne concerne que le post nommé : une page concurrente peut nourrir plusieurs
    // campagnes.
    if (providerId === 'linkedin_post_engagers') {
      await exigerPostLibre(ctx, (configValide as ConfigLinkedInPost).urlPost, sourceId);
    }
  }
  // Fusionné à la config EXISTANTE, jamais remplacé en bloc : une source
  // créée avant ce lot porte des clés que ce formulaire ne gère pas
  // (`scoring_prompt`, `match_threshold`, `exclude_keywords` — R30, vérifié
  // sur la base OSS) et qu'un enregistrement ne doit jamais effacer.
  const configStocke = {
    ...(ligne.config ?? {}),
    ...construireConfigStocke(providerId, configValide),
  };
  // Le formulaire envoie la config complète : un `personaId` absent a été retiré, il ne doit pas
  // survivre à la fusion.
  //
  // La règle valait pour TOUS les types LinkedIn, elle était écrite sur un seul. Les posts d'un
  // concurrent et ceux d'un créateur portent aussi un `personaId` : retiré à l'écran, il restait
  // en base, et la collecte continuait d'attribuer les personnes à un persona que l'opérateur
  // croyait avoir enlevé. Les types LinkedIn qui n'en portent pas ne sont pas touchés — la clé
  // n'est pas là, la suppression ne fait rien.
  if (
    (TYPES_LINKEDIN as readonly string[]).includes(providerId) &&
    (configValide as { personaId?: string }).personaId === undefined
  ) {
    delete (configStocke as Record<string, unknown>).personaId;
  }

  const ecriture = await ctx.ex.query(
    `update sources /* jr:sources_modifier */ set name = $2, config = $3::jsonb, schedule = $4
      where id = $1 and organization_id = $5`,
    [sourceId, nom, JSON.stringify(configStocke), schedule, ctx.organisationId],
  );
  if (ecriture.rowCount === 0) throw new ErreurIntrouvable('Source');

  try {
    await ecrireEvenement(ctx.ex, {
      organisationId: ctx.organisationId,
      entityType: 'source',
      entityId: sourceId,
      action: 'source.updated',
      diff: { libelle: `Source « ${nom} » modifiée.` },
      actorId: ctx.utilisateurId,
    });
  } catch (err) {
    console.warn('[journal] source.updated', err);
  }
}

export const schemaActiverSource = z.object({ sourceId: z.string().uuid(), active: z.boolean() });

/**
 * Active/désactive une source. Répercute l'état sur `source_providers` :
 * `enqueueDiscoverForActiveSources` (`producer.ts`) n'enfile une collecte que
 * si LES DEUX tables sont actives — sans cette synchronisation, désactiver
 * une source depuis l'écran laisserait le worker continuer à l'interroger.
 */
export async function activerSource(ctx: Contexte, entree: unknown): Promise<void> {
  exiger(ctx, 'operator');
  const { sourceId, active } = valider(schemaActiverSource, entree);

  const res = await ctx.ex.query(
    `update sources /* jr:sources_activer */ set is_active = $2 where id = $1 and organization_id = $3`,
    [sourceId, active, ctx.organisationId],
  );
  if (res.rowCount === 0) throw new ErreurIntrouvable('Source');

  await ctx.ex.query(
    `update source_providers /* jr:sources_provider_activer */ set is_active = $2 where source_id = $1`,
    [sourceId, active],
  );

  try {
    await ecrireEvenement(ctx.ex, {
      organisationId: ctx.organisationId,
      entityType: 'source',
      entityId: sourceId,
      action: 'source.toggled',
      diff: { libelle: active ? 'Source réactivée.' : 'Source mise en pause.' },
      actorId: ctx.utilisateurId,
    });
  } catch (err) {
    console.warn('[journal] source.toggled', err);
  }
}

export const schemaLancerPassage = z.object({ sourceId: z.string().uuid() });

/**
 * Demande un passage immédiat (`run_requested_at`, mécanisme existant —
 * migration `20260828120000_source_run_on_demand`) : le worker relève cette
 * colonne dans sa boucle légère et la remet à `null` une fois le job enfilé.
 * Refuse une source inactive ou hors organisation (`ErreurIntrouvable`).
 */
export async function lancerPassage(ctx: Contexte, entree: unknown): Promise<void> {
  exiger(ctx, 'operator');
  const { sourceId } = valider(schemaLancerPassage, entree);

  const res = await ctx.ex.query(
    `update sources /* jr:sources_lancer_passage */ set run_requested_at = now()
      where id = $1 and organization_id = $2 and is_active = true and provider_id is distinct from 'manual'`,
    [sourceId, ctx.organisationId],
  );
  if (res.rowCount === 0) throw new ErreurIntrouvable('Source active');

  try {
    await ecrireEvenement(ctx.ex, {
      organisationId: ctx.organisationId,
      entityType: 'source',
      entityId: sourceId,
      action: 'source.run_requested',
      diff: { libelle: 'Passage demandé par l’opérateur.' },
      actorId: ctx.utilisateurId,
    });
  } catch (err) {
    console.warn('[journal] source.run_requested', err);
  }
}

// ---------------------------------------------------------------------------
// importerCsv — réutilise le pipeline d'import existant (`../import/index.js`),
// derrière `apps/web/app/actions/import.ts`. Contrairement à `runImport`
// (destination liste/existante/campagne), toujours scopé à UNE campagne :
// les contacts entrent directement comme des personnes déjà qualifiées, sans
// scoring (maquette `tiroir-source-csv.html`).
// ---------------------------------------------------------------------------

export const schemaImporterCsv = z.object({
  campagneId: z.string().uuid(),
  nom: z.string().min(1).max(120),
  fileName: z.string().nullable().default(null),
  parsed: z.object({ headers: z.array(z.string()), rows: z.array(z.record(z.string())) }),
  mapping: z.record(z.string()),
  // Absent : le réglage de l'organisation décide ; sans réglage, l'adresse importée entre en `valid` (#228).
  verifierAdresses: z.boolean().optional(),
});

export interface ResultatImportCsv {
  readonly lignesLues: number;
  readonly contactsNouveaux: number;
  readonly dejaConnus: number;
  readonly sansEmailValide: number;
  /** Lignes devenues des demandes d'ajout en attente (colonne `post_url`) ; 0 pour un fichier sans post. */
  readonly demandesEnAttente: number;
  /** Lignes à adresse laissées ou créées en `unknown` pour que le balayage Reoon les vérifie. Absent sans vérification : le rapport reste celui de #228. */
  readonly adressesEnVerification?: number;
  /** Jours que le plafond Reoon demande pour vérifier ce lot ; `null` si tout passe dans la journée. Présent avec `adressesEnVerification`. */
  readonly delaiVerificationJours?: number | null;
}

function domaineDe(site: string | undefined): string | null {
  if (!site) return null;
  return (
    site
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/^www\./i, '')
      .replace(/\/.*$/, '')
      .toLowerCase() || null
  );
}
const valeurDe = (r: MappedRow, k: keyof MappedRow): string | null => {
  const v = r[k];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
};

/**
 * Résout le compte d'une ligne (SIREN → domaine → nom), même logique à trois
 * niveaux que l'import général (`apps/web/app/actions/import.ts`, avant
 * portage) : sans elle, deux personnes de la même société sans SIREN ni site
 * se retrouveraient sur deux comptes distincts.
 */
async function resoudreCompteImport(ctx: Contexte, row: MappedRow): Promise<string | null> {
  const company = valeurDe(row, 'company');
  const siren = valeurDe(row, 'siren');
  const domain = domaineDe(valeurDe(row, 'website') ?? undefined);
  if (siren) {
    const a = await ctx.ex.query<{ id: string }>(
      `insert into accounts (organization_id, name, siren, city, postal_code, country, domain, resolution_status) /* jr:sources_csv_compte_siren */
       values ($1, $2, $3, $4, $5, $6, $7, 'resolved')
       on conflict (organization_id, siren) where siren is not null
       do update set name = coalesce(accounts.name, excluded.name), domain = coalesce(accounts.domain, excluded.domain)
       returning id`,
      [
        ctx.organisationId,
        company ?? siren,
        siren,
        valeurDe(row, 'city'),
        valeurDe(row, 'postal_code'),
        valeurDe(row, 'country'),
        domain,
      ],
    );
    return a.rows[0]?.id ?? null;
  }
  if (domain) {
    const a = await ctx.ex.query<{ id: string }>(
      `insert into accounts (organization_id, name, domain, city, postal_code, country, resolution_status) /* jr:sources_csv_compte_domaine */
       values ($1, $2, $3, $4, $5, $6, 'resolved')
       on conflict (organization_id, domain)
       do update set name = coalesce(accounts.name, excluded.name)
       returning id`,
      [
        ctx.organisationId,
        company ?? domain,
        domain,
        valeurDe(row, 'city'),
        valeurDe(row, 'postal_code'),
        valeurDe(row, 'country'),
      ],
    );
    return a.rows[0]?.id ?? null;
  }
  if (company) {
    const existant = await ctx.ex.query<{ id: string }>(
      `select id from accounts /* jr:sources_csv_compte_nom */
        where organization_id = $1 and lower(btrim(name)) = lower(btrim($2))
        order by created_at limit 1`,
      [ctx.organisationId, company],
    );
    if (existant.rows[0]) return existant.rows[0].id;
    const a = await ctx.ex.query<{ id: string }>(
      `insert into accounts (organization_id, name, resolution_status) /* jr:sources_csv_compte_creer */
       values ($1, $2, 'unresolved') returning id`,
      [ctx.organisationId, company],
    );
    return a.rows[0]?.id ?? null;
  }
  return null;
}

export async function importerCsv(ctx: Contexte, entree: unknown): Promise<ResultatImportCsv> {
  exiger(ctx, 'operator');
  const { campagneId, nom, fileName, parsed, mapping, verifierAdresses } = valider(schemaImporterCsv, entree);
  await verifierCampagne(ctx, campagneId);
  // Décidé une fois, avant toute écriture : une vérification voulue sans clé Reoon refuse tout l'import.
  const verifier = await resoudreVerificationAdresses(ctx.ex, ctx.organisationId, verifierAdresses);

  const outcome = processImport(parsed as ParsedRows, mapping as ColumnMapping);
  if (outcome.rows.length === 0) {
    return {
      lignesLues: outcome.report.rowsTotal,
      contactsNouveaux: 0,
      dejaConnus: 0,
      sansEmailValide: outcome.report.emailsMissing,
      demandesEnAttente: 0,
      ...(verifier ? { adressesEnVerification: 0, delaiVerificationJours: null } : {}),
    };
  }

  const listeRes = await ctx.ex.query<{ id: string }>(
    `insert into lists (organization_id, name, context_note, origin, source_file_name) /* jr:sources_csv_liste */
     values ($1, $2, $2, 'import', $3) returning id`,
    [ctx.organisationId, nom, fileName],
  );
  const listId = listeRes.rows[0]!.id;

  let contactsNouveaux = 0;
  let dejaConnus = 0;
  let demandesEnAttente = 0;
  // Contacts réellement laissés en `unknown` avec l'adresse du fichier, chacun une seule fois : seul chiffre que l'on mesure.
  const enVerification = new Set<string>();

  /**
   * Une personne peut DÉJÀ être un contact sous cette adresse LinkedIn : née
   * d'un engageur de post, ou d'un import précédent. L'index unique partiel
   * `contacts_org_linkedin_url_uidx` refuse alors l'insertion (23505). On la
   * retrouve et on la rattache à la liste, comme on le fait depuis toujours sur
   * l'email — ni doublon, ni erreur d'import.
   *
   * Le fichier ne fait que COMBLER ce qui manque (coalesce) : un contact garde
   * son email, sa liste d'origine et son `enriched_at`. Cet `enriched_at` n'est
   * jamais posé ici — un email lu dans un fichier n'est pas un email acheté, et
   * la purge d'ancienneté distingue les deux (cf. `ecarterSignauxTropAnciens`).
   */
  const rattacherParAdresseLinkedin = async (
    url: string,
    row: MappedRow,
    accountId: string | null,
    email: string | null,
  ): Promise<string | null> => {
    const champs = [
      ctx.organisationId,
      url,
      valeurDe(row, 'first_name'),
      valeurDe(row, 'last_name'),
      valeurDe(row, 'job_title'),
      accountId,
      listId,
    ];
    const rattacher = (avecEmail: boolean) =>
      ctx.ex.query<{ id: string }>(
        `update contacts set /* jr:sources_csv_contact_linkedin */
           first_name = coalesce(first_name, $3),
           last_name = coalesce(last_name, $4),
           job_title = coalesce(job_title, $5),
           account_id = coalesce(account_id, $6),
           source_list_id = coalesce(source_list_id, $7)${
             avecEmail
               ? `,
           email = coalesce(email, $8)${
             // Vérification demandée : l'adresse reste `unknown`, c'est le balayage Reoon qui rend le verdict.
             verifier
               ? ''
               : `,
           email_status = case when email_status = 'unknown' and (email is null or lower(email) = lower($8))
             then 'valid'::email_status else email_status end`
           }`
               : ''
           }
         where organization_id = $1 and linkedin_url = $2
         returning id`,
        avecEmail ? [...champs, email] : champs,
      );
    try {
      const r = await rattacher(email !== null);
      return r.rows[0]?.id ?? null;
    } catch (err) {
      // 23505 : l'email du fichier appartient déjà à une AUTRE fiche. On ne
      // fusionne pas deux contacts ici ; celui-ci est rattaché sans son email.
      if ((err as { code?: string }).code !== '23505') throw err;
      const r = await rattacher(false);
      return r.rows[0]?.id ?? null;
    }
  };

  for (const row of outcome.rows) {
    const accountId = await resoudreCompteImport(ctx, row);
    const email = valeurDe(row, 'email');
    // Forme canonique AVANT toute écriture : le fichier écrit ce que l'opérateur
    // a collé (`fr.linkedin.com/in/x/?trk=…`), le collecteur d'engageurs écrit la
    // forme canonique. Sans réconciliation, aucun conflit n'est levé et la même
    // personne existe deux fois — silencieusement.
    //
    // Ce qui n'est PAS un profil est écarté (null), jamais gardé tel quel : cette
    // valeur sert ensuite de clé d'identité (`rattacherParAdresseLinkedin`). Un
    // `-`, un `N/A` ou l'adresse d'une page entreprise recopiée sur chaque ligne
    // deviendrait l'identité commune de tout le fichier — la première ligne crée
    // un contact, toutes les autres se rattachent dessus en coalesce, perdent
    // leur nom et leur poste, et sont comptées « déjà connues ». Trois cents
    // personnes rendraient un seul contact, sans la moindre erreur. La valeur
    // d'origine n'est pas perdue : `list_members.raw_row` garde la ligne entière.
    //
    // Slug en MINUSCULES, et seulement ici : une adresse de fichier est saisie ou
    // collée à la main, sa casse n'est pas signifiante (`normalizeLinkedin`, qui
    // dédoublonne dans le fichier, la minusculise déjà). Sans cela,
    // `/in/Alexandre-Declercq` du fichier et `/in/alexandre-declercq` lu chez
    // LinkedIn font deux fiches. `normaliserUrlProfil`, elle, ne minusculise pas :
    // elle sert aussi aux adresses fabriquées à partir d'un URN, où la casse
    // compte.
    const urlBrute = valeurDe(row, 'linkedin_url');
    const linkedinUrl = (urlBrute === null ? null : normaliserUrlProfil(urlBrute))?.toLowerCase() ?? null;
    let contactId: string | undefined;

    if (linkedinUrl !== null) {
      const id = await rattacherParAdresseLinkedin(linkedinUrl, row, accountId, email);
      if (id !== null) {
        contactId = id;
        dejaConnus += 1;
      }
    }

    /**
     * La course : entre la recherche ci-dessus et cette insertion, un autre
     * import ou le collecteur d'engageurs a pu créer la fiche. L'index la refuse
     * alors ; on rejoue la recherche, qui la trouve cette fois. Seule une
     * violation de CET index est rattrapée — un autre 23505 reste une erreur.
     */
    const insererOuRattraper = async <T extends { id: string }>(
      requete: () => Promise<{ rows: T[] }>,
    ): Promise<{ ligne: T | null; rattrape: boolean }> => {
      try {
        const r = await requete();
        return { ligne: r.rows[0] ?? null, rattrape: false };
      } catch (err) {
        const e = err as { code?: string; constraint?: string };
        if (e.code !== '23505' || e.constraint !== 'contacts_org_linkedin_url_uidx' || linkedinUrl === null) throw err;
        const id = await rattacherParAdresseLinkedin(linkedinUrl, row, accountId, email);
        if (id === null) throw err; // la fiche a disparu entre-temps : rien à rattraper
        return { ligne: { id } as T, rattrape: true };
      }
    };

    if (contactId !== undefined) {
      // rattaché ci-dessus : rien à insérer.
    } else if (email) {
      const { ligne, rattrape } = await insererOuRattraper<{ id: string; inserted: boolean }>(() =>
        ctx.ex.query<{ id: string; inserted: boolean }>(
        // Adresse fournie par l'utilisateur, qui la vérifie avant (décision produit du 09/12/2026) ;
        // un verdict de vérification déjà posé n'est jamais écrasé (seul 'unknown' passe à 'valid').
        `insert into contacts (organization_id, first_name, last_name, email, job_title, linkedin_url, account_id, source_list_id, email_status) /* jr:sources_csv_contact_email */
         values ($1, $2, $3, $4, $5, $6, $7, $8, ${verifier ? `'unknown'` : `'valid'`})
         on conflict (organization_id, lower(email)) where email is not null
         do update set
           email_status = ${
             // Vérification demandée : le rattrapage ne relève jamais `unknown` en `valid` (même adresse en casse différente, doublon).
             verifier
               ? 'contacts.email_status'
               : `case when contacts.email_status = 'unknown' then 'valid'::email_status else contacts.email_status end`
           },
           first_name = coalesce(contacts.first_name, excluded.first_name),
           last_name = coalesce(contacts.last_name, excluded.last_name),
           job_title = coalesce(contacts.job_title, excluded.job_title),
           linkedin_url = coalesce(contacts.linkedin_url, excluded.linkedin_url),
           account_id = coalesce(contacts.account_id, excluded.account_id),
           source_list_id = coalesce(contacts.source_list_id, excluded.source_list_id)
         returning id, (xmax = 0) as inserted`,
        [
          ctx.organisationId,
          valeurDe(row, 'first_name'),
          valeurDe(row, 'last_name'),
          email,
          valeurDe(row, 'job_title'),
          linkedinUrl,
          accountId,
          listId,
        ],
        ),
      );
      contactId = ligne!.id;
      if (!rattrape && ligne!.inserted) contactsNouveaux += 1;
      else dejaConnus += 1;
    } else {
      const { ligne, rattrape } = await insererOuRattraper<{ id: string }>(() =>
        ctx.ex.query<{ id: string }>(
          `insert into contacts (organization_id, first_name, last_name, job_title, linkedin_url, account_id, source_list_id) /* jr:sources_csv_contact_sans_email */
         values ($1, $2, $3, $4, $5, $6, $7) returning id`,
          [
            ctx.organisationId,
            valeurDe(row, 'first_name'),
            valeurDe(row, 'last_name'),
            valeurDe(row, 'job_title'),
            linkedinUrl,
            accountId,
            listId,
          ],
        ),
      );
      contactId = ligne!.id;
      if (rattrape) dejaConnus += 1;
      else contactsNouveaux += 1;
    }

    await ctx.ex.query(
      `insert into list_members (list_id, contact_id, raw_row) /* jr:sources_csv_membre */ values ($1, $2, $3::jsonb)
       on conflict (list_id, contact_id) do nothing`,
      [listId, contactId, JSON.stringify(row.raw)],
    );
    if (verifier && email) {
      const etat = await ctx.ex.query<{ email: string | null; email_status: string }>(
        `select email, email_status::text as email_status from contacts /* jr:sources_csv_statut_adresse */
          where id = $1 and organization_id = $2`,
        [contactId, ctx.organisationId],
      );
      const c = etat.rows[0];
      if (c?.email_status === 'unknown' && c.email !== null && c.email.toLowerCase() === email.toLowerCase()) {
        enVerification.add(contactId);
      }
    }

    // Une ligne qui porte un post (colonne facultative `post_url`) n'est pas inscrite ici : elle devient une demande
    // d'ajout (même table et même garde d'inscription que l'ajout manuel), que le worker traitera après lecture du
    // post. Un contact exclu ou déjà inscrit à cette campagne n'en crée pas. Sans adresse ni email, rien à lire.
    // Une valeur qui n'est pas une adresse de post (un intitule dans une colonne « Post ») compte pour absente.
    const brutPost = valeurDe(row, 'post_url');
    const postUrl = brutPost === null ? null : urlDePostLinkedin(brutPost);
    if (postUrl !== null) {
      const adresse = urlBrute === null ? null : normaliserUrlProfil(urlBrute);
      if (adresse !== null || email !== null) {
        const bloque = await ctx.ex.query(
          `select 1 from contacts ct /* jr:sources_csv_demande_garde */ where ct.id = $1 and ct.organization_id = $2
              and (ct.status = 'do_not_contact'
                or exists (select 1 from enrollments e where e.contact_id = ct.id and e.campaign_id = $3))`,
          [contactId, ctx.organisationId, campagneId],
        );
        if (bloque.rows.length === 0) {
          demandesEnAttente += 1;
          // Le prenom du fichier OU celui de la fiche retrouvee : un prenom connu ne justifie pas de lire le profil.
          const fiche = await ctx.ex.query<{ first_name: string | null }>(
            `select first_name from contacts /* jr:sources_csv_demande_prenom */ where id = $1 and organization_id = $2`,
            [contactId, ctx.organisationId],
          );
          const prenomConnu = valeurDe(row, 'first_name') !== null || (fiche.rows[0]?.first_name ?? '').trim() !== '';
          await creerDemandeAjout(ctx.ex, {
            organisationId: ctx.organisationId,
            campagneId,
            contactId,
            listId,
            linkedinUrl: adresse,
            postUrl,
            lireProfil: !prenomConnu,
            creePar: ctx.utilisateurId,
          });
        }
      }
      continue;
    }

    // Un contact EXCLU (réponse reçue, « ne plus contacter ») qu'un fichier réimporte n'entre dans aucune campagne :
    // la garde est dans l'insertion, comme dans `enrollContact` (une lecture avant laisserait une fenêtre).
    await ctx.ex.query(
      `insert into enrollments (organization_id, campaign_id, contact_id, list_id, status, current_step, next_action_at, started_at) /* jr:sources_csv_inscrire */
       select $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'active', 0, now(), now()
      where not exists (
         select 1 from contacts where id = $3 and organization_id = $1 and status = 'do_not_contact'
       )
         -- UNE inscription par campagne, quel qu'en soit le statut : l'index partiel et son on conflict
         -- ne voient que les inscriptions vivantes, et réimporter ce fichier (ou réajouter cette liste)
         -- réinscrivait une personne dont la séquence était terminée (completed, stopped, replied,
         -- bounced). Même garde que enrollContact du worker.
         and not exists (
           select 1 from enrollments where contact_id = $3 and campaign_id = $2
         )
       on conflict (contact_id) where status in ('active','paused','paused_absence') do nothing`,
      [ctx.organisationId, campagneId, contactId, listId],
    );
  }

  await ctx.ex.query(
    `insert into imports (organization_id, file_name, rows_total, rows_unique, rows_merged, mapping, status, list_id) /* jr:sources_csv_audit */
     values ($1, $2, $3, $4, $5, $6::jsonb, 'done', $7)`,
    [
      ctx.organisationId,
      fileName ?? 'import.csv',
      outcome.report.rowsTotal,
      outcome.report.rowsUnique,
      outcome.report.rowsMerged,
      JSON.stringify(mapping),
      listId,
    ],
  );

  return {
    lignesLues: outcome.report.rowsTotal,
    contactsNouveaux,
    dejaConnus,
    sansEmailValide: outcome.report.emailsMissing,
    demandesEnAttente,
    ...(verifier
      ? {
          adressesEnVerification: enVerification.size,
          delaiVerificationJours:
            enVerification.size > 0
              ? delaiVerificationJours(enVerification.size, (await lireVerificationAdresses(ctx)).plafondJour)
              : null,
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// ajouterDepuisAnnuaire — R41 : verse des entreprises dans `accounts`
// (l'organisation), JAMAIS de contact. Reçoit les entreprises déjà trouvées
// et cochées côté écran (recherche faite par
// `apps/web/lib/directory.ts::searchCompanies`, une API publique sans état —
// hors de `packages/core`, qui ne dépend pas du web).
//
// R42 (tour de correction 1) : aucune table ne porte de lien entreprise ↔
// campagne — `campagneId` ne sert ici qu'à vérifier l'organisation, jamais à
// rattacher les comptes créés à cette campagne précise. L'écran ne doit donc
// jamais dire « ajoutées à la campagne » ou « reliées à la campagne ».
// ---------------------------------------------------------------------------

const schemaEntrepriseAnnuaire = z.object({
  siren: z.string().min(1),
  name: z.string().min(1),
  naf: z.string().nullable(),
  city: z.string().nullable(),
  postalCode: z.string().nullable(),
});

export const schemaAjouterDepuisAnnuaire = z.object({
  campagneId: z.string().uuid(),
  entreprises: z.array(schemaEntrepriseAnnuaire).min(1).max(500),
});

export interface ResultatAjouterDepuisAnnuaire {
  readonly entreprisesRetenues: number;
  readonly dejaConnues: number;
}

export async function ajouterDepuisAnnuaire(
  ctx: Contexte,
  entree: unknown,
): Promise<ResultatAjouterDepuisAnnuaire> {
  exiger(ctx, 'operator');
  const { campagneId, entreprises } = valider(schemaAjouterDepuisAnnuaire, entree);
  await verifierCampagne(ctx, campagneId);

  let entreprisesRetenues = 0;
  let dejaConnues = 0;
  for (const e of entreprises) {
    const res = await ctx.ex.query<{ inserted: boolean }>(
      `insert into accounts (organization_id, name, siren, naf_code, city, postal_code, resolution_status) /* jr:sources_annuaire_upsert */
       values ($1, $2, $3, $4, $5, $6, 'resolved')
       on conflict (organization_id, siren) where siren is not null
       do update set name = coalesce(accounts.name, excluded.name)
       returning (xmax = 0) as inserted`,
      [ctx.organisationId, e.name, e.siren, e.naf, e.city, e.postalCode],
    );
    if (res.rows[0]?.inserted) entreprisesRetenues += 1;
    else dejaConnues += 1;
  }
  // Pas d'écriture au journal ici : aucune `sources` créée (R41), et l'audit
  // de chaque compte tient déjà dans `accounts.created_at`.
  return { entreprisesRetenues, dejaConnues };
}

export const schemaSirensConnus = z.object({
  sirens: z.array(z.string().min(1)).max(500),
});

/**
 * SIREN parmi ceux donnés déjà présents dans `accounts` de l'organisation —
 * pour annoter un résultat de recherche annuaire AVANT l'ajout (R42, tour de
 * correction 1) : l'écran doit pouvoir dire « déjà dans votre base » sans
 * attendre que l'opérateur clique, plutôt que de laisser croire que toute
 * ligne cochée sera une entreprise neuve.
 */
export async function sirensConnus(ctx: Contexte, entree: unknown): Promise<string[]> {
  exiger(ctx, 'viewer');
  const { sirens } = valider(schemaSirensConnus, entree);
  if (sirens.length === 0) return [];
  const res = await ctx.ex.query<{ siren: string }>(
    `select siren from accounts /* jr:sources_annuaire_connus */
      where organization_id = $1 and siren = any($2::text[])`,
    [ctx.organisationId, sirens],
  );
  return res.rows.map((r) => r.siren);
}

// ---------------------------------------------------------------------------
// ajouterDepuisListe — verse dans la campagne les contacts d'une liste déjà
// constituée (import général, `lists`/`list_members`). Ceux déjà inscrits
// ailleurs (activement) sont protégés par `enrollments_one_active_uidx` (le
// conflit ne fait rien) ; `ignorerDejaContactes` exclut en amont ceux qui ont
// ne serait-ce qu'un historique dans une autre campagne.
// ---------------------------------------------------------------------------

export interface ListeResume {
  readonly id: string;
  readonly nom: string;
  readonly nombreContacts: number;
}

/** Listes existantes de l'organisation, pour le sélecteur du tiroir « Liste existante ». */
export async function listerListesOrganisation(
  ctx: Contexte,
  _entree: unknown,
): Promise<ListeResume[]> {
  exiger(ctx, 'viewer');
  const res = await ctx.ex.query<{ id: string; name: string; n: number }>(
    `select l.id, l.name, count(lm.contact_id)::int as n /* jr:sources_listes_organisation */
       from lists l
       left join list_members lm on lm.list_id = l.id
      where l.organization_id = $1
      group by l.id, l.name
      order by l.created_at desc`,
    [ctx.organisationId],
  );
  return res.rows.map((r) => ({ id: r.id, nom: r.name, nombreContacts: r.n }));
}

export const schemaAjouterDepuisListe = z.object({
  campagneId: z.string().uuid(),
  listId: z.string().uuid(),
  seulementEmailVerifie: z.boolean().default(false),
  ignorerDejaContactes: z.boolean().default(false),
});

export async function ajouterDepuisListe(
  ctx: Contexte,
  entree: unknown,
): Promise<{ ajoutes: number }> {
  exiger(ctx, 'operator');
  const { campagneId, listId, seulementEmailVerifie, ignorerDejaContactes } = valider(
    schemaAjouterDepuisListe,
    entree,
  );
  await verifierCampagne(ctx, campagneId);

  const listeRes = await ctx.ex.query<{ id: string }>(
    `select id from lists /* jr:sources_liste_verifier */ where id = $1 and organization_id = $2`,
    [listId, ctx.organisationId],
  );
  if (listeRes.rowCount === 0) throw new ErreurIntrouvable('Liste');

  const filtreEmail = seulementEmailVerifie
    ? `and c.email_status = 'valid'`
    : `and c.email is not null`;
  const filtreDejaContacte = ignorerDejaContactes
    ? `and not exists (select 1 from enrollments e2 where e2.contact_id = c.id and e2.campaign_id <> $2)`
    : '';

  const candidats = await ctx.ex.query<{ id: string }>(
    `select c.id
       from list_members lm /* jr:sources_liste_candidats */
       join contacts c on c.id = lm.contact_id
      where lm.list_id = $1 and c.organization_id = $3
        -- $2 (la campagne) n'est lu que par le filtre « déjà contactés » : sans cette ligne, Postgres refuse la requête
        -- (« could not determine data type of parameter $2 ») dès que ce filtre est absent, c'est-à-dire par défaut.
        and $2::uuid is not null
        and c.status = 'active'
        ${filtreEmail}
        ${filtreDejaContacte}`,
    [listId, campagneId, ctx.organisationId],
  );

  let ajoutes = 0;
  for (const c of candidats.rows) {
    // Garde dans l'insertion même : le statut lu par `candidats` peut avoir changé depuis (une réponse arrive).
    const res = await ctx.ex.query(
      `insert into enrollments (organization_id, campaign_id, contact_id, list_id, status, current_step, next_action_at, started_at) /* jr:sources_liste_inscrire */
       select $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'active', 0, now(), now()
      where not exists (
         select 1 from contacts where id = $3 and organization_id = $1 and status = 'do_not_contact'
       )
         -- UNE inscription par campagne, quel qu'en soit le statut : voir la garde de l'import CSV ci-dessus.
         and not exists (
           select 1 from enrollments where contact_id = $3 and campaign_id = $2
         )
       on conflict (contact_id) where status in ('active','paused','paused_absence') do nothing`,
      [ctx.organisationId, campagneId, c.id, listId],
    );
    if ((res.rowCount ?? 0) > 0) ajoutes += 1;
  }
  return { ajoutes };
}
