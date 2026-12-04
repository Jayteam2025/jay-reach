/**
 * Traitements du moteur, indépendants du mode d'exécution.
 *
 * Le worker les branche sur des écouteurs pg-boss et tourne en permanence. Les
 * routes planifiées de l'application les appellent en lot, sans écouteur. Une
 * seule définition pour les deux : deux copies auraient fini par diverger, et
 * cette divergence-là se paie par des envois qui partent d'un côté et pas de
 * l'autre.
 *
 * Chaque fonction reçoit le contexte plutôt que de le capturer, ce qui la rend
 * appelable depuis n'importe où — y compris depuis une fonction serverless qui
 * ne vit que le temps d'une requête.
 */
import type { Pool } from 'pg';
import type PgBoss from 'pg-boss';
import {
  QUEUES,
  resolveScoringModel,
  placesRestantes,
  reduireLotAuReste,
  ecrireEvenement,
  nettoyerMessageErreurJournal,
  plafondDuJour,
  fuseauDeLOrganisation,
  jourCourantDansFuseau, estSignalDePersonne,
  envoiRetenuParUnPost} from '@jay-reach/core';
import { runDiscover, type DiscoverJob } from './handlers/discover.js';
import { runQualify, type QualifyJob } from './handlers/qualify.js';
import { runScore, DEFAULT_BATCH, compterSignauxScorables, type ScoreSummary } from './handlers/score.js';
import { createAnthropicScorer } from './scorer-anthropic.js';
import { runLinkedInDispatch, isLinkedInChannel, type DispatchJob } from './handlers/dispatch.js';
import { envoyerEmailSalesBlink } from './handlers/email-salesblink.js';
import { releverSalesBlink } from './handlers/releve-salesblink.js';
import { releverGraph } from './handlers/releve-graph.js';
import {
  runResolveCompany,
  toCompanyEnrichment,
  runFindContacts,
  type EnrichCompanyJob,
  type EnrichContactsJob,
} from './handlers/enrich.js';
import {
  enrichirContactConnu,
  dependancesEnrichissementReelles,
} from './handlers/enrichment-contact-connu.js';
import { inscrireContact, reprendreInscriptionsSansCoordonnee, tickDueEnrollments, type EnrollJob } from './handlers/sequence.js';
import { rejeterFichesPostExpirees } from './linkedin/posts-fiches.js';
import { arreterSequenceDeLaLigne } from './handlers/envoi-linkedin.js';
import { chargerLigneInscription, loadSnippets, rendreCorpsDeLEtape } from './handlers/message-values.js';
import {
  insertSignals,
  upsertResolvedAccount,
  attachSignalsToAccount,
  startSourceRun,
  finishSourceRun,
  closeStaleSourceRuns,
  enqueueLinkedInAction,
} from './db.js';
import {
  persistCompanyEnrichment,
  persistEnrichedContact,
  alignAccountDomainOnContacts,
} from './enrichment-persist.js';
import { resolveProviderCredentials } from './credentials.js';
import {
  AGE_MAX_SIGNAL_JOURS,
  ecarterSignauxTropAnciens,
  enqueueDiscoverForActiveSources,
  enqueueScoringForOrgs,
  enqueueEnrichmentForQualified,
  enqueueEnrichmentContactsConnus,
  enqueueEnrollments,
  enqueueRequestedRuns,
} from './producer.js';
import {
  dependancesCollecteReelles,
  traiterCollecteLinkedIn,
  type CollecteLinkedInJob,
} from './handlers/collecte-linkedin.js';
import { dependancesEnvoiReelles, traiterEnvoiLinkedIn, type EnvoiLinkedInJob } from './handlers/envoi-linkedin.js';
import { dependancesAccrocheReelles, schemaJobAccroche, traiterEcritureAccroche } from './handlers/accroche.js';
import { dependancesFichePostReelles, traiterFichePost, type FichePostJob } from './handlers/fiche-post.js';
import { dependancesReleveReelles, traiterReleveLinkedIn, type ReleveLinkedInJob } from './handlers/releve-linkedin.js';
import { dependancesAjoutManuelReelles, traiterAjoutManuelLinkedIn, type AjoutManuelJob } from './handlers/ajout-manuel-linkedin.js';
import { dependancesTailleReelles, traiterTailleLinkedIn, type TailleLinkedInJob } from './handlers/taille-linkedin.js';
import { traiterRetentionPurge } from './handlers/retention-purge.js';
import { traiterImportsAnnuaire } from './handlers/annuaire-masse.js';
import { purgeExpiredCache } from './provider-cache.js';
import { verifyDeliverability, PLAFOND_REOON_PAR_DEFAUT } from './email-verification.js';
import { refreshDomainPatterns, domainOf } from './domain-patterns.js';
import { deterministicUuid, currentBucket } from './ids.js';

export interface Contexte {
  readonly boss: PgBoss;
  readonly pool: Pool;
  /** Clé du coffre. Absente : repli sur les variables d'environnement. */
  readonly encryptionKey?: string | undefined;
  /**
   * Temps qu'une collecte a le droit de prendre. Absent en mode permanent, où
   * rien ne coupe le worker ; renseigné par la route planifiée, dont la
   * fonction est tuée au plafond d'exécution — et la collecte perdue avec.
   */
  readonly budgetCollecteMs?: number | undefined;
}

/** Files qui ont un traitement. Les autres sont déclarées mais inertes. */
export const FILES_BRANCHEES = [
  'sources.discover',
  'signals.qualify',
  'signals.score',
  'actions.dispatch',
  'enrichment.company',
  'enrichment.contacts',
  'enrichment.contact_connu',
  'sequence.enroll',
  'sequence.tick',
  'inbox.sync',
  'inbox.sync_graph',
  'linkedin.collecte',
  // Exclue de `consommerLesFiles` (voir `FILES_AVEC_NAVIGATEUR`) ; la garde `JAY_REACH_LINKEDIN`
  // en tête du handler n'est que la seconde barrière.
  'linkedin.envoi',
  // Ouvre une page LinkedIn : exclue de `consommerLesFiles` (voir `FILES_AVEC_NAVIGATEUR`).
  'linkedin.fiche-post',
  // Ouvre le navigateur du serveur : exclue de `consommerLesFiles` (voir `FILES_AVEC_NAVIGATEUR`).
  'linkedin.releve',
  // Ouvre le navigateur du serveur : exclue de `consommerLesFiles` (voir `FILES_AVEC_NAVIGATEUR`).
  'linkedin.taille',
  // Ouvre le navigateur du serveur : exclue de `consommerLesFiles` (voir `FILES_AVEC_NAVIGATEUR`).
  'linkedin.ajout-manuel',
  // Écriture d'une accroche IA : un appel au modèle, aucun navigateur.
  'accroche.ecrire',
  'retention.purge',
] as const;

/**
 * Files dont le traitement ouvre un navigateur. `consommerLesFiles` (route cron de Vercel) ne les
 * prend JAMAIS : un environnement sans navigateur qui les ferait traiter verrait le handler sortir
 * normalement, `complete` marquerait le job terminé, et en `retryLimit: 0` l'occasion d'envoi
 * (ou la collecte) serait détruite sans un message d'erreur. Elles restent à qui a un navigateur :
 * le worker permanent.
 */
export const FILES_AVEC_NAVIGATEUR: readonly string[] = ['linkedin.collecte', 'linkedin.envoi', 'linkedin.fiche-post', 'linkedin.releve', 'linkedin.taille', 'linkedin.ajout-manuel'];

const FULLENRICH_PROVIDER = 'fullenrich';
const REOON_PROVIDER = 'reoon';
const ANTHROPIC_PROVIDER = 'anthropic';

/** Fréquence du producteur. Sert aussi de fenêtre de déduplication des jobs. */
export const DISCOVER_INTERVAL_MS = Number(process.env.DISCOVER_INTERVAL_MS ?? 15 * 60 * 1000);
/** Fréquence du tick de séquence. Même rôle de fenêtre. */
export const TICK_INTERVAL_MS = Number(process.env.TICK_INTERVAL_MS ?? 60 * 1000);

/**
 * Fenêtre de rejeu des actions email laissées `scheduled` (expéditeur
 * désactivé, plafond fournisseur atteint, erreur transitoire sous le seuil de
 * retry) : au plus un rejeu par action toutes les cinq minutes. Constante
 * fixe, pas lue dans l'environnement — contrairement aux plafonds et cadences
 * de l'écran Fournisseurs, ce n'est pas un réglage que l'opérateur ajuste.
 */
export const REJEU_ACTIONS_EMAIL_MS = 5 * 60 * 1000;

// --------------------------------------------------- journal d'activité (T6)

/** Noms d'affichage des connecteurs de signaux, pour le libellé `source_run` du journal. */
const LIBELLES_PROVIDER_SOURCE: Record<string, string> = {
  adzuna: 'Adzuna',
  francetravail: 'France Travail',
  apify: 'Apify',
};

/**
 * Libellé + détail d'un passage de collecte, pour `ecrireEvenement` (action
 * `source_run`). `ecartesAge` (I3, revue finale du 17/09) compte les offres
 * écartées par `insertSignals` pour cause d'âge (`age_max_offres_jours` /
 * `sources.config.ageMaxJours`) — distinct des doublons déjà connus, pour que
 * l'opérateur voie CE QUI a filtré, pas un seul total opaque.
 */
export function libelleSourceRun(
  provider: string,
  found: number,
  added: number,
  ecartesAge = 0,
): { libelle: string; detail?: string } {
  const nom = LIBELLES_PROVIDER_SOURCE[provider] ?? provider;
  const dejaConnues = Math.max(0, found - added - ecartesAge);
  const libelle = `Passage ${nom} : ${found} offre(s) lue(s), ${added} retenue(s)`;
  const details: string[] = [];
  if (dejaConnues > 0) details.push(`${dejaConnues} offre(s) déjà connue(s) ignorée(s).`);
  if (ecartesAge > 0) details.push(`${ecartesAge} offre(s) trop ancienne(s) écartée(s).`);
  return details.length > 0 ? { libelle, detail: details.join(' ') } : { libelle };
}

/** Libellé + détail d'un lot de scoring, pour `ecrireEvenement` (action `scoring_batch`). */
export function libelleScoringBatch(resume: { scored: number; qualified: number; learned: number }): {
  libelle: string;
  detail?: string;
} {
  const libelle = `Scoring : ${resume.scored} signal(aux) noté(s), ${resume.qualified} retenu(s) au-dessus du seuil`;
  return resume.learned > 0
    ? { libelle, detail: `${resume.learned} entreprise(s) appris(e)(s) comme cabinet(s) de recrutement.` }
    : { libelle };
}

/**
 * Libellé + détail d'un lot d'enrichissement, pour `ecrireEvenement` (action
 * `enrichment_batch`). Le crédit FullEnrich est fixé à 1 : il a déjà été
 * consommé par paire compte/persona AVANT l'enfilement de ce job
 * (`app.consume_provider_credit`, `enqueueEnrichmentForQualified` dans
 * `producer.ts`) — jamais reconsommé ici, ce lot en représente donc toujours
 * exactement un.
 */
export function libelleEnrichmentBatch(
  companyName: string,
  contactsTraites: number,
  emailsTrouves: number,
): { libelle: string; detail: string } {
  return {
    // R24 (tour de correction 1) : `contactsTraites` est le nombre de contacts
    // réellement passés dans le lot (`contacts.length` de `runFindContacts`),
    // jamais `maxContacts` — ce que le lot a demandé n'est pas ce qu'il a reçu.
    libelle: `Enrichissement ${companyName} : ${emailsTrouves} email(s) trouvé(s) sur ${contactsTraites} contact(s) traité(s)`,
    detail: '1 crédit FullEnrich consommé.',
  };
}

/**
 * Écrit `scoring_batch` dans le journal. Isolée de `traiterScore` (tour de
 * correction 1, point 5) : `runScore` dépend d'un scorer LLM sans harnais de
 * test existant, cette fonction reste testable seule avec un pool factice.
 * N'échoue jamais le handler appelant.
 */
export async function journaliserScoringBatch(pool: Pool, organisationId: string, resume: ScoreSummary): Promise<void> {
  try {
    await ecrireEvenement(pool, {
      organisationId,
      // Voir le commentaire au point d'appel : même `entityType` qu'`engine_error`.
      entityType: 'engine',
      entityId: null,
      action: 'scoring_batch',
      diff: libelleScoringBatch(resume),
    });
  } catch (err) {
    console.warn('[journal] scoring_batch', err);
  }
}

/**
 * Écrit `enrichment_batch` dans le journal. Isolée de `traiterEnrichContacts`
 * pour la même raison (dépendance FullEnrich sans harnais de test). N'échoue
 * jamais le handler appelant.
 */
export async function journaliserEnrichmentBatch(
  pool: Pool,
  organisationId: string,
  companyName: string,
  contactsTraites: number,
  emailsTrouves: number,
): Promise<void> {
  try {
    await ecrireEvenement(pool, {
      organisationId,
      entityType: 'engine',
      entityId: null,
      action: 'enrichment_batch',
      diff: libelleEnrichmentBatch(companyName, contactsTraites, emailsTrouves),
    });
  } catch (err) {
    console.warn('[journal] enrichment_batch', err);
  }
}

// ---------------------------------------------------------------- collecte

export async function traiterDiscover(ctx: Contexte, data: DiscoverJob): Promise<void> {
  const { pool, boss, encryptionKey } = ctx;
  const credentials = await resolveProviderCredentials(pool, data.organizationId, data.provider, { encryptionKey });
  if (!credentials) {
    console.warn(`[discover] provider ${data.provider} non configuré pour l’org ${data.organizationId} — job ignoré`);
    return;
  }
  const runId = await startSourceRun(pool, data.sourceId, data.sourceProviderId);
  try {
    const result = await runDiscover(
      ctx.budgetCollecteMs !== undefined ? { ...data, budgetMs: ctx.budgetCollecteMs } : data,
      credentials,
    );
    // I3 (revue finale du 17/09) : réglage de la source si présent, sinon le
    // défaut d'organisation — même chaîne de repli que les autres plafonds
    // (R83). `insertSignals` écarte les offres plus vieilles AVANT insertion.
    const ageMaxJours =
      data.ageMaxJours ?? (await plafondDuJour(pool, data.organizationId, 'age_max_offres_jours'));
    const { inserted, ecartesAge } = await insertSignals(
      pool,
      data.organizationId,
      data.sourceId,
      data.provider,
      result.signals,
      ageMaxJours,
    );
    // Chaînage : chaque NOUVEAU signal (avec une entreprise) part en qualification.
    // Id déterministe par signal => un signal ne se qualifie qu'une fois.
    //
    // Tous en une insertion : un appel par signal coûtait un aller-retour
    // réseau chacun, et une collecte de plusieurs centaines d'offres dépassait
    // à elle seule le plafond d'exécution d'une fonction serverless.
    const aQualifier = inserted.flatMap((sig) =>
      sig.companyName
        ? [
            {
              name: 'signals.qualify',
              id: deterministicUuid('qualify', sig.signalId),
              data: {
                organizationId: sig.organizationId,
                companyName: sig.companyName,
                signalId: sig.signalId,
              } satisfies QualifyJob,
            },
          ]
        : [],
    );
    if (aQualifier.length > 0) {
      await boss.insert(aQualifier);
    }
    await finishSourceRun(pool, runId, { found: result.signals.length, added: inserted.length, status: 'success' });
    console.log(
      `[discover] ${result.signals.length} trouvés, ${inserted.length} nouveaux → qualif, ${ecartesAge} écarté(s) (âge), ${result.errors.length} erreur(s) en ${result.duration_ms} ms`,
    );
    try {
      await ecrireEvenement(pool, {
        organisationId: data.organizationId,
        entityType: 'source',
        entityId: data.sourceId,
        action: 'source_run',
        diff: libelleSourceRun(data.provider, result.signals.length, inserted.length, ecartesAge),
      });
    } catch (err) {
      console.warn('[journal] source_run', err);
    }
  } catch (err) {
    await finishSourceRun(pool, runId, { found: 0, added: 0, status: 'error', error: String(err) });
    try {
      await ecrireEvenement(pool, {
        organisationId: data.organizationId,
        entityType: 'engine',
        entityId: null,
        action: 'engine_error',
        diff: { libelle: nettoyerMessageErreurJournal(err instanceof Error ? err.message : String(err)) },
      });
    } catch (err2) {
      console.warn('[journal] engine_error', err2);
    }
    throw err; // laisse pg-boss appliquer le backoff/reprise
  }
}

// ----------------------------------------------------------- qualification

export async function traiterQualify(ctx: Contexte, data: QualifyJob): Promise<void> {
  const { pool } = ctx;
  // Un signal de personne : ni résolution d'entreprise, ni compte créé à son nom.
  if (estSignalDePersonne(data.kind ?? '')) return;
  const resolved = await runQualify(data);
  const accountId = await upsertResolvedAccount(pool, {
    organizationId: data.organizationId,
    name: data.companyName,
    siren: resolved?.siren ?? null,
    nafCode: resolved?.naf_code ?? null,
    trusted: resolved?.trusted ?? false,
    opposition: resolved?.opposition ?? false,
  });
  // Rattachement du signal au compte. C'est ce lien qui rend effectifs le
  // pré-filtre des cabinets par code NAF et le filtre d'opposition au
  // démarchage : le scoring les lit via `signals.account_id`. Sans lui, les
  // deux garde-fous existent dans le code mais ne s'appliquent jamais.
  //
  // On rattache aussi les autres signaux de la MÊME entreprise encore sans
  // compte : une entreprise qui publie dix offres n'a pas à être résolue dix
  // fois auprès de l'annuaire, et les signaux déjà collectés se rattrapent.
  if (accountId) {
    const lies = await attachSignalsToAccount(pool, data.organizationId, data.companyName, accountId);
    console.log(
      `[qualify] compte=${accountId} SIREN=${resolved?.siren ?? '—'} (${resolved?.name_match ?? 'n/a'})` +
        `${resolved?.opposition ? ' [opposition démarchage]' : ''} — ${lies} signal(aux) rattaché(s)`,
    );
  } else {
    console.warn(`[qualify] ${data.companyName} : aucun compte résolu, signal non rattaché`);
  }
}

// ------------------------------------------------------------------ scoring

export async function traiterScore(ctx: Contexte, data: { organizationId: string }): Promise<void> {
  const { pool, encryptionKey } = ctx;
  const credentials = await resolveProviderCredentials(pool, data.organizationId, ANTHROPIC_PROVIDER, { encryptionKey });
  const apiKey = credentials?.api_key;
  if (!apiKey) {
    console.warn(`[score] Anthropic non configuré pour l’org ${data.organizationId} — job ignoré`);
    return;
  }
  // Niveau `smart` (Sonnet par défaut), surchargeable par org via la config du
  // provider (`model_smart`) — jamais par variable d'env.
  console.log(`[score] org ${data.organizationId} : modèle ${resolveScoringModel('smart', credentials)}`);
  // R83 (relecture tâche 21) : `plafondDuJour` lit `organization_settings` (le
  // réglage posé dans l'écran Réglages › Plafonds) avant tout repli — avant ce
  // correctif, `lirePlafondFournisseur` lisait `credentials.config.daily_cap`
  // et ignorait complètement ce réglage, si bien qu'un plafond de scoring
  // changé dans l'écran n'était jamais appliqué par le moteur.
  const plafond = await plafondDuJour(pool, data.organizationId, 'scoring_par_jour');
  // #118 (tour de correction 5) : jour de l'ORGANISATION, pas `current_date`
  // (le fuseau du serveur, UTC) — même clé de jour que la lecture de l'écran
  // Plafonds (`lireConsommationDuJour`) et que le crédit consommé plus bas.
  const fuseau = await fuseauDeLOrganisation(pool, data.organizationId);
  const jour = jourCourantDansFuseau(fuseau);
  const usage = await pool.query<{ used: number }>(
    `select used from provider_daily_usage
      where organization_id = $1 and provider_id = $2 and usage_date = $3::date`,
    [data.organizationId, ANTHROPIC_PROVIDER, jour],
  );
  // Compte exactement ce que runScore sélectionnera ET scorera (même source
  // avec un prompt exploitable) : un signal dont la source n'a pas de prompt
  // reste `new` indéfiniment, et le compter ici viderait le plafond du jour
  // sans qu'aucun appel au modèle n'ait lieu (I1, revue du 10/09/2026).
  const nbEnAttente = await compterSignauxScorables(pool, data.organizationId);
  if (nbEnAttente === 0) {
    console.log(`[score] org ${data.organizationId} : aucun signal scorable — ignoré`);
    return;
  }
  const reste = placesRestantes(plafond, usage.rows[0]?.used ?? 0);
  const lot = reduireLotAuReste(Math.min(DEFAULT_BATCH, nbEnAttente), reste);
  if (lot === 0) {
    if (plafond === 0) {
      console.warn(`[score] org ${data.organizationId} : scoring en pause (plafond 0)`);
    } else {
      console.warn(`[score] org ${data.organizationId} : plafond quotidien de scoring atteint (${plafond}/jour), ${nbEnAttente} signaux en attente`);
    }
    return;
  }
  const credit = await pool.query<{ ok: boolean }>(
    `select app.consume_provider_credit($1, $2, $3, $4, $5::date) as ok`,
    [data.organizationId, ANTHROPIC_PROVIDER, plafond, lot, jour],
  );
  if (credit.rows[0]?.ok !== true) {
    console.warn(`[score] org ${data.organizationId} : credit de scoring refuse (plafond ${plafond}/jour)`);
    return;
  }
  const summary = await runScore({ pool, organizationId: data.organizationId, scorer: createAnthropicScorer(apiKey, credentials), batchSize: lot });
  if (summary.skippedNoPrompt) {
    console.log(`[score] org ${data.organizationId} : aucune source configurée avec prompt de scoring — ignoré`);
    return;
  }
  console.log(
    `[score] org ${data.organizationId} : ${summary.considered} examinés, ${summary.prefiltered} pré-filtrés, ` +
      `${summary.qualified} qualifiés, ${summary.discarded} écartés, ${summary.learned} appris`,
  );
  await journaliserScoringBatch(pool, data.organizationId, summary);
}

// -------------------------------------------------------------------- envoi

export async function traiterDispatch(ctx: Contexte, data: DispatchJob): Promise<void> {
  const { pool, encryptionKey } = ctx;
  // Canal LinkedIn : aucune API d'envoi. On enfile l'action ; le serveur
  // l'exécute lui-même (Voyager, session LinkedIn du serveur, pacing appliqué
  // avant chaque envoi).
  if (isLinkedInChannel(data.channel)) {
    const id = await runLinkedInDispatch(pool, data);
    console.log(`[dispatch] LinkedIn ${data.channel} → ${id ? `enfilé ${id}` : 'déjà en file (dédup)'}`);
    return;
  }
  // Canal email : SalesBlink. Résolution de la clé, de l'expéditeur, du
  // plafond, du rendu et du mode d'envoi — tout se passe dans le handler.
  await envoyerEmailSalesBlink({ pool, encryptionKey }, data);
}

// -------------------------------------------------------------- séquenceur

export async function traiterEnroll(ctx: Contexte, data: EnrollJob): Promise<void> {
  const { pool, boss } = ctx;
  const resultat = await inscrireContact(pool, data);
  if (!('id' in resultat)) {
    const dit: Record<typeof resultat.refus, string> = {
      contact_exclu: 'contact exclu (réponse reçue ou « ne plus contacter ») — ignoré',
      deja_inscrit: 'déjà inscrit — ignoré',
      plafond_du_jour: 'plafond du jour atteint — reporté (déjà journalisé)',
      post_non_valide: 'post non validé — retenu (déjà journalisé)',
      non_inscrit: 'aucune inscription créée — ignoré',
    };
    console.log(`[enroll] contact ${data.contactId} ${dit[resultat.refus]}`);
    return;
  }
  const id = resultat.id;
  await boss.insert([
    { name: 'sequence.tick', id: deterministicUuid('tick', id, currentBucket(TICK_INTERVAL_MS)), data: {} },
  ]);
  console.log(`[enroll] inscription ${id} créée`);
}

interface ActionEnAttenteRow {
  readonly action_id: string;
  readonly organization_id: string;
  readonly enrollment_id: string;
  readonly step_id: string;
  readonly sender_id: string | null;
  readonly contact_id: string;
  readonly campaign_id: string;
  readonly template_parent_id: string | null;
  readonly locale: string | null;
}

/**
 * Relance les actions email laissées `scheduled` par un envoi précédent qui
 * n'a ni échoué ni réussi — `envoyerEmailSalesBlink` les laisse intactes
 * plutôt que de les bloquer (expéditeur désactivé, plafond fournisseur
 * atteint, erreur transitoire sous le seuil de retry), et rien d'autre ne les
 * relance : l'id du job de dispatch initial est déterministe par action, une
 * réinsertion identique serait donc dédupliquée par pg-boss sans jamais
 * réessayer.
 *
 * Fenêtre de deux minutes avant de considérer une action bloquée : le temps
 * qu'un envoi en cours se termine. Fenêtre de rejeu de cinq minutes
 * (`REJEU_ACTIONS_EMAIL_MS`) : un id de job différent par seau temporel, pour
 * qu'un rejeu ne s'accumule pas à chaque tour du tick (60 s) tant que l'action
 * reste en attente. `envoyerEmailSalesBlink` relit l'état de l'action à
 * l'exécution : une action déjà partie ou bloquée entre-temps est ignorée.
 *
 * `e.status in ('active', 'completed')` et l'absence de suppression active
 * sur l'adresse (C1, revue finale du 11/09 ; élargi à `completed` par le
 * hotfix du 11/09) : sans ce filtre, une inscription arrêtée pendant qu'une
 * action reste `scheduled` — l'expéditeur coupé par la vérification IMAP, un
 * prospect qui répond ou rebondit entre-temps — voyait son email repartir
 * dès l'expéditeur rétabli, vers quelqu'un qui avait déjà répondu ou une
 * adresse désinscrite. `completed` est inclus au même titre que `active` :
 * le tick y bascule l'inscription dès la dernière étape planifiée, avant même
 * que l'action ne soit envoyée — un email de dernière étape resterait sinon
 * `scheduled` sans jamais être repris. Même garde que `hasActiveSuppression`
 * (`sequence.ts`), portée sur l'adresse du contact déjà jointe ici.
 *
 * `camp.status = 'active'` (F14) : ce balayage enfile un job `actions.dispatch`
 * SANS repasser par la sélection des inscriptions dues (`tickDueEnrollments`,
 * `sequence.ts`) — sans ce même filtre ici, une action laissée `scheduled`
 * (expéditeur coupé, plafond atteint) au moment où sa campagne est mise en
 * pause ou archivée repartait quand même dès l'expéditeur ou le plafond
 * rétabli, malgré le gate posé côté tick.
 */
export async function rejouerActionsEmailEnAttente(ctx: Contexte): Promise<number> {
  const { pool, boss } = ctx;
  const res = await pool.query<ActionEnAttenteRow>(
    `select a.id as action_id, a.organization_id, a.enrollment_id, a.step_id, a.sender_id,
            e.contact_id, e.campaign_id, s.template_parent_id, c.locale
       from actions a
       join enrollments e on e.id = a.enrollment_id
       join contacts c on c.id = e.contact_id
       join campaigns camp on camp.id = e.campaign_id
       join sequence_steps s on s.id = a.step_id
       join organizations org on org.id = a.organization_id
      where a.channel = 'email'
        -- approved AUTANT que scheduled : une action approuvée par un humain n'était reprise
        -- par AUCUN chemin — les deux balayages filtraient scheduled, approuverEnvoi n'enfile
        -- rien, et rien ne la ramenait en arrière. Elle restait approved sans erreur, pendant
        -- que l'écran la comptait comme « prévue ». pending_approval reste dehors : elle attend
        -- encore un accord, et la laisser partir casserait la règle non négociable n°1.
        and a.status in ('scheduled', 'approved')
        and a.dispatched_at is null
        and a.created_at < now() - interval '2 minutes'
        and org.sending_paused_at is null
        and e.status in ('active', 'completed')
        and camp.status = 'active'
        and not exists (
          select 1 from suppressions sup
           where sup.organization_id = a.organization_id
             and sup.scope = 'email'
             and sup.value = c.email
             and (sup.expires_at is null or sup.expires_at > now())
        )
      order by a.created_at asc
      limit 200`,
  );
  const bucket = currentBucket(REJEU_ACTIONS_EMAIL_MS);
  let rejouees = 0;
  for (const row of res.rows) {
    const job: DispatchJob = {
      organizationId: row.organization_id,
      channel: 'email',
      actionId: row.action_id,
      email: {
        enrollmentId: row.enrollment_id,
        contactId: row.contact_id,
        stepId: row.step_id,
        campaignId: row.campaign_id,
        templateParentId: row.template_parent_id,
        senderId: row.sender_id,
        locale: row.locale,
      },
    };
    await boss.insert([
      { name: 'actions.dispatch', id: deterministicUuid('dispatch-rejeu', row.action_id, bucket), data: job },
    ]);
    rejouees += 1;
  }
  return rejouees;
}

/**
 * Relance les actions LinkedIn qui n'ont JAMAIS été enfilées : le symétrique de
 * `rejouerActionsEmailEnAttente` pour les canaux `linkedin_invite` et `linkedin_message`.
 *
 * Le défaut, mesuré en production le 08/10 : le tick crée l'action et demande son dispatch UNE
 * seule fois. Si le dispatcher refuse alors d'enfiler (déduplication, échec transitoire), l'action
 * reste `scheduled`, `dispatched_at` nul, et plus personne ne réessaie. Deux verrous
 * indépendants : l'id du job de dispatch est déterministe SANS composante de jour (une fois
 * consommé, il ne se recrée plus), et la sélection du tick exige une inscription `active` avec
 * une échéance, alors que le tick bascule l'inscription en `completed`, échéance nulle, dès que la
 * DERNIÈRE étape est planifiée. Une séquence LinkedIn à une seule étape est le pire cas.
 * `rejouerActionsLinkedInReprises` ne couvre pas ce cas : elle ne voit que les lignes de file
 * portant `reprise_le`, et ici aucune ligne de file n'a jamais été créée.
 *
 * Même fenêtre et mêmes seaux que le rejeu email : deux minutes avant de juger une action bloquée
 * (le temps que le dispatch normal fasse son travail), un id de job par seau de
 * `REJEU_ACTIONS_EMAIL_MS` pour que le job soit recréé à chaque seau tant que l'action n'est pas
 * partie, sans s'accumuler à chaque tour du tick. Aucune collision avec le rejeu email : l'id dépend
 * de l'action, et une action n'appartient qu'à un canal.
 *
 * `e.status in ('active', 'completed')` : `completed` est ICI le cas nominal, pas une exception.
 * C'est l'état dans lequel le tick laisse l'inscription dès que la dernière étape est planifiée,
 * avant même que l'action ne parte ; sans lui, le dernier message d'une séquence perdu au dispatch
 * ne serait jamais repris. Une inscription `paused`, `replied`, `stopped` ou autre reste exclue :
 * quelqu'un a répondu, ou un humain a arrêté la séquence entre-temps.
 *
 * `camp.status = 'active'` (gate F14) et `org.sending_paused_at is null` : ce balayage enfile
 * SANS repasser par la sélection des inscriptions dues du tick, il doit donc porter lui-même les
 * garde-fous du tick. Suppression active : même garde que `hasActiveSuppression` (`sequence.ts`),
 * comparaison de l'URL LinkedIn insensible à la casse.
 *
 * INVARIANT « jamais deux envois pour une même action » : ne sont éligibles que les actions
 * `scheduled`, jamais parties (`dispatched_at` nul) ET sans AUCUNE ligne dans
 * `linkedin_action_queue` (quel que soit son état : une ligne `pending` ou `sent` est un envoi en
 * cours ou fait, une ligne `failed` relève du balayage des orphelines et de la reprise humaine, pas
 * d'ici). Ce balayage est donc disjoint de `rejouerActionsLinkedInReprises`. Il n'enfile qu'un job
 * de dispatch : l'enfilage lui-même repasse par `enqueueLinkedInAction`, gardé par `action_id`.
 *
 * Le job a exactement la forme que produit `tickDueEnrollments`. Le corps est RE-RENDU par le même
 * helper que le tick (`rendreCorpsDeLEtape`) : le modèle a pu être corrigé depuis. Un corps qui ne
 * se rend pas (variable non résolue, langue sans variante) bloque l'action comme le tick la
 * bloque, sans rien enfiler.
 */
export async function rejouerActionsLinkedInEnAttente(ctx: Contexte): Promise<number> {
  const { pool, boss } = ctx;
  const res = await pool.query<{
    action_id: string;
    organization_id: string;
    enrollment_id: string;
    template_parent_id: string | null;
    channel: 'linkedin_invite' | 'linkedin_message';
    contact_id: string;
    signal_id: string | null;
    campaign_id: string;
    linkedin_url: string;
    body_override: string | null;
  }>(
    `select a.id as action_id, a.organization_id, e.id as enrollment_id, st.template_parent_id,
            a.channel::text as channel, e.contact_id, e.signal_id, e.campaign_id, c.linkedin_url, a.body_override /* jr:linkedin_rejeu_attente */
       from actions a
       join enrollments e on e.id = a.enrollment_id
       join contacts c on c.id = e.contact_id
       join campaigns camp on camp.id = e.campaign_id
       join organizations org on org.id = a.organization_id
       left join sequence_steps st on st.id = a.step_id
      where a.channel in ('linkedin_invite', 'linkedin_message')
        -- approved AUTANT que scheduled : une action approuvée par un humain n'était reprise
        -- par AUCUN chemin — les deux balayages filtraient scheduled, approuverEnvoi n'enfile
        -- rien, et rien ne la ramenait en arrière. Elle restait approved sans erreur, pendant
        -- que l'écran la comptait comme « prévue ». pending_approval reste dehors : elle attend
        -- encore un accord, et la laisser partir casserait la règle non négociable n°1.
        and a.status in ('scheduled', 'approved')
        and a.dispatched_at is null
        and a.created_at < now() - interval '2 minutes'
        and org.sending_paused_at is null
        and e.status in ('active', 'completed')
        and camp.status = 'active'
        and c.linkedin_url is not null
        and not exists (
          select 1 from linkedin_action_queue q
           where q.action_id = a.id and q.organization_id = a.organization_id
        )
        and not exists (
          select 1 from suppressions sup
           where sup.organization_id = a.organization_id
             and sup.scope = 'linkedin'
             -- Normalisée des deux côtés : une opposition posée sous une autre graphie
             -- (barre finale, www., paramètres de suivi) doit bloquer la même personne.
             and app.url_linkedin_normalisee(sup.value) = app.url_linkedin_normalisee(c.linkedin_url)
             and (sup.expires_at is null or sup.expires_at > now())
        )
      order by a.created_at asc
      limit 200`,
  );
  const bucket = currentBucket(REJEU_ACTIONS_EMAIL_MS);
  const extraitsParOrg = new Map<string, Map<string, string>>();
  let rejouees = 0;
  for (const row of res.rows) {
    try {
      let messageBody: string | null = null;
      if (row.template_parent_id) {
        const ligne = await chargerLigneInscription(pool, row.enrollment_id);
        if (!ligne) continue;
        if (!extraitsParOrg.has(row.organization_id)) {
          const charges = await loadSnippets(pool, [row.organization_id]);
          extraitsParOrg.set(row.organization_id, charges.get(row.organization_id) ?? new Map());
        }
        const corps = await rendreCorpsDeLEtape(pool, ligne, row.template_parent_id, extraitsParOrg.get(row.organization_id));
        const raisonBlocage = corps.langueManquante
          ? 'missing_locale'
          : corps.variablesManquantes.length > 0 && row.body_override === null
            ? 'missing_variable'
            : corps.accrocheEnAttente && row.body_override === null
              ? 'accroche_en_attente'
              : null;
        if (raisonBlocage) {
          // Comme le tick : l'action est bloquée, l'inscription reste vivante, rien n'est enfilé.
          await pool.query(
            `update actions
                set status = 'blocked', block_reason = $2,
                    payload = coalesce(payload, '{}'::jsonb) || jsonb_build_object('missingVariables', $3::jsonb)
              where id = $1 and organization_id = $4 and status in ('scheduled', 'approved') and dispatched_at is null /* jr:linkedin_rejeu_attente_bloque */`,
            [row.action_id, raisonBlocage, JSON.stringify(corps.variablesManquantes), row.organization_id],
          );
          continue;
        }
        // Retouche + variable manquante : le corps du gabarit a un trou et ne doit JAMAIS partir.
        // On enfile un corps nul : la réclamation rend `coalesce(body_override, null)`, donc la
        // retouche si elle est toujours là, sinon un texte vide que l'envoi refuse (`message_vide`).
        messageBody = corps.variablesManquantes.length > 0 ? null : corps.texte;
      }
      // La garde du post, ICI aussi : ce balayage RE-REND le corps depuis le gabarit COURANT,
      // donc une accroche ajoutée après la création de l'action part par ce chemin sans jamais
      // repasser par le tick. Les variables se résolvent (la fiche porte l'adresse dès la
      // capture), `missing_variable` ne prend pas le relais, et le message nommerait un post que
      // personne n'a relu. Le blocage est RELÂCHÉ par `validerPost` comme celui du tick.
      if (await envoiRetenuParUnPost(pool, row.organization_id, row.campaign_id, row.signal_id)) {
        await pool.query(
          `update actions set status = 'blocked', block_reason = 'post_a_relire'
            where id = $1 and organization_id = $2 and status in ('scheduled', 'approved') and dispatched_at is null /* jr:linkedin_rejeu_attente_post */`,
          [row.action_id, row.organization_id],
        );
        console.warn(`[tick] action LinkedIn ${row.action_id} bloquée : le message nomme un post qui n'est pas relu`);
        continue;
      }
      const job: DispatchJob = {
        organizationId: row.organization_id,
        channel: row.channel,
        actionId: row.action_id,
        linkedin: {
          linkedinUrl: row.linkedin_url,
          actionId: row.action_id,
          contactId: row.contact_id,
          signalId: row.signal_id,
          messageBody,
        },
      };
      await boss.insert([
        { name: 'actions.dispatch', id: deterministicUuid('dispatch-rejeu', row.action_id, bucket), data: job },
      ]);
      rejouees += 1;
    } catch (err) {
      // Une ligne qui échoue ne prive pas les suivantes ; le prochain tick la reprend.
      // L'action est NOMMÉE : sans elle, un échec répété serait indiagnosticable, et c'est
      // exactement ce qui a coûté la matinée du 08/10 (un refus qui ne disait pas sur quoi).
      console.error(
        `[tick] rejeu de l'action LinkedIn ${row.action_id} à retenter (${err instanceof Error ? err.name : 'erreur'})`,
      );
    }
  }
  return rejouees;
}

/**
 * Réenfile les actions LinkedIn qu'un humain a REPRISES (`reprendreInscription` pose
 * `linkedin_action_queue.reprise_le` sur la ligne refusée et repasse l'action en `scheduled`).
 * Sans ce balayage rien ne repartait : la reprise laisse `next_action_at` nul, le tick ne
 * resélectionne pas l'inscription, et seul l'email avait un rejeu. Modèle :
 * `rejouerActionsEmailEnAttente`.
 *
 * INVARIANT « jamais deux envois pour une même action » : ne réenfile QUE la ligne la plus
 * récente de l'action, si elle est `failed`, marquée reprise, et d'un code autre que
 * `resultat_indetermine` ; et seulement si l'action n'a aucune ligne vivante, déjà envoyée ou
 * indéterminée. Une ligne refusée mais NON reprise ne repart jamais seule. Une seule
 * réenfilée par reprise : la nouvelle ligne, plus récente, sort l'action de la sélection.
 * L'adresse est relue sur le contact (l'opérateur vient de la corriger) et le corps est RE-RENDU
 * depuis le modèle, par le même helper que le tick (`rendreCorpsDeLEtape`) : le texte rendu à
 * l'origine est périmé dès que l'opérateur corrige le modèle, et un message périmé PARTIRAIT.
 * Un corps qui ne se rend pas (variable non résolue, langue sans variante) bloque l'action comme
 * le tick la bloque, sans rien enfiler.
 *
 * L'enfilage déduplique par contact et type, le balayage raisonne par action : quand ils divergent
 * (même personne dans deux campagnes), l'insertion est refusée. Ce refus ne reste PAS muet : la
 * marque de reprise est levée et le geste de pause appliqué (`deja_en_attente`), sinon la ligne
 * serait exclue des deux balayages pour toujours.
 */
export async function rejouerActionsLinkedInReprises(ctx: Pick<Contexte, 'pool'>): Promise<number> {
  const { pool } = ctx;
  const res = await pool.query<{
    action_id: string;
    queue_id: string;
    enrollment_id: string;
    template_parent_id: string | null;
    organization_id: string;
    kind: 'invite' | 'message';
    contact_id: string;
    signal_id: string | null;
    campaign_id: string;
    /** Le signal de l'INSCRIPTION, celui que la garde du post juge — `q.signal_id` est celui de la file. */
    signal_inscription: string | null;
    linkedin_url: string;
    body_override: string | null;
  }>(
    `select a.id as action_id, q.id as queue_id, e.id as enrollment_id, st.template_parent_id,
            a.organization_id, q.kind, e.contact_id, q.signal_id, e.campaign_id,
            e.signal_id as signal_inscription,
            coalesce(c.linkedin_url, q.linkedin_url) as linkedin_url, a.body_override /* jr:linkedin_rejeu_reprises */
       from actions a
       left join sequence_steps st on st.id = a.step_id
       join enrollments e on e.id = a.enrollment_id
       join contacts c on c.id = e.contact_id
       join campaigns camp on camp.id = e.campaign_id
       join organizations org on org.id = a.organization_id
       join lateral (
         select * from linkedin_action_queue l
          where l.action_id = a.id and l.organization_id = a.organization_id
          order by l.created_at desc, l.id desc
          limit 1
       ) q on true
      where a.channel in ('linkedin_invite', 'linkedin_message')
        -- approved AUTANT que scheduled, comme les deux autres balayages : une action approuvée
        -- par un humain n'était lue par AUCUN des trois, et le balayage des actions jamais
        -- enfilées l'exclut en plus par son not exists sur la file. Ouvrir deux sorties sur
        -- trois fabriquait un blocage définitif et muet, créé par notre propre élargissement.
        and a.status in ('scheduled', 'approved')
        -- completed comme dans le rejeu des attentes : le tick pose completed dès que la dernière étape
        -- est planifiée, et une relance de l'opérateur (#197) d'un échec en dernière étape laisse
        -- l'inscription completed. Sans lui cette reprise ne repartait jamais.
        and e.status in ('active', 'completed')
        and camp.status = 'active'
        and org.sending_paused_at is null
        and q.status = 'failed'
        and q.reprise_le is not null
        and q.error_code is distinct from 'resultat_indetermine'
        and not exists (
          select 1 from linkedin_action_queue autre
           where autre.action_id = a.id
             and (autre.status in ('pending', 'processing', 'sent')
                  or (autre.status = 'failed' and autre.error_code = 'resultat_indetermine'))
        )
        and not exists (
          select 1 from suppressions sup
           where sup.organization_id = a.organization_id
             and sup.scope = 'linkedin'
             and app.url_linkedin_normalisee(sup.value) = app.url_linkedin_normalisee(coalesce(c.linkedin_url, q.linkedin_url))
             and (sup.expires_at is null or sup.expires_at > now())
        )
      order by q.reprise_le asc
      limit 200`,
  );
  let rejouees = 0;
  const extraitsParOrg = new Map<string, Map<string, string>>();
  for (const row of res.rows) {
    try {
      const ligne = await chargerLigneInscription(pool, row.enrollment_id);
      if (!ligne) continue;
      if (!extraitsParOrg.has(row.organization_id)) {
        const charges = await loadSnippets(pool, [row.organization_id]);
        extraitsParOrg.set(row.organization_id, charges.get(row.organization_id) ?? new Map());
      }
      const corps = await rendreCorpsDeLEtape(pool, ligne, row.template_parent_id, extraitsParOrg.get(row.organization_id));
      const raisonBlocage = corps.langueManquante
        ? 'missing_locale'
        : corps.variablesManquantes.length > 0 && row.body_override === null
          ? 'missing_variable'
          : corps.accrocheEnAttente && row.body_override === null
            ? 'accroche_en_attente'
            : null;
      if (raisonBlocage) {
        // Comme le tick : l'action est bloquée, l'inscription reste vivante, rien n'est enfilé.
        await pool.query(
          `update actions
              set status = 'blocked', block_reason = $2,
                  payload = coalesce(payload, '{}'::jsonb) || jsonb_build_object('missingVariables', $3::jsonb)
            where id = $1 and organization_id = $4 and status in ('scheduled', 'approved') /* jr:linkedin_rejeu_bloque */`,
          [row.action_id, raisonBlocage, JSON.stringify(corps.variablesManquantes), row.organization_id],
        );
        continue;
      }
      // La garde du post, ICI aussi, et pour la même raison qu'au-dessus : ce balayage RE-REND le
      // corps depuis le gabarit COURANT. Le chemin réel est celui-ci — un envoi LinkedIn échoue,
      // l'opérateur ajoute l'accroche, clique « Reprendre », et le message repart en nommant un
      // post que personne n'a relu. Le signal jugé est celui de l'INSCRIPTION, comme partout
      // ailleurs dans cette garde, et non celui de la ligne de file.
      if (await envoiRetenuParUnPost(pool, row.organization_id, row.campaign_id, row.signal_inscription)) {
        await pool.query(
          `update actions set status = 'blocked', block_reason = 'post_a_relire'
            where id = $1 and organization_id = $2 and status in ('scheduled', 'approved') /* jr:linkedin_rejeu_reprise_post */`,
          [row.action_id, row.organization_id],
        );
        console.warn(`[tick] reprise de l'action LinkedIn ${row.action_id} bloquée : le message nomme un post qui n'est pas relu`);
        continue;
      }
      // Même règle qu'au rejeu des attentes : un corps à trou (retouche présente, sinon on aurait
      // bloqué plus haut) n'entre jamais en file ni dans le payload.
      const corpsEnFile = corps.variablesManquantes.length > 0 ? null : corps.texte;
      const id = await enqueueLinkedInAction(pool, {
        organizationId: row.organization_id,
        kind: row.kind,
        linkedinUrl: row.linkedin_url,
        contactId: row.contact_id,
        signalId: row.signal_id,
        messageBody: corpsEnFile,
        method: 'serveur',
        actionId: row.action_id,
      });
      if (id) {
        rejouees += 1;
        // L'écran de l'action montre le corps qui part, pas celui de l'origine.
        await pool.query(
          `update actions set payload = case when $2::text is null then payload
                       else coalesce(payload, '{}'::jsonb) || jsonb_build_object('messageBody', $2::text) end,
                  template_id = coalesce($3, template_id)
            where id = $1 and organization_id = $4 /* jr:linkedin_rejeu_corps */`,
          [row.action_id, corpsEnFile, corps.templateId, row.organization_id],
        );
        continue;
      }
      // Refus de l'enfilage (même contact, même type déjà vivant ou envoyé) : lever la marque pour
      // que le balayage de pause reprenne la main, puis dire la vérité sur l'écran.
      await pool.query(
        `update linkedin_action_queue set reprise_le = null, updated_at = now()
          where id = $1 and organization_id = $2 /* jr:linkedin_rejeu_refuse */`,
        [row.queue_id, row.organization_id],
      );
      await arreterSequenceDeLaLigne(
        pool,
        row.organization_id,
        row.queue_id,
        'deja_en_attente',
        'Une action du même type est déjà en attente ou envoyée pour ce contact : cette reprise ne peut pas repartir.',
      );
      console.warn(`[tick] reprise LinkedIn refusée par l'enfilage, organisation ${row.organization_id} : action remise en pause`);
    } catch (err) {
      // Une ligne qui échoue ne prive pas les suivantes ; le prochain tick la reprend.
      console.error(`[tick] réenfilage LinkedIn d'une action reprise à retenter (${err instanceof Error ? err.name : 'erreur'})`);
    }
  }
  return rejouees;
}

/**
 * Balayage de rattrapage des envois LinkedIn terminaux dont la séquence n'a pas été arrêtée.
 * Une ligne de `linkedin_action_queue` peut devenir `failed` par des chemins qui ne touchent
 * ni `actions` ni `enrollments` : la réparation des lignes coincées (`resultat_indetermine`,
 * le plus fréquent : worker redéployé ou Chromium mort en plein envoi), ou une panne de
 * l'arrêt de séquence après l'écriture de la file. L'action reste alors `scheduled`,
 * `next_action_at` reste nul, le tick ne resélectionne jamais l'inscription : le contact est
 * perdu en silence. Ce balayage retrouve ces actions et leur applique le geste de pause.
 *
 * INVARIANT : il MET EN PAUSE, il ne réenfile JAMAIS et ne rejoue JAMAIS. Une ligne
 * `resultat_indetermine` signifie « l'envoi est peut-être parti » : la rejouer inviterait la
 * personne deux fois. Aucun `insert`, aucun retour à `pending` ici ; l'`not exists` écarte en
 * plus toute action qui aurait encore une autre ligne vivante ou déjà envoyée.
 *
 * Une ligne REPRISE par un humain (`reprise_le` posé par `reprendreInscription`) est exclue :
 * l'action y est volontairement `scheduled` en attendant d'être réenfilée par
 * `rejouerActionsLinkedInReprises`, sans quoi ce balayage remettrait aussitôt l'inscription en pause.
 *
 * Idempotent (la pause ne touche qu'une inscription `active`), borné à 200 par tick, et sans
 * condition sur `JAY_REACH_LINKEDIN` : il n'appelle pas LinkedIn, il ne fait que dire la vérité.
 */
export async function mettreEnPauseActionsLinkedInOrphelines(ctx: Pick<Contexte, 'pool'>): Promise<number> {
  const { pool } = ctx;
  const res = await pool.query<{ queue_id: string; organization_id: string; error_code: string | null; error_message: string | null }>(
    `select q.id as queue_id, q.organization_id, q.error_code, q.error_message /* jr:linkedin_orphelines */
       from linkedin_action_queue q
       join actions a on a.id = q.action_id and a.organization_id = q.organization_id
      where q.status = 'failed'
        and q.reprise_le is null
        and a.channel in ('linkedin_invite', 'linkedin_message')
        and a.status in ('scheduled', 'approved')
        and not exists (
          select 1 from linkedin_action_queue autre
           where autre.action_id = a.id and autre.id <> q.id
             and autre.status in ('pending', 'processing', 'sent')
        )
      order by q.updated_at asc
      limit 200`,
  );
  let arretees = 0;
  for (const row of res.rows) {
    try {
      const code = row.error_code ?? 'inconnu';
      const faite = await arreterSequenceDeLaLigne(
        pool,
        row.organization_id,
        row.queue_id,
        code,
        row.error_message ?? `Envoi LinkedIn terminé en échec (${code}).`,
      );
      if (faite) arretees += 1;
    } catch (err) {
      // Une ligne qui échoue ne prive pas les suivantes ; le prochain tick la reprend.
      console.error(`[tick] arrêt de séquence LinkedIn à reprendre (${err instanceof Error ? err.name : 'erreur'})`);
    }
  }
  return arretees;
}

/**
 * Avance les inscriptions dues et enfile les envois autorisés vers
 * `actions.dispatch` (id déterministe par action → pas de doublon de job),
 * puis relance les actions email restées en attente d'un tour précédent.
 */
export async function traiterTick(ctx: Contexte): Promise<number> {
  const { pool, boss } = ctx;
  const jobs = await tickDueEnrollments(pool);
  for (const job of jobs) {
    // Réf de dédup par contact/action : LinkedIn via contactId/url, email via l'action du séquenceur.
    const ref = job.linkedin?.contactId ?? job.linkedin?.linkedinUrl ?? job.actionId ?? 'x';
    await boss.insert([
      { name: 'actions.dispatch', id: deterministicUuid('dispatch', ref, job.channel ?? 'email'), data: job },
    ]);
  }
  if (jobs.length > 0) {
    console.log(`[tick] ${jobs.length} envoi(s) enfilé(s)`);
  }
  const rejouees = await rejouerActionsEmailEnAttente(ctx);
  if (rejouees > 0) {
    console.log(`[tick] ${rejouees} action(s) email en attente rejouée(s)`);
  }
  const rejoueesLinkedIn = await rejouerActionsLinkedInEnAttente(ctx);
  if (rejoueesLinkedIn > 0) {
    console.log(`[tick] ${rejoueesLinkedIn} action(s) LinkedIn en attente rejouée(s)`);
  }
  const reenfilees = await rejouerActionsLinkedInReprises(ctx);
  if (reenfilees > 0) {
    console.log(`[tick] ${reenfilees} action(s) LinkedIn reprise(s) réenfilée(s)`);
  }
  const arretees = await mettreEnPauseActionsLinkedInOrphelines(ctx);
  if (arretees > 0) {
    console.warn(`[tick] ${arretees} séquence(s) LinkedIn mise(s) en pause (envoi terminé en échec)`);
  }
  return jobs.length + rejouees + rejoueesLinkedIn;
}

// ------------------------------------------------------------ enrichissement

export async function traiterEnrichCompany(
  ctx: Contexte,
  data: EnrichCompanyJob & { positionTitles?: string[]; seniorityLevels?: string[]; personaId?: string },
): Promise<void> {
  const { pool, boss, encryptionKey } = ctx;
  const credentials = await resolveProviderCredentials(pool, data.organizationId, FULLENRICH_PROVIDER, { encryptionKey });
  const apiKey = credentials?.api_key;
  if (!apiKey) {
    console.warn(`[enrich-company] FullEnrich non configuré pour l’org ${data.organizationId} — job ignoré`);
    return;
  }
  const resolved = await runResolveCompany(pool, apiKey, data);
  if (!resolved) {
    console.warn(`[enrich-company] entreprise non résolue : ${data.companyName}`);
    return;
  }
  await persistCompanyEnrichment(pool, data.organizationId, data.accountId, toCompanyEnrichment(resolved));
  console.log(`[enrich-company] ${data.companyName} → domaine=${resolved.domain ?? '—'} effectif=${resolved.headcount ?? '—'}`);
  if (data.positionTitles && data.positionTitles.length > 0) {
    const next: EnrichContactsJob = {
      organizationId: data.organizationId,
      accountId: data.accountId,
      companyName: data.companyName,
      ...(resolved.id ? { companyId: resolved.id } : {}),
      ...(resolved.domain ? { domain: resolved.domain } : {}),
      positionTitles: data.positionTitles,
      ...(data.seniorityLevels ? { seniorityLevels: data.seniorityLevels } : {}),
      ...(data.personaId ? { personaId: data.personaId } : {}),
      // Sans ce report, le contact créé plus loin naît sans origine : on ne
      // sait plus quelle offre a motivé la prise de contact.
      ...(data.sourceSignalId ? { sourceSignalId: data.sourceSignalId } : {}),
    };
    await boss.insert([
      { name: 'enrichment.contacts', id: deterministicUuid('enrich-contacts', data.accountId, data.personaId ?? '*'), data: next },
    ]);
  }
}

export async function traiterEnrichContacts(ctx: Contexte, data: EnrichContactsJob): Promise<void> {
  const { pool, encryptionKey } = ctx;
  const credentials = await resolveProviderCredentials(pool, data.organizationId, FULLENRICH_PROVIDER, { encryptionKey });
  const apiKey = credentials?.api_key;
  if (!apiKey) {
    console.warn(`[enrich-contacts] FullEnrich non configuré pour l’org ${data.organizationId} — job ignoré`);
    return;
  }
  const contacts = await runFindContacts(apiKey, data);

  // Vérification de délivrabilité : sans elle, `email_status` ne vient que du
  // statut déclaré par FullEnrich, et le gate — qui n'accepte qu'un `valid`
  // explicite — bloque tout le reste. Absence de clé, plafond atteint ou panne
  // donnent `unknown`, jamais une exception.
  const reoon = await resolveProviderCredentials(pool, data.organizationId, REOON_PROVIDER, { encryptionKey });
  const reoonKey = reoon?.api_key ?? null;
  const capConfigure = Number(reoon?.daily_cap);
  const plafond = Number.isFinite(capConfigure) && capConfigure > 0 ? capConfigure : PLAFOND_REOON_PAR_DEFAUT;
  if (!reoonKey) {
    console.warn(`[enrich-contacts] Reoon non configuré pour l’org ${data.organizationId} — emails non vérifiés`);
  }

  let saved = 0;
  for (const c of contacts) {
    const verifie = c.email ? await verifyDeliverability(pool, data.organizationId, c.email, reoonKey, plafond) : null;
    const id = await persistEnrichedContact(pool, data.organizationId, data.accountId, c, verifie);
    if (id) {
      saved += 1;
    }
  }

  // De nouvelles adresses viennent d'arriver : le pattern de leur domaine a pu
  // changer de tier. Le domaine du provider n'est pas toujours celui des
  // courriels : on aligne le compte sur ce qui a été réellement observé avant
  // d'en déduire un pattern.
  const aligne = await alignAccountDomainOnContacts(pool, data.organizationId, data.accountId);
  if (aligne) {
    console.log(`[enrich-contacts] domaine du compte aligné sur les courriels : ${aligne}`);
  }
  const domaines = contacts.map((c) => domainOf(c.email));
  const patterns = await refreshDomainPatterns(pool, data.organizationId, domaines);
  if (patterns > 0) {
    console.log(`[enrich-contacts] ${patterns} pattern(s) de domaine recalculé(s)`);
  }
  console.log(`[enrich-contacts] ${data.companyName} → ${saved} contact(s) avec email persisté(s)`);
  await journaliserEnrichmentBatch(pool, data.organizationId, data.companyName, contacts.length, saved);
}

// ------------------------------------------------------------- production

/**
 * Met en file le travail périodique : collectes, scoring, enrichissement,
 * entretien. Retourne `null` en succès, ou l'erreur rencontrée : l'appelant
 * (`index.ts`, route `api/cron/moteur`) la consigne dans
 * `engine_status.last_error`, seule trace d'un échec de CYCLE — les échecs de
 * jobs individuels (par exemple un appel Anthropic refusé) restent dans
 * `pgboss.job.output`.
 */
export async function produire(ctx: Contexte): Promise<Error | null> {
  const { pool, boss } = ctx;
  try {
    // AVANT la purge d'ancienneté, et c'est l'ordre qui compte : une fiche dont la fenêtre de
    // décision est passée cesse d'épargner les personnes qui ont réagi à ce post, et celles-ci
    // retombent sous la purge dès ce passage-ci plutôt qu'au suivant. Rien n'est effacé ici,
    // seul le statut de la fiche change.
    const fichesExpirees = await rejeterFichesPostExpirees(pool);
    if (fichesExpirees > 0) {
      console.log(`[produire] ${fichesExpirees} fiche(s) de post rejetée(s) faute de validation dans la fenêtre`);
    }
    const ecartes = await ecarterSignauxTropAnciens(pool, AGE_MAX_SIGNAL_JOURS);
    if (ecartes.nouveaux > 0 || ecartes.qualifies > 0) {
      console.log(`[produire] signaux ecartes pour anciennete (> ${AGE_MAX_SIGNAL_JOURS} j) : ${ecartes.nouveaux} non scores, ${ecartes.qualifies} qualifies non enrichis`);
    }
    const n = await enqueueDiscoverForActiveSources(boss, pool, { bucket: currentBucket(DISCOVER_INTERVAL_MS) });
    if (n > 0) {
      console.log(`[producer] ${n} source(s) active(s) mise(s) en file`);
    }
    const s = await enqueueScoringForOrgs(boss, pool, { bucket: currentBucket(DISCOVER_INTERVAL_MS) });
    if (s > 0) {
      console.log(`[producer] scoring enfilé pour ${s} organisation(s)`);
    }
    // Enrichissement des comptes qualifiés : le maillon entre le scoring et
    // FullEnrich. Sans lui, un signal qualifié n'a aucune suite.
    // Entrée en campagne : le maillon entre l'enrichissement et la séquence.
    // Sans lui, un contact enrichi n'était jamais inscrit nulle part.
    const i = await enqueueEnrollments(boss, pool);
    if (i > 0) {
      console.log(`[producer] ${i} contact(s) inscrit(s) en campagne`);
    }
    // Les inscriptions que le tick a arrêtées faute de coordonnée (« Chercher l'email ») repartent
    // dès que le contact l'a. Isolé : une panne ici ne doit pas priver le reste de la production.
    try {
      await reprendreInscriptionsSansCoordonnee(pool);
    } catch (err) {
      console.error('[producer] reprise des inscriptions sans coordonnée échouée', err);
    }
    const e = await enqueueEnrichmentForQualified(boss, pool);
    if (e > 0) {
      console.log(`[producer] enrichissement enfilé pour ${e} couple(s) compte/persona`);
    }
    // Les PERSONNES qualifiées (engageurs de post) : elles n'ont pas de compte,
    // donc la production ci-dessus ne les voit pas. Sans cet appel, le handler
    // qui sait acheter leur adresse n'est jamais exécuté.
    const ec = await enqueueEnrichmentContactsConnus(boss, pool);
    if (ec > 0) {
      console.log(`[producer] enrichissement enfilé pour ${ec} contact(s) déjà identifié(s)`);
    }
    // Le cache provider n'a pas d'éviction propre : sans purge, la table grossit
    // indéfiniment de lignes que le moteur écarte déjà comme périmées.
    const purgees = await purgeExpiredCache(pool);
    if (purgees > 0) {
      console.log(`[producer] ${purgees} entrée(s) de cache périmée(s) purgée(s)`);
    }
    // Une exécution laissée `running` par un worker arrêté en plein travail ne se
    // referme jamais toute seule : l'écran Sources afficherait « en cours »
    // indéfiniment sur une collecte qui n'existe plus.
    const orphelines = await closeStaleSourceRuns(pool);
    if (orphelines > 0) {
      console.warn(`[producer] ${orphelines} collecte(s) interrompue(s) refermée(s)`);
    }
    return null;
  } catch (err) {
    console.error('[producer] échec', err);
    return err instanceof Error ? err : new Error(String(err));
  }
}

/** Relève les collectes demandées à la main depuis l'écran Sources. */
export async function releverDemandes(ctx: Contexte): Promise<void> {
  try {
    const n = await enqueueRequestedRuns(ctx.boss, ctx.pool);
    if (n > 0) {
      console.log(`[producer] ${n} collecte(s) demandée(s) à la main enfilée(s)`);
    }
  } catch (err) {
    console.error('[producer] relève des demandes échouée', err);
  }

  // Ajouts en masse depuis l'annuaire. Traités ici plutôt que par une file :
  // ce sont des appels à une API publique, pas un travail à répartir, et
  // l'écran suit leur avancement en relisant la ligne.
  try {
    await traiterImportsAnnuaire(ctx.pool);
  } catch (err) {
    console.error('[annuaire] relève des ajouts en masse échouée', err);
  }
}

/**
 * Enfile un tick périodique, dédupliqué par fenêtre. Retourne `null` en
 * succès, ou l'erreur rencontrée — même contrat que `produire`.
 */
export async function produireTick(ctx: Contexte): Promise<Error | null> {
  try {
    await ctx.boss.insert([
      { name: 'sequence.tick', id: deterministicUuid('tick-cron', currentBucket(TICK_INTERVAL_MS)), data: {} },
    ]);
    return null;
  } catch (err) {
    console.error('[tick-producer] échec', err);
    return err instanceof Error ? err : new Error(String(err));
  }
}

// ------------------------------------------------- aiguillage d'un job

/** Exécute un job selon sa file. Partagé par l'écoute continue et la relève en lot. */
export async function traiterJob(ctx: Contexte, file: string, donnees: unknown): Promise<void> {
  switch (file) {
    case 'sources.discover':
      return traiterDiscover(ctx, donnees as DiscoverJob);
    case 'signals.qualify':
      return traiterQualify(ctx, donnees as QualifyJob);
    case 'signals.score':
      return traiterScore(ctx, donnees as { organizationId: string });
    case 'actions.dispatch':
      return traiterDispatch(ctx, donnees as DispatchJob);
    case 'sequence.enroll':
      return traiterEnroll(ctx, donnees as EnrollJob);
    case 'sequence.tick':
      await traiterTick(ctx);
      return;
    case 'enrichment.company':
      return traiterEnrichCompany(ctx, donnees as EnrichCompanyJob);
    case 'enrichment.contacts':
      return traiterEnrichContacts(ctx, donnees as EnrichContactsJob);
    case 'enrichment.contact_connu':
      // La charge utile n'est PAS transtypée comme ses voisines : le handler la
      // valide lui-même (zod). Un `contactId` absent ou mal formé doit échouer
      // ici, pas plus loin dans une requête qui chercherait `undefined`.
      await enrichirContactConnu(dependancesEnrichissementReelles(ctx.pool, ctx.encryptionKey), donnees);
      return;
    case 'inbox.sync':
      return releverSalesBlink(ctx, donnees as { organizationId: string });
    case 'inbox.sync_graph':
      await releverGraph(ctx, donnees as { organizationId: string });
      return;
    case 'linkedin.collecte':
      return traiterCollecteLinkedIn(dependancesCollecteReelles(ctx.pool), donnees as CollecteLinkedInJob);
    case 'linkedin.envoi':
      return traiterEnvoiLinkedIn(dependancesEnvoiReelles(ctx.pool), donnees as EnvoiLinkedInJob);
    case 'linkedin.fiche-post':
      return traiterFichePost(dependancesFichePostReelles(ctx.pool, ctx.encryptionKey), donnees as FichePostJob);
    case 'linkedin.ajout-manuel':
      await traiterAjoutManuelLinkedIn(dependancesAjoutManuelReelles(ctx.pool), donnees as AjoutManuelJob);
      return;
    case 'linkedin.taille':
      await traiterTailleLinkedIn(dependancesTailleReelles(ctx.pool), donnees as TailleLinkedInJob);
      return;
    case 'linkedin.releve':
      return traiterReleveLinkedIn(dependancesReleveReelles(ctx.pool), donnees as ReleveLinkedInJob);
    case 'accroche.ecrire':
      // Charge utile validée (zod) : un identifiant mal formé échoue ici, pas dans une requête.
      await traiterEcritureAccroche(dependancesAccrocheReelles(ctx.pool, ctx.encryptionKey), schemaJobAccroche.parse(donnees));
      return;
    case 'retention.purge':
      await traiterRetentionPurge(ctx.pool);
      return;
    default:
      // File déclarée mais sans traitement : on ne la laisse pas s'accumuler.
      return;
  }
}

/** Branche les écouteurs permanents. Mode worker uniquement. */
export async function ecouterLesFiles(
  ctx: Contexte,
  options: { readonly ignorer?: readonly string[] } = {},
): Promise<void> {
  for (const file of FILES_BRANCHEES) {
    // Une file dont la politique est mal posée (voir `verifierPolitiquesDeFiles`) n'est pas
    // consommée : le reste du moteur tourne, seul ce canal se tait, et l'opérateur en est prévenu.
    if (options.ignorer?.includes(file)) continue;
    // pg-boss remet un tableau : sous `noUncheckedIndexedAccess`, son premier
    // element est potentiellement absent, et un lot vide ne doit rien declencher.
    await ctx.boss.work(file, async ([job]) => {
      if (!job) return;
      await traiterJob(ctx, file, job.data);
    });
  }
  for (const queue of QUEUES) {
    if ((FILES_BRANCHEES as readonly string[]).includes(queue.name)) {
      continue;
    }
    await ctx.boss.work(queue.name, async () => {
      // File déclarée sans traitement — voir le backlog du ticket concerné.
    });
  }
}

export interface BilanConsommation {
  readonly traites: number;
  readonly echecs: number;
  readonly parFile: Record<string, number>;
}

/**
 * Relève et traite un lot de jobs, puis rend la main. C'est le mode des routes
 * planifiées : une fonction serverless ne peut pas écouter en continu.
 *
 * Le budget de temps est vérifié entre chaque job, jamais au milieu : une
 * fonction interrompue en plein traitement laisserait un job pris mais non
 * terminé, que pg-boss ne rendrait qu'après expiration.
 */
export async function consommerLesFiles(
  ctx: Contexte,
  options: { readonly parFile?: number; readonly budgetMs?: number } = {},
): Promise<BilanConsommation> {
  const parFile = options.parFile ?? 5;
  const budgetMs = options.budgetMs ?? 45_000;
  const debut = Date.now();
  const bilan: BilanConsommation = { traites: 0, echecs: 0, parFile: {} };
  let traites = 0;
  let echecs = 0;
  const compte: Record<string, number> = {};

  for (const file of FILES_BRANCHEES) {
    if (FILES_AVEC_NAVIGATEUR.includes(file)) {
      continue;
    }
    if (Date.now() - debut > budgetMs) {
      break;
    }
    const jobs = await ctx.boss.fetch(file, { batchSize: parFile });
    for (const job of jobs) {
      if (Date.now() - debut > budgetMs) {
        // Rendu explicite : le job repart en file plutôt que d'expirer.
        await ctx.boss.fail(file, job.id, { raison: 'budget de temps epuise' });
        continue;
      }
      try {
        await traiterJob(ctx, file, job.data);
        await ctx.boss.complete(file, job.id);
        traites += 1;
        compte[file] = (compte[file] ?? 0) + 1;
      } catch (err) {
        await ctx.boss.fail(file, job.id, { message: String(err) });
        echecs += 1;
        console.error(`[cron] ${file} : échec`, err);
      }
    }
  }
  return { ...bilan, traites, echecs, parFile: compte };
}
