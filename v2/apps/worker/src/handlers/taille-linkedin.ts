/**
 * Mesure de la taille d'entreprise des engageurs LinkedIn qualifiés (lot « taille d'entreprise »).
 *
 * Collecte → notation → TAILLE → inscription. Une personne qualifiée dont la source porte un réglage de
 * taille est mesurée ici : employeur actuel et tranche (une requête par personne), nombre de commerciaux
 * (une requête par entreprise, mesure gardée 90 jours). Hors cible, la personne est écartée
 * (`ecarterSignalDePersonne`, mémoire d'écart comprise) ; sinon `taille_resolue_le` est posé et la garde
 * d'inscription la laisse passer. Une mesure qui échoue ne bloque JAMAIS : trois tentatives, ou cinq jours
 * après la notation, et la taille est déclarée inconnue (« mesure impossible ») : la personne est gardée.
 *
 * La décision (écarter ou garder) se prend par signal, avec le réglage de SA source, jamais figée sur
 * l'entreprise. Toutes les requêtes SQL filtrent `organization_id`.
 */
import type { Pool } from 'pg';
import {
  bloquerSessionLinkedIn,
  compterRequetesLinkedIn,
  dansUneTransaction,
  deciderTaille,
  DELAI_MAX_TAILLE_JOURS,
  DUREE_CACHE_TAILLE_JOURS,
  heureLocale,
  isWithinWindow,
  lireFuseauLinkedIn,
  lireHeuresEnvoiLinkedIn,
  lirePlafondLinkedIn,
  lireReglageTaille,
  lireSessionLinkedIn,
  notifier,
  prendreVerrouLinkedIn,
  reglageTailleActif,
  sqlAttendLaMesureDeTaille,
  sqlEstSignalDePersonne,
  tracerRequeteLinkedIn,
  TENTATIVES_MAX_TAILLE,
  type Contexte,
  type ReglageTaille,
  type Sortie,
} from '@jay-reach/core';
import { controlerSortie } from '../linkedin/controle-sortie.js';
import { delaiAleatoire, ErreurCollecte } from '../linkedin/engageurs.js';
import type { Pilote } from '../linkedin/navigateur.js';
import { identifiantDeProfil, resoudreNomPublic } from '../linkedin/profils.js';
import { compterVentes, ErreurTaille, releverEmployeur, type Employeur } from '../linkedin/taille-entreprise.js';
import { ecarterSignalDePersonne } from './post-engagement.js';

export type TailleLinkedInJob = { organizationId: string };

/** Tout ce que le handler touche hors base, injecté pour que le harnais Postgres le joue sans LinkedIn. */
export type DependancesTaille = {
  pool: Pool;
  env: Record<string, string | undefined>;
  ouvrirNavigateur(): Promise<Pilote>;
  releverSortie(pilote: Pilote): Promise<Sortie>;
  pause(ms: number): Promise<void>;
  maintenant(): Date;
};

export type BilanTaille = {
  /** Entreprises mesurées par une requête ce passage (employeur ET comptage, ou employeur seul si le comptage est illisible). */
  mesurees: number;
  /** Personnes décidées sur une mesure de moins de 90 jours : aucune requête de comptage. */
  depuisCache: number;
  /** Personnes écartées (hors cible). */
  ecartees: number;
  /** Personnes dont la taille est déclarée inconnue (aucun poste, entreprise sans page, mesure impossible). */
  inconnues: number;
  /** Personnes laissées pour un prochain passage : plafond horaire atteint, passage interrompu. Aucune tentative consommée. */
  reportees: number;
  /** Comptages de commerciaux illisibles (requête périmée, forme changée) : à surveiller, jamais en silence. */
  comptagesIllisibles: number;
};

/** Même durée que la relève dont la tâche partage le navigateur et le verrou. */
export const DUREE_VERROU_TAILLE_MS = 5 * 60_000;
/** Personnes mesurées au plus par passage : le reste attend le passage suivant. */
export const PERSONNES_PAR_PASSAGE = 10;
/** Lignes lues pour en tirer `PERSONNES_PAR_PASSAGE` : un réglage illisible ne doit pas occuper la tête de file. */
const CANDIDATS_LUS = 200;
const UNE_HEURE_MS = 3_600_000;
const JOUR_MS = 24 * UNE_HEURE_MS;
/** Cadence de l'enfilage : le plafond horaire et le verrou bornent le trafic, pas ce délai. */
export const INTERVALLE_ENFILAGE_TAILLE_S = 15 * 60;

export const EVENEMENT_COMPTAGE_ILLISIBLE = 'linkedin.comptage_illisible';
const TITRE_COMPTAGE_ILLISIBLE = 'Comptage LinkedIn indisponible';
export const CORPS_COMPTAGE_ILLISIBLE =
  'Le comptage des commerciaux LinkedIn ne répond plus : le critère « minimum de commerciaux » est suspendu.';

type MotifInconnue = 'sans_poste_en_cours' | 'entreprise_sans_page' | 'mesure_impossible';
const nomDe = (err: unknown): string => (err instanceof Error ? err.name : 'Erreur');

type Candidat = {
  signalId: string;
  scoredAt: Date;
  tentatives: number;
  sourceId: string;
  sourceRunId: string | null;
  contactId: string;
  contactUrl: string;
  accountId: string | null;
  accountUrl: string | null;
  reglage: ReglageTaille;
};

/** Une requête refusée AVANT de partir : le plafond de l'heure est atteint. Aucune tentative n'est consommée. */
class PlafondAtteint extends Error {}
/** Une requête qui ne peut pas être tracée (aucun passage de collecte connu pour la source) : rien ne part. */
class SansOrigine extends Error {}
/** Verdict de LinkedIn sur notre compte ou notre rythme : le passage s'arrête, sans tentative consommée. */
class PassageArrete extends Error {}

/**
 * Le prédicat de sélection est CELUI DU PRODUCTEUR d'inscriptions (`sqlAttendLaMesureDeTaille`) : toute
 * personne qu'il retient est ici candidate. Le vrai tri (Zod) se fait en JS, et un réglage que Zod refuse
 * est résolu (`resoudreReglagesIllisibles`), jamais laissé en attente.
 */
const SQL_CANDIDATS = `
  select s.id as signal_id, coalesce(s.scored_at, s.created_at) as scored_at, s.taille_tentatives, s.source_id,
         s.source_run_id, so.config, c.id as contact_id, c.linkedin_url as contact_url,
         c.account_id, a.linkedin_url as account_url
    from signals s /* jr:taille_candidats */
    join sources so on so.id = s.source_id and so.organization_id = s.organization_id
    join lateral (
      select c.id, c.linkedin_url, c.account_id
        from contacts c
       where c.organization_id = s.organization_id and c.source_signal_id = s.id and c.linkedin_url is not null
       order by c.created_at, c.id
       limit 1
    ) c on true
    left join accounts a on a.id = c.account_id and a.organization_id = s.organization_id
   where s.organization_id = $1
     and s.status = 'qualified'
     and ${sqlEstSignalDePersonne('s')}
     and ${sqlAttendLaMesureDeTaille('s', 'so')}
   order by coalesce(s.scored_at, s.created_at), s.id
   limit $2`;

type LigneCandidat = {
  signal_id: string;
  scored_at: Date;
  taille_tentatives: number;
  source_id: string;
  source_run_id: string | null;
  config: unknown;
  contact_id: string;
  contact_url: string;
  account_id: string | null;
  account_url: string | null;
};

/** Les personnes à mesurer, plus les signaux dont le réglage de source est illisible (à résoudre, pas à mesurer). */
async function lireCandidatsEtIllisibles(
  pool: Pool,
  org: string,
  limite: number,
): Promise<{ candidats: Candidat[]; illisibles: string[] }> {
  const res = await pool.query<LigneCandidat>(SQL_CANDIDATS, [org, limite]);
  const candidats: Candidat[] = [];
  const illisibles: string[] = [];
  for (const l of res.rows) {
    const reglage = lireReglageTaille(l.config);
    if (reglage === undefined || !reglageTailleActif(reglage)) {
      illisibles.push(l.signal_id);
      continue;
    }
    candidats.push({
      signalId: l.signal_id,
      scoredAt: l.scored_at,
      tentatives: l.taille_tentatives,
      sourceId: l.source_id,
      sourceRunId: l.source_run_id,
      contactId: l.contact_id,
      contactUrl: l.contact_url,
      accountId: l.account_id,
      accountUrl: l.account_url,
      reglage,
    });
  }
  return { candidats, illisibles };
}

/** Les personnes à mesurer, les plus anciennement notées d'abord. Une source sans réglage actif n'en fournit aucune. */
export async function lireCandidatsTaille(pool: Pool, org: string, limite = CANDIDATS_LUS): Promise<Candidat[]> {
  return (await lireCandidatsEtIllisibles(pool, org, limite)).candidats;
}

/**
 * Le producteur retient la personne (réglage présent), mais ce réglage ne passe pas Zod : il n'y a rien à
 * mesurer. Résolue sur-le-champ, personne gardée, aucune requête LinkedIn, aucune écriture de taille sur le
 * contact ; sans cela elle attendrait la purge de 14 jours.
 */
async function resoudreReglagesIllisibles(pool: Pool, org: string, signalIds: string[]): Promise<void> {
  if (signalIds.length === 0) return;
  await pool.query(
    `update signals set taille_resolue_le = now() /* jr:taille_signal_reglage_illisible */
      where organization_id = $1 and id = any($2::uuid[]) and taille_resolue_le is null`,
    [org, signalIds],
  );
}

const estPerime = (c: Candidat, maintenant: Date): boolean =>
  c.scoredAt.getTime() < maintenant.getTime() - DELAI_MAX_TAILLE_JOURS * JOUR_MS;

async function resoudreSignal(pool: Pool, org: string, signalId: string): Promise<void> {
  await pool.query(
    `update signals set taille_resolue_le = now() /* jr:taille_signal_resoudre */
      where id = $2 and organization_id = $1 and taille_resolue_le is null`,
    [org, signalId],
  );
}

/**
 * La taille de cette personne est déclarée inconnue, avec son motif : sur la fiche du contact (toujours),
 * sur son entreprise si elle en a une et qu'elle n'a encore aucune mesure (jamais écraser une vraie
 * mesure), puis le signal est résolu : la personne est gardée.
 */
export async function resoudreInconnue(pool: Pool, org: string, c: Candidat, motif: MotifInconnue): Promise<void> {
  await dansUneTransaction(pool, async (tx) => {
    await tx.query(
      `update contacts set taille_statut = 'inconnue', taille_motif = $3 /* jr:taille_contact_inconnu */
        where id = $2 and organization_id = $1`,
      [org, c.contactId, motif],
    );
    if (c.accountId !== null) {
      await tx.query(
        `update accounts set taille_statut = 'inconnue', taille_motif = $3 /* jr:taille_compte_inconnu */
          where id = $2 and organization_id = $1 and taille_statut is null`,
        [org, c.accountId, motif],
      );
    }
    await tx.query(
      `update signals set taille_resolue_le = now() /* jr:taille_signal_resoudre */
        where id = $2 and organization_id = $1 and taille_resolue_le is null`,
      [org, c.signalId],
    );
  });
}

type CompteMesure = {
  id: string;
  taille_tranche_min: number | null;
  taille_tranche_max: number | null;
  commerciaux_linkedin: number | null;
  taille_statut: string | null;
  taille_motif: string | null;
  fraiche: boolean;
};

/** Le compte de l'entreprise dans l'organisation, avec : sa mesure est-elle encore valable (moins de 90 jours, comptage lu) ? */
async function lireCompteDeLEntreprise(pool: Pool, org: string, companyId: string): Promise<CompteMesure | null> {
  const res = await pool.query<CompteMesure>(
    `select id, taille_tranche_min, taille_tranche_max, commerciaux_linkedin, taille_statut, taille_motif, /* jr:taille_compte_lire */
            (taille_statut = 'mesuree' and taille_motif is null and taille_mesuree_le is not null
             and taille_mesuree_le > now() - make_interval(days => $3)) as fraiche
       from accounts
      where organization_id = $1 and linkedin_company_id = $2`,
    [org, companyId, DUREE_CACHE_TAILLE_JOURS],
  );
  return res.rows[0] ?? null;
}

/** Cette adresse de compte désigne-t-elle la page entreprise de l'employeur (même nom de page ou même identifiant) ? */
export function memePageEntreprise(url: string, e: Employeur): boolean {
  const m = /linkedin\.com\/company\/([^/?#]+)/i.exec(url);
  const page = m?.[1];
  if (!page) return false;
  const lu = decodeURIComponent(page).toLowerCase();
  return lu === e.universalName.toLowerCase() || lu === e.companyId;
}

const urlPageEntreprise = (e: Employeur): string => `https://www.linkedin.com/company/${encodeURIComponent(e.universalName)}/`;

type MesureEcrite = { tranche: Employeur['tranche']; ventes: number | null; illisible: boolean };

/**
 * Écrit la mesure fraîche et rattache le contact (spec §2 « Rattachement »). Rend l'identifiant du compte
 * qui porte la mesure.
 *  - contact avec compte : il le garde ; la mesure s'écrit sur lui seulement s'il n'a pas d'adresse de page
 *    ou la même, et qu'aucun autre compte de l'organisation ne porte déjà cette entreprise ; sinon on
 *    mesure sans rattacher (la mesure va sur le compte de l'entreprise, créé au besoin) ;
 *  - contact sans compte : rattaché au compte de cette entreprise dans l'organisation, créé si absent.
 * Jamais de rapprochement par nom. `on conflict` répète le prédicat de l'index partiel à l'identique.
 */
async function ecrireMesure(pool: Pool, org: string, c: Candidat, e: Employeur, m: MesureEcrite): Promise<void> {
  const motif = m.illisible ? 'comptage_illisible' : null;
  const valeurs = [e.tranche?.min ?? null, e.tranche?.max ?? null, m.ventes, motif];
  await dansUneTransaction(pool, async (tx) => {
    const existant = await tx.query<{ id: string }>(
      `select id from accounts /* jr:taille_compte_de_l_entreprise */
        where organization_id = $1 and linkedin_company_id = $2 for update`,
      [org, e.companyId],
    );
    const e0 = existant.rows[0]?.id ?? null;
    let porteur: string;
    if (c.accountId !== null && e0 === null && (c.accountUrl === null || memePageEntreprise(c.accountUrl, e))) {
      await tx.query(
        `update accounts set linkedin_company_id = $3, linkedin_url = coalesce(linkedin_url, $4), /* jr:taille_compte_ecrire */
                taille_tranche_min = $5, taille_tranche_max = $6, commerciaux_linkedin = $7,
                taille_statut = 'mesuree', taille_motif = $8, taille_mesuree_le = now()
          where id = $2 and organization_id = $1`,
        [org, c.accountId, e.companyId, urlPageEntreprise(e), ...valeurs],
      );
      porteur = c.accountId;
    } else {
      const res = await tx.query<{ id: string }>(
        `insert into accounts (organization_id, name, linkedin_url, linkedin_company_id, /* jr:taille_compte_upsert */
                               taille_tranche_min, taille_tranche_max, commerciaux_linkedin,
                               taille_statut, taille_motif, taille_mesuree_le)
         values ($1, $2, $3, $4, $5, $6, $7, 'mesuree', $8, now())
         on conflict (organization_id, linkedin_company_id) where linkedin_company_id is not null
         do update set taille_tranche_min = excluded.taille_tranche_min, taille_tranche_max = excluded.taille_tranche_max,
                       commerciaux_linkedin = excluded.commerciaux_linkedin, taille_statut = 'mesuree',
                       taille_motif = excluded.taille_motif, taille_mesuree_le = now()
         returning id`,
        [org, e.nom, urlPageEntreprise(e), e.companyId, ...valeurs],
      );
      porteur = res.rows[0]?.id ?? '';
    }
    // Le contact : rattaché seulement s'il n'avait aucun compte ; son statut de taille se lit sur sa fiche.
    await tx.query(
      `update contacts set account_id = coalesce(account_id, $3), taille_statut = 'mesuree', taille_motif = null /* jr:taille_contact_rattacher */
        where id = $2 and organization_id = $1`,
      [org, c.contactId, porteur],
    );
  });
}

/** Rattache le contact à un compte déjà mesuré (mesure en cache) : même règle, sans réécrire la mesure. */
async function rattacherAuCompteMesure(pool: Pool, org: string, c: Candidat, compteId: string): Promise<void> {
  await pool.query(
    `update contacts set account_id = coalesce(account_id, $3), taille_statut = 'mesuree', taille_motif = null /* jr:taille_contact_rattacher */
      where id = $2 and organization_id = $1`,
    [org, c.contactId, compteId],
  );
}

/** Une notification par jour et par organisation, au plus : la journée se compte depuis minuit dans le fuseau de l'organisation. */
export async function notifierComptageIllisible(pool: Pool, org: string, fuseau: string): Promise<boolean> {
  const deja = await pool.query(
    `select 1 from notifications /* jr:taille_notification_du_jour */
      where organization_id = $1 and event = $2
        and sent_at >= (date_trunc('day', now() at time zone $3) at time zone $3)
      limit 1`,
    [org, EVENEMENT_COMPTAGE_ILLISIBLE, fuseau],
  );
  if ((deja.rowCount ?? 0) > 0) return false;
  await notifier(pool, org, EVENEMENT_COMPTAGE_ILLISIBLE, TITRE_COMPTAGE_ILLISIBLE, CORPS_COMPTAGE_ILLISIBLE);
  return true;
}

function bilanVide(): BilanTaille {
  return { mesurees: 0, depuisCache: 0, ecartees: 0, inconnues: 0, reportees: 0, comptagesIllisibles: 0 };
}

export async function traiterTailleLinkedIn(d: DependancesTaille, job: TailleLinkedInJob): Promise<BilanTaille> {
  const { pool } = d;
  const org = job.organizationId;
  const ctx: Contexte = { ex: pool, organisationId: org, utilisateurId: null, role: null };
  const bilan = bilanVide();

  // Les personnes DÉJÀ trop anciennes ne coûtent aucune requête : taille inconnue, gardées, tout de suite.
  // Avant la session, la plage et le plafond : un plafond saturé ne doit jamais retenir une inscription.
  const { candidats, illisibles } = await lireCandidatsEtIllisibles(pool, org, CANDIDATS_LUS);
  await resoudreReglagesIllisibles(pool, org, illisibles);
  const maintenant = d.maintenant();
  const aMesurer: Candidat[] = [];
  for (const c of candidats) {
    if (estPerime(c, maintenant)) {
      await resoudreInconnue(pool, org, c, 'mesure_impossible');
      bilan.inconnues += 1;
    } else aMesurer.push(c);
  }
  const lot = aMesurer.slice(0, PERSONNES_PAR_PASSAGE);
  const rendre = (): BilanTaille => {
    console.log(`[taille-linkedin] passage ${JSON.stringify(bilan)}`);
    return bilan;
  };
  if (lot.length === 0) return rendre();
  bilan.reportees = lot.length; // décompté au fil des personnes traitées

  if (d.env.JAY_REACH_LINKEDIN !== '1') {
    console.warn('[taille-linkedin] canal LinkedIn non autorisé sur cette instance');
    return rendre();
  }
  const session = await lireSessionLinkedIn(ctx);
  if (!session || session.etat !== 'active') {
    console.warn('[taille-linkedin] session LinkedIn absente ou bloquée');
    return rendre();
  }
  // Même plage HORAIRE que l'envoi et la relève, sept jours sur sept comme la relève.
  const heures = await lireHeuresEnvoiLinkedIn({ ...ctx, role: 'viewer' });
  const { hour } = heureLocale(maintenant, heures.fuseau);
  if (!isWithinWindow(hour, heures.debutHeure, heures.finHeure)) {
    console.log('[taille-linkedin] hors de la plage horaire, passage suivant');
    return rendre();
  }
  // Plafond de l'heure lu AVANT le verrou et le navigateur : un budget épuisé n'ouvre rien.
  const budget = async (): Promise<number> => {
    const [plafond, faites] = await Promise.all([
      lirePlafondLinkedIn(ctx, 'linkedin_requetes_par_heure'),
      compterRequetesLinkedIn(ctx, new Date(Date.now() - UNE_HEURE_MS)),
    ]);
    return plafond - faites;
  };
  if ((await budget()) <= 0) {
    console.log('[taille-linkedin] plafond de requêtes de l’heure atteint, passage suivant');
    return rendre();
  }

  const proprietaire = `taille-${org}`;
  let verrouPris = false;
  let pilote: Pilote | null = null;
  try {
    verrouPris = await prendreVerrouLinkedIn(ctx, proprietaire, DUREE_VERROU_TAILLE_MS);
    if (!verrouPris) {
      console.warn('[taille-linkedin] renoncement : verrou LinkedIn déjà pris');
      return rendre();
    }
    try {
      pilote = await d.ouvrirNavigateur();
    } catch (err) {
      console.error(`[taille-linkedin] navigateur indisponible (${nomDe(err)})`);
      return rendre();
    }
    let brute: Sortie;
    try {
      brute = await d.releverSortie(pilote);
    } catch (err) {
      console.error(`[taille-linkedin] sortie non relevée (${nomDe(err)})`);
      return rendre();
    }
    const controle = await controlerSortie(ctx, session.ipAttendue, async () => brute);
    if (!controle.ok) {
      console.warn('[taille-linkedin] sortie non conforme, passage abandonné');
      return rendre();
    }

    const fuseau = await lireFuseauLinkedIn(ctx);
    const p = pilote;
    let sur = false;
    let premiere = true;
    let comptageSuspendu = false;

    /** Tout ce qui précède une requête : plafond, origine de la trace, pause, page LinkedIn, trace. */
    const avantRequete = async (c: Candidat): Promise<void> => {
      if ((await budget()) <= 0) throw new PlafondAtteint();
      const origine = c.sourceRunId ?? (await dernierPassageDeLaSource(pool, org, c.sourceId));
      if (origine === null) throw new SansOrigine();
      if (!premiere) await d.pause(delaiAleatoire());
      premiere = false;
      if (!sur) {
        if (!/^https:\/\/www\.linkedin\.com\//.test(await p.url())) await p.aller('https://www.linkedin.com/feed/');
        sur = true;
      }
      await tracerRequeteLinkedIn(ctx, origine, 'taille');
    };

    for (let i = 0; i < lot.length; i += 1) {
      const c = lot[i];
      if (c === undefined) break;
      try {
        await mesurerUnCandidat(c);
        bilan.reportees -= 1;
      } catch (err) {
        if (err instanceof PlafondAtteint) {
          console.log('[taille-linkedin] plafond de requêtes de l’heure atteint, le reste attend');
          break;
        }
        if (err instanceof SansOrigine) {
          console.warn('[taille-linkedin] aucun passage de collecte connu pour la source : personne reportée');
          continue;
        }
        if (err instanceof PassageArrete) break;
        // Un échec de lecture : une tentative, jamais un blocage.
        bilan.reportees -= 1;
        await echecDeLecture(c, err);
      }
    }
    return rendre();

    async function mesurerUnCandidat(c: Candidat): Promise<void> {
      const nom = await nomPublicDe(c);
      const employeur = await requeter(c, () => releverEmployeur(p, nom));
      if ('inconnue' in employeur) {
        await resoudreInconnue(pool, org, c, employeur.inconnue);
        bilan.inconnues += 1;
        return;
      }
      const compte = await lireCompteDeLEntreprise(pool, org, employeur.companyId);
      let tranche = employeur.tranche;
      let ventes: number | null;
      if (compte?.fraiche) {
        // Mesure de moins de 90 jours : ni comptage ni réécriture. La tranche en cache vaut celle qu'on vient de lire.
        ventes = compte.commerciaux_linkedin;
        tranche = employeur.tranche ?? (compte.taille_tranche_min === null ? null : { min: compte.taille_tranche_min, max: compte.taille_tranche_max });
        await rattacherAuCompteMesure(pool, org, c, compte.id);
        bilan.depuisCache += 1;
      } else {
        let illisible = false;
        ventes = null;
        if (!comptageSuspendu) {
          try {
            ventes = await requeter(c, () => compterVentes(p, employeur.companyId));
          } catch (err) {
            if (!(err instanceof ErreurTaille && err.motif === 'comptage_illisible')) throw err;
            illisible = true;
          }
        } else illisible = true;
        if (illisible && !comptageSuspendu) {
          comptageSuspendu = true;
          bilan.comptagesIllisibles += 1;
          console.error('[taille-linkedin] comptage des commerciaux illisible (comptage_illisible) : critère suspendu pour ce passage');
          await notifierComptageIllisible(pool, org, fuseau).catch((err: unknown) => {
            console.error(`[taille-linkedin] notification impossible (${nomDe(err)})`);
          });
        }
        await ecrireMesure(pool, org, c, employeur, { tranche, ventes, illisible });
        bilan.mesurees += 1;
      }
      const decision = deciderTaille(c.reglage, { tranche, commerciaux: ventes });
      if (decision.garder) {
        await resoudreSignal(pool, org, c.signalId);
        return;
      }
      const issue = await ecarterSignalDePersonne(pool, org, c.signalId);
      if (issue === 'efface') {
        bilan.ecartees += 1;
        console.log(`[taille-linkedin] personne écartée, taille hors cible (${decision.critere})`);
      } else {
        // Contactée entre-temps (ou déjà partie) : on ne détruit rien, la personne est simplement gardée.
        await resoudreSignal(pool, org, c.signalId);
      }
    }

    /** Une requête LinkedIn : plafond, trace, appel ; un verdict sur le compte arrête le passage sans tentative. */
    async function requeter<T>(c: Candidat, appel: () => Promise<T>): Promise<T> {
      await avantRequete(c);
      try {
        return await appel();
      } catch (err) {
        if (err instanceof ErreurCollecte) await arreterSiVerdict(err);
        throw err;
      }
    }

    async function arreterSiVerdict(err: ErreurCollecte): Promise<void> {
      const f = err.friction;
      if (f !== undefined && f.type !== 'post_introuvable') {
        if (f.type === 'defi' || f.type === 'cookie_refuse') {
          await bloquerSessionLinkedIn(ctx, f.type).catch(() => undefined);
        }
        console.warn(`[taille-linkedin] friction LinkedIn (${f.type}), passage arrêté`);
        throw new PassageArrete();
      }
      if (err.name === 'TailleLimitee') {
        console.warn('[taille-linkedin] LinkedIn demande de ralentir (429), passage arrêté');
        throw new PassageArrete();
      }
    }

    async function nomPublicDe(c: Candidat): Promise<string> {
      const id = identifiantDeProfil(c.contactUrl);
      if (id === null) throw new ErreurTaille('reponse_non_comprise', 'Adresse de profil illisible.');
      if (!/^ACoA/i.test(id)) return id;
      await avantRequete(c);
      try {
        // La trace part dans `surRequete`, déjà faite par `avantRequete` ci-dessus : une seule requête de navigation.
        return await resoudreNomPublic(p, c.contactUrl);
      } catch (err) {
        if (err instanceof ErreurCollecte) await arreterSiVerdict(err);
        throw err;
      }
    }

    /** Un échec de lecture consomme UNE tentative ; à la troisième, ou passé le délai, la taille est inconnue. */
    async function echecDeLecture(c: Candidat, err: unknown): Promise<void> {
      console.error(`[taille-linkedin] mesure d’une personne en échec (${nomDe(err)})`);
      const res = await pool.query<{ taille_tentatives: number }>(
        `update signals set taille_tentatives = taille_tentatives + 1 /* jr:taille_tentative */
          where id = $2 and organization_id = $1 and taille_resolue_le is null
          returning taille_tentatives`,
        [org, c.signalId],
      );
      const n = res.rows[0]?.taille_tentatives ?? c.tentatives + 1;
      if (n >= TENTATIVES_MAX_TAILLE || estPerime(c, d.maintenant())) {
        await resoudreInconnue(pool, org, c, 'mesure_impossible');
        bilan.inconnues += 1;
      }
    }
  } finally {
    if (verrouPris) await prendreVerrouLinkedIn(ctx, proprietaire, 0).catch(() => false);
    if (pilote) await pilote.fermer().catch(() => undefined);
  }
}

/** Le passage de collecte le plus récent de la source, quand le signal n'a plus le sien (passage purgé). */
async function dernierPassageDeLaSource(pool: Pool, org: string, sourceId: string): Promise<string | null> {
  const res = await pool.query<{ id: string }>(
    `select sr.id from source_runs sr /* jr:taille_dernier_passage */
       join sources so on so.id = sr.source_id
      where sr.source_id = $2 and so.organization_id = $1
      order by sr.started_at desc limit 1`,
    [org, sourceId],
  );
  return res.rows[0]?.id ?? null;
}

/** Les ressources réelles. L'import du navigateur est dynamique : `puppeteer-core` n'est chargé que si une mesure part. */
export function dependancesTailleReelles(pool: Pool): DependancesTaille {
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
 * Le producteur : un job par organisation qui a au moins une personne à mesurer, au plus un par
 * `INTERVALLE_ENFILAGE_TAILLE_S` (file `stately`, clé de singleton = organisation). Le handler règle
 * lui-même la session, la plage et le plafond : un job inutile coûte une lecture, jamais une requête LinkedIn.
 */
export async function enqueueTailleLinkedIn(
  boss: { send(file: string, donnees: TailleLinkedInJob, options: { singletonKey: string; singletonSeconds: number }): Promise<string | null> },
  pool: Pool,
): Promise<number> {
  const res = await pool.query<{ organization_id: string }>(
    `select distinct s.organization_id /* jr:taille_organisations */
       from signals s
       join sources so on so.id = s.source_id and so.organization_id = s.organization_id
      where s.status = 'qualified' and ${sqlEstSignalDePersonne('s')} and ${sqlAttendLaMesureDeTaille('s', 'so')}`,
  );
  let deposes = 0;
  for (const { organization_id: org } of res.rows) {
    try {
      const id = await boss.send('linkedin.taille', { organizationId: org }, { singletonKey: org, singletonSeconds: INTERVALLE_ENFILAGE_TAILLE_S });
      if (id !== null) deposes += 1;
    } catch (err) {
      console.error(`[taille-linkedin] enfilage impossible pour une organisation (${nomDe(err)})`);
    }
  }
  return deposes;
}
