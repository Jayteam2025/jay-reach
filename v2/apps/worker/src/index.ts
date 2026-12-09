/**
 * Worker permanent : écoute les files pg-boss et fait tourner les producteurs.
 *
 * Les traitements eux-mêmes vivent dans `traitements.ts`, partagés avec les
 * routes planifiées de l'application. Ce fichier ne s'occupe que du mode
 * d'exécution : écouter en continu et déclencher les producteurs à intervalle.
 */
import { QUEUES, journaliserErreurMoteur } from '@jay-reach/core';
import { createRuntime, registerQueues, verifierPolitiquesDeFiles } from './runtime.js';
import {
  ecrireBattementFichier,
  CHEMIN_BATTEMENT_PAR_DEFAUT,
  identiteDepuisEnvironnement,
  enregistrerTour,
  messageErreur,
} from './battement.js';
import { createPool } from './db.js';
import {
  ecouterLesFiles,
  produire,
  produireTick,
  releverDemandes,
  DISCOVER_INTERVAL_MS,
  TICK_INTERVAL_MS,
  type Contexte,
} from './traitements.js';
import { enqueueLinkedInTours } from './producer.js';
import { balayerAccroches } from './handlers/accroche.js';
import { balayerVerificationsEmail } from './verification-emails.js';
import { enqueueFichesPostALire } from './handlers/fiche-post.js';
import { enqueueReleveLinkedIn } from './handlers/releve-linkedin.js';
import { enqueueAjoutManuelLinkedIn } from './handlers/ajout-manuel-linkedin.js';
import { enqueueTailleLinkedIn } from './handlers/taille-linkedin.js';
import { enqueueReleveSalesBlink } from './handlers/releve-salesblink.js';
import { enqueueReleveGraph } from './handlers/releve-graph.js';
import { alerterSessionLinkedInBloquee, dependancesAlerteSessionReelles } from './handlers/alerte-session-linkedin.js';
import { enqueueEnvoiLinkedIn, cadenceEnvoiLinkedIn } from './handlers/envoi-linkedin-producteur.js';
import { cadencePurge } from './handlers/retention-purge.js';
import { ecouterCanalConnexion } from './linkedin/ecoute-connexion.js';
import { cloreDemandesOrphelines, reprendreDeconnexionsEnAttente, traiterMessageConnexion } from './linkedin/traiter-connexion.js';
import { SQL_PURGER } from './linkedin/traiter-connexion-sql.js';

// Relève des collectes demandées à la main. Court exprès : c'est le délai que
// ressent l'opérateur entre son clic et le départ de la collecte. La requête est
// un SELECT sur un index partiel, donc négligeable même à cette fréquence.
const REQUESTED_RUN_POLL_MS = Number(process.env.REQUESTED_RUN_POLL_MS ?? 10_000);

/**
 * Fréquence d'enfilage de la relève SalesBlink. `produire()` tourne toutes les
 * quinze minutes (`DISCOVER_INTERVAL_MS`) — trop lâche pour respecter un
 * `sync_interval_min` par défaut de cinq minutes (réglable à l'écran
 * Fournisseurs) : ce minuteur dédié tourne toutes les 60 s, et
 * `enqueueReleveSalesBlink` déduplique lui-même par fenêtre.
 */
const RELEVE_SALESBLINK_POLL_MS = 60_000;
/** Balayage des accroches IA : création des lignes manquantes, enfilage, garde de temps, relâche. */
const ACCROCHE_BALAYAGE_POLL_MS = 5 * 60_000;
/** Balayage de vérification Reoon des adresses restées `unknown` (ajouts manuels, imports). */
const VERIFICATION_EMAILS_POLL_MS = 5 * 60_000;
/** Alerte courriel d'une session LinkedIn bloquée : première alerte dans la minute, rappel toutes les 2 h (tenu par la fonction). */
const ALERTE_SESSION_LINKEDIN_POLL_MS = 60_000;

/** Même raison que `RELEVE_SALESBLINK_POLL_MS` : `produire()` est trop lâche pour un `sync_interval_min` Graph par défaut de cinq minutes. */
const RELEVE_GRAPH_POLL_MS = 60_000;

/**
 * Purge des demandes de connexion LinkedIn abandonnées : sans elle, une demande dont l'onglet a été fermé
 * garderait la place de l'index unique, et plus aucune connexion ne pourrait être lancée. Une minute :
 * l'expiration est de quinze, et la lecture de l'écran ferme déjà seule une demande sans worker.
 */
const CONNEXION_LINKEDIN_PURGE_POLL_MS = Number(process.env.LINKEDIN_CONNEXION_PURGE_POLL_MS ?? 60_000);

/**
 * Cadence de la purge de rétention. Aucune urgence : la durée se compte en jours,
 * une heure de retard ne change rien. Sans identifiant de job : la purge est
 * idempotente par les données (ce qui est effacé n'est plus sélectionné), deux
 * jobs concurrents au pire ne trouvent rien à faire.
 */
const RETENTION_PURGE_POLL_MS = cadencePurge(process.env.RETENTION_PURGE_POLL_MS);

/**
 * Cadence de l'évaluation de l'envoi LinkedIn. Ce n'est PAS la cadence des envois : elle
 * ne fait que juger, en base et sans navigateur, quelles organisations peuvent envoyer, et
 * date le job (`startAfter`) au moment où l'intervalle de 1 à 20 minutes s'achève.
 * Réglable : `LINKEDIN_ENVOI_POLL_MS`.
 */
const LINKEDIN_ENVOI_POLL_MS = cadenceEnvoiLinkedIn(process.env.LINKEDIN_ENVOI_POLL_MS);

/**
 * Cadence du tour des sources LinkedIn : une demi-heure. Il n'enfile qu'un passage par source et
 * par jour — ce minuteur ne décide que du délai avant qu'une fenêtre d'envoi qui s'ouvre soit
 * remarquée, jamais du volume.
 */
const LINKEDIN_TOUR_POLL_MS = 30 * 60 * 1000;
/**
 * Cadence du rattrapage des fiches de post. Une heure : le plafond du jour et l'identifiant de
 * job par jour bornent le volume, la cadence ne décide que du délai avant le rattrapage.
 */
const FICHE_POST_POLL_MS = 60 * 60 * 1000;
/**
 * Cadence du minuteur de la relève des réponses LinkedIn. Ce n'est PAS la cadence de la relève : le
 * rythme est `linkedin_releve_intervalle_min` (réglable), tenu par `singletonSeconds` à l'enfilage ;
 * le minuteur passe chaque minute pour qu'un intervalle abaissé à l'écran soit pris vite.
 */
const RELEVE_LINKEDIN_POLL_MS = 60_000;
/** Cadence du minuteur de la mesure de taille : le singleton de l'enfilage (15 min) et le plafond horaire bornent le trafic. */
const TAILLE_LINKEDIN_POLL_MS = 5 * 60_000;
/** Cadence du minuteur des ajouts manuels : un ajout fait à l'écran est repris en une minute (singleton de 60 s). */
const AJOUT_MANUEL_POLL_MS = 60_000;

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL manquant — voir .env.example');
  }
  const cheminBattement = process.env.HEARTBEAT_FILE ?? CHEMIN_BATTEMENT_PAR_DEFAUT;
  // Clé du coffre à secrets (hors base). Absente → repli sur les variables
  // d'environnement des providers (fonctionnement mono-org sans écran Fournisseurs).
  const encryptionKey = process.env.ENCRYPTION_KEY;
  if (!encryptionKey) {
    console.warn('[worker] ENCRYPTION_KEY absente — coffre ignoré, repli sur les variables d’environnement.');
  }

  const boss = createRuntime(connectionString);
  const pool = createPool(connectionString);
  const identite = identiteDepuisEnvironnement();
  await boss.start();
  await registerQueues(boss);
  // Une file dont la politique n'est pas celle attendue n'est pas consommée, mais le worker
  // démarre : les relances email ne doivent pas s'arrêter pour un défaut du canal LinkedIn.
  // L'erreur va dans le journal d'activité et dans les logs, là où l'opérateur regarde.
  const fautives = await verifierPolitiquesDeFiles(boss);
  for (const f of fautives) {
    console.error(`[worker] ${f.message}`);
    await journaliserErreurMoteur(pool, new Error(f.message), `politique de file ${f.file}`);
  }
  const filesIgnorees = fautives.map((f) => f.file);

  const ctx: Contexte = { boss, pool, encryptionKey };

  const tourProduction = async (): Promise<void> => {
    try {
      const erreur = await produire(ctx);
      await enregistrerTour(pool, identite, 'production', messageErreur(erreur));
      // R23 (tour de correction 1) : une erreur de cycle rejoint aussi le
      // journal d'activité (`audit_events`), pas seulement `engine_status.last_error` —
      // sans quoi l'onglet Activité ne voit jamais un cycle de production en échec.
      if (erreur) {
        await journaliserErreurMoteur(pool, erreur, 'cycle de production');
      }
    } catch (err) {
      // Ne peut venir que de l'enregistrement lui-même (fichier ou base) :
      // `produire` avale déjà ses propres erreurs et les retourne, et
      // `journaliserErreurMoteur` avale les siennes.
      console.error('[battement] enregistrement impossible', err);
    }
  };
  const tourSequences = async (): Promise<void> => {
    try {
      const erreur = await produireTick(ctx);
      // Le fichier de battement n'est écrit qu'après un tick réussi : un
      // conteneur « healthy » veut dire « les tours passent », pas seulement
      // « le process est vivant ».
      if (erreur === null) {
        await ecrireBattementFichier(cheminBattement);
      }
      await enregistrerTour(pool, identite, 'tick', messageErreur(erreur));
      if (erreur) {
        await journaliserErreurMoteur(pool, erreur, 'tick');
      }
    } catch (err) {
      console.error('[battement] enregistrement impossible', err);
    }
  };

  await ecouterLesFiles(ctx, { ignorer: filesIgnorees });
  console.log(`[worker] pg-boss démarré — ${QUEUES.length} files déclarées.`);
  void tourSequences();

  void tourProduction();
  const producer = setInterval(() => void tourProduction(), DISCOVER_INTERVAL_MS);
  producer.unref();

  await releverDemandes(ctx);
  const demandes = setInterval(() => void releverDemandes(ctx), REQUESTED_RUN_POLL_MS);
  demandes.unref();

  const ticker = setInterval(() => {
    void tourSequences();
  }, TICK_INTERVAL_MS);
  ticker.unref();

  void enqueueReleveSalesBlink(boss, pool);
  const releveSalesBlink = setInterval(() => void enqueueReleveSalesBlink(boss, pool), RELEVE_SALESBLINK_POLL_MS);
  releveSalesBlink.unref();

  // Un hoquet de base pendant l'enfilage ne doit pas tuer le worker : sans ce
  // `.catch`, la promesse rejetée d'un `void` remonte en `unhandledRejection`
  // et arrête le process. Le code suffit, le détail de l'erreur pourrait
  // porter une chaîne de connexion.
  const enfilerReleveGraph = (): void => {
    void enqueueReleveGraph(boss, pool).catch(() => {
      console.error('[releve-graph] enfilage impossible (releve_graph_enqueue)');
    });
  };
  enfilerReleveGraph();
  let balayageAccroches: NodeJS.Timeout | null = null;
  if (!filesIgnorees.includes('accroche.ecrire')) {
    const balayer = (): void => {
      void balayerAccroches(pool, boss).catch(() => {
        console.error('[accroche] balayage impossible (accroche_balayage)');
      });
    };
    balayer();
    balayageAccroches = setInterval(balayer, ACCROCHE_BALAYAGE_POLL_MS);
    balayageAccroches.unref();
  }
  // Pas de file : le balayage ne lève jamais et son drapeau en mémoire empêche deux passages de se
  // chevaucher dans le process. Pas de verrou entre workers (un seul en production, écriture gardée) :
  // voir l'en-tête du module. Aucune file à ignorer ici, il ne dépend pas de pg-boss.
  const verifierEmails = (): void => {
    void balayerVerificationsEmail(pool, encryptionKey).catch(() => {
      console.error('[verif-balayage] passage impossible (verification_emails_balayage)');
    });
  };
  verifierEmails();
  const verificationEmails = setInterval(verifierEmails, VERIFICATION_EMAILS_POLL_MS);
  verificationEmails.unref();
  // Passage direct, sans file : la fonction ne lève jamais et son verrou consultatif évite le double envoi.
  const alerter = (): void => {
    void alerterSessionLinkedInBloquee(dependancesAlerteSessionReelles(pool, encryptionKey)).catch(() => {
      console.error('[alerte-session-linkedin] passage impossible (alerte_session_linkedin)');
    });
  };
  alerter();
  const alerteSession = setInterval(alerter, ALERTE_SESSION_LINKEDIN_POLL_MS);
  alerteSession.unref();
  const releveGraph = setInterval(enfilerReleveGraph, RELEVE_GRAPH_POLL_MS);
  releveGraph.unref();

  // Seulement là où le canal est autorisé : ailleurs, le handler sortirait de toute façon.
  let envoiLinkedIn: NodeJS.Timeout | null = null;
  if (process.env.JAY_REACH_LINKEDIN === '1' && !filesIgnorees.includes('linkedin.envoi')) {
    // Même raison que la relève Graph : un hoquet de base ne doit pas tuer le worker.
    const enfilerEnvoiLinkedIn = (): void => {
      void enqueueEnvoiLinkedIn(boss, pool).catch((err: unknown) => {
        // Le canal d'envoi n'avait AUCUNE surface d'erreur pour l'opérateur : ni
        // `engine_status`, ni le journal d'activité, ni l'écran. Une évaluation qui
        // échoue toutes les minutes se lisait seulement dans les journaux du conteneur,
        // pendant que l'écran continuait d'annoncer un canal prêt.
        console.error('[envoi-linkedin] évaluation impossible (envoi_linkedin_enqueue)');
        void journaliserErreurMoteur(pool, err instanceof Error ? err : new Error(String(err)), 'envoi LinkedIn');
      });
    };
    enfilerEnvoiLinkedIn();
    envoiLinkedIn = setInterval(enfilerEnvoiLinkedIn, LINKEDIN_ENVOI_POLL_MS);
    envoiLinkedIn.unref();
  }

  /**
   * Le tour des sources LinkedIn. Toutes les demi-heures : il n'enfile au plus qu'un passage par
   * source et par jour, donc la cadence du minuteur ne décide de rien d'autre que du délai avant
   * que la fenêtre d'envoi soit remarquée. Comme l'envoi, il ne tourne que si le canal est actif,
   * et il ne part chez une organisation que si elle l'a demandé.
   */
  let tourLinkedIn: NodeJS.Timeout | null = null;
  if (process.env.JAY_REACH_LINKEDIN === '1' && !filesIgnorees.includes('linkedin.collecte')) {
    const enfilerTourLinkedIn = (): void => {
      void enqueueLinkedInTours(boss, pool).catch((err: unknown) => {
        console.error('[tour-linkedin] tour impossible (linkedin_tour_enqueue)');
        void journaliserErreurMoteur(pool, err instanceof Error ? err : new Error(String(err)), 'tour LinkedIn');
      });
    };
    enfilerTourLinkedIn();
    tourLinkedIn = setInterval(enfilerTourLinkedIn, LINKEDIN_TOUR_POLL_MS);
    tourLinkedIn.unref();
  }

  /** Le rattrapage des fiches de post incomplètes : même condition que la collecte, dont il partage le navigateur. */
  let fichesPost: NodeJS.Timeout | null = null;
  if (process.env.JAY_REACH_LINKEDIN === '1' && !filesIgnorees.includes('linkedin.fiche-post')) {
    const enfilerFichesPost = (): void => {
      void enqueueFichesPostALire(boss, pool).catch((err: unknown) => {
        console.error('[fiche-post] enfilage impossible (fiche_post_enqueue)');
        void journaliserErreurMoteur(pool, err instanceof Error ? err : new Error(String(err)), 'fiches de post');
      });
    };
    enfilerFichesPost();
    fichesPost = setInterval(enfilerFichesPost, FICHE_POST_POLL_MS);
    fichesPost.unref();
  }

  /** La relève des réponses LinkedIn : même condition que l'envoi, dont elle partage le navigateur et le verrou. */
  let releveLinkedIn: NodeJS.Timeout | null = null;
  if (process.env.JAY_REACH_LINKEDIN === '1' && !filesIgnorees.includes('linkedin.releve')) {
    const enfilerReleveLinkedIn = (): void => {
      void enqueueReleveLinkedIn(boss, pool).catch((err: unknown) => {
        console.error('[releve-linkedin] enfilage impossible (releve_linkedin_enqueue)');
        void journaliserErreurMoteur(pool, err instanceof Error ? err : new Error(String(err)), 'relève LinkedIn');
      });
    };
    enfilerReleveLinkedIn();
    releveLinkedIn = setInterval(enfilerReleveLinkedIn, RELEVE_LINKEDIN_POLL_MS);
    releveLinkedIn.unref();
  }

  /** La mesure de taille d'entreprise des engageurs LinkedIn : même condition que la relève, dont elle partage navigateur et verrou. */
  let ajoutManuelLinkedIn: NodeJS.Timeout | null = null;
  if (process.env.JAY_REACH_LINKEDIN === '1' && !filesIgnorees.includes('linkedin.ajout-manuel')) {
    const enfilerAjoutManuel = (): void => {
      void enqueueAjoutManuelLinkedIn(boss, pool).catch((err: unknown) => {
        console.error('[ajout-manuel] enfilage impossible (ajout_manuel_enqueue)');
        void journaliserErreurMoteur(pool, err instanceof Error ? err : new Error(String(err)), 'ajout manuel LinkedIn');
      });
    };
    enfilerAjoutManuel();
    ajoutManuelLinkedIn = setInterval(enfilerAjoutManuel, AJOUT_MANUEL_POLL_MS);
    ajoutManuelLinkedIn.unref();
  }

  let tailleLinkedIn: NodeJS.Timeout | null = null;
  if (process.env.JAY_REACH_LINKEDIN === '1' && !filesIgnorees.includes('linkedin.taille')) {
    const enfilerTailleLinkedIn = (): void => {
      void enqueueTailleLinkedIn(boss, pool).catch((err: unknown) => {
        console.error('[taille-linkedin] enfilage impossible (taille_linkedin_enqueue)');
        void journaliserErreurMoteur(pool, err instanceof Error ? err : new Error(String(err)), 'taille LinkedIn');
      });
    };
    enfilerTailleLinkedIn();
    tailleLinkedIn = setInterval(enfilerTailleLinkedIn, TAILLE_LINKEDIN_POLL_MS);
    tailleLinkedIn.unref();
  }

  // La connexion du compte LinkedIn depuis l'écran : écoute du canal chiffré, et purge des demandes abandonnées.
  let arreterEcouteConnexion: (() => void) | null = null;
  let purgeConnexions: NodeJS.Timeout | null = null;
  if (process.env.JAY_REACH_LINKEDIN === '1') {
    // Avant l'écoute : une demande laissée en cours par le processus précédent n'a plus personne pour la conduire.
    await cloreDemandesOrphelines(pool);
    // Une déconnexion demandée et non aboutie (worker arrêté entre-temps) est rejouée : le message d'origine est perdu.
    // AVANT l'écoute : aucune connexion ne peut encore être en cours, donc aucun navigateur à piétiner.
    await reprendreDeconnexionsEnAttente(pool);
    try {
      arreterEcouteConnexion = await ecouterCanalConnexion(pool, (m) => traiterMessageConnexion(pool, m));
    } catch (err: unknown) {
      // Pas d'écoute : la connexion depuis l'écran se ferme d'elle-même en « worker absent », le reste du moteur tourne.
      console.error(`[ecoute-connexion] démarrage impossible (${err instanceof Error ? err.name : 'erreur'})`);
    }
    const purgerConnexions = (): void => {
      void pool.query(SQL_PURGER).catch((err: unknown) => {
        console.error(`[connexion-linkedin] purge impossible (${err instanceof Error ? err.name : 'erreur'})`);
      });
    };
    purgerConnexions();
    purgeConnexions = setInterval(purgerConnexions, CONNEXION_LINKEDIN_PURGE_POLL_MS);
    purgeConnexions.unref();
  }

  const enfilerPurge = (): void => {
    void boss.send('retention.purge', {}).catch(() => {
      console.error('[retention-purge] enfilage impossible (retention_purge_enqueue)');
    });
  };
  enfilerPurge();
  const purge = setInterval(enfilerPurge, RETENTION_PURGE_POLL_MS);
  purge.unref();

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[worker] ${signal} reçu, arrêt propre…`);
    clearInterval(producer);
    clearInterval(demandes);
    if (tourLinkedIn) clearInterval(tourLinkedIn);
    if (fichesPost) clearInterval(fichesPost);
    if (tailleLinkedIn) clearInterval(tailleLinkedIn);
    if (ajoutManuelLinkedIn) clearInterval(ajoutManuelLinkedIn);
    if (releveLinkedIn) clearInterval(releveLinkedIn);
    clearInterval(ticker);
    clearInterval(releveSalesBlink);
    clearInterval(releveGraph);
    clearInterval(alerteSession);
    if (balayageAccroches) clearInterval(balayageAccroches);
    clearInterval(verificationEmails);
    clearInterval(purge);
    if (envoiLinkedIn) clearInterval(envoiLinkedIn);
    if (purgeConnexions) clearInterval(purgeConnexions);
    arreterEcouteConnexion?.();
    await boss.stop({ graceful: true });
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[worker] échec au démarrage', err);
  process.exit(1);
});
