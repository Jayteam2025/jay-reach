/**
 * Vue d'ensemble « Aujourd'hui » : ce qu'un opérateur doit savoir en ouvrant
 * l'app (réponses à traiter, file du jour, moteur, plafonds, campagnes,
 * alertes). Une seule fonction, lue par l'écran comme par la coquille comme
 * par le futur serveur MCP (spec « une fonction, deux façades »).
 */
import type { Contexte } from './contexte.js';
import { exiger } from './contexte.js';
import {
  fuseauDeLOrganisation,
  lireConsommationDuJour,
  lirePlafondEnvois,
  lireReglages,
  SQL_EMAIL_CONSOMME_LE_QUOTA,
  type JaugeEnvois,
} from './plafonds.js';
import { lireEtatMoteur, type EtatMoteurResume } from './moteur.js';
import { SQL_PROVIDER_ID_AFFICHAGE, TYPES_LINKEDIN_COLLECTES } from './sources.js';
import { SQL_CONDITION_A_TRAITER } from './reception.js';
import { versInstant } from '../temps.js';
import { lireHeuresEnvoiLinkedIn } from '../linkedin/reglages-envoi.js';
import { lireCanauxEtapes, sqlCanauxEtapes, sqlRangEtape, type CanalEtapeLu } from './etapes-sql.js';
// `sqlContactsCampagne`/`tauxSurPartis` viennent de `campagnes.ts` (point 1, même définition
// partout) : le seul import que `campagnes.ts` fait de ce fichier (`EnvoiPrevu`, `CanalFil`) est
// un `import type`, effacé à la compilation — aucun cycle réel entre les deux modules (revue F5,
// constat important 2). Une copie locale identique n'était donc pas justifiée.
import {
  lireContraintesSendersDuJour,
  projeterEnvoisDuJour,
  sqlContactsCampagne,
  sqlListeSourceResumeCampagne,
  sqlPartisCampagne,
  tauxSurPartis,
} from './campagnes.js';

/** `undefined` pour un canal qui n'a pas de pastille dans le kit (courrier, appel) — pas de repli sur email. */
export type CanalFil = 'email' | 'linkedin' | undefined;
export type ClassificationFil = 'human_reply' | 'auto_absence' | 'auto_left_company' | 'auto_other' | 'unclassified';

export interface FilResume {
  id: string;
  contactNom: string;
  poste: string | null;
  entreprise: string | null;
  extrait: string;
  quand: string | null;
  canal: CanalFil;
  classification: ClassificationFil;
}

/** État détaillé d'un envoi — miroir de `action_status` (base). */
export type EtatEnvoi =
  | 'scheduled'
  | 'pending_approval'
  | 'approved'
  | 'dispatched'
  | 'delivered'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'skipped';

export interface EnvoiPrevu {
  id: string;
  heure: string | null;
  /**
   * `dispatched_at` renseigné — l'action a été REMISE (au transporteur email,
   * SalesBlink, ou pour LinkedIn à la file de l'extension). Sert au calcul de
   * quota (`projeterEnvoisDuJour` : une place déjà remise n'est plus « à
   * distribuer aujourd'hui »), PAS à dire si le message est réellement parti
   * — voir `livre` (F12) pour ça. Ne pas renommer sans vérifier ce calcul.
   */
  envoye: boolean;
  /**
   * Départ RÉEL du message (F12) : pour un email, seulement une fois
   * SalesBlink l'a effectivement envoyé (`delivered_at`), jamais la simple
   * remise au transporteur (`envoye`) qui part ensuite dans SA fenêtre
   * horaire à elle — un envoi remis à 4h peut ne partir qu'à 9h. Pour les
   * autres canaux (LinkedIn : `dispatched_at` posé par l'extension au moment
   * réel de l'action, aucun transporteur asynchrone entre les deux), `envoye`
   * EST déjà ce départ réel.
   */
  livre: boolean;
  contactNom: string;
  etape: number | null;
  campagneNom: string | null;
  expediteur: string | null;
  canal: CanalFil;
  /**
   * Champs supplémentaires posés par la tâche 10 (onglet File du jour d'une
   * campagne, `campagnes.ts::listerFileDuJour`) : optionnels et absents de
   * `lireAujourdhui` (cette même page), qui ne les lit pas et dont les tests
   * restent inchangés — SAUF `expediteurId`, posé aussi par `lireAujourdhui`
   * depuis la revue F5 (point 10) : c'est lui qui rattache un envoi pas
   * encore parti à sa boîte pour `projeterEnvoisDuJour`.
   */
  etatDetaille?: EtatEnvoi;
  /** Objet du message, quand il est connu à moindre coût (déjà stocké après un envoi réussi) — `null`/absent sinon, pas re-rendu ici. */
  objet?: string | null;
  contactId?: string | null;
  expediteurId?: string | null;
  /** Signal d'origine du contact — sert au bouton « Chercher l'email » d'un envoi bloqué faute d'adresse. */
  signalId?: string | null;
  /** `contacts.linkedin_url` : le nom de la ligne ouvre ce profil (File du jour d'une campagne). `null` sans URL ; absent de `lireAujourdhui`, qui ne la lit pas. */
  linkedinUrl?: string | null;
  /** `block_reason` ou `error` de l'action, selon celui qui est renseigné. */
  raisonEchec?: string | null;
  /** `actions.body_override is not null` : l'opérateur a retouché le texte de cet envoi (File du jour d'une campagne) ; absent de `lireAujourdhui`. */
  texteModifie?: boolean;
  /** `actions.channel` tel que stocké (`email`, `linkedin_message`, `linkedin_invite`…) : `canal` fusionne les deux canaux LinkedIn, or seul un message porte un texte à relire. */
  canalReel?: string;
  /** Action `blocked` que l'opérateur peut retoucher (accroche IA sans texte) : la ligne offre alors « Retoucher ». Absent de `lireAujourdhui`. */
  retouchable?: boolean;
  /** Le blocage `missing_variable` vient de l'accroche IA (`payload.missingVariables`) : l'écran le dit au lieu du code brut. Absent de `lireAujourdhui`. */
  accrocheManquante?: boolean;
}

export interface CampagneResume {
  id: string;
  nom: string;
  statut: 'draft' | 'active' | 'paused' | 'archived';
  /** Canaux des étapes de la séquence, dans l'ordre : « 2 actions LinkedIn, 1 email » se compte là-dessus. */
  canauxEtapes: CanalEtapeLu[];
  boites: number;
  /** Un élément peut être `null` (R70, tour de correction 4) : aucun des trois repères de fournisseur n'a de valeur. */
  sources: (string | null)[];
  /**
   * Point 1 (tour de correction 5) : remplace l'ancienne colonne « Qualifiés »
   * (qui comptait TOUTES les inscriptions, même terminées — jamais le même
   * nombre que l'onglet Contacts). Même définition que `CampagneListeResume.contacts`
   * (`campagnes.ts`) : personnes distinctes de la population de la campagne.
   */
  contacts: number;
  enSequence: number;
  reponses: number;
  /** Réponses / emails partis (`dispatched`+`delivered`), jamais / en séquence ni / contacts (point 1) — `null` (page : « — ») sans envoi. */
  tauxReponse: number | null;
  /**
   * Liste qui alimente la campagne (point 2, issue #120 ; revue F5, point 1)
   * — `null` pour une campagne à sources. Remplace « aucune source » quand la
   * campagne n'a ni thème de veille ni liste au niveau de `campaigns` mais
   * puise dans une liste via ses inscriptions.
   */
  listeSource: { nom: string; autresListes: number } | null;
}

export type TypeAlerte =
  | 'pause_envoi'
  | 'boite_deconnectee'
  | 'source_orpheline'
  | 'moteur_silencieux'
  | 'plafond_a_zero'
  | 'canal_sans_expediteur'
  | 'collecte_etranglee'
  | 'fenetre_trop_etroite'
  | 'envois_entasses'
  | 'rien_ne_part';

/** Sous ce nombre de personnes par passage, la collecte LinkedIn ne nourrit plus le moteur. */
const SEUIL_COLLECTE_ETRANGLEE = 10;

/**
 * Sous ce nombre de minutes par action, la fenêtre LinkedIn ne peut pas écouler le volume réglé
 * (le moteur espace les actions de 1 à 20 min, soit environ 10 min en moyenne, tous types confondus).
 * Pas 10 : à 10 minutes, les valeurs par défaut du dépôt (100 + 200 sur 9 h - 18 h, cinq jours, soit
 * 9 min par action) se dénonceraient elles-mêmes alors qu'elles écoulent environ 85 % de leur volume,
 * alors qu'elles écoulent l'essentiel de leur volume. À 7 minutes on ne signale que les configurations
 * qui perdent plus d'un tiers de leur volume réglé.
 */
export const SEUIL_MINUTES_PAR_ACTION = 7;

/** Fenêtre d'observation de `rien_ne_part`, en jours ouvrés du calendrier (lundi au vendredi). */
const JOURS_OUVRES_SANS_ACTION = 3;

/**
 * Premier des `JOURS_OUVRES_SANS_ACTION` derniers lundis-vendredis STRICTEMENT avant `jour`
 * (`AAAA-MM-JJ`, déjà lu dans le fuseau de l'organisation). Calendrier pur : ce ne sont pas
 * les jours d'ouverture des boîtes, qu'une configuration à trois jours rendrait inatteignables.
 */
function premierDesDerniersJoursOuvres(jour: string): string {
  const d = new Date(`${jour}T12:00:00Z`);
  let restants = JOURS_OUVRES_SANS_ACTION;
  while (restants > 0) {
    d.setUTCDate(d.getUTCDate() - 1);
    const semaine = d.getUTCDay();
    if (semaine !== 0 && semaine !== 6) restants -= 1;
  }
  return d.toISOString().slice(0, 10);
}

interface LigneEnvoisParJour {
  jour: string;
  dus: number;
  capacite: number;
  illimitee: boolean;
}

export interface Alerte {
  type: TypeAlerte;
  texte: string;
  lien: string;
}

export interface Aujourdhui {
  aTraiter: { total: number; fils: FilResume[] };
  /**
   * Absences automatiques encore non traitées (`classification = 'auto_absence' and
   * handled_at is null`) — jamais additionnées à `aTraiter.total` ni au badge de la barre
   * latérale, qui restent la définition canonique « à traiter » (une absence ne demande pas
   * d'action). Sert uniquement à la phrase de résumé de l'écran Aujourd'hui, pour qu'une
   * réponse reçue mais sans action requise ne reste pas totalement invisible.
   */
  absencesNonTraitees: number;
  fileDuJour: {
    /** Actions remises ou planifiées aujourd'hui (dans le fuseau de l'organisation), quel que soit leur départ réel. */
    total: number;
    /**
     * « Partis » parmi les actions REMISES OU PLANIFIÉES AUJOURD'HUI (`total`)
     * — sous-ensemble strict : `partis + enFile === total`. C'est ce nombre
     * qui va avec `total`/le plafond du jour (jauge d'envois de la coquille,
     * G2) : un message remis hier mais parti aujourd'hui a consommé le quota
     * D'HIER, il n'a pas sa place ici.
     *
     * A remplacé `dejaPartis` (F12, retiré G2) : cette mesure d'ACTIVITÉ
     * cross-jour (combien sont réellement sortis aujourd'hui, peu importe
     * quand ils ont été remis) rejouait une requête à chaque chargement de
     * l'accueil sans qu'aucun écran ne la lise plus une fois la jauge et les
     * cartes basculées sur `partis` — si une mesure d'activité redevient utile,
     * elle se réécrira en quelques lignes plutôt que de garder ce mort-vivant.
     */
    partis: number;
    /**
     * « En file » (F12) : parmi les actions de `total`, celles pas encore
     * RÉELLEMENT parties (`livre` faux) — remises au transporteur en attente
     * de départ, ou encore simplement planifiées.
     */
    enFile: number;
    /**
     * Parmi les envois pas encore remis (`envoye` faux), combien peuvent
     * RÉELLEMENT encore sortir aujourd'hui compte tenu du plafond journalier
     * restant de leur boîte (revue F5, point 10, `projeterEnvoisDuJour`) —
     * `possiblesAujourdhui + reportesProchainCreneau === total - (nombre
     * d'envois de `envois` avec `envoye` vrai)`.
     */
    possiblesAujourdhui: number;
    /** Devraient logiquement partir aujourd'hui (même jour calendaire) mais leur boîte aura déjà atteint son plafond avant d'y arriver — reportés à demain par le moteur lui-même au moment de l'envoi. */
    reportesProchainCreneau: number;
    derniereHeure: string | null;
    envois: EnvoiPrevu[];
  };
  moteur: EtatMoteurResume;
  plafonds: Awaited<ReturnType<typeof lireConsommationDuJour>>;
  campagnes: CampagneResume[];
  alertes: Alerte[];
  /**
   * Fuseau de l'organisation (correctif du 18/09) — déjà lu ci-dessous pour `jourRef`/`formatterHeure`,
   * exposé ici pour que la coquille et la page Aujourd'hui (`apps/web`, toutes deux mémoïsées sur
   * le même appel via `lireAujourdhuiCourant`) formatent « Dernier/prochain passage » du moteur
   * dans ce fuseau sans relire `organization_settings` une seconde fois : `moteur.dernierPassage`/
   * `prochainPassage` restent des ISO bruts (R30, pas reformatés ici, seul le texte de l'alerte
   * `moteur_silencieux` l'est) — c'est au web de les formater, il lui fallait juste le fuseau.
   */
  fuseau: string;
}

/** Taille de l'aperçu affiché sur l'écran (le total, lui, porte toujours le compte réel). */
const NOMBRE_FILS_APERCU = 4;
const NOMBRE_ENVOIS_APERCU = 6;

interface LigneFil {
  id: string;
  channel: string;
  classification: ClassificationFil;
  /** `threads.last_message_at`, `timestamptz` : `pg` le renvoie en objet `Date`, pas une chaîne. */
  last_message_at: string | Date | null;
  first_name: string | null;
  last_name: string | null;
  job_title: string | null;
  account_name: string | null;
  dernier_message: string | null;
}

interface LigneAction {
  id: string;
  status: string;
  /** `actions.dispatched_at`, `timestamptz` : `pg` le renvoie en objet `Date`, pas une chaîne. */
  dispatched_at: string | Date | null;
  /** `actions.delivered_at` (F12), même remarque `pg` que `dispatched_at` — `null` tant que non réellement parti (ou canal non email). */
  delivered_at: string | Date | null;
  scheduled_for: string | null;
  dispatch_after: string | null;
  channel: string;
  sender_id: string | null;
  first_name: string | null;
  last_name: string | null;
  campagne_nom: string | null;
  etape: number | null;
  expediteur: string | null;
}

interface LigneCampagne {
  id: string;
  name: string;
  status: CampagneResume['statut'];
  canaux_etapes: string[];
  boites: number;
  sources: (string | null)[] | null;
  contacts: number;
  en_sequence: number;
  partis: number;
  reponses: number;
  /** `sqlListeSourceResumeCampagne` (revue F5, point 1) — `null` pour une campagne à sources. */
  liste_source: { nom: string; autres: number } | null;
}

/** Pas de pastille pour `letter`/`call` (le kit n'en a pas) — `undefined`, jamais un repli sur email. */
function canalDe(channel: string): CanalFil {
  if (channel.startsWith('linkedin')) return 'linkedin';
  if (channel === 'email') return 'email';
  return undefined;
}

/**
 * Départ RÉEL d'une action (F12) — voir `EnvoiPrevu.livre`. Un email n'est
 * réellement parti qu'une fois SalesBlink l'a effectivement envoyé
 * (`delivered_at`) ; les autres canaux (LinkedIn : posé par l'extension au
 * moment réel de l'action, `apps/web/lib/linkedin/queue.ts`) n'ont pas de
 * transporteur asynchrone entre remise et départ — `dispatched_at` EST déjà
 * ce départ réel pour eux.
 */
function estReellementParti(channel: string, dispatchedAt: unknown, deliveredAt: unknown): boolean {
  // `!= null` (lâche) plutôt que `!== null` : couvre `undefined` comme `null`, au cas où un
  // appelant (test compris) omet la colonne plutôt que de la poser explicitement à `null`.
  return channel === 'email' ? deliveredAt != null : dispatchedAt != null;
}

function nomComplet(prenom: string | null, nom: string | null): string {
  return `${prenom ?? ''} ${nom ?? ''}`.trim() || '—';
}

/**
 * Jour calendaire dans un fuseau donné, pas celui du process qui exécute le rendu (I5, revue
 * finale — copie locale de `cleJourDansFuseau`, `apps/web/lib/dates.ts`, même convention que
 * `campagnes.ts`/`sources.ts` : pas de couplage cross-paquet pour un utilitaire d'une ligne).
 * `fr-CA` rend l'ISO (année-mois-jour) quel que soit l'environnement.
 */
function jourDansFuseau(date: Date, fuseau: string): string {
  return new Intl.DateTimeFormat('fr-CA', { timeZone: fuseau, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

// `new Date(iso)` accepte indifféremment une chaîne ISO ou un objet `Date` (le
// constructeur traite spécialement un `Date` en argument) : accepter les deux
// ici évite un cast quand l'appelant tient encore un horodatage `pg` brut.
function formatterHeure(iso: string | Date, fuseau: string): string {
  return new Intl.DateTimeFormat('fr-FR', { timeZone: fuseau, hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
}

/**
 * Fragment SQL partagé entre `lireAujourdhui` (accueil, détail des envois du jour) et
 * `lireResumeCoquille` (menu, simples compteurs) : une seule définition de « une action du
 * jour », pour que les deux écrans ne puissent pas diverger (même raison d'être que
 * `SQL_CONDITION_A_TRAITER` pour le badge Réception). Le quota d'envois, lui, a son propre
 * fragment, `SQL_EMAIL_CONSOMME_LE_QUOTA` (`plafonds.js`).
 *
 * Il exista un `SQL_ACTION_REELLEMENT_PARTIE`, miroir SQL de `estReellementParti` ci-dessous :
 * il ne servait qu'à la jauge du menu, qui porte désormais sur le quota email et non sur la
 * file tous canaux. Retiré avec son dernier appelant plutôt que laissé en double définition.
 * Alias imposé : `actions a` ; paramètres `$2` = jour calendaire (date), `$3` = fuseau.
 */
export const SQL_ACTION_DU_JOUR = `a.status <> 'cancelled'
          -- Le cast ::date::timestamp avant AT TIME ZONE est nécessaire : sans lui (un ::date
          -- suivi directement de AT TIME ZONE), Postgres résout le mauvais opérateur (celui de
          -- timestamptz, pas celui de timestamp) et repart du fuseau de LA SESSION au lieu de
          -- traiter $2 comme un jour local à $3, mesuré sur la base OSS le 18/09 : minuit Paris
          -- rendu comme 2h ou 4h du matin selon le sens de la comparaison, un comptage du jour
          -- qui ratait la quasi-totalité des lignes.
          and coalesce(a.dispatched_at, a.scheduled_for, a.dispatch_after) >= ($2::date::timestamp at time zone $3)
          and coalesce(a.dispatched_at, a.scheduled_for, a.dispatch_after) < (($2::date + 1)::timestamp at time zone $3)`;

export async function lireAujourdhui(ctx: Contexte): Promise<Aujourdhui> {
  exiger(ctx, 'viewer');
  // Lus d'abord, seuls : `lireConsommationDuJour` en a besoin aussi (fuseau,
  // plafonds), et lui repasser ceux-ci lui évite de relire lui-même
  // `organization_settings` une seconde fois dans le même appel.
  const reglages = await lireReglages(ctx);
  const fuseau = String(reglages.fuseau);
  // Jour calendaire dans le fuseau de l'organisation, pas celui du serveur UTC qui exécute le
  // rendu (même règle que `campagnes.ts::lireEnvoisDuJour`, R53) : la file du jour classait
  // sinon un envoi tardif ou matinal dans le mauvais jour près du changement de fuseau.
  const jourRef = jourDansFuseau(new Date(), fuseau);
  const debutSansAction = premierDesDerniersJoursOuvres(jourRef);
  const [filsRes, actionsRes, campagnesRes, orphelinesRes, linkedinSansExpediteurRes, sourcesLinkedinRes, campagnesActivesRes, envoisParJourRes, actionsRecentesRes, heuresLinkedin, organisationRes, boitesDeconnecteesRes, absencesNonTraiteesRes, moteur, plafonds, contraintesParSender] = await Promise.all([
    ctx.ex.query<LigneFil>(
      `select t.id, t.channel, t.classification, t.last_message_at,
              c.first_name, c.last_name, c.job_title, ac.name as account_name,
              (select m.body from thread_messages m where m.thread_id = t.id order by m.sent_at desc nulls last limit 1) as dernier_message
         from threads t /* jr:threads_a_traiter */
         left join contacts c on c.id = t.contact_id
         left join accounts ac on ac.id = c.account_id
        where t.organization_id = $1
          and ${SQL_CONDITION_A_TRAITER}
        order by t.last_message_at desc nulls last`,
      [ctx.organisationId],
    ),
    ctx.ex.query<LigneAction>(
      `select a.id, a.status, a.dispatched_at, a.delivered_at, a.scheduled_for, a.dispatch_after, a.channel, a.sender_id,
              c.first_name, c.last_name, camp.name as campagne_nom, ${sqlRangEtape('st')} as etape, s.identity as expediteur
         from actions a /* jr:file_du_jour */
         join enrollments e on e.id = a.enrollment_id
         left join contacts c on c.id = e.contact_id
         left join campaigns camp on camp.id = e.campaign_id
         left join sequence_steps st on st.id = a.step_id
         left join senders s on s.id = a.sender_id
        where a.organization_id = $1
          and ${SQL_ACTION_DU_JOUR}
        order by coalesce(a.dispatched_at, a.scheduled_for, a.dispatch_after) asc`,
      [ctx.organisationId, jourRef, fuseau],
    ),
    ctx.ex.query<LigneCampagne>(
      `select c.id, c.name, c.status,
              ${sqlCanauxEtapes('c.id')} as canaux_etapes,
              (select count(*)::int from senders sd where sd.organization_id = c.organization_id and sd.kind = 'email' and sd.is_active) as boites,
              coalesce((select array_agg(distinct ${SQL_PROVIDER_ID_AFFICHAGE}) from campaign_sources cs join sources so on so.id = cs.source_id where cs.campaign_id = c.id), '{}') as sources,
              -- « Contacts » (point 1, tour de correction 5) : MÊME définition que
              -- CampagneListeResume.contacts, portée par campagnes.ts et importée ici
              -- (revue F5, constat important 2 : aucun cycle réel, le seul import de
              -- campagnes.ts vers ce fichier est un «import type», effacé à la
              -- compilation). Remplace l'ancienne colonne « Qualifiés » (tout
              -- l'historique des inscriptions), qui ne rendait jamais le même chiffre
              -- que l'onglet Contacts.
              ${sqlContactsCampagne('c.id')} as contacts,
              (select count(*)::int from enrollments e where e.campaign_id = c.id and e.status = 'active') as en_sequence,
              -- F13 (décision du 18/09) : même fragment que listerCampagnes/lireEntonnoir
              -- (sqlPartisCampagne, campagnes.ts) — plus de troisième copie de la règle « parti ».
              ${sqlPartisCampagne('c.id')} as partis,
              (select count(*)::int from enrollments e where e.campaign_id = c.id and e.status = 'replied') as reponses,
              ${sqlListeSourceResumeCampagne('c.id')} as liste_source
         from campaigns c /* jr:campagnes_resume */
        where c.organization_id = $1
        order by c.created_at desc`,
      [ctx.organisationId],
    ),
    ctx.ex.query<{ n: number }>(
      `select count(*)::int as n /* jr:sources_orphelines */
         from sources s
        where s.organization_id = $1
          and s.is_active
          and not exists (select 1 from campaign_sources cs where cs.source_id = s.id)`,
      [ctx.organisationId],
    ),
    // Campagnes actives dont une étape passe par LinkedIn, tant qu'aucun expéditeur LinkedIn n'est actif.
    ctx.ex.query<{ n: number }>(
      `select count(*)::int as n /* jr:canal_sans_expediteur */
         from campaigns c
        where c.organization_id = $1
          and c.status = 'active'
          and exists (select 1 from sequence_steps ss where ss.campaign_id = c.id and ss.channel in ('linkedin_invite', 'linkedin_message'))
          and not exists (select 1 from senders sd where sd.organization_id = c.organization_id and sd.kind = 'linkedin' and sd.is_active)`,
      [ctx.organisationId],
    ),
    // Sources LinkedIn actives et rattachées à une campagne active : sans elles, un plafond de collecte bas ne bride rien.
    ctx.ex.query<{ n: number }>(
      `select count(*)::int as n /* jr:sources_linkedin_actives */
         from sources so
        where so.organization_id = $1
          and so.is_active
          and so.config->>'sourceType' = any($2::text[])
          -- Même critère que le tour de collecte du worker (producer.ts, jr:linkedin_tour_source_due) :
          -- une source sans campagne active ne collecte rien.
          and exists (
            select 1 from campaign_sources cs
              join campaigns c on c.id = cs.campaign_id
             where cs.source_id = so.id and c.organization_id = so.organization_id and c.status = 'active'
          )`,
      [ctx.organisationId, TYPES_LINKEDIN_COLLECTES],
    ),
    // Campagnes actives : sans elles, aucun des contrôles « le rythme ne sort rien » n'a de sens.
    // `avec_invitations` / `avec_messages` : campagnes actives portant au moins une étape de ce type, seuls
    // plafonds qui comptent dans le volume LinkedIn. `anciennes` : activées (à défaut créées) avant la
    // fenêtre d'observation, pour ne pas accuser une campagne neuve ou tout juste relancée.
    ctx.ex.query<{ actives: number; avec_invitations: number; avec_messages: number; anciennes: number }>(
      `select count(*)::int as actives, /* jr:campagnes_actives */
              (count(*) filter (where exists (select 1 from sequence_steps ss where ss.campaign_id = c.id and ss.channel = 'linkedin_invite')))::int as avec_invitations,
              (count(*) filter (where exists (select 1 from sequence_steps ss where ss.campaign_id = c.id and ss.channel = 'linkedin_message')))::int as avec_messages,
              (count(*) filter (where coalesce(c.activated_at, c.created_at) < ($2::date::timestamp at time zone $3)))::int as anciennes
         from campaigns c
        where c.organization_id = $1
          and c.status = 'active'`,
      [ctx.organisationId, debutSansAction, fuseau],
    ),
    // Les sept jours à venir : envois email dus (prochaine étape email d'une inscription active d'une
    // campagne active) contre la capacité du jour (somme des `daily_quota` des boîtes ouvertes ce jour-là,
    // `business_hours.days` en convention ISO, défaut lundi-vendredi comme `heuresOuvreesDe`). Une boîte
    // sans quota n'a pas de limite : `illimitee`. Bornes du jour dans le fuseau de l'organisation.
    ctx.ex.query<LigneEnvoisParJour>(
      `select to_char(d.jour, 'YYYY-MM-DD') as jour, /* jr:envois_par_jour */
              (select count(*)::int
                 from enrollments e
                 join campaigns c on c.id = e.campaign_id
                 -- current_step est un RANG, pas une position : les positions ne sont pas contiguës
                 -- après la suppression d'une étape (même lecture que reprendreInscription).
                 join lateral (select s.channel from sequence_steps s where s.campaign_id = e.campaign_id order by s.position offset e.current_step limit 1) ss on true
                where e.organization_id = $1
                  and e.status = 'active'
                  and c.organization_id = e.organization_id
                  and c.status = 'active'
                  and ss.channel = 'email'
                  and e.next_action_at >= (d.jour::timestamp at time zone $3)
                  and e.next_action_at < ((d.jour + 1)::timestamp at time zone $3)) as dus,
              (select coalesce(sum(sd.daily_quota), 0)::int
                 from senders sd
                where sd.organization_id = $1
                  and sd.kind = 'email'
                  and sd.is_active
                  and coalesce(sd.business_hours->'days', '[1,2,3,4,5]'::jsonb) @> to_jsonb(extract(isodow from d.jour)::int)) as capacite,
              (select coalesce(bool_or(sd.daily_quota is null), false)
                 from senders sd
                where sd.organization_id = $1
                  and sd.kind = 'email'
                  and sd.is_active
                  and coalesce(sd.business_hours->'days', '[1,2,3,4,5]'::jsonb) @> to_jsonb(extract(isodow from d.jour)::int)) as illimitee
         from (select ($2::date + g) as jour from generate_series(1, 7) g) d
        order by d.jour`,
      [ctx.organisationId, jourRef, fuseau],
    ),
    ctx.ex.query<{ n: number }>(
      `select count(*)::int as n /* jr:actions_recentes */
         from actions a
        where a.organization_id = $1
          -- Parti = remis au transporteur : une action blocked (refus d'émettre) est créée mais ne part pas.
          and a.dispatched_at is not null
          and a.dispatched_at >= ($2::date::timestamp at time zone $3)`,
      [ctx.organisationId, debutSansAction, fuseau],
    ),
    lireHeuresEnvoiLinkedIn(ctx),
    ctx.ex.query<{ sending_paused_at: string | null; sending_paused_reason: string | null }>(
      `select sending_paused_at, sending_paused_reason /* jr:pause_envoi */
         from organizations
        where id = $1`,
      [ctx.organisationId],
    ),
    ctx.ex.query<{ identity: string }>(
      // `sending_enabled` est le champ mémoïsé lu par le handler d'envoi lui-même
      // (`apps/worker/src/handlers/email-salesblink.ts`) — le migrer vers un autre
      // champ de `provider_state` désynchroniserait cette alerte du vrai blocage.
      `select identity /* jr:boites_deconnectees */
         from senders
        where organization_id = $1
          and kind = 'email'
          and is_active
          and provider_state->>'sending_enabled' = 'false'`,
      [ctx.organisationId],
    ),
    // Correctif du 18/09 (constat produit) : une absence automatique n'est pas « à traiter »
    // (`jr:threads_a_traiter` ne la sélectionne pas, à raison — `SQL_CONDITION_A_TRAITER`),
    // mais la phrase d'accueil ne mentionnait alors AUCUNE des réponses reçues hors « à
    // traiter » : deux personnes avaient répondu (absence) sans que rien à l'écran ne le
    // dise, lu comme des réponses perdues alors qu'elles étaient bien classées. Comptée à
    // part, jamais mélangée à `aTraiter.total` ni au badge de la barre latérale (tous deux
    // restent la définition canonique « à traiter », inchangée) — seulement mentionnée dans
    // la phrase de résumé.
    ctx.ex.query<{ n: number }>(
      `select count(*)::int as n /* jr:absences_non_traitees */
         from threads t
        where t.organization_id = $1
          and t.classification = 'auto_absence'
          and t.handled_at is null`,
      [ctx.organisationId],
    ),
    lireEtatMoteur(ctx, reglages),
    lireConsommationDuJour(ctx, reglages),
    lireContraintesSendersDuJour(ctx, jourRef, fuseau),
  ]);

  const fils: FilResume[] = filsRes.rows.map((r) => ({
    id: r.id,
    contactNom: nomComplet(r.first_name, r.last_name),
    poste: r.job_title,
    entreprise: r.account_name,
    extrait: r.dernier_message ?? '',
    // Forme publique honnête (`FilResume.quand: string | null`) : jamais l'objet `Date` tel quel.
    quand: r.last_message_at === null ? null : new Date(r.last_message_at).toISOString(),
    canal: canalDe(r.channel),
    classification: r.classification,
  }));

  const envois: EnvoiPrevu[] = actionsRes.rows.map((r) => {
    const quand = r.dispatched_at ?? r.scheduled_for ?? r.dispatch_after;
    return {
      id: r.id,
      heure: quand ? formatterHeure(quand, fuseau) : null,
      envoye: r.dispatched_at !== null,
      livre: estReellementParti(r.channel, r.dispatched_at, r.delivered_at),
      contactNom: nomComplet(r.first_name, r.last_name),
      // `r.etape` est un RANG 0-based (`sqlRangEtape`, jamais `sequence_steps.position`, qui garde les
      // trous d'une étape supprimée) : +1 pour l'humain.
      etape: r.etape !== null ? r.etape + 1 : null,
      campagneNom: r.campagne_nom,
      expediteur: r.expediteur,
      expediteurId: r.sender_id,
      canal: canalDe(r.channel),
    };
  });
  // « En file » (F12) : parmi les actions remises OU planifiées aujourd'hui (`envois`), celles
  // pas encore réellement parties — remises en attente de départ, ou simplement planifiées.
  const enFile = envois.filter((e) => !e.livre).length;
  // « Partis » bornés au jour (G2) : le complément de `enFile` dans `envois` — jamais un second
  // filtre séparé, pour garantir `partis + enFile === total` par construction.
  const partis = envois.length - enFile;
  // Revue F5, point 10 : combien des envois pas encore partis peuvent RÉELLEMENT encore
  // sortir aujourd'hui, compte tenu du plafond journalier restant de leur boîte — voir
  // `VueDEnsemble.projectionFileDuJour` (même calcul, même sens, campagnes.ts).
  const projectionFileDuJour = projeterEnvoisDuJour(envois.filter((e) => !e.envoye), contraintesParSender);
  // `dispatched_at` (`timestamptz`) peut être un objet `Date` (pilote `pg`) : un
  // `.sort()` par défaut le compare via `Date.prototype.toString()`
  // (« Thu Sep 17 2026 … »), lexicographiquement faux (un jeudi passerait
  // devant un mardi pourtant plus récent). `versInstant` compare l'instant
  // réel ; la valeur publique reste une chaîne ISO.
  let derniereEnvoyeeMs: number | null = null;
  for (const r of actionsRes.rows) {
    const instant = versInstant(r.dispatched_at);
    if (instant !== null && (derniereEnvoyeeMs === null || instant > derniereEnvoyeeMs)) {
      derniereEnvoyeeMs = instant;
    }
  }
  const derniereEnvoyee = derniereEnvoyeeMs !== null ? new Date(derniereEnvoyeeMs).toISOString() : null;

  const campagnes: CampagneResume[] = campagnesRes.rows.map((r) => ({
    id: r.id,
    nom: r.name,
    statut: r.status,
    canauxEtapes: lireCanauxEtapes(r.canaux_etapes),
    boites: r.boites,
    sources: r.sources ?? [],
    contacts: r.contacts,
    enSequence: r.en_sequence,
    reponses: r.reponses,
    tauxReponse: tauxSurPartis(r.reponses, r.partis),
    listeSource: r.liste_source ? { nom: r.liste_source.nom, autresListes: r.liste_source.autres } : null,
  }));

  const alertes: Alerte[] = [];
  if (!moteur.enMarche) {
    alertes.push({
      type: 'moteur_silencieux',
      texte: moteur.dernierPassage
        ? `Le moteur n'a pas donné signe de vie depuis plus de 15 minutes (dernier passage à ${formatterHeure(moteur.dernierPassage, fuseau)}).`
        : "Le moteur n'a jamais tourné sur cette instance.",
      lien: '/',
    });
  }
  const nbOrphelines = orphelinesRes.rows[0]?.n ?? 0;
  if (nbOrphelines > 0) {
    alertes.push({
      type: 'source_orpheline',
      texte:
        nbOrphelines === 1
          ? "Une source active n'alimente aucune campagne."
          : `${nbOrphelines} sources actives n'alimentent aucune campagne.`,
      lien: '/campaigns',
    });
  }
  // Un plafond de volume à zéro arrête le moteur sans qu'aucun écran ne le dise : les plafonds que
  // la table des limites déclare « arrêtés », moins un. `linkedin_personnes_par_passage` relève de
  // `collecte_etranglee` (son seuil couvre déjà zéro : deux bandeaux pour un réglage), et
  // `relecture_premiers_envois_defaut` vaut 0 par défaut (jamais une panne). Les deux plafonds de collecte
  // LinkedIn se règlent sur `/settings/linkedin`, les deux de production sur `/settings/limits`.
  const PLAFONDS_A_ZERO = [
    { cle: 'scoring_par_jour', texte: 'Aucune offre ne sera évaluée : le plafond de scoring par jour est à zéro.', lien: '/settings/limits' },
    { cle: 'enrichissements_par_jour', texte: "Aucun contact ne sera enrichi : le plafond d'enrichissements par jour est à zéro.", lien: '/settings/limits' },
    { cle: 'accroches_par_jour', texte: "Aucune accroche ne sera écrite : le plafond d'accroches par jour est à zéro.", lien: '/settings/limits' },
    { cle: 'linkedin_posts_par_jour', texte: 'La collecte LinkedIn est arrêtée : le plafond de posts par jour est à zéro.', lien: '/settings/linkedin', canalLinkedin: true },
    { cle: 'linkedin_requetes_par_heure', texte: 'La collecte LinkedIn est arrêtée : le plafond de requêtes par heure est à zéro.', lien: '/settings/linkedin', canalLinkedin: true },
  ] as const;
  for (const plafond of PLAFONDS_A_ZERO) {
    // Les plafonds de collecte LinkedIn ne comptent que si une source LinkedIn est active : une organisation
    // email seule les met à zéro à raison, et un bandeau fantôme éteindrait `rien_ne_part` pour toujours.
    if ('canalLinkedin' in plafond && (sourcesLinkedinRes.rows[0]?.n ?? 0) === 0) continue;
    if (reglages[plafond.cle] === 0) {
      alertes.push({ type: 'plafond_a_zero', texte: plafond.texte, lien: plafond.lien });
    }
  }
  if ((linkedinSansExpediteurRes.rows[0]?.n ?? 0) > 0) {
    alertes.push({
      type: 'canal_sans_expediteur',
      texte: "Aucun message LinkedIn ne peut partir : aucun expéditeur LinkedIn n'est actif.",
      lien: '/settings/senders',
    });
  }
  const personnesParPassage = reglages.linkedin_personnes_par_passage;
  if (
    typeof personnesParPassage === 'number' &&
    personnesParPassage < SEUIL_COLLECTE_ETRANGLEE &&
    (sourcesLinkedinRes.rows[0]?.n ?? 0) > 0
  ) {
    alertes.push({
      type: 'collecte_etranglee',
      texte: `La collecte LinkedIn est étranglée : elle enregistre au plus ${personnesParPassage} ${personnesParPassage > 1 ? 'personnes' : 'personne'} par passage.`,
      lien: '/settings/linkedin',
    });
  }
  const campagnesActives = campagnesActivesRes.rows[0];
  const organisation = organisationRes.rows[0];
  if ((campagnesActives?.actives ?? 0) > 0) {
    // Le volume réglé par jour : la SOMME des deux plafonds quotidiens, car le moteur plafonne par type
    // mais espace les actions tous types confondus. Formule de `chargerStatsRythme` (`linkedin/file.ts`) :
    // plafond hebdomadaire réparti sur les jours d'envoi, au moins 1. Pas
    // de rabotage à `HARD_CAP_7_DAYS` ici : `chargerStatsRythme` n'en fait pas, il ne rabote que `cap7Days`, et un
    // plafond de 400 posé par repli d'environnement enfile bien 80 actions par jour.
    const plafondQuotidien = (hebdo: unknown): number =>
      Math.max(1, Math.ceil((typeof hebdo === 'number' ? hebdo : 0) / Math.max(1, heuresLinkedin.jours.length)));
    // Un type sans aucune étape dans les campagnes actives n'enfile rien : son plafond n'entre pas dans la somme.
    const actionsParJour =
      ((campagnesActives?.avec_invitations ?? 0) > 0 ? plafondQuotidien(reglages.linkedin_invitations_par_semaine) : 0) +
      ((campagnesActives?.avec_messages ?? 0) > 0 ? plafondQuotidien(reglages.linkedin_messages_par_semaine) : 0);
    const minutesParAction = actionsParJour > 0 ? ((heuresLinkedin.finHeure - heuresLinkedin.debutHeure) * 60) / actionsParJour : Infinity;
    if (actionsParJour > 0 && minutesParAction < SEUIL_MINUTES_PAR_ACTION) {
      alertes.push({
        type: 'fenetre_trop_etroite',
        texte: `La fenêtre d'envoi LinkedIn (de ${heuresLinkedin.debutHeure} h à ${heuresLinkedin.finHeure} h) est trop étroite : elle laisse ${minutesParAction.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} minutes par action pour ${actionsParJour} actions par jour, le moteur n'enverra pas tout ce qui est réglé.`,
        lien: '/settings/linkedin',
      });
    }
    // Un jour sans aucune boîte ouverte (capacité nulle) n'alerte pas : ses envois glissent au jour ouvert
    // suivant. Une boîte sans quota ne borne rien.
    const entasse = envoisParJourRes.rows.find((j) => !j.illimitee && j.capacite > 0 && j.dus > j.capacite);
    if (entasse) {
      const jourLisible = new Intl.DateTimeFormat('fr-FR', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' }).format(
        new Date(`${entasse.jour}T12:00:00Z`),
      );
      alertes.push({
        type: 'envois_entasses',
        texte: `Le ${jourLisible}, ${entasse.dus} envois sont dus pour une capacité de ${entasse.capacite} : le surplus partira les jours suivants.`,
        lien: '/settings/senders',
      });
    }
  }
  if (organisation?.sending_paused_at) {
    const heurePause = formatterHeure(organisation.sending_paused_at, fuseau);
    alertes.push({
      type: 'pause_envoi',
      texte: organisation.sending_paused_reason
        ? `Les envois sont en pause depuis ${heurePause} : ${organisation.sending_paused_reason}.`
        : `Les envois sont en pause depuis ${heurePause}.`,
      // Route de la tâche 23 (réglages du moteur), pas encore construite.
      lien: '/settings/engine',
    });
  }
  for (const boite of boitesDeconnecteesRes.rows) {
    alertes.push({
      type: 'boite_deconnectee',
      texte: `La boîte ${boite.identity} est déconnectée : elle n'envoie plus.`,
      lien: '/settings/senders',
    });
  }

  // Le symptôme final, « quelle qu'en soit la cause » : il ne se montre que si aucune autre alerte
  // n'explique déjà le silence (pause, boîte coupée, expéditeur absent, plafond à zéro…). Une cause
  // nommée vaut mieux qu'un symptôme, et deux bandeaux pour un même fait apprennent à les ignorer.
  // Évalué en dernier : la règle n'a de sens qu'une fois toutes les autres alertes poussées.
  if (
    alertes.length === 0 &&
    (campagnesActives?.actives ?? 0) > 0 &&
    (campagnesActives?.anciennes ?? 0) > 0 &&
    (actionsRecentesRes.rows[0]?.n ?? 0) === 0
  ) {
    alertes.push({
      type: 'rien_ne_part',
      texte: `Rien n'est parti depuis trois jours ouvrés alors qu'une campagne est active.`,
      lien: '/settings/senders',
    });
  }

  return {
    aTraiter: { total: fils.length, fils: fils.slice(0, NOMBRE_FILS_APERCU) },
    absencesNonTraitees: absencesNonTraiteesRes.rows[0]?.n ?? 0,
    fileDuJour: {
      total: envois.length,
      partis,
      enFile,
      possiblesAujourdhui: projectionFileDuJour.possiblesAujourdhui,
      reportesProchainCreneau: projectionFileDuJour.reportesProchainCreneau,
      derniereHeure: derniereEnvoyee ? formatterHeure(derniereEnvoyee, fuseau) : null,
      envois: envois.slice(0, NOMBRE_ENVOIS_APERCU),
    },
    moteur,
    plafonds,
    campagnes,
    alertes,
    fuseau,
  };
}

/**
 * Ce que la coquille (menu de gauche) affiche : le badge Réception, la carte d'état du moteur et
 * la jauge d'envois du jour — des COMPTEURS, jamais le détail des fils ni des actions. Avant
 * cette fonction, la coquille appelait `lireAujourdhui` (≈ 15 requêtes, dont la liste de tous les
 * fils à traiter avec sous-requête du dernier message) à chaque rendu de n'importe quelle page.
 *
 * Cohérence avec l'accueil (jamais deux nombres différents) : `SQL_CONDITION_A_TRAITER`,
 * `SQL_ACTION_DU_JOUR`, `SQL_EMAIL_CONSOMME_LE_QUOTA`, `lireEtatMoteur` et `lirePlafondEnvois`
 * sont les mêmes définitions que `lireAujourdhui` — `test/pg-verify/coquille-coherence.sh`
 * le prouve en exécutant les deux sur une vraie base.
 */
export interface ResumeCoquille {
  aTraiterTotal: number;
  moteur: EtatMoteurResume;
  fuseau: string;
  /**
   * La jauge d'envois du menu. Elle porte sur l'EMAIL, le seul canal dont le
   * plafond vient des boîtes d'envoi : avant la revue de cohérence du lot 2,
   * son numérateur comptait tous les canaux (`SQL_ACTION_DU_JOUR`, sans filtre)
   * et son dénominateur l'email seul — une action LinkedIn gonflait une barre
   * qu'elle ne consomme pas. Le canal LinkedIn aura sa propre jauge, avec son
   * propre quota d'expéditeur.
   *
   * `utilise` = remis aujourd'hui (consomme le quota) ; `enFile` = prévu
   * aujourd'hui, pas encore remis (le consommera avant ce soir) ;
   * `plafond` = `null` quand aucune limite n'est réglée (voir
   * `lirePlafondEnvois`), à ne jamais confondre avec zéro.
   */
  quotaEnvois: JaugeEnvois & { enFile: number };
}

export async function lireResumeCoquille(ctx: Contexte): Promise<ResumeCoquille> {
  exiger(ctx, 'viewer');
  const fuseau = await fuseauDeLOrganisation(ctx.ex, ctx.organisationId);
  const jourRef = jourDansFuseau(new Date(), fuseau);
  const [aTraiterRes, jourRes, moteur, plafond] = await Promise.all([
    ctx.ex.query<{ n: number }>(
      `select count(*)::int as n /* jr:coquille_a_traiter */
         from threads t
        where t.organization_id = $1
          and ${SQL_CONDITION_A_TRAITER}`,
      [ctx.organisationId],
    ),
    // Une seule requête pour les deux segments de la jauge : les deux fragments emploient les
    // mêmes paramètres ($2 jour, $3 fuseau), et le menu doit rester sous six requêtes
    // (`coquille-coherence.sh`).
    //
    // La borne du jour reste dans le `where`, jamais seulement dans les `filter` : sans elle,
    // cette requête scanne toutes les actions de l'organisation à chaque rendu de n'importe
    // quelle page. `SQL_ACTION_DU_JOUR` borne sur `coalesce(dispatched_at, scheduled_for,
    // dispatch_after)`, qui couvre les deux segments — un email remis aujourd'hui a son
    // `dispatched_at` dans le jour, donc le `coalesce` aussi.
    ctx.ex.query<{ remis: number; en_file: number }>(
      `select count(*) filter (where ${SQL_EMAIL_CONSOMME_LE_QUOTA})::int as remis,
              count(*) filter (where a.channel = 'email' and a.dispatched_at is null)::int as en_file /* jr:coquille_quota_envois */
         from actions a
        where a.organization_id = $1
          and ${SQL_ACTION_DU_JOUR}`,
      [ctx.organisationId, jourRef, fuseau],
    ),
    lireEtatMoteur(ctx, { fuseau }),
    lirePlafondEnvois(ctx),
  ]);
  return {
    aTraiterTotal: aTraiterRes.rows[0]?.n ?? 0,
    moteur,
    fuseau,
    quotaEnvois: {
      utilise: jourRes.rows[0]?.remis ?? 0,
      enFile: jourRes.rows[0]?.en_file ?? 0,
      plafond,
    },
  };
}
