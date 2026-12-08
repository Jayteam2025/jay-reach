/**
 * Handler de la file `linkedin.collecte` (lot 4a, tâche 7).
 *
 * Il orchestre, il n'écrit aucun contact : chaque personne part chez
 * `enregistrerEngageur` (tâche 6), seule à connaître le chemin « personne ».
 *
 * Ordre imposé, et chacun de ces points a une raison :
 *  1. le canal doit être explicitement autorisé (`JAY_REACH_LINKEDIN`) ;
 *  2. la session doit être `active` — on relit son état AVANT toute requête, pas
 *     celui qu'on avait au moment d'enfiler le job ;
 *  3. la sortie se relève AVANT d'ouvrir LinkedIn : l'écho d'IP part d'une page
 *     neutre, la CSP de LinkedIn le bloquerait depuis ses propres pages ;
 *  4. le verrou se prend ensuite, pour qu'un second passage ne conduise pas le
 *     même navigateur ;
 *  5. les plafonds se calculent avant la première requête.
 *
 * La file est en `retryLimit: 0` (`queues.ts`) : rien de ce qui échoue ici n'est
 * rejoué tout seul. Un passage qui a fâché LinkedIn ne doit pas y retourner
 * automatiquement.
 *
 * Aucun secret, aucune URL de proxy dans un message : seuls le type d'erreur et
 * l'IP observée sont consignés.
 */
import { DatabaseError, type Pool } from 'pg';
import {
  bloquerSessionLinkedIn,
  compterPostsLinkedInDuJour,
  compterRequetesLinkedIn,
  jourCourantDansFuseau,
  lireFuseauLinkedIn,
  lirePlafondLinkedIn,
  lireSessionLinkedIn,
  marquerCollecteLinkedIn,
  notifier,
  prendreVerrouLinkedIn,
  tracerRequeteLinkedIn,
  compterVisitesProfilLinkedIn,
  type Contexte,
  type Sortie,
} from '@jay-reach/core';
import { controlerSortie } from '../linkedin/controle-sortie.js';
import { ErreurCollecte, delaiAleatoire, lireEngageurs, type ArretCollecte, type Budget, type Friction } from '../linkedin/engageurs.js';
import { auteurAvecRepli, type AuteurDePost } from '../linkedin/fiche-post.js';
import { enregistrerFichePost, fenetreValidationPost } from '../linkedin/posts-fiches.js';
import { trouverPostsDePage, urlDePost } from '../linkedin/posts.js';
import { arriverSurLeFil, identifiantDeProfil, lireProfil, trouverPostsDeProfil } from '../linkedin/profils.js';
import { lirePostsTraites, marquerPostTraite } from '../linkedin/posts-traites.js';
import { arriverSurLaRecherche, chercherPersonnes, RECHERCHE_SANS_REPONSE } from '../linkedin/recherche.js';
import { TYPES_LINKEDIN_COLLECTES, lienProfilDeduit, exclusionsSource, type ExclusionsIntitule } from '@jay-reach/core';
import {
  adresseDeduite,
  engageurSchema,
  enregistrerChangementDePoste,
  enregistrerEngageur,
  enregistrerPersonne,
  identiteDeRecherche,
  normaliserIntitule,
  prefixeDeRecherche,
  sqlAdresseResolvable,
  type FragmentSql,
  type IssueEngageur,
} from './post-engagement.js';
import { frictionBloqueLaSession } from '../linkedin/envoi.js';
import type { Pilote } from '../linkedin/navigateur.js';

/** Charge utile de la file. Le passage est ouvert par le producteur : c'est lui qui a décidé de collecter. */
export interface CollecteLinkedInJob {
  readonly organizationId: string;
  readonly sourceId: string;
  readonly sourceRunId: string;
}

/** Tout ce que le handler touche hors base, injecté pour que le harnais Postgres puisse le jouer sans LinkedIn. */
export interface DependancesCollecte {
  readonly pool: Pool;
  readonly env: Record<string, string | undefined>;
  ouvrirNavigateur(): Promise<Pilote>;
  releverSortie(pilote: Pilote): Promise<Sortie>;
  pause(ms: number): Promise<void>;
}

/**
 * Durée du verrou LinkedIn. Elle DOIT rester sous `SOURCE_RUN_TIMEOUT_MIN`
 * (30 min, `db.ts`) : au-delà, un passage que `closeStaleSourceRuns` a déclaré
 * mort garderait encore son verrou et bloquerait tous les suivants. Dix minutes
 * couvrent largement le pire cas réel — soixante requêtes (le plafond horaire
 * par défaut) espacées de six secondes font six minutes.
 */
export const DUREE_VERROU_COLLECTE_MS = 10 * 60_000;

/** Fenêtre glissante du plafond horaire : la dernière heure, pas l'heure en cours. */
const UNE_HEURE_MS = 3_600_000;

/**
 * Un post à lire. Deux formes, parce que la source ne donne pas la même chose : en mode `post`
 * l'opérateur a collé une ADRESSE (`url`), en modes `pages` et `profils` le trouveur rend des URN
 * (`urn`), que la mémoire des posts traités garde telles quelles. `auteurConnu` n'est renseigné
 * que quand la source en connaît l'auteur par construction : la page, ou le profil, dont on lit
 * les posts.
 */
export type PostALire = {
  readonly forme: 'url' | 'urn';
  readonly valeur: string;
  readonly auteurConnu: AuteurDePost | null;
};

/** Fenêtre glissante du plafond de visites de profil : sept jours, comme les plafonds d'envoi. */
const SEPT_JOURS_MS = 7 * 24 * UNE_HEURE_MS;

export const MSG = {
  canal: 'Le canal LinkedIn serveur est désactivé (JAY_REACH_LINKEDIN).',
  session: 'La session LinkedIn n’est pas active : reconnectez le compte.',
  source: 'Cette source d’engageurs n’est reliée à aucune campagne active.',
  persona: 'La campagne porte plusieurs personas : choisissez celui de la source.',
  sortie: 'Le navigateur est sorti par une adresse inattendue : collecte annulée.',
  verrou: 'Un autre passage conduit déjà le navigateur LinkedIn.',
  navigateur: 'Le navigateur LinkedIn est injoignable : vérifiez le conteneur et sa configuration.',
  releve: 'Impossible de relever l’IP de sortie du navigateur : le proxy ne répond pas.',
  plafond_posts: 'Plafond de posts du jour atteint.',
  plafond_requetes: 'Plafond de requêtes de l’heure atteint.',
  plafond_personnes: 'Plafond de personnes par passage atteint : le reste n’a pas été enregistré.',
  plafond_visites:
    'Plafond de visites de profil de la semaine atteint : LinkedIn limite surtout ces vues, le passage s’est arrêté pour protéger le compte. Il reprendra quand des visites sortiront de la fenêtre de sept jours.',
  defi: 'LinkedIn demande une vérification : collecte arrêtée.',
  cookie_refuse: 'LinkedIn a refusé la session : collecte arrêtée.',
  liste_vide: 'Le post annonce des réactions mais LinkedIn n’en livre aucune : collecte arrêtée.',
  post_introuvable: 'Post introuvable, supprimé ou privé : vérifiez l’adresse.',
  pages_absentes: 'Aucune page de concurrent n’est renseignée : ajoutez-en une à la source.',
  profils_absents: 'Aucun profil de créateur n’est renseigné : ajoutez-en un à la source.',
  rien_de_neuf: 'Aucun post nouveau à lire sur ces pages ou ces profils : tout a déjà été collecté.',
  mots_cles_absents: 'Aucun mot-clé n’est renseigné : ajoutez-en à la source.',
  recherche_vide: 'La recherche ne livre aucune personne nouvelle pour ces mots-clés.',
  aucun_a_relire: 'Aucun contact à relire : aucun contact de l’organisation n’a d’adresse LinkedIn lisible.',
  profils_tous_illisibles:
    'Aucun des profils relus n’a livré d’intitulé : la page LinkedIn a probablement changé de forme. Rien n’a été enregistré.',
  changements_invraisemblables:
    'Presque tous les profils relus semblent avoir changé de poste : la page LinkedIn a probablement changé de forme. Rien n’a été enregistré.',
} as const;

/**
 * En deçà de ce nombre de profils lus, la proportion ne veut rien dire : deux changements sur
 * deux arrivent pour de vrai.
 */
const PROFILS_POUR_JUGER = 5;

/**
 * La part de changements à partir de laquelle un passage est refusé (l'égalité refuse aussi). Un changement de poste est
 * rare, même sur des fiches anciennes ; au-dessus de ce seuil, ce n'est plus la réalité qu'on
 * lit, c'est une page dont la forme a bougé.
 */
const PART_CHANGEMENTS_SUSPECTE = 0.8;

const TITRE_ARRET = 'Collecte LinkedIn arrêtée';

interface Bilan {
  requetes: number;
  vus: number;
  nouveaux: number;
  doublons: number;
  dejaEnCampagne: number;
  /** Profils que la réponse Voyager n'a pas renseignés assez pour être exploitables. */
  ignores: number;
  /** Personnes laissées de côté parce qu'elles figurent sur la liste de suppression : un fait qu'on peut avoir à démontrer. */
  opposes: number;
  /** Personnes écartées à la collecte par le filtre d'intitulé de la source, avant tout scoring (issue #164). */
  ecartesFiltre: number;
  /** Parmi les nouvelles, celles enregistrées sous une adresse déduite de l'URN (ni cherchable ni enrichissable). */
  adressesDeduites: number;
  /** Le passage s'est arrêté sur le plafond de personnes enregistrées par passage. */
  plafondPersonnes: boolean;
  /** Visites de profil émises par CE passage : elles se retranchent du plafond de la semaine. */
  visitesProfil: number;
  /** Le passage s'est arrêté, ou a renoncé à des profils, sur le plafond de visites de la semaine. */
  plafondVisites: boolean;
  /**
   * Combien de posts ce passage a réellement ouverts.
   *
   * C'est ce que `compterPostsLinkedInDuJour` additionne pour borner le plafond du jour. Compter
   * les passages au lieu des posts laissait passer N(N+1)/2 posts pour un plafond de N.
   */
  posts: number;
}

const bilanVierge = (): Bilan => ({
  requetes: 0,
  vus: 0,
  nouveaux: 0,
  doublons: 0,
  dejaEnCampagne: 0,
  ignores: 0,
  opposes: 0,
  ecartesFiltre: 0,
  adressesDeduites: 0,
  plafondPersonnes: false,
  visitesProfil: 0,
  plafondVisites: false,
  posts: 0,
});

/**
 * Cinq sources, un seul collecteur.
 *
 * `changement` : aucune découverte. On relit, par roulement, le profil de contacts DÉJÀ connus et
 * on compare l'intitulé ; un intitulé qui a changé réveille la personne (`enregistrerChangementDePoste`).
 *
 * `recherche` : aucun post. L'opérateur donne des mots-clés, on cherche des PERSONNES et on les
 * enregistre directement, sous leur nom public.
 *
 * `post` : l'opérateur donne le post, on lit ses engageurs. `pages` : l'opérateur donne des pages
 * concurrentes, on CHERCHE leurs posts, puis on lit les engageurs de chacun. `profils` : même
 * chose avec des profils de personnes. La lecture des engageurs est identique — c'est la façon
 * de trouver les posts qui diffère.
 */
type ConfigCollecte = {
  readonly garder: string[];
  readonly campagne: { id: string; personaId: string };
  /** Filtre d'intitulé de la source ; `{}` quand elle n'en porte pas ou que la valeur stockée est illisible. */
  readonly exclusions: ExclusionsIntitule;
} & (
  | { readonly mode: 'post'; readonly urlPost: string }
  | { readonly mode: 'pages' | 'profils'; readonly entrees: string[] }
  | { readonly mode: 'recherche'; readonly entrees: string[] }
  | { readonly mode: 'changement' }
);

/**
 * La source, sa campagne ACTIVE et le persona qui jugera les personnes.
 *
 * Même règle de résolution que le scoring (`score.ts`, `JOINTURE_PERSONA`) : le
 * persona que la source porte, à défaut l'unique persona de la campagne. Les
 * deux doivent s'accorder, sinon le contact serait créé avec un persona et jugé
 * avec la consigne d'un autre.
 *
 * `null` si rien ne correspond : source inconnue, d'un autre type, ou reliée à
 * aucune campagne active (une campagne en brouillon ne collecte pas).
 */
async function lireConfigCollecte(pool: Pool, job: CollecteLinkedInJob): Promise<ConfigCollecte | { erreur: string } | null> {
  const res = await pool.query<{
    config: Record<string, unknown> | null;
    campagne_id: string;
    personas: string[] | null;
  }>(
    `select so.config, c.id as campagne_id, /* jr:linkedin_collecte_source */
            case when jsonb_typeof(c.entry_rules -> 'personas') = 'array'
                 then array(select jsonb_array_elements_text(c.entry_rules -> 'personas'))
                 else null end as personas
       from sources so
       join campaign_sources cs on cs.source_id = so.id
       join campaigns c on c.id = cs.campaign_id
      where so.id = $2 and so.organization_id = $1
        and so.provider_id is distinct from 'manual'
        and so.config->>'sourceType' = any($3::text[])
        and c.status = 'active'
      limit 1`,
    [job.organizationId, job.sourceId, TYPES_LINKEDIN_COLLECTES],
  );
  const ligne = res.rows[0];
  if (!ligne) return null;
  const config = ligne.config ?? {};
  const garder = Array.isArray(config.garder) ? config.garder.map((g) => String(g)) : [];
  const personas = ligne.personas ?? [];
  const brut = typeof config.personaId === 'string' && config.personaId.length > 0 ? config.personaId : null;
  const personaId = brut ?? (personas.length === 1 ? personas[0] : null);
  if (personaId === undefined || personaId === null) return { erreur: MSG.persona };
  const campagne = { id: ligne.campagne_id, personaId };
  // Donnée stockée en jsonb : validée à la lecture. Illisible = pas de filtre, jamais un passage
  // arrêté : la source est ouverte à tous plutôt que bloquée sur une liste qu'on ne sait pas lire.
  const lues = exclusionsSource.safeParse(config.exclusions ?? {});
  const exclusions: ExclusionsIntitule = lues.success ? lues.data : {};

  if (config.sourceType === 'linkedin_job_change') return { mode: 'changement', garder, campagne, exclusions };
  if (config.sourceType === 'linkedin_keywords') {
    const entrees = (Array.isArray(config.sujets) ? config.sujets : []).map((v) => String(v).trim()).filter((v) => v.length > 0);
    if (entrees.length === 0) return { erreur: MSG.mots_cles_absents };
    return { mode: 'recherche', entrees, garder, campagne, exclusions };
  }
  if (config.sourceType === 'linkedin_competitor_posts' || config.sourceType === 'linkedin_creator_posts') {
    const profils = config.sourceType === 'linkedin_creator_posts';
    const brutes = profils ? config.profilsCreateurs : config.pagesConcurrentes;
    const entrees = (Array.isArray(brutes) ? brutes : []).map((v) => String(v).trim()).filter((v) => v.length > 0);
    if (entrees.length === 0) return { erreur: profils ? MSG.profils_absents : MSG.pages_absentes };
    return { mode: profils ? 'profils' : 'pages', entrees, garder, campagne, exclusions };
  }
  const urlPost = typeof config.urlPost === 'string' ? config.urlPost.trim() : '';
  if (urlPost.length === 0) return { erreur: MSG.post_introuvable };
  return { mode: 'post', urlPost, garder, campagne, exclusions };
}


/**
 * Les noms publics déjà enregistrés pour cette source sous ces mots-clés.
 *
 * Une personne trouvée par recherche n'a pas de post : son identité est son nom public, que
 * `identiteDeRecherche` écrit dans `signals.external_id` derrière les mots-clés normalisés. Lire
 * ces signaux évite une seconde mémoire (comme `linkedin_posts_traites` pour les posts) qui
 * pourrait diverger de ce qui est réellement enregistré. Une personne écartée par le scoring n'y
 * figure plus (son signal est effacé) : elle revient, et `enregistrerPersonne` la reconnaît.
 */
async function lireNomsPublicsEnregistres(
  pool: Pool,
  job: CollecteLinkedInJob,
  motsCles: string,
): Promise<Set<string>> {
  const prefixe = prefixeDeRecherche(motsCles);
  const res = await pool.query<{ external_id: string }>(
    `select external_id from signals /* jr:linkedin_collecte_recherche_vus */
      where organization_id = $1 and source_id = $2 and kind = 'people_search'::signal_kind
        and left(external_id, $4::int) = $3`,
    [job.organizationId, job.sourceId, prefixe, prefixe.length],
  );
  return new Set(res.rows.map((r) => r.external_id.slice(prefixe.length)));
}

/** Un contact à relire : de quoi comparer son intitulé, et de quoi aller le chercher. */
interface ContactARelire {
  readonly id: string;
  readonly urlProfil: string;
  readonly intitule: string | null;
  /**
   * `false` tant que ce profil n'a JAMAIS été lu sur LinkedIn. L'intitulé que porte la fiche
   * vient alors d'ailleurs — de l'enrichissement, d'un import — et ne se compare pas à ce que
   * LinkedIn affiche.
   */
  readonly dejaLuSurLinkedIn: boolean;
}

/**
 * Les contacts à relire, en rotation : ceux qu'on n'a jamais relus d'abord, puis le moins
 * récemment relu (`contacts_linkedin_a_verifier_idx`, même ordre).
 *
 * Une adresse DÉDUITE d'un URN ne mène à aucune page lisible (`sqlAdresseResolvable`, la même
 * définition que l'enrichissement) : la relire coûterait une requête pour rien, et sa place dans
 * la rotation serait prise sans jamais avancer. Une personne sur la liste de suppression n'est pas
 * relue non plus : lire son profil pour la réveiller serait la traiter, comme `enregistrerPersonne`
 * le refuse dès la collecte.
 */
async function lireContactsARelire(pool: Pool, job: CollecteLinkedInJob, limite: number): Promise<ContactARelire[]> {
  const res = await pool.query<{
    id: string;
    linkedin_url: string;
    job_title: string | null;
    linkedin_verifie_le: string | null;
  }>(
    `select c.id, c.linkedin_url, c.job_title, c.linkedin_verifie_le /* jr:linkedin_collecte_a_relire */
       from contacts c
      where c.organization_id = $1
        and c.linkedin_url is not null
        and ${sqlAdresseResolvable('c' as FragmentSql, '$3' as FragmentSql)}
        and not exists (
          select 1 from suppressions su
           where su.organization_id = c.organization_id and su.scope = 'linkedin'
             and (su.expires_at is null or su.expires_at > now())
             and app.url_linkedin_normalisee(su.value) = app.url_linkedin_normalisee(c.linkedin_url))
      order by c.linkedin_verifie_le nulls first, c.id
      limit $2`,
    [job.organizationId, limite, lienProfilDeduit('')],
  );
  return res.rows.map((r) => ({
    id: r.id,
    urlProfil: r.linkedin_url,
    intitule: r.job_title,
    dejaLuSurLinkedIn: r.linkedin_verifie_le !== null,
  }));
}

/**
 * Pose `linkedin_verifie_le` : TOUJOURS, qu'il y ait eu changement, aucun changement ou une lecture
 * ratée. Sans cela la rotation resterait collée sur les mêmes profils (ceux qu'on ne sait pas lire
 * en tête) et n'atteindrait jamais les suivants. `enregistrerChangementDePoste` ne le pose que dans
 * le cas `change` ; c'est ici que les autres cas le reçoivent.
 *
 * `intituleLu` : quand le contact n'avait aucun intitulé connu, l'intitulé lu devient sa référence
 * (sans rien déclarer : voir l'appelant). Un intitulé déjà connu n'est jamais écrasé ici.
 *
 * `remplacer` fait exception, et sert au PREMIER passage LinkedIn sur une fiche : l'intitulé
 * qu'elle portait venait d'ailleurs (enrichissement, import) et ne se compare pas à ce que
 * LinkedIn affiche. Il faut donc le remplacer par la valeur lue pour que la comparaison du
 * passage suivant porte sur deux lectures de la MÊME source. Mesuré le 12/10 sur cinq fiches :
 * « Responsable RH région » contre « Responsable RH région Rhône-Alpes chez Chausson Matériaux »,
 * quatre écarts de ce genre sur cinq, et pas un seul vrai changement de poste.
 */
export async function marquerContactVerifie(
  pool: Pool,
  job: CollecteLinkedInJob,
  contactId: string,
  intituleLu: string | null,
  remplacer = false,
): Promise<void> {
  await pool.query(
    `update contacts /* jr:linkedin_collecte_verifie */
        set linkedin_verifie_le = now(),
            job_title = case when $4
                             then coalesce(nullif(btrim($3), ''), job_title)
                             else coalesce(nullif(btrim(job_title), ''), nullif(btrim($3), '')) end
      where id = $2 and organization_id = $1`,
    [job.organizationId, contactId, intituleLu, remplacer],
  );
}

/**
 * Clôt le passage : statut, compteurs du journal (`source_runs`, migration de la
 * tâche 6 et migration du bilan) et sortie observée. `items_found`/`items_new`
 * reçoivent les mêmes nombres que `vus`/`nouveaux`, pour les lecteurs écrits pour
 * les connecteurs d'offres ; la carte d'une source LinkedIn, elle, lit les compteurs
 * et `error` eux-mêmes (`lireCartesSources`).
 *
 * Le filtre par organisation est explicite : le worker écrit avec la clé de
 * service, que la RLS ne borne pas.
 */
async function cloreCollecte(
  pool: Pool,
  job: CollecteLinkedInJob,
  etat: {
    statut: 'success' | 'error';
    erreur?: string | null;
    bilan?: Bilan;
    sortie?: Sortie | null;
    /**
     * Ce passage est-il un VERDICT sur l'état du compte LinkedIn et de sa sortie ?
     * Vrai quand on a réellement parlé au monde extérieur et que le résultat dit
     * quelque chose du compte : collecte réussie, relève de sortie ratée (proxy),
     * statut anormal, défi. Faux pour tout le reste — refus locaux, plafonds,
     * adresse de post invalide, et nos propres échecs de lecture.
     */
    verdictLinkedIn?: boolean;
  },
): Promise<void> {
  const b = etat.bilan ?? bilanVierge();
  await pool.query(
    `update source_runs sr /* jr:linkedin_collecte_clore */
        set finished_at = now(), status = $3, error = $4,
            items_found = $5, items_new = $6,
            requetes = $7, vus = $5, nouveaux = $6, doublons = $8, deja_en_campagne = $9,
            ip_sortie = $10, operateur_sortie = $11, verdict_linkedin = $12,
            ignores = $13, opposes = $14, adresses_deduites = $15, plafond_personnes_atteint = $16,
            posts = $17, ecartes_filtre = $18
      where sr.id = $2
        and sr.source_id in (select id from sources where organization_id = $1)`,
    [
      job.organizationId,
      job.sourceRunId,
      etat.statut,
      etat.erreur ?? null,
      b.vus,
      b.nouveaux,
      b.requetes,
      b.doublons,
      b.dejaEnCampagne,
      etat.sortie?.ip ?? null,
      etat.sortie?.operateur ?? null,
      etat.verdictLinkedIn ?? false,
      b.ignores,
      b.opposes,
      b.adressesDeduites,
      b.plafondPersonnes,
      b.posts,
      b.ecartesFiltre,
    ],
  );
}

/** Met la source en pause (`is_active` faux) : une recherche restée sans réponse ne se rejoue pas toute seule. */
async function mettreLaSourceEnPause(pool: Pool, job: CollecteLinkedInJob): Promise<void> {
  try {
    await pool.query(
      `update sources set is_active = false /* jr:linkedin_collecte_pause */
        where id = $1 and organization_id = $2`,
      [job.sourceId, job.organizationId],
    );
  } catch (err) {
    // La clôture est faite et l'erreur d'origine remonte : seul le type est consigné.
    console.error(`[collecte-linkedin] pause de la source impossible (${err instanceof Error ? err.name : 'Erreur'})`);
  }
}

/**
 * Disjoncteur : trois passages de suite qui n'aboutissent pas suspendent la
 * session, même sans défi explicite. On lit l'état des trois derniers passages
 * TERMINÉS des sources d'engageurs de l'organisation, celui qui vient de se
 * clore compris — pas un compteur séparé, qui pourrait diverger de ce que
 * l'écran Sources montre.
 *
 * Ne comptent que les passages qui portent un VERDICT (`verdict_linkedin`) :
 * ceux où l'on a réellement parlé au monde extérieur ET dont le résultat dit
 * quelque chose de l'état du compte. En sont exclus, délibérément :
 *  - les refus purement locaux — canal désactivé, session non active, campagne en
 *    brouillon, persona ambigu, verrou tenu, navigateur injoignable. Sans ce
 *    filtre, deux clics sur « Lancer la collecte » avec une campagne en brouillon
 *    suffisaient à faire disjoncter au premier vrai passage ;
 *  - les plafonds, qui n'émettent rien ;
 *  - **un post introuvable (404) et nos propres échecs de lecture**. La requête a
 *    abouti, LinkedIn a répondu normalement, rien n'expose le compte : bloquer la
 *    session imposerait à l'opérateur une reconnexion — l'opération la plus
 *    risquée du lot — qui ne corrigerait ni une adresse mal collée ni un bug de
 *    parseur. Le disjoncteur protège le COMPTE, pas notre code.
 *
 * Y entrent la collecte réussie (elle remet le compteur à zéro), la relève de
 * sortie ratée (proxy mort), le statut anormal et le défi. Un passage refermé par
 * `closeStaleSourceRuns` n'y entre pas : un worker tué est un incident
 * d'hébergement, et une reconnexion LinkedIn n'y répond pas. Évalué seulement
 * quand le passage courant a échoué sur une exception, jamais après un succès.
 *
 * **La fenêtre s'arrête à la dernière reconnexion** (`connected_at`, que
 * `activerSessionLinkedIn` repose à chaque fois). Sans cette borne, l'opérateur
 * reconnecte son compte — l'opération la plus risquée du lot — puis le premier
 * passage qui rate UNE fois retrouve les deux anciens échecs et rebloque la
 * session, avec un « Trop d'échecs d'affilée » qui est faux. Il tournerait en
 * boucle, en répétant l'action dangereuse sans comprendre.
 */
async function verifierDisjoncteur(ctx: Contexte, pool: Pool): Promise<void> {
  const res = await pool.query<{ status: string }>(
    `select sr.status /* jr:linkedin_collecte_derniers */
       from source_runs sr
       join sources so on so.id = sr.source_id
      where so.organization_id = $1
        and so.config->>'sourceType' = any($2::text[])
        and sr.finished_at is not null
        and sr.verdict_linkedin
        and sr.finished_at > coalesce(
              (select connected_at from linkedin_server_sessions where organization_id = $1),
              '-infinity'::timestamptz)
      order by sr.finished_at desc
      limit 3`,
    [ctx.organisationId, TYPES_LINKEDIN_COLLECTES],
  );
  if (res.rows.length === 3 && res.rows.every((r) => r.status === 'error')) {
    await bloquerSessionLinkedIn(ctx, 'disjoncteur');
  }
}

/**
 * Ce qu'il reste à dépenser.
 *
 * `compterPostsLinkedInDuJour` ne compte que les posts RÉELLEMENT ouverts chez
 * LinkedIn, pas les lignes de passage : le producteur en ouvre une par source dans
 * la même boucle, et `lancerCampagne` demande une collecte sur TOUTES les sources de
 * la campagne à chaque activation. Compter les lignes faisait lire « quatre passages
 * aujourd'hui » aux quatre passages d'un coup, qui se clôturaient tous à vide.
 */
async function calculerBudget(
  ctx: Contexte,
  sourceRunId: string,
): Promise<Budget & { personnesMax: number; visitesRestantes: number }> {
  const fuseau = await lireFuseauLinkedIn(ctx);
  const [plafondPosts, postsDuJour, plafondRequetes, requetesDeLHeure, personnesMax, plafondVisites, visitesDeLaSemaine] =
    await Promise.all([
    lirePlafondLinkedIn(ctx, 'linkedin_posts_par_jour'),
    compterPostsLinkedInDuJour(ctx, jourCourantDansFuseau(fuseau), fuseau, sourceRunId),
    lirePlafondLinkedIn(ctx, 'linkedin_requetes_par_heure'),
    // Fenêtre GLISSANTE : la dernière heure. Aucun calcul de jour, aucun fuseau
    // ici — un plafond horaire calé sur l'heure ronde laisserait passer deux
    // pleines charges à cheval sur la minute 59.
    compterRequetesLinkedIn(ctx, new Date(Date.now() - UNE_HEURE_MS)),
    lirePlafondLinkedIn(ctx, 'linkedin_personnes_par_passage'),
    lirePlafondLinkedIn(ctx, 'linkedin_visites_profil_par_semaine'),
    // Sept jours glissants, comme les plafonds d'envoi : un plafond calé sur la semaine civile
    // laisserait passer deux pleines charges à cheval sur le lundi.
    compterVisitesProfilLinkedIn(ctx, new Date(Date.now() - SEPT_JOURS_MS)),
  ]);
  return {
    postsRestants: Math.max(0, plafondPosts - postsDuJour),
    requetesRestantes: Math.max(0, plafondRequetes - requetesDeLHeure),
    personnesMax,
    visitesRestantes: Math.max(0, plafondVisites - visitesDeLaSemaine),
  };
}

/** Friction : ce qu'on fait de la session, et ce qu'on écrit dans le passage. */
async function traiterFriction(
  ctx: Contexte,
  pool: Pool,
  friction: Friction,
  pilote: Pilote | null,
): Promise<{ message: string; bloquee: boolean }> {
  let message: string = MSG[friction.type];
  let bloquee = friction.type === 'defi' || friction.type === 'cookie_refuse';
  if (bloquee && !(await frictionBloqueLaSession(pilote, friction))) {
    // 403 avec session saine : refus d'une page ou d'un profil. Passage arrêté (on ne marteler pas), session intacte.
    bloquee = false;
    message = 'LinkedIn a refusé l’accès à une page de la collecte (la session reste valide) : collecte arrêtée.';
    await notifier(pool, ctx.organisationId, 'linkedin.collecte_arretee', TITRE_ARRET, message);
  } else if (friction.type === 'defi' || friction.type === 'cookie_refuse') {
    // `bloquerSessionLinkedIn` notifie lui-même, une seule fois par blocage.
    await bloquerSessionLinkedIn(ctx, friction.type);
  } else {
    // Session préservée : ce n'est pas LinkedIn qui nous conteste. Mais
    // l'opérateur a cliqué « Lancer la collecte » et doit apprendre pourquoi
    // rien n'est arrivé.
    await notifier(pool, ctx.organisationId, 'linkedin.collecte_arretee', TITRE_ARRET, message);
  }
  return { message, bloquee };
}

/**
 * Clôt un passage refusé AVANT toute requête LinkedIn, et le dit au journal du worker.
 *
 * Ces refus (canal absent, session non active, source sans campagne, persona ambigu, verrou
 * tenu, plafonds) n'envoient aucune notification : l'écran Sources les lit dans `source_runs.error`,
 * le journal sert au diagnostic à distance sur le VPS. Sans la ligne, « Collecter maintenant »
 * donnait un passage clos en silence, indistinguable d'un worker mort depuis le serveur.
 * Le message est un littéral de `MSG` : il ne porte ni clé, ni URL de proxy.
 */
async function refuser(
  pool: Pool,
  job: CollecteLinkedInJob,
  message: string,
  etat: { statut?: 'success' | 'error'; bilan?: Bilan; sortie?: Sortie | null } = {},
): Promise<void> {
  console.warn(`[collecte-linkedin] passage ${job.sourceRunId} refusé : ${message}`);
  await cloreCollecte(pool, job, { statut: etat.statut ?? 'error', erreur: message, bilan: etat.bilan, sortie: etat.sortie });
}

export async function traiterCollecteLinkedIn(d: DependancesCollecte, job: CollecteLinkedInJob): Promise<void> {
  const { pool } = d;
  const ctx: Contexte = { ex: pool, organisationId: job.organizationId, utilisateurId: null, role: null };

  if (d.env.JAY_REACH_LINKEDIN !== '1') {
    await refuser(pool, job, MSG.canal);
    return;
  }
  const session = await lireSessionLinkedIn(ctx);
  if (!session || session.etat !== 'active') {
    await refuser(pool, job, MSG.session);
    return;
  }
  const config = await lireConfigCollecte(pool, job);
  if (config === null) {
    await refuser(pool, job, MSG.source);
    return;
  }
  if ('erreur' in config) {
    await refuser(pool, job, config.erreur);
    return;
  }

  const proprietaire = `collecte-${job.sourceRunId}`;
  const bilan = bilanVierge();
  let sortie: Sortie | null = null;
  let verrouPris = false;
  /**
   * Le trafic LinkedIn est-il derrière nous ? La boucle d'enregistrement qui suit
   * `lireEngageurs` ne fait que du Postgres — plusieurs insertions par personne,
   * jusqu'à cinquante par page — et un `statement timeout`, un deadlock ou un
   * pooler saturé y lève une erreur inconnue. Sans ce drapeau, trois incidents de
   * base de suite exigeaient de l'opérateur qu'il reconnecte son compte LinkedIn.
   * La précaution « erreur inconnue = verdict » reste là où elle se justifie :
   * tant qu'on peut encore être en train de parler à LinkedIn.
   */
  let traficTermine = false;
  // Ouvert DANS le `try` : c'est le seul chemin où le navigateur peut être
  // réellement ouvert (`puppeteer.connect` passe, `newPage` échoue) sans qu'aucune
  // clôture ne soit jouée. Le passage restait alors `running` trente minutes, le
  // temps que `closeStaleSourceRuns` l'écrive en « worker arrêté » — un message
  // faux, après une demi-heure de silence, là où tous les autres refus closent
  // immédiatement avec leur motif. Cas le plus probable au premier déploiement :
  // `LINKEDIN_BROWSER_URL` absent.
  let pilote: Pilote | null = null;
  try {
    try {
      pilote = await d.ouvrirNavigateur();
    } catch (err) {
      // Le message peut porter l'URL du proxy ou du navigateur : seul le type sort.
      // Verdict faux : un conteneur injoignable est un incident d'hébergement, et
      // une reconnexion LinkedIn n'y répondrait pas.
      const type = err instanceof Error ? err.name : 'Erreur';
      // Journalisé : c'est le seul chemin du handler qui n'en avait aucun, et le
      // premier qu'on lira au premier déploiement.
      console.error(`[collecte-linkedin] navigateur indisponible (${type})`);
      await cloreCollecte(pool, job, { statut: 'error', erreur: `${MSG.navigateur} (${type})` });
      return;
    }
    // Avant d'ouvrir LinkedIn : l'écho d'IP part d'une page neutre.
    // La relève se fait ICI, et n'est PAS confiée à `controlerSortie` : le `catch`
    // de `verifierSortie` est inconditionnel et remplacerait notre erreur nommée
    // par une `Error` nue — l'écran Sources afficherait « Collecte interrompue
    // (Error). » au lieu de dire que le proxy ne répond pas. Le verdict, lui,
    // restait juste, ce qui est précisément pourquoi aucun contrôle ne l'a vu.
    //
    // Verdict VRAI : l'écho est chargé par le navigateur, donc par le proxy —
    // trois échecs d'affilée disent qu'il est mort, et c'est ce que le
    // disjoncteur doit attraper.
    let brute: Sortie;
    try {
      brute = await d.releverSortie(pilote);
    } catch {
      throw new ErreurCollecte(MSG.releve, 'SortieInjoignable', true);
    }
    // La relève est faite : celle-ci ne peut plus lever.
    const controle = await controlerSortie(ctx, session.ipAttendue, async () => brute);
    sortie = controle.sortie;
    if (!controle.ok) {
      // `verifierSortie` a déjà bloqué la session.
      // PAS de verdict : ce chemin bloque déjà la session lui-même, sa contribution
      // au disjoncteur serait redondante — et nuisible. `confirmerIpAttendue` lève le
      // blocage sans toucher `connected_at`, donc l'échec resterait dans la fenêtre :
      // trois changements d'IP résolus par l'opérateur et la session se rebloquait en
      // « Trop d'échecs d'affilée », ce qui l'envoie reconnecter pour un problème déjà
      // réglé.
      await cloreCollecte(pool, job, { statut: 'error', erreur: MSG.sortie, sortie });
      return;
    }

    verrouPris = await prendreVerrouLinkedIn(ctx, proprietaire, DUREE_VERROU_COLLECTE_MS);
    if (!verrouPris) {
      await refuser(pool, job, MSG.verrou, { sortie });
      return;
    }

    const budget = await calculerBudget(ctx, job.sourceRunId);
    // Une recherche et une relecture de profils ne lisent aucun post : le plafond de posts du jour
    // ne les concerne pas.
    const sansPost = config.mode === 'recherche' || config.mode === 'changement';
    const postsEpuises = !sansPost && budget.postsRestants <= 0;
    // Les deux modes qui lisent des pages de profil sont les seuls que ce plafond concerne : lire
    // les réactions d'un post ou chercher des personnes n'ouvre aucun profil.
    const litDesProfils = config.mode === 'changement' || config.mode === 'profils';
    const visitesEpuisees = litDesProfils && budget.visitesRestantes <= 0;
    if (visitesEpuisees || postsEpuises || budget.requetesRestantes <= 0 || budget.personnesMax <= 0) {
      // Plafond : un passage à vide, pas un échec. Le rejouer redépasserait le
      // même plafond.
      await refuser(
        pool,
        job,
        visitesEpuisees
          ? MSG.plafond_visites
          : postsEpuises
          ? MSG.plafond_posts
          : budget.requetesRestantes <= 0
            ? MSG.plafond_requetes
            : MSG.plafond_personnes,
        { statut: 'success', bilan, sortie },
      );
      return;
    }

    const surRequete = async (): Promise<void> => {
      await tracerRequeteLinkedIn(ctx, job.sourceRunId);
      bilan.requetes += 1;
    };
    /**
     * Une VISITE de profil : une requête comme les autres (elle compte dans le plafond horaire et
     * dans `bilan.requetes`) qui se trace en plus sous son type, pour le plafond de la semaine.
     * Un second traceur plutôt qu'un paramètre de `surRequete`, parce que `surRequete` est passé
     * tel quel aux lecteurs d'engageurs, de recherche et de pages, qui ignorent tout de ce
     * plafond : lui faire porter un type obligerait chacun à savoir lequel de ses appels ouvre un
     * profil, et le premier oubli compterait une lecture de réactions comme une vue.
     */
    const surVisiteProfil = async (): Promise<void> => {
      await tracerRequeteLinkedIn(ctx, job.sourceRunId, 'profil');
      bilan.requetes += 1;
      bilan.visitesProfil += 1;
    };
    /** Ce qui reste du plafond de visites de la semaine, visites de CE passage retranchées. */
    const visitesRestantes = (): number => budget.visitesRestantes - bilan.visitesProfil;
    const contexteEngageur = {
      pool,
      organizationId: job.organizationId,
      sourceId: job.sourceId,
      // Obligatoire depuis la tâche 6 : sans lui, l'écart par le scoring serait
      // compté sur le mauvais passage.
      sourceRunId: job.sourceRunId,
      exclusions: config.exclusions,
    };

    /** Range l'issue d'un enregistrement dans le bilan. Commun aux engageurs et aux personnes trouvées. */
    const compterIssue = (issue: IssueEngageur): void => {
      if (issue === 'nouveau') bilan.nouveaux += 1;
      else if (issue === 'deja_en_campagne') bilan.dejaEnCampagne += 1;
      else if (issue === 'supprime') bilan.opposes += 1;
      else if (issue === 'ecarte_filtre') bilan.ecartesFiltre += 1;
      else bilan.doublons += 1; // `doublon` et `ecarte` : déjà connus, rien de neuf
    };

    /** Enregistre les personnes d'un post. Rend vrai si le plafond de personnes a tout arrêté. */
    const enregistrer = async (personnes: readonly unknown[], urlPost: string, linkedinPostId: string | null): Promise<boolean> => {
      for (const [rang, personne] of personnes.entries()) {
        // `enregistrerEngageur` LÈVE sur une entrée invalide : un seul profil
        // malformé emporterait tout le passage. On valide ici, et on compte ce
        // qu'on laisse de côté.
        const valide = engageurSchema.safeParse(personne);
        if (!valide.success) {
          bilan.ignores += 1;
          continue;
        }
        const issue: IssueEngageur = await enregistrerEngageur(contexteEngageur, valide.data, config.campagne, urlPost, linkedinPostId);
        compterIssue(issue);
        if (issue === 'nouveau' && adresseDeduite(valide.data)) bilan.adressesDeduites += 1;

        // Plafond de personnes ENREGISTRÉES : il compte les nouvelles, pas les lues. Les étages
        // aval sont plafonnés (scoring, enrichissement) à un ou deux ordres de grandeur de ce
        // que soixante requêtes laissent entrer ; ce qui déborde serait effacé à quatorze jours
        // sans mémoire, recollecté, recréé. Compter les NOUVELLES fait avancer un second passage
        // au-delà des doublons du premier ; le reste n'est jamais écrit en base.
        if (bilan.nouveaux >= budget.personnesMax) {
          bilan.plafondPersonnes = rang < personnes.length - 1;
          return true;
        }
      }
      return false;
    };

    /** Ce qui reste du budget de requêtes : `surRequete` incrémente `bilan.requetes` à chaque appel. */
    const requetesRestantes = (): number => budget.requetesRestantes - bilan.requetes;

    // Les posts à lire. En mode « post », l'opérateur l'a donné. En mode « pages » ou « profils »,
    // il faut les chercher — et cette recherche part vers LinkedIn, donc elle se paie sur le MÊME budget de
    // requêtes que la lecture des engageurs. La compter à part ferait valoir le trafic réel
    // « plafond + ce qu'a coûté la recherche », sur un plafond censé le borner.
    const postsALire: PostALire[] = [];
    let arretRecherche: ArretCollecte | null = null;
    /** Les entrées (pages ou profils) qu'on n'a pas su lire. Une seule n'arrête pas le passage ; toutes, si. */
    const pagesEnEchec: string[] = [];
    /** Résultat des modes `recherche` et `changement`, qui ne lisent aucun post. */
    let arretDeRecherche: ArretCollecte = 'fini';
    if (config.mode === 'post') {
      postsALire.push({ forme: 'url', valeur: config.urlPost, auteurConnu: null });
    } else if (config.mode === 'changement') {
      // Chaque profil relu coûte une requête : le passage est borné par le budget de requêtes
      // comme par le plafond de personnes, le plus bas des deux. Une requête de plus part pour
      // arriver sur LinkedIn (`arriverSurLeFil`).
      const aRelire = await lireContactsARelire(pool, job, Math.min(budget.personnesMax, Math.max(0, requetesRestantes() - 1)));
      if (aRelire.length === 0) {
        traficTermine = true;
        // Rien à relire n'est pas un échec : le dire plutôt que d'afficher « 0 » sans motif.
        await refuser(pool, job, requetesRestantes() <= 1 ? MSG.plafond_requetes : MSG.aucun_a_relire, { statut: 'success', bilan, sortie });
        return;
      }
      const frictionAArrivee = await arriverSurLeFil(pilote, surRequete);
      if (frictionAArrivee !== null) arretDeRecherche = frictionAArrivee;
      /**
       * Les changements constatés, gardés EN ATTENTE : ils ne s'écrivent qu'une fois tous les
       * profils lus, et seulement si le contrôle de vraisemblance les accepte. Ecrire au fil de
       * l'eau rendait le passage du 09/10 irréversible avant qu'on ait pu voir qu'il declarait un
       * changement pour cinq profils sur cinq.
       */
      const changementsConstates: Array<{
        contactId: string;
        ancienIntitule: string;
        nouvelIntitule: string;
        urlProfil: string;
      }> = [];
      /**
       * Les marquages aussi attendent la fin du passage.
       *
       * Les différer n'est pas un détail de symétrie : `marquerContactVerifie` POSE l'intitulé lu
       * comme référence quand la fiche n'en avait pas. Écrit en ligne, il grave une valeur fausse
       * sur une fiche vierge avant même que le contrôle ait jugé le passage, et le passage refusé
       * annonce alors « Rien n'a été enregistré » en mentant. Pire, cette fausse référence prépare
       * un vrai faux changement : le jour où la page redevient lisible, l'écart entre elle et le
       * vrai intitulé devient un « changement de poste », et il est trop isolé pour que le
       * contrôle le voie.
       */
      const aMarquer: Array<{ readonly contactId: string; readonly intituleLu: string | null; readonly remplacer?: boolean }> = [];
      /** Les profils effectivement LUS : le dénominateur du contrôle. Un profil illisible n'en est pas. */
      let profilsLus = 0;
      /** Les profils TENTÉS, illisibles compris : de quoi voir qu'aucun n'a livré d'intitulé. */
      let profilsTentes = 0;
      for (const contact of frictionAArrivee === null ? aRelire : []) {
        if (requetesRestantes() <= 0) {
          arretDeRecherche = 'plafond';
          break;
        }
        // Avant la lecture, jamais après : une visite partie est une visite comptée par LinkedIn.
        // C'est un arrêt PRÉVU comme le plafond de requêtes : ce qui a été lu s'écrit, les contacts
        // restants ne sont pas marqués et repassent en tête quand des visites seront libérées.
        if (visitesRestantes() <= 0) {
          arretDeRecherche = 'plafond';
          bilan.plafondVisites = true;
          break;
        }
        const nomPublic = identifiantDeProfil(contact.urlProfil);
        let lu: Awaited<ReturnType<typeof lireProfil>> = null;
        if (nomPublic !== null) {
          // Toujours une pause : relire des profils à la suite est ce qui se repère le mieux.
          await d.pause(delaiAleatoire());
          try {
            await surVisiteProfil();
            lu = await lireProfil(pilote, nomPublic);
          } catch (err) {
            if (!(err instanceof ErreurCollecte)) throw err;
            // Un défi ou un cookie refusé arrêtent TOUT, et le contact n'est pas marqué : il
            // n'a pas été lu, il garde sa place en tête de la rotation.
            if (err.friction) {
              arretDeRecherche = err.friction;
              break;
            }
            console.warn(`[collecte-linkedin] profil ignoré (${err.name})`);
          }
        }
        bilan.vus += 1;
        profilsTentes += 1;
        // Plus de trafic LinkedIn pendant l'écriture : voir `traficTermine`.
        traficTermine = true;
        const ancien = (contact.intitule ?? '').trim();
        const nouveau = (lu?.intitule ?? '').trim();
        if (lu === null) {
          // Illisible (profil fermé, page changée, adresse illisible) : sauté pour aujourd'hui, et
          // marqué pour que la rotation avance. Jamais pris pour un changement.
          bilan.ignores += 1;
          aMarquer.push({ contactId: contact.id, intituleLu: null });
        } else if (nouveau.length > 0 && !contact.dejaLuSurLinkedIn) {
          // PREMIER passage LinkedIn sur cette fiche. L'intitulé qu'elle porte vient d'ailleurs —
          // de l'enrichissement, d'un import — et ne se compare pas à ce que LinkedIn affiche :
          // mesuré le 12/10, quatre fiches sur cinq différaient par la seule formulation
          // (« … chez Chausson Matériaux » ajouté, « de Territoires » retiré) sans qu'une seule
          // personne ait changé de poste. On pose donc la lecture comme référence, sans rien
          // déclarer ; la comparaison n'aura lieu qu'au passage suivant, entre deux lectures de
          // la MÊME source.
          profilsLus += 1;
          bilan.doublons += 1;
          aMarquer.push({ contactId: contact.id, intituleLu: nouveau, remplacer: true });
        } else if (ancien.length === 0 || nouveau.length === 0 || normaliserIntitule(ancien) === normaliserIntitule(nouveau)) {
          // Rien à déclarer. Trois cas dans le même panier, et c'est voulu :
          //  - aucun intitulé connu : le lu devient la référence, sans réveiller personne (annoncer
          //    « a changé de poste » pour une fiche sans titre réveillerait tout un fichier importé) ;
          //  - aucun intitulé LU : la personne n'en affiche pas (mesuré : un intitulé valant « . »).
          //    Vider son titre n'est pas changer de poste ;
          //  - le même intitulé qu'hier.
          profilsLus += 1;
          bilan.doublons += 1;
          aMarquer.push({ contactId: contact.id, intituleLu: nouveau });
        } else {
          // Un changement APPARENT. Rien n'est écrit tant que le passage n'a pas été jugé.
          profilsLus += 1;
          changementsConstates.push({
            contactId: contact.id,
            ancienIntitule: ancien,
            nouvelIntitule: nouveau,
            urlProfil: contact.urlProfil,
          });
        }
        traficTermine = false;
      }
      traficTermine = true;

      /**
       * Un passage ARRÊTÉ n'a pas de dénominateur honnête : le contrôle de vraisemblance ne dit
       * rien d'un passage coupé au troisième profil, et plus il est coupé tôt, moins il protège.
       * Un défi servi au milieu d'une page devenue illisible donnerait deux changements sur deux,
       * donc sous le seuil, donc écrits. On n'écrit donc aucun changement : les contacts ne sont
       * pas marqués pour autant et repassent en tête demain.
       *
       * Le plafond, lui, est un arrêt PRÉVU et non un symptôme : il laisse écrire ce qui a été lu,
       * sans quoi un plafond qui tombe toujours au même endroit figerait la rotation pour de bon.
       */
      const arretAnormal = arretDeRecherche !== 'fini' && arretDeRecherche !== 'plafond';

      // Le contrôle symétrique du précédent. Un passage où PERSONNE n'a livré d'intitulé ne lit
      // pas des profils fermés : il lit mal. Sans lui, le jour où l'ancre du nom ou de l'en-tête
      // cesse de mordre, la source s'éteint en silence — chaque contact en « illisible », passage
      // clos en succès, carte « 0 nouvelle », et rien dans `source_runs.error` pour le dire.
      if (!arretAnormal && profilsTentes >= PROFILS_POUR_JUGER && profilsLus === 0) {
        await refuser(pool, job, MSG.profils_tous_illisibles, { statut: 'error', bilan, sortie });
        return;
      }

      // Le contrôle de vraisemblance. Un passage qui déclare un changement pour presque tout le
      // monde ne lit pas des changements : il lit mal. Le 09/10, cinq profils relus ont donné cinq
      // « changements », dont deux venaient d'une ligne qui n'était pas l'intitulé.
      //
      // L'asymétrie décide, comme pour la garde sur l'intitulé absent : refuser coûte un jour de
      // rotation, les contacts n'étant pas marqués ils repassent en tête demain. Écrire réveille
      // des gens pour rien ET écrase leur intitulé, que plus rien ne permet de retrouver.
      //
      // Une FRICTION passe devant ce verdict, et c'est tout l'objet du `!arretAnormal` : refuser
      // ici rendrait la main tout de suite, en sautant la queue commune qui traite la friction.
      // Un défi ne bloquerait alors pas la session, aucune notification ne partirait, et le
      // passage ne compterait pas pour le disjoncteur — l'opérateur lirait « presque tous les
      // profils ont changé » là où le fait marquant est que LinkedIn nous a défiés.
      if (
        !arretAnormal &&
        profilsLus >= PROFILS_POUR_JUGER &&
        changementsConstates.length >= profilsLus * PART_CHANGEMENTS_SUSPECTE
      ) {
        await refuser(pool, job, MSG.changements_invraisemblables, { statut: 'error', bilan, sortie });
        return;
      }
      for (const marquage of aMarquer) {
        // La vérification est marquée même sur un arrêt anormal, sans quoi un défi qui revient
        // chaque jour figerait la rotation sur les mêmes contacts. Mais AUCUNE référence n'est
        // posée dans ce cas : ce qu'on a lu ne vaut rien tant que le passage n'est pas allé au
        // bout, et une référence fausse ne se rattrape pas.
        await marquerContactVerifie(pool, job, marquage.contactId, arretAnormal ? null : marquage.intituleLu, !arretAnormal && marquage.remplacer === true);
      }
      if (!arretAnormal) {
        for (const changement of changementsConstates) {
          const issue = await enregistrerChangementDePoste(contexteEngageur, changement, config.campagne);
          if (issue === 'change') bilan.nouveaux += 1;
          else if (issue === 'inchange') bilan.doublons += 1;
          else if (issue === 'ecarte_filtre') bilan.ecartesFiltre += 1;
          else bilan.ignores += 1; // `absent` : la fiche a disparu entre la sélection et la lecture
          await marquerContactVerifie(pool, job, changement.contactId, null);
        }
      }
    } else if (config.mode === 'recherche') {
      for (const motsCles of config.entrees) {
        if (requetesRestantes() <= 0) {
          arretDeRecherche = 'plafond';
          break;
        }
        try {
          const friction = await arriverSurLaRecherche(pilote, motsCles, surRequete);
          if (friction !== null) {
            arretDeRecherche = friction;
            break;
          }
          const trouve = await chercherPersonnes(pilote, motsCles, {
            dejaVus: await lireNomsPublicsEnregistres(pool, job, motsCles),
            // Le plafond compte les NOUVELLES : la recherche ne s'arrête pas aux doublons du début.
            personnesMax: budget.personnesMax - bilan.nouveaux,
            requetesRestantes,
            surRequete,
            pause: d.pause,
          });
          bilan.vus += trouve.personnes.length;
          // Plus de trafic LinkedIn pendant l'enregistrement : voir `traficTermine`.
          traficTermine = true;
          for (const [rang, personne] of trouve.personnes.entries()) {
            compterIssue(await enregistrerPersonne(contexteEngageur, identiteDeRecherche(personne, motsCles), config.campagne));
            if (bilan.nouveaux >= budget.personnesMax) {
              // Ce qui n'est pas enregistré reste à trouver : le reste de la page, les pages
              // suivantes, ou les sujets suivants.
              bilan.plafondPersonnes =
                rang < trouve.personnes.length - 1 ||
                trouve.arret === 'plafond' ||
                motsCles !== config.entrees[config.entrees.length - 1];
              break;
            }
          }
          traficTermine = false;
          if (bilan.nouveaux >= budget.personnesMax) break;
          // Une page sans résultat (ou que des personnes déjà vues) n'est pas une friction : les
          // autres sujets ont encore leur mot à dire.
          if (typeof trouve.arret === 'object' && trouve.arret.type !== 'liste_vide') {
            arretDeRecherche = trouve.arret;
            break;
          }
          if (trouve.arret === 'plafond') {
            if (requetesRestantes() <= 0) {
              arretDeRecherche = 'plafond';
              break;
            }
            // Requêtes disponibles : c'est le plafond de personnes de CE sujet qui a coupé la
            // recherche (les doublons y comptent aussi). Le reste n'a pas été enregistré, et
            // l'écran doit le dire plutôt que d'annoncer un plafond de requêtes.
            bilan.plafondPersonnes = true;
          }
        } catch (err) {
          if (!(err instanceof ErreurCollecte)) throw err;
          // Le navigateur ne répond plus : inutile d'essayer les autres sujets, la source est
          // mise en pause par le `catch` du passage.
          if (err.name === RECHERCHE_SANS_REPONSE) throw err;
          if (err.friction) {
            arretDeRecherche = err.friction;
            break;
          }
          // Un sujet fautif ne doit pas emporter les autres.
          console.warn(`[collecte-linkedin] sujet ignoré (${err.name})`);
          pagesEnEchec.push(err.message);
        }
      }
      traficTermine = true;
      if (arretDeRecherche === 'fini' && pagesEnEchec.length === config.entrees.length) {
        await cloreCollecte(pool, job, { statut: 'error', erreur: pagesEnEchec[0] ?? MSG.mots_cles_absents, bilan, sortie, verdictLinkedIn: false });
        return;
      }
      if (arretDeRecherche === 'fini' && bilan.vus === 0) {
        await refuser(pool, job, MSG.recherche_vide, { statut: 'success', bilan, sortie });
        return;
      }
    } else {
      // Deux entrées peuvent porter le même post (une page qui republie, un créateur qui partage) :
      // la mémoire se complète au fur et à mesure, sinon le post serait lu deux fois dans le passage.
      const dejaTraites = new Set(await lirePostsTraites(pool, job.organizationId, job.sourceId));
      for (const page of config.entrees) {
        const restant = { requetesRestantes: requetesRestantes(), postsRestants: budget.postsRestants - postsALire.length };
        if (restant.requetesRestantes <= 0 || restant.postsRestants <= 0) break;
        // Chaque entrée de créateur ouvre UNE page de profil (la résolution du nom public) : plus
        // de visite disponible, on s'arrête, mais les posts déjà trouvés sur les entrées
        // précédentes se lisent encore (lire des réactions n'ouvre aucun profil).
        if (config.mode === 'profils' && visitesRestantes() <= 0) {
          bilan.plafondVisites = true;
          break;
        }
        try {
          // Un profil n'a ni pagination ni ré-essai : pas de `pause` à lui passer.
          const trouve =
            config.mode === 'profils'
              ? await trouverPostsDeProfil(pilote, page, { dejaTraites, budget: restant, surRequete, surVisiteProfil })
              : await trouverPostsDePage(pilote, page, { dejaTraites, budget: restant, surRequete, pause: d.pause });
          for (const urn of trouve.urns) {
            postsALire.push({ forme: 'urn', valeur: urn, auteurConnu: trouve.auteur });
            dejaTraites.add(urn);
          }
          // Une page sans post nouveau n'est pas une friction du passage : les autres pages de la
          // source ont encore leur mot à dire.
          if (typeof trouve.arret === 'object' && trouve.arret.type !== 'liste_vide') {
            arretRecherche = trouve.arret;
            break;
          }
        } catch (err) {
          if (!(err instanceof ErreurCollecte)) throw err;
          // Un verdict de LinkedIn sur notre compte (défi, cookie refusé) arrête TOUT : la page
          // suivante tomberait sur le même, et la session doit être suspendue.
          if (err.friction) {
            arretRecherche = err.friction;
            break;
          }
          // Une page fautive, elle, ne doit pas emporter les autres. Avant, une seule adresse mal
          // collée faisait perdre les posts déjà trouvés sur les pages précédentes — et comme
          // rien n'était marqué traité, le passage recommençait à l'identique tous les jours.
          console.warn(`[collecte-linkedin] entrée (${config.mode}) ignorée (${err.name})`);
          pagesEnEchec.push(err.message);
        }
      }
      // Toutes les pages sont fautives : c'est bien le passage qui échoue, et l'opérateur doit
      // lire pourquoi. Une seule sur plusieurs ne fait que réduire la récolte.
      if (arretRecherche === null && pagesEnEchec.length === config.entrees.length) {
        traficTermine = true;
        const premier = pagesEnEchec[0] ?? (config.mode === 'profils' ? MSG.profils_absents : MSG.pages_absentes);
        await cloreCollecte(pool, job, { statut: 'error', erreur: premier, bilan, sortie, verdictLinkedIn: false });
        return;
      }
      if (arretRecherche === null && postsALire.length === 0) {
        // Rien de neuf : un passage à vide, pas un échec. Le dire plutôt que de laisser l'écran
        // afficher « 0 personne » sans motif.
        traficTermine = true;
        // Le plafond de visites a coupé AVANT qu'une entrée ne soit lue : « rien de neuf » serait faux.
        await refuser(pool, job, bilan.plafondVisites ? MSG.plafond_visites : MSG.rien_de_neuf, { statut: 'success', bilan, sortie });
        return;
      }
    }

    let arret: ArretCollecte = sansPost ? arretDeRecherche : (arretRecherche ?? 'fini');
    // Lue UNE fois pour tout le passage : la fenêtre de décision est un réglage d'organisation,
    // pas une constante, et la relire à chaque post ferait une requête par page lue.
    const fenetreJours = await fenetreValidationPost(pool, job.organizationId);
    for (const post of postsALire) {
      // Le trouveur rend des URN : la mémoire les garde sous cette identité. Le collecteur, lui,
      // charge la page du post, donc il lui faut une adresse.
      const urlPost = post.forme === 'url' ? post.valeur : urlDePost(post.valeur);
      if (arretRecherche !== null) break;
      if (requetesRestantes() <= 0) {
        arret = 'plafond';
        break;
      }
      const { personnes, arret: arretDuPost, fiche } = await lireEngageurs(
        pilote,
        urlPost,
        config.garder,
        { requetesRestantes: requetesRestantes(), postsRestants: 1 },
        surRequete,
        d.pause,
        // La page du post vient d'être chargée dans les trois modes : la fiche s'y lit gratuitement.
        true,
      );
      bilan.posts += 1;
      bilan.vus += personnes.length;
      // Marqué dès que ses engageurs sont lus, avant même d'être enregistrés : la requête est
      // partie, elle est payée, et relire ce post au passage suivant la repaierait. Un post qui
      // n'a produit personne est justement celui qu'il ne faut pas rouvrir.
      if (config.mode !== 'post') await marquerPostTraite(pool, job.organizationId, job.sourceId, post.valeur);

      // Plus une requête LinkedIn pendant l'enregistrement, qui ne fait que du Postgres : une
      // erreur inconnue qui survient là ne dit RIEN du compte. Le drapeau se rouvre avant le
      // post suivant, où le trafic reprend.
      traficTermine = true;
      // La fiche s'enregistre AVANT les personnes : c'est son identifiant que chaque signal doit porter.
      // La capture est accessoire, la collecte ne l'est pas : en modes `pages` et `profils` le post
      // est déjà marqué traité, donc une panne ici ne doit JAMAIS faire perdre ses engageurs. Sans
      // fiche on perd l'accroche de ce post, que le travail de fond rattrapera.
      let linkedinPostId: string | null = null;
      if (fiche !== undefined) {
        try {
          linkedinPostId = (
            await enregistrerFichePost(
              pool,
              job.organizationId,
              // Repli sur l'auteur que la source connaît par construction.
              { ...fiche, auteur: auteurAvecRepli(fiche.auteur, post.auteurConnu) },
              { fenetreJours },
            )
          ).id;
        } catch (err) {
          console.warn(`[collecte-linkedin] fiche du post non enregistrée (${err instanceof Error ? err.name : 'erreur'})`);
        }
      }
      const plafondPersonnes = await enregistrer(personnes, urlPost, linkedinPostId);
      traficTermine = false;

      if (typeof arretDuPost === 'object') {
        arret = arretDuPost;
        break;
      }
      if (plafondPersonnes) {
        // Il reste des posts que ce passage ne lira pas : l'écran doit le dire. Mais on ne touche
        // PAS `arret` : un plafond de personnes atteint pile sur le dernier post n'a rien laissé
        // de côté, et l'annoncer en « plafond de requêtes » serait doublement faux.
        if (!bilan.plafondPersonnes) bilan.plafondPersonnes = post !== postsALire[postsALire.length - 1];
        break;
      }
    }
    // Plus une seule requête LinkedIn après ce point : tout ce qui suit est du
    // Postgres. Une erreur qui survient là ne dit RIEN du compte.
    traficTermine = true;

    if (typeof arret === 'object') {
      const { message, bloquee } = await traiterFriction(ctx, pool, arret, pilote);
      await cloreCollecte(pool, job, {
        statut: 'error',
        erreur: message,
        bilan,
        sortie,
        // Un défi ou un cookie refusé sont des verdicts sur le compte (ils bloquent
        // déjà la session). Un post introuvable et une liste vide n'en sont pas :
        // LinkedIn a répondu normalement.
        verdictLinkedIn: bloquee,
      });
      return;
    }

    await marquerCollecteLinkedIn(ctx);
    await cloreCollecte(pool, job, {
      statut: 'success',
      erreur: bilan.plafondPersonnes
        ? MSG.plafond_personnes
        : bilan.plafondVisites
          ? MSG.plafond_visites
          : arret === 'plafond'
          ? MSG.plafond_requetes
          : // Une entrée sur plusieurs n'a pas pu être lue : la récolte est partielle, l'écran le dit.
            (pagesEnEchec[0] ?? null),
      bilan,
      sortie,
      // Un passage qui a parlé à LinkedIn et abouti est le verdict qui remet le
      // disjoncteur à zéro.
      verdictLinkedIn: bilan.requetes > 0,
    });
    console.log(
      `[collecte-linkedin] ${bilan.requetes} requête(s), ${bilan.vus} personne(s) vue(s), ${bilan.nouveaux} nouvelle(s), ${bilan.doublons} doublon(s), ${bilan.dejaEnCampagne} déjà en campagne, ${bilan.ignores} ignorée(s), ${bilan.opposes} opposée(s), ${bilan.ecartesFiltre} écartée(s) par filtre, ${bilan.adressesDeduites} à adresse déduite${bilan.plafondPersonnes ? ', plafond de personnes atteint' : ''}`,
    );
  } catch (err) {
    // Le message d'origine peut porter l'URL du proxy avec ses identifiants :
    // seul le type d'erreur est consigné. Journalisé AVANT la clôture, pour qu'une
    // base indisponible ne remplace pas l'erreur d'origine par la sienne.
    const type = err instanceof Error ? err.name : 'Erreur';
    console.error(`[collecte-linkedin] passage interrompu (${type})`);
    // Une `ErreurCollecte` est construite par nous : son message ne peut porter ni
    // clé, ni mot de passe, ni URL de proxy, et il est bien plus utile à l'écran
    // Sources que le nom d'une classe. Pour tout le reste, le nom seul.
    const connue = err instanceof ErreurCollecte;
    // Avant la clôture : une source qui ne répond plus ne doit pas repartir au tour suivant.
    if (connue && err.name === RECHERCHE_SANS_REPONSE) await mettreLaSourceEnPause(pool, job);
    await cloreCollecte(pool, job, {
      statut: 'error',
      erreur: connue ? err.message : `Collecte interrompue (${type}).`,
      bilan,
      sortie,
      // Une erreur inconnue est tenue pour un verdict TANT QUE le trafic LinkedIn
      // n'est pas terminé : on ne sait pas d'où elle vient, et le disjoncteur est
      // la précaution. Après, c'est forcément la base. Nos propres échecs de
      // lecture, eux, le disent franchement.
      //
      // Une erreur Postgres est reconnue à tout moment : `calculerBudget` et
      // `tracerRequeteLinkedIn` — appelé à CHAQUE requête — lèvent avant que le
      // trafic soit terminé, et un pooler saturé n'a jamais rien dit du compte.
      verdictLinkedIn: connue ? err.engageLeCompte : !(traficTermine || err instanceof DatabaseError),
    });
    await verifierDisjoncteur(ctx, pool);
    throw err;
  } finally {
    // Durée nulle, même propriétaire : le verrou tombe tout de suite plutôt que
    // de tenir dix minutes après un passage terminé.
    if (verrouPris) await prendreVerrouLinkedIn(ctx, proprietaire, 0).catch(() => false);
    if (pilote) await pilote.fermer().catch(() => undefined);
  }
}

/** Les dépendances réelles. L'import du navigateur est dynamique : `puppeteer-core` n'est chargé que si une collecte part. */
export function dependancesCollecteReelles(pool: Pool): DependancesCollecte {
  return {
    pool,
    env: process.env,
    ouvrirNavigateur: async () => (await import('../linkedin/navigateur.js')).ouvrirNavigateur(),
    releverSortie: async (p) => (await import('../linkedin/navigateur.js')).releverSortie(p),
    pause: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}
