/**
 * Handler de la RELÈVE des réponses LinkedIn par le serveur (lot réponses LinkedIn, tâche 4).
 *
 * Un passage ouvre le navigateur du serveur, lit les vingt dernières conversations en UN appel
 * (`analyserConversations`), rattache chaque message entrant à un contact, l'enregistre
 * (`recordInboundReply`) et prévient l'opérateur (`notifyReply`, que `recordInboundReply` N'APPELLE
 * PAS). Il ne contacte jamais personne : lecture seule.
 *
 * Ordre, calqué sur `traiterEnvoiLinkedIn` : garde du canal, session active, plage horaire, verrou,
 * navigateur, relève de sortie + contrôle, trace, appel, puis `finally` qui rend le verrou et ferme
 * le pilote.
 *
 * Les règles qui comptent :
 *  - **Le curseur n'avance qu'après un passage ENTIÈREMENT réussi.** Un cas individuel qui échoue
 *    (écriture d'une réponse) n'interrompt pas les autres : tous sont traités, le
 *    curseur reste figé, l'erreur est levée à la fin. Les messages déjà enregistrés au passage
 *    suivant rendent `isNew: false` : ni doublon, ni seconde notification.
 *  - **Une notification n'est jamais perdue** : chaque réponse relevée naît avec `raw.notifiee = false`, et
 *    `notifierReponseEntrante` pose la marque et notifie dans une même transaction. Un échec ne fige pas le
 *    curseur : `balayerReponsesNonNotifiees` (début de passage, avant même la session, et fin de passage si
 *    un échec vient d'avoir lieu) reprend tout message resté `false`.
 *  - **Plage horaire seulement, pas les jours** : la relève tourne sept jours sur sept.
 *  - **Le compte connecté est relu à CHAQUE passage.** S'il a changé, nos propres messages sortants
 *    passeraient pour des réponses entrantes, donc des exclusions sur nos propres contacts : on ne
 *    traite rien, on ne touche pas au curseur, on pose le nouveau compte.
 *  - **Le rattachement se fait en deux temps** : par l'identifiant du profil (`linkedin_provider_id`),
 *    puis, à défaut, par l'URL de profil. Beaucoup de contacts n'ont qu'une URL.
 *  - **Un message qui ne correspond à aucun contact n'est jamais stocké** (compté seulement).
 *  - **Après la relève, au plus trois URN manquants sont résolus** (`resoudreUrnManquants`), sous le
 *    budget de requêtes de l'heure ET sous le plafond hebdomadaire de visites de profil (chaque
 *    résolution ouvre une page de profil : tracée en `resolution_profil`, elle compte dans ce plafond,
 *    comme la collecte). Un échec, un budget ou un plafond épuisé n'est JAMAIS une erreur du passage :
 *    la relève vient d'être enregistrée, son curseur avance.
 *  - **Le journal du passage porte TOUS les compteurs** (`compteursDuReleve` et les nôtres), jamais
 *    un contenu : deux dérives de forme (`groupChat` partout, unité de `lastActivityAt`) ne lèvent
 *    rien et ne se voient qu'à ces compteurs.
 *
 * Aucun secret, aucune URL de proxy dans un message ou un journal : seul `err.name` sort d'ici.
 */
import type { Pool } from 'pg';
import {
  dansUneTransaction,
  enregistrerCompteLinkedIn,
  heureLocale,
  isWithinWindow,
  lireHeuresEnvoiLinkedIn,
  compterRequetesLinkedIn,
  lirePlafondLinkedIn,
  memoriserUrnDuContact,
  normaliserUrlProfil,
  lireSessionLinkedIn,
  normaliserUrnLinkedIn,
  notifyReply,
  prendreVerrouLinkedIn,
  recordInboundReply,
  tracerRequeteMessagerie,
  tracerResolutionProfil,
  compterVisitesProfilLinkedIn,
  bloquerSessionLinkedIn,
  type Contexte,
  type Sortie,
} from '@jay-reach/core';
import { controlerSortie } from '../linkedin/controle-sortie.js';
import { ENTETES_VOYAGER } from '../linkedin/engageurs.js';
import { ErreurEnvoi, lireCompteConnecte, resoudreProfil, sessionToujoursValide, vientDUn403 } from '../linkedin/envoi.js';
import {
  analyserConversations,
  compteursDuReleve,
  ErreurMessagerie,
  urlConversations,
  type MessageReleve,
} from '../linkedin/messagerie.js';
import type { Pilote } from '../linkedin/navigateur.js';

export type ReleveLinkedInJob = { organizationId: string };

/** Tout ce que le handler touche hors base, injecté pour que les tests ne parlent jamais à LinkedIn. */
export type DependancesReleve = {
  pool: Pool;
  env: Record<string, string | undefined>;
  ouvrirNavigateur(): Promise<Pilote>;
  releverSortie(pilote: Pilote): Promise<Sortie>;
};

/**
 * Durée du verrou : celle de l'envoi, dont la relève partage l'amont (Chromium, écho d'IP) et la
 * session. Un verrou qui expire avant la fin du passage laisserait `linkedin.envoi` le prendre
 * légitimement : deux navigateurs sur la même session, le signal qui fait sauter un compte.
 */
export const DUREE_VERROU_RELEVE_MS = 5 * 60_000;
/** Ce qu'un passage coûte au budget de requêtes de l'heure : `/me` et les conversations. */
export const REQUETES_PAR_RELEVE = 2;
const UNE_HEURE_MS = 3_600_000;
const SEPT_JOURS_MS = 7 * 24 * UNE_HEURE_MS;
/** Conversations lues par passage : le nombre que l'ancienne extension demandait. */
const NOMBRE_CONVERSATIONS = 20;
/**
 * Le curseur recule d'autant sous l'heure du passage : l'horloge de LinkedIn peut retarder sur la nôtre,
 * et une réponse arrivée pendant le passage porterait alors une date antérieure au curseur. Le rejeu
 * qui en résulte est absorbé par l'identifiant de message (`isNew: false`).
 */
export const MARGE_CURSEUR_MS = 5 * 60_000;
const LONGUEUR_EXTRAIT = 140;
/** Résolutions d'URN par passage : la valeur de l'ancienne extension. */
export const URN_RESOLUES_PAR_PASSAGE = 3;
/**
 * Candidats lus en base : plus que `URN_RESOLUES_PAR_PASSAGE`, parce que l'adresse d'un contact peut
 * n'être pas une page de profil (`normaliserUrlProfil` la refuse, hors budget) ; trois lignes lues
 * seulement laisseraient trois adresses invalides occuper la tête pour toujours.
 */
const CANDIDATS_LUS = 20;
/**
 * JSON simple, pas le format normalisé d'`ENTETES_VOYAGER` : celui-ci remplace la liste des conversations
 * par des références (`*elements`) et range les objets dans `included`, une forme qu'`analyserConversations`
 * ne lit pas (premier passage en production, 27/10 : `IllisibleMessagerie`). C'est l'en-tête de l'ancienne
 * extension, sur lequel l'analyseur a été écrit.
 */
const ENTETES = { ...ENTETES_VOYAGER, accept: 'application/json', 'x-li-lang': 'fr_FR' };

const TITRE_NOTIFICATION = 'Nouvelle réponse LinkedIn';
/** Corps de la notification d'une réponse sans texte (pièce jointe seule) : jamais la classification brute, qui est un code technique. */
export const CORPS_REPONSE_SANS_TEXTE = 'Réponse sans texte (pièce jointe ou message vide).';

/** Une erreur dont le NOM dit la panne : le message ne cite jamais de charge utile. */
function erreurNommee(type: string, message: string): Error {
  const e = new Error(message);
  e.name = type;
  return e;
}

const nomDe = (err: unknown): string => (err instanceof Error ? err.name : 'Erreur');

type EtatReleve = { curseur: Date | null; compteUrn: string | null };

export async function lireEtat(pool: Pool, organizationId: string): Promise<EtatReleve> {
  const res = await pool.query<{ releve_curseur_at: Date | null; releve_compte_urn: string | null }>(
    `select releve_curseur_at, releve_compte_urn
       from linkedin_server_sessions /* jr:linkedin_releve_etat_lire */
      where organization_id = $1`,
    [organizationId],
  );
  const l = res.rows[0];
  return { curseur: l?.releve_curseur_at ?? null, compteUrn: l?.releve_compte_urn ?? null };
}

/** Pose le compte connecté ; le curseur, lui, ne bouge que s'il est fourni. */
export async function ecrireEtat(pool: Pool, organizationId: string, compteUrn: string, curseur: Date | null): Promise<void> {
  const res = await pool.query(
    `update linkedin_server_sessions /* jr:linkedin_releve_etat_ecrire */
        set releve_compte_urn = $2,
            releve_curseur_at = coalesce($3::timestamptz, releve_curseur_at)
      where organization_id = $1`,
    [organizationId, compteUrn, curseur],
  );
  // La ligne de session a disparu en cours de passage : le curseur ne peut plus avancer, et un passage
  // qui se croirait réussi rejouerait les mêmes messages sans que rien ne le dise.
  if (res.rowCount === 0) throw erreurNommee('SessionDisparue', 'La session LinkedIn a disparu pendant la relève : le curseur n’a pas pu être posé.');
}

/** `url_ambigue` : plusieurs contacts portent cette URL, et ce peuvent être des personnes différentes. */
type Rattachement = { contactId: string; par: 'urn' | 'url'; ambigu: boolean } | 'url_ambigue' | null;

/**
 * Le contact de l'organisation que ce message désigne : d'abord par l'identifiant du profil (comparé
 * après normalisation, les deux formes — nue et préfixée — étant lues), puis en repli par l'URL de
 * profil. Borné à l'organisation (le worker n'a pas de RLS).
 *
 * Par URN, plusieurs contacts sont la même personne en double : le plus ancien, et le cas est compté.
 * Par URL c'est autre chose, deux contacts peuvent être deux personnes : on refuse (`url_ambigue`),
 * un mauvais rattachement arrête définitivement la séquence d'un prospect.
 *
 * L'URL passe d'abord par `normaliserUrlProfil`, qui exige l'hôte LinkedIn ET `/in/<segment>` :
 * `app.url_linkedin_normalisee` ne valide aucune forme, et `https://www.linkedin.com/in/` (un membre
 * hors réseau) se réduirait à `linkedin.com/in`, égal à toute URL enregistrée tronquée.
 */
export async function rattacher(pool: Pool, organizationId: string, m: MessageReleve): Promise<Rattachement> {
  const urn = normaliserUrnLinkedIn(m.expediteurUrn);
  if (urn !== null) {
    const res = await pool.query<{ id: string }>(
      `select id from contacts /* jr:releve_rattacher_urn */
        where organization_id = $1 and linkedin_provider_id = any($2::text[])
        order by created_at, id`,
      [organizationId, [urn, `urn:li:fsd_profile:${urn}`, `urn:li:fs_miniProfile:${urn}`]],
    );
    if (res.rows[0]) return { contactId: res.rows[0].id, par: 'urn', ambigu: res.rows.length > 1 };
  }
  const url = m.expediteurUrl === null ? null : normaliserUrlProfil(m.expediteurUrl);
  if (url === null) return null;
  const res = await pool.query<{ id: string }>(
    `select id from contacts /* jr:releve_rattacher_url */
      where organization_id = $1
        and btrim(coalesce(linkedin_url, '')) <> ''
        and app.url_linkedin_normalisee(linkedin_url) = app.url_linkedin_normalisee($2)
      order by created_at, id`,
    [organizationId, url],
  );
  if (res.rows.length > 1) return 'url_ambigue';
  return res.rows[0] ? { contactId: res.rows[0].id, par: 'url', ambigu: false } : null;
}

type Candidat = { id: string; linkedin_url: string };

/**
 * Les contacts à qui un envoi LinkedIn est parti et qui n'ont pas d'URN, le dernier envoi d'abord.
 * Le critère est `linkedin_provider_id is null` et rien d'autre : une valeur fausse mais non nulle
 * (353 identifiants FullEnrich vidés par la tâche 2) rendrait le contact invisible à toute reprise.
 * Borné à l'organisation des DEUX côtés (le worker n'a pas de RLS).
 */
export async function contactsSansUrn(pool: Pool, organizationId: string, limite: number): Promise<Candidat[]> {
  const res = await pool.query<Candidat>(
    `select c.id, c.linkedin_url from contacts c /* jr:releve_urn_a_resoudre */
       join lateral (
         select max(q.sent_at) as dernier
           from linkedin_action_queue q
          where q.organization_id = c.organization_id and q.contact_id = c.id and q.status = 'sent'
       ) e on e.dernier is not null
      where c.organization_id = $1
        and c.linkedin_provider_id is null
        and btrim(coalesce(c.linkedin_url, '')) <> ''
        and (c.urn_tentee_le is null or c.urn_tentee_le < now() - interval '7 days')
      order by e.dernier desc, c.id
      limit $2`,
    [organizationId, limite],
  );
  return res.rows;
}

/**
 * Date un échec DÉFINITIF d'un contact (profil introuvable, adresse qui n'est pas une page de profil) :
 * il ne revient dans la file qu'après sept jours. Sans cette mémoire, il resterait en tête pour toujours
 * et le passage ne résoudrait plus personne d'autre. Un échec qui peut réussir demain (réseau, 5xx,
 * refus de session) ne passe JAMAIS ici. Ne lève pas : un confort, comme `memoriserUrnDuContact`.
 */
async function marquerIrresolus(pool: Pool, org: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await pool
    .query(
      `update contacts set urn_tentee_le = now() /* jr:contact_urn_tentee */
        where organization_id = $1 and id = any($2::uuid[])`,
      [org, ids],
    )
    .catch((err: unknown) => {
      console.error(`[releve-linkedin] échec de résolution non daté (${nomDe(err)})`);
    });
}

type CompteursResolution = { candidats: number; tentees: number; resolues: number; echecs: number; interrompu: boolean };

/**
 * Résout l'URN de contacts qui n'en ont pas, dans le navigateur et sous le verrou du passage. NE LÈVE
 * JAMAIS : le passage qui l'appelle vient d'enregistrer sa relève, et son curseur ne doit dépendre
 * ni d'une résolution qui échoue ni d'un budget épuisé (zéro résolution est un succès).
 *
 * `budget` = requêtes encore permises dans l'heure. Chaque résolution coûte une requête, tracée AVANT
 * son appel, sous le même budget que le reste du canal, et une VISITE de profil du plafond hebdomadaire
 * (`linkedin_visites_profil_par_semaine`, sept jours glissants) : le nombre de résolutions est le plus
 * petit de trois nombres, le quota du passage, le budget de l'heure et ce qui reste de la semaine.
 * Plafond hebdomadaire atteint, ou illisible : rien n'est résolu, une ligne de journal, pas d'erreur. Un refus de session (cookie refusé, défi,
 * limitation) arrête la boucle : insister sur les contacts suivants serait marteler un compte en défaut.
 */
async function resoudreUrnManquants(
  pool: Pool,
  ctx: Contexte,
  pilote: Pilote,
  budget: number,
): Promise<CompteursResolution> {
  const c: CompteursResolution = { candidats: 0, tentees: 0, resolues: 0, echecs: 0, interrompu: false };
  if (Math.min(URN_RESOLUES_PAR_PASSAGE, budget) <= 0) return c;
  try {
    const [plafondVisites, visitesDeLaSemaine] = await Promise.all([
      lirePlafondLinkedIn(ctx, 'linkedin_visites_profil_par_semaine'),
      // Sept jours glissants, comme la collecte : une semaine civile laisserait passer deux pleines charges à cheval sur le lundi.
      compterVisitesProfilLinkedIn(ctx, new Date(Date.now() - SEPT_JOURS_MS)),
    ]);
    const nombre = Math.min(URN_RESOLUES_PAR_PASSAGE, budget, Math.max(0, plafondVisites - visitesDeLaSemaine));
    if (nombre <= 0) {
      console.log('[releve-linkedin] plafond hebdomadaire de visites de profil atteint, aucune URN résolue');
      return c;
    }
    const lus = await contactsSansUrn(pool, ctx.organisationId, CANDIDATS_LUS);
    const lues = lus.map((l) => ({ id: l.id, url: normaliserUrlProfil(l.linkedin_url) }));
    const retenus = lues.filter((l): l is { id: string; url: string } => l.url !== null);
    // Une adresse qui n'est pas une page de profil ne le deviendra pas : datée, une seule requête pour toutes.
    await marquerIrresolus(pool, ctx.organisationId, lues.filter((l) => l.url === null).map((l) => l.id));
    c.candidats = retenus.length;
    for (const cible of retenus.slice(0, nombre)) {
      c.tentees += 1;
      try {
        await tracerResolutionProfil(ctx);
        const urn = await resoudreProfil(pilote, cible.url);
        await memoriserUrnDuContact(pool, ctx.organisationId, cible.id, urn);
        c.resolues += 1;
      } catch (err) {
        c.echecs += 1;
        console.error(`[releve-linkedin] URN d’un contact non résolue (${nomDe(err)})`);
        if (
          err instanceof ErreurEnvoi &&
          (err.code === 'profile_not_found' || err.code === 'invalid_url' || err.code === 'profile_unavailable')
        ) {
          await marquerIrresolus(pool, ctx.organisationId, [cible.id]);
        }
        // Un 403 dont `/me` répond encore : refus de CE profil, la session est saine, la boucle continue.
        if (
          err instanceof ErreurEnvoi &&
          err.code === 'not_logged_in' &&
          vientDUn403(err) &&
          (await sessionToujoursValide(pilote))
        ) {
          continue;
        }
        if (err instanceof ErreurEnvoi && (err.code === 'not_logged_in' || err.code === 'defi' || err.code === 'restricted')) {
          c.interrompu = true;
          if (err.code !== 'restricted') {
            await bloquerSessionLinkedIn(ctx, err.code === 'defi' ? 'defi' : 'cookie_refuse').catch(() => undefined);
          }
          break;
        }
      }
    }
  } catch (err) {
    c.echecs += 1;
    console.error(`[releve-linkedin] résolution des URN abandonnée (${nomDe(err)})`);
  }
  return c;
}

/** Les 140 premiers caractères (par points de code : jamais une paire de substitution coupée). */
const extrait = (texte: string): string => Array.from(texte).slice(0, LONGUEUR_EXTRAIT).join('');

type Compteurs = {
  /** Entrants lus dans la charge utile. */
  entrants: number;
  nouveaux: number;
  dejaEnregistres: number;
  nonRattaches: number;
  rattachesParUrl: number;
  /** Entrants dont l'URL désigne plusieurs contacts : refusés, comptés non rattachés aussi. */
  urlAmbigues: number;
  ambigus: number;
  /** Entrants dont l'enregistrement ou la notification a échoué : le curseur ne bouge pas. */
  echecs: number;
  /** Notifications qui ont échoué ce passage : reprises par le balayage, jamais perdues. */
  notificationsEnAttente: number;
};

export async function traiterReleveLinkedIn(d: DependancesReleve, job: ReleveLinkedInJob): Promise<void> {
  const { pool } = d;
  const org = job.organizationId;
  const ctx: Contexte = { ex: pool, organisationId: org, utilisateurId: null, role: null };

  if (d.env.JAY_REACH_LINKEDIN !== '1') {
    console.warn('[releve-linkedin] canal LinkedIn non autorisé sur cette instance');
    return;
  }
  // Le filet des notifications ne demande ni session, ni plage, ni navigateur : une notification déjà due
  // ne doit attendre aucun de ces trois-là.
  await balayerReponsesNonNotifiees(pool, org);

  const session = await lireSessionLinkedIn(ctx);
  if (!session || session.etat !== 'active') {
    console.warn('[releve-linkedin] session LinkedIn absente ou bloquée');
    return;
  }

  // Même plage HORAIRE que l'envoi : une relève à trois heures du matin est la signature d'une machine. Mais PAS
  // les mêmes JOURS : `send_days` (lundi au vendredi) borne l'envoi de séquence, et une réponse reçue le samedi à
  // 10 h ne doit pas attendre le lundi 9 h (jusqu'à 63 heures) : le délai avant que l'opérateur l'apprenne est la
  // mesure du produit. La relève tourne sept jours sur sept. Le curseur ne bouge pas hors plage, le premier
  // passage de la plage rattrape tout. La lecture exige un rôle que le worker n'a pas : c'est une lecture de
  // service, bornée à l'organisation par la requête.
  const maintenant = new Date();
  const heures = await lireHeuresEnvoiLinkedIn({ ...ctx, role: 'viewer' });
  const { hour } = heureLocale(maintenant, heures.fuseau);
  if (!isWithinWindow(hour, heures.debutHeure, heures.finHeure)) {
    console.log('[releve-linkedin] hors de la plage horaire, passage suivant');
    return;
  }

  // Plafond de requêtes de l'heure, partagé avec les autres canaux : lu AVANT le verrou et le navigateur,
  // comme l'envoi. Un budget épuisé ne doit rien ouvrir ; le curseur ne bouge pas, le passage suivant rattrape.
  const [plafondHoraire, deLHeure] = await Promise.all([
    lirePlafondLinkedIn(ctx, 'linkedin_requetes_par_heure'),
    compterRequetesLinkedIn(ctx, new Date(maintenant.getTime() - UNE_HEURE_MS)),
  ]);
  if (plafondHoraire - deLHeure < REQUETES_PAR_RELEVE) {
    console.log('[releve-linkedin] plafond de requêtes de l’heure atteint, passage suivant');
    return;
  }

  const proprietaire = `releve-${org}`;
  let verrouPris = false;
  let pilote: Pilote | null = null;
  try {
    verrouPris = await prendreVerrouLinkedIn(ctx, proprietaire, DUREE_VERROU_RELEVE_MS);
    if (!verrouPris) {
      // Un envoi, une collecte ou une fiche de post tient la session. Pas une erreur : le passage suivant
      // rattrape, le curseur n'a pas bougé. Mais une relève SYSTÉMATIQUEMENT sautée rate le but du lot :
      // la ligne est stable pour qu'on la compte dans les journaux.
      console.warn('[releve-linkedin] renoncement : verrou LinkedIn déjà pris, curseur inchangé');
      return;
    }

    try {
      pilote = await d.ouvrirNavigateur();
    } catch (err) {
      // Le message peut porter l'URL du proxy : seul le type sort.
      console.error(`[releve-linkedin] navigateur indisponible (${nomDe(err)})`);
      return;
    }

    let brute: Sortie;
    try {
      brute = await d.releverSortie(pilote);
    } catch (err) {
      console.error(`[releve-linkedin] sortie non relevée (${nomDe(err)})`);
      return;
    }
    const controle = await controlerSortie(ctx, session.ipAttendue, async () => brute);
    if (!controle.ok) {
      // `verifierSortie` a déjà bloqué la session.
      console.warn('[releve-linkedin] sortie non conforme, passage abandonné');
      return;
    }

    // Requête 1 : `/me`, le compte qui est réellement connecté dans CE navigateur.
    await tracerRequeteMessagerie(ctx);
    const identite = await lireCompteConnecte(pilote);
    const moi = identite ? normaliserUrnLinkedIn(identite.urn) : null;
    if (!identite || moi === null) {
      throw new ErreurMessagerie('Le compte LinkedIn connecté n’a pas pu être lu : la relève est suspendue.');
    }

    // La date affichée dans Réglages › LinkedIn (`account_seen_at`) : l'information est en main toutes les
    // trente minutes, on ne la laisse pas figée à la date du dernier envoi. Un confort d'affichage : un échec
    // d'écriture ne fait pas tomber la relève.
    await enregistrerCompteLinkedIn(ctx, identite).catch((err: unknown) => {
      console.error(`[releve-linkedin] compte connecté non enregistré (${nomDe(err)})`);
    });

    const etat = await lireEtat(pool, org);
    const ancien = etat.compteUrn === null ? null : normaliserUrnLinkedIn(etat.compteUrn);
    if (ancien !== null && ancien !== moi) {
      await ecrireEtat(pool, org, identite.urn, null);
      console.warn('[releve-linkedin] le compte connecté a changé : rien traité, curseur inchangé');
      return;
    }

    // Premier passage : on part de maintenant (décision produit), rien d'antérieur à la mise en route.
    const depuis = etat.curseur ?? maintenant;

    // Requête 2 : les conversations.
    await tracerRequeteMessagerie(ctx);
    const rep = await pilote.requete(urlConversations(identite.urn, NOMBRE_CONVERSATIONS), ENTETES);
    if (rep.statut < 200 || rep.statut >= 300) {
      throw erreurNommee('StatutInattendu', `La messagerie LinkedIn a répondu ${rep.statut} : la relève est suspendue.`);
    }
    // `identite.urn` (forme brute), pas `moi` : `normaliserUrnLinkedIn` n'est pas idempotente, `analyserConversations`
    // normalise elle-même. Équivalent pour toutes les formes d'identifiant actuelles (aucun test ne peut les
    // distinguer) ; la garde est préventive, pour qu'une future famille d'identifiants ne tue pas la relève.
    const releve = analyserConversations(rep.corps, identite.urn, depuis);

    const c: Compteurs = {
      entrants: releve.entrants.length,
      nouveaux: 0,
      dejaEnregistres: 0,
      nonRattaches: 0,
      rattachesParUrl: 0,
      urlAmbigues: 0,
      ambigus: 0,
      echecs: 0,
      notificationsEnAttente: 0,
    };
    // Les plus anciens d'abord : le fil se remplit dans l'ordre où l'échange a eu lieu.
    const entrants = [...releve.entrants].sort((a, b) => a.recuLe.getTime() - b.recuLe.getTime());
    for (const m of entrants) {
      try {
        const lien = await rattacher(pool, org, m);
        if (lien === 'url_ambigue') c.urlAmbigues += 1;
        if (lien === null || lien === 'url_ambigue') {
          c.nonRattaches += 1;
          continue;
        }
        if (lien.par === 'url') {
          c.rattachesParUrl += 1;
          // Le contact bascule sur le chemin principal pour toutes ses réponses suivantes. Confort : un
          // échec n'est pas un échec du message (la réponse reste rattachée par l'URL au prochain passage).
          await memoriserUrnDuContact(pool, org, lien.contactId, m.expediteurUrn).catch((err: unknown) => {
            console.error(`[releve-linkedin] identifiant du contact non mémorisé (${nomDe(err)})`);
          });
        }
        if (lien.ambigu) c.ambigus += 1;
        const enregistre = await recordInboundReply(pool, org, {
          contactId: lien.contactId,
          channel: 'linkedin_message',
          body: m.texte,
          providerMessageId: m.messageUrn,
          receivedAt: m.recuLe,
          // `notifiee: false` est écrit DANS la transaction qui enregistre le message : un message sans marque
          // n'existe pas, et celui qui porte `false` sera retrouvé par le balayage tant qu'il n'est pas notifié.
          raw: { source: 'releve_serveur', notifiee: false },
        });
        if (!enregistre.isNew) {
          // Le corps est arrivé après coup et change la lecture (réponse humaine, départ) : l'opérateur
          // avait été prévenu d'une simple absence, il doit apprendre la vraie nature du message. Le reclassement
          // a REMIS la marque `notifiee: false` dans sa transaction (l'appelant l'a demandée par `raw`) : un échec
          // de notification n'est donc pas un échec du message, le balayage la reprend, comme pour un message neuf.
          if (enregistre.reclasse) {
            await notifierReponseEntrante(pool, org, m.messageUrn, extrait(m.texte) || CORPS_REPONSE_SANS_TEXTE).catch((err: unknown) => {
              c.notificationsEnAttente += 1;
              console.error(`[releve-linkedin] notification de reclassement différée au balayage (${nomDe(err)})`);
            });
          }
          c.dejaEnregistres += 1;
          continue;
        }
        c.nouveaux += 1;
        // Un échec de notification n'est PAS un échec du message : il est en base, marqué non notifié, et le
        // balayage (fin de ce passage, puis chaque passage) le reprend. Figer le curseur n'y changerait rien.
        await notifierReponseEntrante(pool, org, m.messageUrn, extrait(m.texte) || CORPS_REPONSE_SANS_TEXTE).catch((err: unknown) => {
          c.notificationsEnAttente += 1;
          console.error(`[releve-linkedin] notification différée au balayage (${nomDe(err)})`);
        });
      } catch (err) {
        // Un cas qui échoue n'éteint pas les autres : seul le type sort (le message d'une erreur de base
        // peut porter une chaîne de connexion, et jamais un contenu de message).
        c.echecs += 1;
        console.error(`[releve-linkedin] un message n’a pas pu être traité (${nomDe(err)})`);
      }
    }

    // Seconde chance IMMÉDIATE pour les notifications qui viennent d'échouer, avant l'écriture du curseur.
    if (c.notificationsEnAttente > 0) await balayerReponsesNonNotifiees(pool, org);

    // Le journal du passage : tous les compteurs, aucun contenu.
    console.log(`[releve-linkedin] passage ${JSON.stringify({ ...c, ...compteursDuReleve(releve) })}`);

    if (c.echecs === 0) {
      const suivant = etat.curseur === null ? maintenant : new Date(Math.max(etat.curseur.getTime(), maintenant.getTime() - MARGE_CURSEUR_MS));
      await ecrireEtat(pool, org, identite.urn, suivant);
    }

    // APRÈS la relève et l'écriture du curseur : rien de ce qui suit ne peut plus les compromettre.
    const resolution = await resoudreUrnManquants(pool, ctx, pilote, plafondHoraire - deLHeure - REQUETES_PAR_RELEVE);
    console.log(`[releve-linkedin] resolution ${JSON.stringify(resolution)}`);

    if (c.echecs > 0) {
      throw erreurNommee(
        'ReleveIncomplete',
        `${c.echecs} réponse(s) LinkedIn n’ont pas pu être traitées : le curseur reste en place.`,
      );
    }
  } finally {
    // Durée nulle, même propriétaire : le verrou tombe tout de suite.
    if (verrouPris) await prendreVerrouLinkedIn(ctx, proprietaire, 0).catch(() => false);
    if (pilote) await pilote.fermer().catch(() => undefined);
  }
}

/**
 * Notifie UNE réponse entrante et la marque notifiée, dans UNE transaction. La marque est prise d'abord
 * (`update ... where raw ->> 'notifiee' = 'false'`, qui verrouille la ligne), puis la notification part :
 * si l'une des deux échoue, les deux sont défaites et le message reste à notifier, si les deux passent il
 * ne l'est plus. Ni doublon (deux balayages concurrents : le second attend le verrou puis ne trouve plus
 * la marque), ni perte. Rend `false` quand il n'y avait rien à notifier (marque absente ou déjà levée).
 */
export async function notifierReponseEntrante(pool: Pool, org: string, providerMessageId: string, corps: string): Promise<boolean> {
  return dansUneTransaction(pool, async (tx) => {
    const res = await tx.query(
      `update thread_messages m /* jr:releve_reponse_notifiee */
          set raw = coalesce(m.raw, '{}'::jsonb) || '{"notifiee": true}'::jsonb
         from threads t
        where t.id = m.thread_id and t.organization_id = $1
          and m.direction = 'in' and m.provider_message_id = $2 and m.raw ->> 'notifiee' = 'false'`,
      [org, providerMessageId],
    );
    if ((res.rowCount ?? 0) === 0) return false;
    await notifyReply(tx, org, TITRE_NOTIFICATION, corps);
    return true;
  });
}

/** Réponses notifiées par balayage, au plus, à chaque passage : un arriéré se résorbe sur plusieurs passages. */
const NOTIFICATIONS_PAR_BALAYAGE = 50;

/**
 * Le filet des entrants, symétrique de `balayerReponsesSansSort` pour les sortants : toute réponse relevée
 * dont la notification n'est pas partie (marque `notifiee: false`) est notifiée ici. Sans lui, un échec de
 * notification après l'enregistrement était définitif : au passage suivant le message est connu (`isNew:
 * false`), rien ne notifie, le curseur avance. Ne lève JAMAIS (un balayage qui échoue ne doit emporter ni la
 * relève ni le curseur) ; rend le nombre de réponses notifiées. Borné à l'organisation, idempotent.
 */
export async function balayerReponsesNonNotifiees(pool: Pool, org: string): Promise<number> {
  let faites = 0;
  try {
    const res = await pool.query<{ provider_message_id: string; body: string | null }>(
      `select m.provider_message_id, m.body /* jr:releve_reponses_non_notifiees */
         from thread_messages m join threads t on t.id = m.thread_id
        where t.organization_id = $1 and m.direction = 'in' and m.raw ->> 'notifiee' = 'false'
          and m.provider_message_id is not null
        order by m.sent_at nulls last, m.id
        limit $2`,
      [org, NOTIFICATIONS_PAR_BALAYAGE],
    );
    for (const l of res.rows) {
      try {
        if (await notifierReponseEntrante(pool, org, l.provider_message_id, extrait(l.body ?? '') || CORPS_REPONSE_SANS_TEXTE)) faites += 1;
      } catch (err) {
        console.error(`[releve-linkedin] notification toujours impossible (${nomDe(err)})`);
      }
    }
  } catch (err) {
    console.error(`[releve-linkedin] balayage des notifications impossible (${nomDe(err)})`);
  }
  if (faites > 0) console.log(`[releve-linkedin] ${faites} notification(s) reprise(s) par le balayage`);
  return faites;
}

/** Les dépendances réelles. L'import du navigateur est dynamique : `puppeteer-core` n'est chargé que si une relève part. */
export function dependancesReleveReelles(pool: Pool): DependancesReleve {
  return {
    pool,
    env: process.env,
    ouvrirNavigateur: async () => (await import('../linkedin/navigateur.js')).ouvrirNavigateur(),
    releverSortie: async (p) => (await import('../linkedin/navigateur.js')).releverSortie(p),
  };
}

/**
 * Le producteur : un job par organisation à session active, au plus un par intervalle réglable
 * (`linkedin_releve_intervalle_min`, 30 par défaut). La file est `stately` et la clé de singleton
 * l'organisation, `singletonSeconds` cadence : le minuteur peut passer chaque minute sans créer de
 * doublon ni de trafic. Une organisation qui échoue n'emporte pas les autres.
 */
export async function enqueueReleveLinkedIn(
  boss: { send(file: string, donnees: ReleveLinkedInJob, options: { singletonKey: string; singletonSeconds: number }): Promise<string | null> },
  pool: Pool,
): Promise<number> {
  const res = await pool.query<{ organization_id: string }>(
    `select organization_id from linkedin_server_sessions /* jr:linkedin_releve_organisations */
      where status = 'active'`,
  );
  let deposes = 0;
  for (const { organization_id: org } of res.rows) {
    try {
      const ctx: Contexte = { ex: pool, organisationId: org, utilisateurId: null, role: null };
      const minutes = await lirePlafondLinkedIn(ctx, 'linkedin_releve_intervalle_min');
      const id = await boss.send('linkedin.releve', { organizationId: org }, { singletonKey: org, singletonSeconds: minutes * 60 });
      if (id !== null) deposes += 1;
    } catch (err) {
      console.error(`[releve-linkedin] enfilage impossible pour une organisation (${nomDe(err)})`);
    }
  }
  return deposes;
}
