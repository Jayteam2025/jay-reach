/**
 * Ajout manuel de leads : le passage du worker (file `linkedin.ajout-manuel`).
 *
 * Une demande `en_attente` (`ajouts_manuels`) attend de LinkedIn soit la lecture d'un profil (prénom, nom,
 * intitulé, employeur), soit un post (fiche vide, signal d'engagement), soit les deux. Ce passage lit, complète
 * le contact SANS écraser un champ rempli, rattache le compte de l'employeur par la règle de la mesure de
 * taille, puis inscrit par l'INSERT gardé partagé (`inscrireAvecGarde`) : jamais un second INSERT d'inscription.
 *
 * Ce que le passage ne fait JAMAIS :
 *  - lire un profil quand `visites + 2 > plafond - RESERVE_VISITES_AJOUT_MANUEL` : la réserve est laissée à la
 *    collecte et à l'envoi, la demande n'est pas touchée et repart au passage suivant ;
 *  - toucher une demande quand LinkedIn ou l'infrastructure se met en travers (friction, plafond de l'heure,
 *    verrou pris, navigateur absent) : elle reste `en_attente` ;
 *  - laisser une personne à moitié inscrite : contact, compte, fiche, signal, inscription et statut de la
 *    demande s'écrivent dans UNE transaction.
 * Une session absente laisse la demande `en_attente` avec le motif `session_absente`, que l'écran affiche.
 *
 * Une demande qui ne demande aucune lecture (un post seul) n'ouvre jamais le navigateur. Quand la lecture est suspendue
 * (budget, session), la sélection ne prend plus QUE les demandes sans lecture : des lectures bloquées en tête de file
 * n'en retiennent aucune. Le plafond `DEMANDES_PAR_PASSAGE` compte les demandes TRAITÉES, pas les lues.
 * Une panne imprévue sur une demande compte une tentative (`tentatives`) ; à `TENTATIVES_MAX_AJOUT_MANUEL` elle passe `echec`. Toutes les requêtes SQL filtrent `organization_id` (clé de service, sans RLS).
 */
import type { Pool } from 'pg';
import {
  bloquerSessionLinkedIn,
  compterRequetesLinkedIn,
  compterVisitesProfilLinkedIn,
  contactDuLead,
  dansUneTransaction,
  ErreurIntrouvable,
  heureLocale,
  inscrireAvecGarde,
  isWithinWindow,
  lireHeuresEnvoiLinkedIn,
  lirePlafondLinkedIn,
  lireSessionLinkedIn,
  prendreVerrouLinkedIn,
  RESERVE_VISITES_AJOUT_MANUEL,
  VISITES_PAR_PERSONNE,
  sourceManuelleDeCampagne,
  sqlPredicatUniciteDePersonne,
  tracerResolutionProfil,
  tracerTailleManuelle,
  urlDePostLinkedin,
  type Contexte,
  type Executeur,
  type Sortie,
} from '@jay-reach/core';
import { controlerSortie } from '../linkedin/controle-sortie.js';
import { delaiAleatoire, ErreurCollecte } from '../linkedin/engageurs.js';
import { frictionBloqueLaSession } from '../linkedin/envoi.js';
import type { Pilote } from '../linkedin/navigateur.js';
import { clePost, enregistrerFichePost, fenetreValidationPost, rattacherSignalAuPost } from '../linkedin/posts-fiches.js';
import { identifiantDeProfil, lireProfil, resoudreNomPublic } from '../linkedin/profils.js';
import { ErreurTaille, releverEmployeur, type Employeur } from '../linkedin/taille-entreprise.js';
import { erreurPropreAUnePersonne, rattacherAuCompteDeLEmployeur } from './taille-linkedin.js';

export type AjoutManuelJob = { organizationId: string };

/** Tout ce que le handler touche hors base, injecté pour que le harnais Postgres le joue sans LinkedIn. */
export type DependancesAjoutManuel = {
  pool: Pool;
  env: Record<string, string | undefined>;
  ouvrirNavigateur(): Promise<Pilote>;
  releverSortie(pilote: Pilote): Promise<Sortie>;
  pause(ms: number): Promise<void>;
  maintenant(): Date;
};

export type BilanAjoutManuel = {
  inscrits: number;
  refuses: number;
  echecs: number;
  /** Demandes laissées en attente : lecture suspendue (budget, session, LinkedIn) ou panne. Rien n'est consommé. */
  reportees: number;
};

/** Source unique dans le cœur (la lecture du budget côté web la partage) ; réexportée pour les appelants du worker. */
export { RESERVE_VISITES_AJOUT_MANUEL, VISITES_PAR_PERSONNE };
/** Demandes traitées au plus par passage : le reste attend le passage suivant. */
export const DEMANDES_PAR_PASSAGE = 10;
/** Pannes imprévues tolérées sur UNE demande avant de la déclarer en échec : une panne persistante ne bloque pas la file. */
export const TENTATIVES_MAX_AJOUT_MANUEL = 3;
export const DUREE_VERROU_AJOUT_MANUEL_MS = 5 * 60_000;
/** Cadence de l'enfilage (singleton par organisation) : un ajout fait à l'écran est repris en une minute. */
export const INTERVALLE_ENFILAGE_AJOUT_MANUEL_S = 60;
const UNE_HEURE_MS = 3_600_000;
const JOUR_MS = 24 * UNE_HEURE_MS;

const nomDe = (err: unknown): string => (err instanceof Error ? err.name : 'Erreur');
const codePg = (err: unknown): string | undefined => {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : undefined;
};

/** Le passage s'arrête : verdict de LinkedIn sur le compte, plafond de l'heure, verrou perdu. Aucune demande touchée. */
class PassageArrete extends Error {}

type Demande = {
  id: string;
  campaign_id: string;
  contact_id: string | null;
  list_id: string | null;
  linkedin_url: string | null;
  post_url: string | null;
  lire_profil: boolean;
};

type Issue =
  | { statut: 'inscrit' }
  | { statut: 'refuse'; motif: string }
  | { statut: 'echec'; motif: string };

type Lecture = {
  prenom: string | null;
  nom: string | null;
  titre: string | null;
  employeur: Employeur | null;
};

/** « Jean Test Exemple » : le prénom est le premier mot, le nom le reste. */
export function separerNom(complet: string): { prenom: string | null; nom: string | null } {
  const mots = complet.trim().split(/\s+/).filter((m) => m !== '');
  if (mots.length === 0) return { prenom: null, nom: null };
  return { prenom: mots[0] ?? null, nom: mots.length > 1 ? mots.slice(1).join(' ') : null };
}

/** `$3` : la lecture est suspendue, ne rendre que les demandes sans lecture ; `$4` : demandes déjà vues dans ce passage. */
const SQL_DEMANDES = `
  select id, campaign_id, contact_id, list_id, linkedin_url, post_url, lire_profil /* jr:ajout_manuel_demandes */
    from ajouts_manuels
   where organization_id = $1 and status = 'en_attente'
     and ($3::boolean = false or lire_profil = false)
     and id <> all($4::uuid[])
   order by created_at, id
   limit $2`;

/** Ferme la demande. Gardé sur `en_attente` : une demande déjà réglée ne se réécrit pas. */
async function fermer(ex: Executeur, org: string, id: string, statut: 'inscrit' | 'refuse' | 'echec', motif: string | null): Promise<void> {
  await ex.query(
    `update ajouts_manuels set status = $3, motif = $4, updated_at = now() /* jr:ajout_manuel_fermer */
      where id = $2 and organization_id = $1 and status = 'en_attente'`,
    [org, id, statut, motif],
  );
}

export async function traiterAjoutManuelLinkedIn(d: DependancesAjoutManuel, job: AjoutManuelJob): Promise<BilanAjoutManuel> {
  const { pool } = d;
  const org = job.organizationId;
  const ctx: Contexte = { ex: pool, organisationId: org, utilisateurId: null, role: 'operator' };
  const bilan: BilanAjoutManuel = { inscrits: 0, refuses: 0, echecs: 0, reportees: 0 };
  const rendre = (): BilanAjoutManuel => {
    console.log(`[ajout-manuel] passage ${JSON.stringify(bilan)}`);
    return bilan;
  };

  const premier = (await pool.query<Demande>(SQL_DEMANDES, [org, DEMANDES_PAR_PASSAGE, false, []])).rows;
  if (premier.length === 0) return rendre();

  const proprietaire = `ajout-manuel-${org}`;
  let verrouPris = false;
  let pilote: Pilote | null = null;
  /** Pourquoi la lecture est suspendue pour le reste du passage (null = possible). Les demandes sans lecture passent quand même. */
  let lectureSuspendue: 'budget' | 'session' | 'arret' | null = null;
  /** Lue par une fonction : les affectations faites dans les fermetures ne se voient pas du flux de contrôle. */
  const suspension = (): typeof lectureSuspendue => lectureSuspendue;
  let premiere = true;
  let surLinkedIn = false;
  const maintenant = d.maintenant();

  const budgetHoraire = async (): Promise<number> => {
    const [plafond, faites] = await Promise.all([
      lirePlafondLinkedIn(ctx, 'linkedin_requetes_par_heure'),
      compterRequetesLinkedIn(ctx, new Date(Date.now() - UNE_HEURE_MS)),
    ]);
    return plafond - faites;
  };

  /** Le navigateur, ouvert à la première lecture seulement. null = impossible pour ce passage (motif posé dans `lectureSuspendue`). */
  const ouvrir = async (): Promise<Pilote | null> => {
    if (pilote) return pilote;
    if (d.env.JAY_REACH_LINKEDIN !== '1') {
      console.warn('[ajout-manuel] canal LinkedIn non autorisé sur cette instance');
      lectureSuspendue = 'arret';
      return null;
    }
    const session = await lireSessionLinkedIn(ctx);
    if (!session || session.etat !== 'active') {
      console.warn('[ajout-manuel] session LinkedIn absente ou bloquée');
      lectureSuspendue = 'session';
      return null;
    }
    const heures = await lireHeuresEnvoiLinkedIn({ ...ctx, role: 'viewer' });
    const { hour } = heureLocale(maintenant, heures.fuseau);
    if (!isWithinWindow(hour, heures.debutHeure, heures.finHeure)) {
      console.log('[ajout-manuel] hors de la plage horaire, passage suivant');
      lectureSuspendue = 'arret';
      return null;
    }
    if ((await budgetHoraire()) <= 0) {
      console.log('[ajout-manuel] plafond de requêtes de l’heure atteint, passage suivant');
      lectureSuspendue = 'arret';
      return null;
    }
    verrouPris = await prendreVerrouLinkedIn(ctx, proprietaire, DUREE_VERROU_AJOUT_MANUEL_MS);
    if (!verrouPris) {
      console.warn('[ajout-manuel] renoncement : verrou LinkedIn déjà pris');
      lectureSuspendue = 'arret';
      return null;
    }
    try {
      pilote = await d.ouvrirNavigateur();
      const brute = await d.releverSortie(pilote);
      const controle = await controlerSortie(ctx, session.ipAttendue, async () => brute);
      if (!controle.ok) {
        console.warn('[ajout-manuel] sortie non conforme, passage abandonné');
        await pilote.fermer().catch(() => undefined);
        pilote = null;
        lectureSuspendue = 'arret';
        return null;
      }
    } catch (err) {
      console.error(`[ajout-manuel] navigateur indisponible (${nomDe(err)})`);
      if (pilote) await (pilote as Pilote).fermer().catch(() => undefined);
      pilote = null;
      lectureSuspendue = 'arret';
      return null;
    }
    return pilote;
  };

  /**
   * Toute panne d'ouverture (session, plafond, verrou, navigateur, proxy) arrête la lecture pour ce passage SANS
   * compter d'essai : elle ne tient à aucune personne. Un navigateur pas prêt après un redéploiement ne doit jamais
   * user les essais de la demande en tête de file.
   */
  const obtenirPilote = async (): Promise<Pilote | null> => {
    try {
      return await ouvrir();
    } catch (err) {
      console.error(`[ajout-manuel] ouverture du canal LinkedIn impossible (${nomDe(err)}), passage suivant`);
      lectureSuspendue = 'arret';
      return null;
    }
  };

  /** Tout ce qui précède une requête LinkedIn : plafond de l'heure, pause, verrou renouvelé, page LinkedIn, trace. */
  const avantRequete = async (p: Pilote, trace: () => Promise<void>): Promise<void> => {
    if ((await budgetHoraire()) <= 0) throw new PassageArrete();
    if (!premiere) await d.pause(delaiAleatoire());
    premiere = false;
    if (!(await prendreVerrouLinkedIn(ctx, proprietaire, DUREE_VERROU_AJOUT_MANUEL_MS))) throw new PassageArrete();
    if (!surLinkedIn) {
      if (!/^https:\/\/www\.linkedin\.com\//.test(await p.url())) await p.aller('https://www.linkedin.com/feed/');
      surLinkedIn = true;
    }
    await trace();
  };

  const arreterSiVerdict = async (err: ErreurCollecte): Promise<void> => {
    const f = err.friction;
    if (f !== undefined && f.type !== 'post_introuvable') {
      if (f.type === 'defi' || f.type === 'cookie_refuse') {
        // Un 403 avec session saine est le refus de CE profil : il échoue seul, le passage continue.
        if (!(await frictionBloqueLaSession(pilote, f))) return;
        await bloquerSessionLinkedIn(ctx, f.type).catch(() => undefined);
      }
      console.warn(`[ajout-manuel] friction LinkedIn (${f.type}), passage arrêté`);
      throw new PassageArrete();
    }
    if (err.name === 'TailleLimitee') {
      console.warn('[ajout-manuel] LinkedIn demande de ralentir (429), passage arrêté');
      throw new PassageArrete();
    }
  };

  /** Lit le profil (et l'employeur). `null` = profil introuvable. Lève `PassageArrete` si le passage doit s'arrêter. */
  const lire = async (p: Pilote, url: string): Promise<Lecture | null> => {
    const id = identifiantDeProfil(url);
    if (id === null) throw new ErreurCollecte('Adresse de profil LinkedIn illisible.', 'ProfilIllisible', false);
    let nomPublic = id;
    try {
      if (/^ACoA/i.test(id)) {
        await avantRequete(p, () => tracerResolutionProfil(ctx));
        // La trace est déjà faite par `avantRequete` : une seule requête de navigation.
        nomPublic = await resoudreNomPublic(p, url);
      }
      await avantRequete(p, () => tracerResolutionProfil(ctx));
      const lu = await lireProfil(p, nomPublic);
      if (lu === null) return null;
      const { prenom, nom } = separerNom(lu.nom);
      const titre = lu.intitule.trim() === '' ? null : lu.intitule.trim();
      let employeur: Employeur | null = null;
      try {
        await avantRequete(p, () => tracerTailleManuelle(ctx));
        const e = await releverEmployeur(p, nomPublic);
        if (!('inconnue' in e)) employeur = e;
      } catch (err) {
        // L'employeur est un plus : une réponse qu'on ne comprend pas ne fait pas échouer la personne.
        if (!(err instanceof ErreurTaille)) throw err;
      }
      return { prenom, nom, titre, employeur };
    } catch (err) {
      if (err instanceof ErreurCollecte) {
        await arreterSiVerdict(err);
        if (err.name === 'ProfilIntrouvable') return null;
      }
      throw err;
    }
  };

  /** Une panne imprévue de plus sur cette demande (hors de la transaction annulée) ; à la limite, `echec`. */
  const compterTentative = async (id: string): Promise<void> => {
    try {
      const r = await pool.query<{ tentatives: number }>(
        `update ajouts_manuels set tentatives = tentatives + 1, updated_at = now() /* jr:ajout_manuel_tentative */
          where id = $2 and organization_id = $1 and status = 'en_attente' returning tentatives`,
        [org, id],
      );
      if ((r.rows[0]?.tentatives ?? 0) >= TENTATIVES_MAX_AJOUT_MANUEL) {
        await fermer(pool, org, id, 'echec', 'essais_epuises');
      }
    } catch (err) {
      console.error(`[ajout-manuel] tentative non enregistrée (${nomDe(err)})`);
    }
  };

  /** Le motif `session_absente` n'est posé que tant que la session est la cause ; toute autre suspension l'efface. */
  const noterSession = async (id: string, absente: boolean): Promise<void> => {
    if (absente) {
      await pool.query(
        `update ajouts_manuels set motif = 'session_absente', updated_at = now() /* jr:ajout_manuel_session_absente */
          where id = $2 and organization_id = $1 and status = 'en_attente'`,
        [org, id],
      );
    } else {
      await pool.query(
        `update ajouts_manuels set motif = null, updated_at = now() /* jr:ajout_manuel_session_effacer */
          where id = $2 and organization_id = $1 and status = 'en_attente' and motif = 'session_absente'`,
        [org, id],
      );
    }
  };

  const traiterUne = async (dem: Demande): Promise<Issue | 'reportee'> => {
    // Contact et liste : lus AVEC l'organisation de la demande, jamais sur le seul identifiant.
    type LigneContact = { id: string; linkedin_url: string | null; first_name: string | null };
    let contact: LigneContact | null = null;
    if (dem.contact_id !== null) {
      const r = await pool.query<LigneContact>(
        `select id, linkedin_url, first_name from contacts /* jr:ajout_manuel_contact */ where id = $1 and organization_id = $2`,
        [dem.contact_id, org],
      );
      contact = r.rows[0] ?? null;
      if (contact === null) return { statut: 'echec', motif: 'contact_introuvable' };
    }
    // Les lignes deja en base n'ont pas toutes ete filtrees a l'ecriture : le navigateur qui porte la session LinkedIn
    // ne va jamais ailleurs que sur un post LinkedIn.
    const postUrl = dem.post_url === null ? null : urlDePostLinkedin(dem.post_url);
    if (dem.post_url !== null && postUrl === null) return { statut: 'echec', motif: 'post_invalide' };
    const url = dem.linkedin_url ?? contact?.linkedin_url ?? null;
    if (contact === null && url === null) return { statut: 'echec', motif: 'adresse_de_profil_absente' };
    if (dem.list_id !== null) {
      const l = await pool.query(`select 1 from lists /* jr:ajout_manuel_liste */ where id = $1 and organization_id = $2`, [dem.list_id, org]);
      if (l.rows.length === 0) return { statut: 'echec', motif: 'liste_introuvable' };
    }
    let manuelle: { sourceId: string; listId: string };
    try {
      manuelle = await sourceManuelleDeCampagne(ctx, dem.campaign_id);
    } catch (err) {
      if (err instanceof ErreurIntrouvable) return { statut: 'echec', motif: 'campagne_introuvable' };
      throw err;
    }
    const listId = dem.list_id ?? manuelle.listId;

    let lecture: Lecture | null = null;
    if (dem.lire_profil) {
      if (url === null) return { statut: 'echec', motif: 'adresse_de_profil_absente' };
      if (lectureSuspendue !== null) return 'reportee';
      const [plafond, visites] = await Promise.all([
        lirePlafondLinkedIn(ctx, 'linkedin_visites_profil_par_semaine'),
        compterVisitesProfilLinkedIn(ctx, new Date(maintenant.getTime() - 7 * JOUR_MS)),
      ]);
      if (visites + VISITES_PAR_PERSONNE > plafond - RESERVE_VISITES_AJOUT_MANUEL) {
        console.log('[ajout-manuel] réserve de visites de profil atteinte : lectures reportées');
        lectureSuspendue = 'budget';
        return 'reportee';
      }
      const p = await obtenirPilote();
      if (p === null) return 'reportee';
      lecture = await lire(p, url);
      if (lecture === null) return { statut: 'echec', motif: 'profil_introuvable' };
      // Sans prénom, la première étape buterait sur `missing_variable` : la personne n'est pas inscrite.
      if (lecture.prenom === null && (contact?.first_name ?? '').trim() === '') return { statut: 'echec', motif: 'prenom_manquant' };
    }

    const enregistrer = (): Promise<Issue> => dansUneTransaction(pool, async (tx) => {
      // 1. Contact : complété sans jamais écraser un champ rempli, ou créé / retrouvé par son adresse.
      let contactId: string;
      if (contact !== null) {
        contactId = contact.id;
        if (lecture !== null) {
          await tx.query(
            `update contacts set /* jr:ajout_manuel_completer */
               first_name = case when btrim(coalesce(first_name, '')) = '' then $3::text else first_name end,
               last_name  = case when btrim(coalesce(last_name, '')) = '' then $4::text else last_name end,
               job_title  = case when btrim(coalesce(job_title, '')) = '' then $5::text else job_title end
             where id = $2 and organization_id = $1`,
            [org, contactId, lecture.prenom, lecture.nom, lecture.titre],
          );
        }
      } else {
        contactId = await contactDuLead(
          tx,
          ctx,
          { linkedinUrl: url ?? undefined, prenom: lecture?.prenom ?? undefined, nom: lecture?.nom ?? undefined, titre: lecture?.titre ?? undefined },
          url,
          listId,
        );
        await tx.query(
          `insert into list_members (list_id, contact_id, raw_row) /* jr:ajout_manuel_membre */
           select $2, $3, '{}'::jsonb where exists (select 1 from lists where id = $2 and organization_id = $1)
           on conflict (list_id, contact_id) do nothing`,
          [org, listId, contactId],
        );
      }

      // 2. Compte de l'employeur : la règle de rattachement de la mesure de taille (page entreprise, jamais le nom seul), sans mesure.
      if (lecture?.employeur) {
        const lu = await tx.query<{ account_id: string | null; account_url: string | null }>(
          `select ct.account_id, a.linkedin_url as account_url from contacts ct /* jr:ajout_manuel_compte_actuel */
             left join accounts a on a.id = ct.account_id and a.organization_id = ct.organization_id
            where ct.id = $2 and ct.organization_id = $1`,
          [org, contactId],
        );
        const cible = { contactId, accountId: lu.rows[0]?.account_id ?? null, accountUrl: lu.rows[0]?.account_url ?? null };
        // Aucune mesure de taille n'est écrite ici : un compte existant ne reçoit que ce qui lui manque.
        await rattacherAuCompteDeLEmployeur(tx, org, cible, lecture.employeur);
      }

      // 3. Le post : fiche vide, signal, rattachement. Dans un point de reprise : une garde qui refuse défait le tout.
      let signalId: string | null = null;
      if (postUrl !== null) {
        await tx.query('savepoint ajout_manuel_post');
        const cle = clePost(postUrl);
        const connue = await tx.query<{ id: string }>(
          `select id from linkedin_posts /* jr:ajout_manuel_fiche_lire */ where organization_id = $1 and post_key = $2`,
          [org, cle],
        );
        let postId = connue.rows[0]?.id;
        if (postId === undefined) {
          const fiche = await enregistrerFichePost(
            tx,
            org,
            { urn: null, url: postUrl, auteur: null, texte: null, date: null },
            { fenetreJours: await fenetreValidationPost(tx, org) },
          );
          postId = fiche.id;
          // Une fiche vide posée ici n'est pas une capture tentée : `linkedin.fiche-post` garde ses trois essais.
          await tx.query(
            `update linkedin_posts set capture_attempts = 0 /* jr:ajout_manuel_fiche_essais */ where id = $2 and organization_id = $1`,
            [org, postId],
          );
        }
        const externalId = `manual:${dem.id}`;
        const cree = await tx.query<{ id: string }>(
          `insert into signals /* jr:ajout_manuel_signal */
             (organization_id, source_id, provider_id, external_id, kind, occurred_at, title, url, status)
           values ($1, $2, 'linkedin', $3, 'post_engagement', now(), $4, $5, 'enrolled')
           on conflict (organization_id, external_id) where ${sqlPredicatUniciteDePersonne()} do nothing
           returning id`,
          [org, manuelle.sourceId, externalId, lecture?.titre ?? null, url],
        );
        signalId = cree.rows[0]?.id ?? null;
        if (signalId === null) {
          const relu = await tx.query<{ id: string }>(
            `select id from signals /* jr:ajout_manuel_signal_relire */
              where organization_id = $1 and external_id = $2 and ${sqlPredicatUniciteDePersonne()}`,
            [org, externalId],
          );
          signalId = relu.rows[0]?.id ?? null;
        }
        if (signalId === null) throw new Error('signal manuel introuvable après insertion');
        await rattacherSignalAuPost(tx, org, signalId, postId);
        await tx.query(
          `update contacts set source_signal_id = coalesce(source_signal_id, $3) /* jr:ajout_manuel_origine */
            where id = $2 and organization_id = $1`,
          [org, contactId, signalId],
        );
      }

      // 4. L'inscription : l'INSERT gardé partagé, jamais un second.
      const r = await inscrireAvecGarde(tx, { organisationId: org, campagneId: dem.campaign_id, contactId, listId, signalId });
      if (!r.inscrit) {
        if (postUrl !== null) await tx.query('rollback to savepoint ajout_manuel_post');
        await fermer(tx, org, dem.id, 'refuse', r.motif);
        return { statut: 'refuse', motif: r.motif } as const;
      }
      await fermer(tx, org, dem.id, 'inscrit', null);
      return { statut: 'inscrit' } as const;
    });
    // Une course (un autre appel a créé la fiche ou le contact entre la lecture et l'écriture) : la transaction défaite
    // est rejouée UNE fois, sans relire le profil. Si la violation persiste, elle compte une tentative.
    try {
      return await enregistrer();
    } catch (err) {
      if (codePg(err) !== '23505') throw err;
      return enregistrer();
    }
  };

  try {
    const vues: string[] = [];
    let traitees = 0;
    let arret = false;
    let lot = premier;
    while (!arret && lot.length > 0 && traitees < DEMANDES_PAR_PASSAGE) {
      for (const dem of lot) {
        if (traitees >= DEMANDES_PAR_PASSAGE) break;
        vues.push(dem.id);
        let issue: Issue | 'reportee';
        try {
          issue = await traiterUne(dem);
        } catch (err) {
          if (err instanceof PassageArrete) {
            lectureSuspendue = 'arret';
            bilan.reportees += 1;
            await noterSession(dem.id, false);
            arret = true;
            break;
          }
          if (err instanceof ErreurCollecte) {
            // Une lecture qu'on ne comprend pas, propre à cette personne : un échec lisible, le passage continue.
            // Le message reste dans le journal : la base ne porte qu'un code, traduit par l'écran.
            console.error(`[ajout-manuel] lecture illisible pour une personne (${nomDe(err)}) : ${err.message}`);
            issue = { statut: 'echec', motif: 'collecte_illisible' };
          } else if (erreurPropreAUnePersonne(err) && codePg(err) !== '23505') {
            // Un 23505 qui persiste après le rejeu est une course, pas une donnée invalide : il compte une tentative.
            console.error(`[ajout-manuel] enregistrement refusé pour une personne (${nomDe(err)}) : ${err instanceof Error ? err.message : String(err)}`);
            issue = { statut: 'echec', motif: 'enregistrement_refuse' };
          } else {
            // Panne imprévue (navigateur, base) : une tentative de plus. À la dernière, la demande est en échec,
            // sans quoi elle resterait en tête de file à consommer des visites à chaque minute. Le passage s'arrête.
            console.error(`[ajout-manuel] passage interrompu (${nomDe(err)})`);
            await compterTentative(dem.id);
            bilan.reportees += 1;
            arret = true;
            break;
          }
        }
        if (issue === 'reportee') {
          bilan.reportees += 1;
          await noterSession(dem.id, suspension() === 'session');
          continue;
        }
        traitees += 1;
        if (issue.statut === 'inscrit') bilan.inscrits += 1;
        else {
          if (issue.statut === 'refuse') bilan.refuses += 1;
          else bilan.echecs += 1;
          // Hors transaction pour l'échec : rien n'a été écrit, ou tout a été défait.
          if (issue.statut === 'echec') await fermer(pool, org, dem.id, 'echec', issue.motif);
        }
      }
      if (arret || traitees >= DEMANDES_PAR_PASSAGE) break;
      // Lecture suspendue en cours de passage : la suite ne prend que les demandes sans lecture, jamais les déjà vues.
      lot = (await pool.query<Demande>(SQL_DEMANDES, [org, DEMANDES_PAR_PASSAGE, suspension() !== null, vues])).rows.filter((x) => !vues.includes(x.id));
    }
    return rendre();
  } finally {
    if (verrouPris) await prendreVerrouLinkedIn(ctx, proprietaire, 0).catch(() => false);
    if (pilote) await (pilote as Pilote).fermer().catch(() => undefined);
  }
}

/** Les ressources réelles. L'import du navigateur est dynamique : `puppeteer-core` n'est chargé que si une lecture part. */
export function dependancesAjoutManuelReelles(pool: Pool): DependancesAjoutManuel {
  return {
    pool,
    env: process.env,
    ouvrirNavigateur: async () => (await import('../linkedin/navigateur.js')).ouvrirNavigateur(),
    releverSortie: async (p) => (await import('../linkedin/navigateur.js')).releverSortie(p),
    pause: (ms) => new Promise((r) => setTimeout(r, ms)),
    maintenant: () => new Date(),
  };
}

/**
 * Le producteur : un job par organisation qui a une demande en attente, au plus un par
 * `INTERVALLE_ENFILAGE_AJOUT_MANUEL_S` (file `stately`, clé de singleton = organisation). Le handler règle lui-même
 * la session, la plage, le plafond et la réserve : un job inutile coûte une lecture, jamais une requête LinkedIn.
 */
export async function enqueueAjoutManuelLinkedIn(
  boss: { send(file: string, donnees: AjoutManuelJob, options: { singletonKey: string; singletonSeconds: number }): Promise<string | null> },
  pool: Pool,
): Promise<number> {
  const res = await pool.query<{ organization_id: string }>(
    `select distinct organization_id /* jr:ajout_manuel_organisations */ from ajouts_manuels where status = 'en_attente'`,
  );
  let deposes = 0;
  for (const { organization_id: org } of res.rows) {
    try {
      const id = await boss.send(
        'linkedin.ajout-manuel',
        { organizationId: org },
        { singletonKey: org, singletonSeconds: INTERVALLE_ENFILAGE_AJOUT_MANUEL_S },
      );
      if (id !== null) deposes += 1;
    } catch (err) {
      console.error(`[ajout-manuel] enfilage impossible pour une organisation (${nomDe(err)})`);
    }
  }
  return deposes;
}
