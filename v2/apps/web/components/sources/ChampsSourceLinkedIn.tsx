'use client';

import { CATEGORIES_TAILLE, EXCLUSIONS_INTITULE_PAR_DEFAUT, lireReglageTaille, MIN_COMMERCIAUX_MAX, type CategorieTaille } from '@jay-reach/core';
import { Champ } from '../ui';
import { CaseACocher } from './CaseACocher';

export type TypeLinkedIn =
  | 'linkedin_post_engagers'
  | 'linkedin_competitor_posts'
  | 'linkedin_creator_posts'
  | 'linkedin_keywords'
  | 'linkedin_job_change';

/** État des champs communs aux sous-types LinkedIn, PLUS ceux propres à chacun (en pratique, seuls ceux du sous-type affiché sont lus par `construireConfigLinkedIn`). */
export interface EtatChampsLinkedIn {
  readonly urlPost: string;
  /** Persona de la source d'engageurs : n'a de sens que si la campagne en porte plusieurs. */
  readonly personaId: string;
  readonly garderCommente: boolean;
  readonly garderReagi: boolean;
  readonly pagesConcurrentes: string;
  readonly profilsCreateurs: string;
  readonly sujets: string;
  /** Filtre d'intitulé (issue #164), commun aux cinq types : saisi en texte, stocké en liste. */
  readonly intitulesExclus: string;
  readonly intitulesObligatoires: string;
  /** Réglage « taille d'entreprise » : catégories cochées, et minimum de commerciaux saisi (vide = aucun). */
  readonly taillesCategories: readonly CategorieTaille[];
  readonly minCommerciaux: string;
}

function listeVersTexte(v: unknown): string {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').join(', ') : '';
}
function texteVersListe(t: string): string[] {
  return t
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * État par défaut, ou reconstitué depuis une `config` déjà stockée (édition) —
 * extrait de `TiroirSourceLinkedIn` (tâche 11) pour être réutilisé tel quel
 * par l'assistant (tâche 14, R57) : les deux points d'entrée créent la même
 * forme de source, seul le formulaire autour (tiroir vs étape de l'assistant)
 * diffère.
 */
export function etatChampsLinkedInDepuisConfig(config: Record<string, unknown> = {}): EtatChampsLinkedIn {
  // Le filtre d'intitulé n'est pré-rempli QU'À LA CRÉATION (config vide). Une source existante
  // qui n'en porte pas n'en reçoit pas en ouvrant son tiroir : on ne change pas le comportement
  // d'une source qui tourne parce que quelqu'un a cliqué « Modifier ». Elle reste vide, et
  // l'opérateur l'arme s'il le veut.
  const creation = Object.keys(config).length === 0;
  const exclusions = (config.exclusions ?? {}) as { intitulesExclus?: unknown; intitulesObligatoires?: unknown };
  const exclusDefaut = creation ? EXCLUSIONS_INTITULE_PAR_DEFAUT.join(', ') : '';
  return {
    urlPost: typeof config.urlPost === 'string' ? config.urlPost : '',
    personaId: typeof config.personaId === 'string' ? config.personaId : '',
    garderCommente: Array.isArray(config.garder) ? config.garder.includes('commente') : true,
    garderReagi: Array.isArray(config.garder) ? config.garder.includes('reagi') : true,
    pagesConcurrentes: listeVersTexte(config.pagesConcurrentes),
    profilsCreateurs: listeVersTexte(config.profilsCreateurs),
    sujets: listeVersTexte(config.sujets),
    intitulesExclus: Array.isArray(exclusions.intitulesExclus)
      ? listeVersTexte(exclusions.intitulesExclus)
      : exclusDefaut,
    intitulesObligatoires: listeVersTexte(exclusions.intitulesObligatoires),
    taillesCategories: lireReglageTaille(config)?.categories ?? [],
    minCommerciaux: String(lireReglageTaille(config)?.minCommerciaux ?? ''),
  };
}

/**
 * Le bloc `exclusions` de la `config`, commun aux cinq types. Omis quand les deux listes sont
 * vides : une clé `{intitulesExclus: [], intitulesObligatoires: []}` stockée partout n'apporterait
 * rien et ferait croire, en relisant la base, qu'un filtre est posé.
 */
function exclusionsDe(etat: EtatChampsLinkedIn): Record<string, unknown> {
  const intitulesExclus = texteVersListe(etat.intitulesExclus);
  const intitulesObligatoires = texteVersListe(etat.intitulesObligatoires);
  if (intitulesExclus.length === 0 && intitulesObligatoires.length === 0) return {};
  return { exclusions: { intitulesExclus, intitulesObligatoires } };
}

/** Le minimum de commerciaux saisi est-il inexploitable ? Vide = aucun minimum (valide) ; sinon un entier entre 0 et la borne du serveur. */
export function minCommerciauxInvalide(saisie: string): boolean {
  const s = saisie.trim();
  if (s === '') return false;
  if (!/^\d+$/.test(s)) return true;
  const n = Number(s);
  return !Number.isSafeInteger(n) || n > MIN_COMMERCIAUX_MAX;
}

/**
 * Le réglage `taille` de la `config`, commun aux cinq types. Omis quand aucun critère n'est posé :
 * les quatre catégories cochées ne filtrent rien (elles valent « toutes »), et un minimum vide,
 * nul ou non entier vaut « aucun minimum » (jamais 0 en base : le schéma exige 1 au moins).
 */
function tailleDe(etat: EtatChampsLinkedIn): Record<string, unknown> {
  const categories = CATEGORIES_TAILLE.filter((c) => etat.taillesCategories.includes(c));
  const saisie = etat.minCommerciaux.trim();
  const minimum = /^\d+$/.test(saisie) ? Number(saisie) : 0;
  const reglage: { categories?: CategorieTaille[]; minCommerciaux?: number } = {};
  if (categories.length > 0 && categories.length < CATEGORIES_TAILLE.length) reglage.categories = categories;
  if (minimum >= 1) reglage.minCommerciaux = minimum;
  return Object.keys(reglage).length === 0 ? {} : { taille: reglage };
}

/** Construit la `config` envoyée à `creerSource`/`modifierSource` (schémas `configLinkedIn*`, `packages/core/src/fonctions/sources.ts`) : uniquement les clés du sous-type choisi, jamais celles des trois autres. */
export function construireConfigLinkedIn(providerId: TypeLinkedIn, etat: EtatChampsLinkedIn): Record<string, unknown> {
  switch (providerId) {
    case 'linkedin_post_engagers': {
      const garder: string[] = [];
      if (etat.garderCommente) garder.push('commente');
      if (etat.garderReagi) garder.push('reagi');
      // Ni compte ni cadence : l'exécution est côté serveur, le post suffit.
      return { urlPost: etat.urlPost, garder, ...exclusionsDe(etat), ...tailleDe(etat), ...(etat.personaId ? { personaId: etat.personaId } : {}) };
    }
    case 'linkedin_competitor_posts': {
      // Mêmes besoins que le post : c'est le même collecteur d'engageurs derrière, seule la
      // façon de trouver les posts change. Ni compte ni cadence : l'exécution est côté serveur.
      const garder: string[] = [];
      if (etat.garderCommente) garder.push('commente');
      if (etat.garderReagi) garder.push('reagi');
      return {
        pagesConcurrentes: texteVersListe(etat.pagesConcurrentes),
        garder,
        ...exclusionsDe(etat), ...tailleDe(etat),
        ...(etat.personaId ? { personaId: etat.personaId } : {}),
      };
    }
    case 'linkedin_creator_posts': {
      // Même collecteur d'engageurs que le concurrent : seule l'entrée change (des profils).
      const garder: string[] = [];
      if (etat.garderCommente) garder.push('commente');
      if (etat.garderReagi) garder.push('reagi');
      return {
        profilsCreateurs: texteVersListe(etat.profilsCreateurs),
        garder,
        ...exclusionsDe(etat), ...tailleDe(etat),
        ...(etat.personaId ? { personaId: etat.personaId } : {}),
      };
    }
    case 'linkedin_keywords':
      // Même collecteur côté serveur : ni compte ni cadence, des mots-clés et le persona.
      return { sujets: texteVersListe(etat.sujets), ...exclusionsDe(etat), ...tailleDe(etat), ...(etat.personaId ? { personaId: etat.personaId } : {}) };
    case 'linkedin_job_change':
      // Aucun réglage propre : la source relit les contacts déjà connus, au rythme des plafonds.
      return { ...exclusionsDe(etat), ...tailleDe(etat), ...(etat.personaId ? { personaId: etat.personaId } : {}) };
  }
}

/** Champ requis du sous-type (en plus du compte LinkedIn, commun aux trois autres) rempli — condition d'activation du bouton d'enregistrement. */
/** `nbPersonas` : personas de la campagne ; au-delà d'un, le persona de la source est obligatoire (règle serveur de `creerSource`). */
export function champsLinkedInValides(providerId: TypeLinkedIn, etat: EtatChampsLinkedIn, nbPersonas = 0): boolean {
  switch (providerId) {
    case 'linkedin_post_engagers':
      return (
        etat.urlPost.trim().length > 0 &&
        (etat.garderCommente || etat.garderReagi) &&
        (nbPersonas <= 1 || etat.personaId.length > 0)
      );
    case 'linkedin_competitor_posts':
      return (
        texteVersListe(etat.pagesConcurrentes).length > 0 &&
        (etat.garderCommente || etat.garderReagi) &&
        (nbPersonas <= 1 || etat.personaId.length > 0)
      );
    case 'linkedin_creator_posts':
      return (
        texteVersListe(etat.profilsCreateurs).length > 0 &&
        (etat.garderCommente || etat.garderReagi) &&
        (nbPersonas <= 1 || etat.personaId.length > 0)
      );
    case 'linkedin_keywords':
      return texteVersListe(etat.sujets).length > 0 && (nbPersonas <= 1 || etat.personaId.length > 0);
    case 'linkedin_job_change':
      return nbPersonas <= 1 || etat.personaId.length > 0;
  }
}

export interface ChampsSourceLinkedInLibelles {
  readonly postUrl: string;
  readonly keepPeople: string;
  readonly commented: string;
  readonly reacted: string;
  readonly postOneCampaign: string;
  readonly competitorPages: string;
  readonly competitorPagesHint: string;
  readonly creatorProfiles: string;
  readonly creatorProfilesHint: string;
  readonly topics: string;
  readonly topicsHint: string;
  readonly jobChangeHint: string;
  /** Filtre d'intitulé (issue #164) : les deux listes et leurs aides, communes aux cinq types. */
  readonly excludedTitles: string;
  readonly excludedTitlesHint: string;
  readonly requiredTitles: string;
  readonly requiredTitlesHint: string;
  /** Réglage « taille d'entreprise » : absent, la section n'est pas affichée (l'assistant de création ne la porte pas). */
  readonly taille?: {
    readonly titre: string;
    readonly categories: Readonly<Record<CategorieTaille, string>>;
    readonly minCommerciaux: string;
    /** Message affiché sous le champ quand le minimum saisi n'est pas un entier positif. */
    readonly minCommerciauxInvalide: string;
    readonly aide: string;
  };
  /** Seulement si `personas` est fourni (campagne à plusieurs personas). */
  readonly persona?: string;
  readonly personaChoisir?: string;
}

export interface PersonaChoix {
  readonly id: string;
  readonly nom: string;
}

export interface ChampsSourceLinkedInProps {
  readonly providerId: TypeLinkedIn;
  readonly etat: EtatChampsLinkedIn;
  readonly onChange: (patch: Partial<EtatChampsLinkedIn>) => void;
  readonly disabled?: boolean;
  readonly libelles: ChampsSourceLinkedInLibelles;
  /** Personas de la campagne : la liste de choix n'apparaît que s'il y en a plusieurs. */
  readonly personas?: readonly PersonaChoix[];
  /** Préfixe des `id` de champ (tour de correction 2, R66) — utile si jamais deux instances se retrouvent sur la même page ; les deux appelants actuels (tiroir tâche 11, assistant tâche 14) n'en ont chacun qu'une, le défaut suffit. */
  readonly idPrefix?: string;
}

/**
 * Champs propres aux cinq sous-types LinkedIn (maquette
 * `tiroir-source-linkedin.html`) — partie PURE (valeur/onChange) extraite de
 * `TiroirSourceLinkedIn` pour être réutilisée par l'assistant de création de
 * campagne (R57) sans copie : ni tiroir, ni bouton d'enregistrement, ni appel
 * serveur — l'appelant garde la main sur son propre nom de source, sa cadence
 * et son mode de soumission.
 */
export function ChampsSourceLinkedIn({
  providerId,
  etat,
  onChange,
  disabled,
  libelles,
  personas = [],
  idPrefix = 'linkedin',
}: ChampsSourceLinkedInProps) {
  // « Qui garder » et le persona valent pour les deux sources d'engageurs : c'est le même
  // collecteur, et le même jugement derrière.
  const quiGarder = (
    <div>
      <span className="jr-libelle">{libelles.keepPeople}</span>
      <CaseACocher coche={etat.garderCommente} onChange={(v) => onChange({ garderCommente: v })}>
        {libelles.commented}
      </CaseACocher>
      <CaseACocher coche={etat.garderReagi} onChange={(v) => onChange({ garderReagi: v })}>
        {libelles.reacted}
      </CaseACocher>
    </div>
  );
  const choixPersona =
    personas.length > 1 ? (
      <Champ libelle={libelles.persona ?? ''} id={`${idPrefix}-persona`}>
        <select
          id={`${idPrefix}-persona`}
          name="personaId"
          value={etat.personaId}
          onChange={(e) => onChange({ personaId: e.target.value })}
          disabled={disabled}
          required
        >
          <option value="">{libelles.personaChoisir ?? ''}</option>
          {personas.map((p) => (
            <option key={p.id} value={p.id}>
              {p.nom}
            </option>
          ))}
        </select>
      </Champ>
    ) : null;

  // Filtre d'intitulé : le même bloc pour les cinq types, parce que la question est la même —
  // qui écarter avant de payer un scoring. Posé APRÈS les champs propres au type et avant le
  // persona : on décrit d'abord d'où viennent les gens, puis qui on refuse parmi eux.
  const filtreIntitule = (
    <div className="jr-bloc-filtre">
      {/* Un `textarea` et non un `input` : la liste par défaut fait treize termes, soit 178
          caractères. Mesuré dans un navigateur, un champ d'une ligne n'en montrait que le tiers
          (434 px de visible pour 1150 px de texte) — l'opérateur ne pouvait pas relire sa propre
          liste sans la faire défiler à l'aveugle, donc pas la corriger. */}
      <Champ libelle={libelles.excludedTitles} id={`${idPrefix}-intitules-exclus`}>
        <textarea
          id={`${idPrefix}-intitules-exclus`}
          name="intitulesExclus"
          rows={3}
          value={etat.intitulesExclus}
          onChange={(e) => onChange({ intitulesExclus: e.target.value })}
          disabled={disabled}
          placeholder="open to work, freelance, stagiaire"
        />
      </Champ>
      <p className="jr-aide">{libelles.excludedTitlesHint}</p>
      <Champ libelle={libelles.requiredTitles} id={`${idPrefix}-intitules-obligatoires`}>
        <textarea
          id={`${idPrefix}-intitules-obligatoires`}
          name="intitulesObligatoires"
          rows={2}
          value={etat.intitulesObligatoires}
          onChange={(e) => onChange({ intitulesObligatoires: e.target.value })}
          disabled={disabled}
          placeholder="directeur, responsable, head of"
        />
      </Champ>
      <p className="jr-aide">{libelles.requiredTitlesHint}</p>
    </div>
  );

  const libTaille = libelles.taille;
  const idAideTaille = `${idPrefix}-taille-aide`;
  const idErreurTaille = `${idPrefix}-taille-erreur`;
  const minInvalide = minCommerciauxInvalide(etat.minCommerciaux);
  const reglageTaille = libTaille ? (
    <div className="jr-bloc-filtre">
      <span className="jr-libelle">{libTaille.titre}</span>
      {CATEGORIES_TAILLE.map((c) => (
        <CaseACocher
          key={c}
          coche={etat.taillesCategories.includes(c)}
          onChange={(v) =>
            onChange({
              taillesCategories: v ? [...etat.taillesCategories, c] : etat.taillesCategories.filter((x) => x !== c),
            })
          }
        >
          {libTaille.categories[c]}
        </CaseACocher>
      ))}
      <Champ libelle={libTaille.minCommerciaux} id={`${idPrefix}-taille-min`}>
        <input
          id={`${idPrefix}-taille-min`}
          name="minCommerciaux"
          type="text"
          inputMode="numeric"
          value={etat.minCommerciaux}
          onChange={(e) => onChange({ minCommerciaux: e.target.value })}
          disabled={disabled}
          aria-invalid={minInvalide || undefined}
          aria-describedby={minInvalide ? `${idAideTaille} ${idErreurTaille}` : idAideTaille}
        />
      </Champ>
      {minInvalide && (
        <p className="jr-aide-erreur" id={idErreurTaille} role="alert">
          {libTaille.minCommerciauxInvalide}
        </p>
      )}
      <p className="jr-aide" id={idAideTaille}>
        {libTaille.aide}
      </p>
    </div>
  ) : null;

  return (
    <>
      {providerId === 'linkedin_post_engagers' && (
        <>
          <Champ libelle={libelles.postUrl} id={`${idPrefix}-post-url`}>
            <input
              id={`${idPrefix}-post-url`}
              name="urlPost"
              value={etat.urlPost}
              onChange={(e) => onChange({ urlPost: e.target.value })}
              disabled={disabled}
              placeholder="https://www.linkedin.com/posts/…"
            />
          </Champ>
          {quiGarder}
          <p className="jr-aide">{libelles.postOneCampaign}</p>
          {filtreIntitule}
{reglageTaille}
          {choixPersona}
        </>
      )}
      {providerId === 'linkedin_competitor_posts' && (
        <>
          <Champ libelle={libelles.competitorPages} id={`${idPrefix}-competitor-pages`}>
            <input
              id={`${idPrefix}-competitor-pages`}
              name="pagesConcurrentes"
              value={etat.pagesConcurrentes}
              onChange={(e) => onChange({ pagesConcurrentes: e.target.value })}
              disabled={disabled}
              placeholder="https://www.linkedin.com/company/…"
            />
          </Champ>
          <p className="jr-aide">{libelles.competitorPagesHint}</p>
          {quiGarder}
          {filtreIntitule}
{reglageTaille}
          {choixPersona}
        </>
      )}
      {providerId === 'linkedin_creator_posts' && (
        <>
          <Champ libelle={libelles.creatorProfiles} id={`${idPrefix}-creator-profiles`}>
            <input
              id={`${idPrefix}-creator-profiles`}
              name="profilsCreateurs"
              value={etat.profilsCreateurs}
              onChange={(e) => onChange({ profilsCreateurs: e.target.value })}
              disabled={disabled}
              placeholder="https://www.linkedin.com/in/…"
            />
          </Champ>
          <p className="jr-aide">{libelles.creatorProfilesHint}</p>
          {quiGarder}
          {filtreIntitule}
{reglageTaille}
          {choixPersona}
        </>
      )}
      {providerId === 'linkedin_keywords' && (
        <>
          <Champ libelle={libelles.topics} id={`${idPrefix}-topics`}>
            <input
              id={`${idPrefix}-topics`}
              name="sujets"
              value={etat.sujets}
              onChange={(e) => onChange({ sujets: e.target.value })}
              disabled={disabled}
              placeholder="CRM commercial, pipe de vente"
            />
          </Champ>
          <p className="jr-aide">{libelles.topicsHint}</p>
          {filtreIntitule}
{reglageTaille}
          {choixPersona}
        </>
      )}
      {providerId === 'linkedin_job_change' && (
        <>
          <p className="jr-aide">{libelles.jobChangeHint}</p>
          {filtreIntitule}
{reglageTaille}
          {choixPersona}
        </>
      )}
    </>
  );
}
