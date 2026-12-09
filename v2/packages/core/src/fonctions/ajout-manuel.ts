/**
 * Ajout manuel de leads, apercu : classer chaque lead saisi AVANT d'ecrire quoi que ce soit.
 *
 * Une seule lecture classe tous les leads (pas une requete par lead). Les predicats reprennent ceux des gardes
 * existantes, sans en inventer :
 *  - `do_not_contact` : `contacts.status = 'do_not_contact'` (garde d'inscription de `importerCsv`, jr:sources_csv_inscrire,
 *    et de `tenterInscription` du worker) ;
 *  - exclusion : `suppressions` actives (`expires_at is null or > now()`), memes trois portees que
 *    `hasActiveSuppression` (apps/worker/src/handlers/sequence.ts) : email, linkedin (via `app.url_linkedin_normalisee`),
 *    account (compte du contact). Seule difference : l'email se compare en minuscules des deux cotes, l'adresse saisie
 *    n'ayant pas la casse de la suppression ;
 *  - a_repondu : une inscription `replied` dans N'IMPORTE QUELLE campagne de l'organisation (regle JB 16/10) ;
 *    la date est `enrollments.ended_at`, ecrite par `record-reply.ts` au moment de la reponse ;
 *  - deja_ici : une inscription quel qu'en soit le statut dans cette campagne (meme regle que « une inscription par
 *    campagne » de `importerCsv`).
 */
import { z } from 'zod';
import { sqlCampagneNommeUnPost } from '../linkedin/accroche-post.js';
import { ErreurIntrouvable, exiger, valider, type Contexte } from './contexte.js';
import type { Executeur } from '../executeur.js';
import { dansUneTransaction } from '../transaction.js';
import { creerDemandeAjout, urlDePostLinkedin } from './ajout-manuel-demande.js';
import { inscrireAvecGarde } from './inscription-gardee.js';
import { sourceManuelleDeCampagne } from './ajout-manuel-source.js';
import { normaliserUrlProfil } from './sources.js';
import { compterVisitesProfilLinkedIn, lirePlafondLinkedIn } from './plafonds.js';
import { delaiVerificationJours, lireVerificationAdresses, resoudreVerificationAdresses } from './verification-adresses.js';

export type LeadManuel = {
  linkedinUrl?: string;
  postUrl?: string;
  email?: string;
  prenom?: string;
  nom?: string;
  entreprise?: string;
  titre?: string;
};

export type ClasseApercu =
  | { etat: 'ajoutable' }
  | { etat: 'deja_ici' }
  | { etat: 'deja_ailleurs'; campagne: string; depuis: string; contacte: boolean; forcable: boolean }
  | {
      etat: 'refuse';
      motif: 'ne_plus_contacter' | 'exclusion' | 'a_repondu' | 'url_invalide' | 'post_invalide' | 'sans_identite' | 'prenom_manquant';
      date?: string;
    };

const texte = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v === '' ? undefined : v));

const schemaLead = z.object({
  linkedinUrl: texte(500),
  postUrl: texte(500),
  email: texte(320),
  prenom: texte(200),
  nom: texte(200),
  entreprise: texte(300),
  titre: texte(300),
});

export const schemaApercuAjout = z.object({
  campagneId: z.string().uuid(),
  leads: z.array(schemaLead).min(1).max(200),
}) as unknown as z.ZodType<{ campagneId: string; leads: LeadManuel[] }>;

/**
 * La cle d'un lead : l'adresse de profil canonique de `normaliserUrlProfil` (sources.ts, la regle commune aux trois
 * chemins qui ecrivent une adresse), mise en minuscules. La minuscule ne vaut que pour la cle et le dedoublonnage de
 * la saisie : la base compare via `app.url_linkedin_normalisee`, qui minusculise aussi. Rend null hors profil.
 */
export function cleUrlProfil(url: string): string | null {
  return normaliserUrlProfil(url)?.toLowerCase() ?? null;
}

type LigneSql = {
  i: number | string;
  ne_plus_contacter: boolean;
  exclusion_date: Date | string | null;
  a_repondu: boolean;
  repondu_le: Date | string | null;
  deja_ici: boolean;
  ailleurs_campagne: string | null;
  ailleurs_depuis: Date | string | null;
  ailleurs_contacte: boolean | null;
  ailleurs_vivant: boolean;
};

const iso = (v: Date | string): string => new Date(v).toISOString();

/** Fusionne deux saisies du meme lead : la premiere gagne, la seconde ne comble que les champs vides. */
function fusionner(a: LeadManuel, b: LeadManuel): LeadManuel {
  const r: LeadManuel = { ...a };
  for (const k of Object.keys(b) as (keyof LeadManuel)[]) {
    if (r[k] === undefined && b[k] !== undefined) r[k] = b[k];
  }
  return r;
}

/**
 * La lecture unique. `$3` : cles URL normalisees, `$4` : emails en minuscules, alignes (chaine vide = absent).
 * Une ligne par lead, indexee par `i` (1-based).
 */
const SQL_CLASSER = `
  /* jr:apercu_classer */
  with l as (
    select t.i::int as i, nullif(t.u, '') as url, nullif(t.e, '') as email
      from unnest($3::text[], $4::text[]) with ordinality as t(u, e, i)
  ), m as (
    select l.i, ct.id, ct.status, ct.account_id, ct.email, ct.linkedin_url
      from l
      join contacts ct on ct.organization_id = $1::uuid
       and ((l.url is not null and app.url_linkedin_normalisee(ct.linkedin_url) = app.url_linkedin_normalisee(l.url))
         or (l.email is not null and lower(ct.email) = l.email))
  )
  select l.i,
    exists (select 1 from m where m.i = l.i and m.status = 'do_not_contact') as ne_plus_contacter,
    (select max(sp.created_at) from suppressions sp
      where sp.organization_id = $1::uuid
        and (sp.expires_at is null or sp.expires_at > now())
        -- Le saisi ET le STOCKE du contact retrouve : la garde du worker (hasActiveSuppression) lit les valeurs stockees.
        and ((sp.scope = 'email' and (lower(sp.value) = l.email
               or lower(sp.value) in (select lower(m.email) from m where m.i = l.i and m.email is not null)))
          or (sp.scope = 'linkedin'
              and (app.url_linkedin_normalisee(sp.value) = app.url_linkedin_normalisee(l.url)
               or app.url_linkedin_normalisee(sp.value) in
                  (select app.url_linkedin_normalisee(m.linkedin_url) from m where m.i = l.i and m.linkedin_url is not null)))
          or (sp.scope = 'account' and sp.value in (select m.account_id::text from m where m.i = l.i)))
    ) as exclusion_date,
    exists (select 1 from m join enrollments e on e.contact_id = m.id
             where m.i = l.i and e.organization_id = $1::uuid and e.status = 'replied') as a_repondu,
    (select max(coalesce(e.ended_at, e.started_at)) from m join enrollments e on e.contact_id = m.id
      where m.i = l.i and e.organization_id = $1::uuid and e.status = 'replied') as repondu_le,
    exists (select 1 from m join enrollments e on e.contact_id = m.id
             where m.i = l.i and e.organization_id = $1::uuid and e.campaign_id = $2::uuid) as deja_ici,
    ail.nom as ailleurs_campagne, ail.depuis as ailleurs_depuis, ail.contacte as ailleurs_contacte,
    -- Une inscription VIVANTE ailleurs bloque toute nouvelle inscription (enrollments_one_active_uidx) : non forcable.
    exists (select 1 from m join enrollments e on e.contact_id = m.id
             where m.i = l.i and e.organization_id = $1::uuid and e.campaign_id <> $2::uuid
               and e.status in ('active', 'paused', 'paused_absence')) as ailleurs_vivant
  from l
  left join lateral (
    select c.name as nom,
           coalesce(dep.dernier, e.started_at) as depuis,
           dep.dernier is not null as contacte
      from m
      join enrollments e on e.contact_id = m.id and e.organization_id = $1::uuid and e.campaign_id <> $2::uuid
      join campaigns c on c.id = e.campaign_id and c.organization_id = $1::uuid
      left join lateral (
        select max(a.dispatched_at) as dernier from actions a
         where a.enrollment_id = e.id and a.organization_id = $1::uuid and a.status in ('dispatched', 'delivered')
      ) dep on true
     where m.i = l.i
       -- Compte : en cours (active/paused/paused_absence) ou deja contactee. Une inscription terminee sans aucun
       -- depart (completed, stopped, bounced a vide) ne dit rien d'utile a l'operateur. 'replied' est classe plus haut.
       and e.status <> 'replied'
       and (e.status in ('active', 'paused', 'paused_absence') or dep.dernier is not null)
     order by (dep.dernier is not null) desc, coalesce(dep.dernier, e.started_at) desc
     limit 1
  ) ail on true
  order by l.i`;

export async function apercuAjoutManuel(
  ctx: Contexte,
  entree: unknown,
): Promise<{
  lignes: { cle: string; lead: LeadManuel; classe: ClasseApercu }[];
  campagneNommeUnPost: boolean;
}> {
  exiger(ctx, 'viewer');
  const { campagneId, leads } = valider(schemaApercuAjout, entree);

  const campagne = await ctx.ex.query<{ nomme: boolean }>(
    `select ${sqlCampagneNommeUnPost('c.id')} as nomme from campaigns c /* jr:apercu_campagne */
      where c.id = $1 and c.organization_id = $2`,
    [campagneId, ctx.organisationId],
  );
  if (campagne.rows.length === 0) throw new ErreurIntrouvable('Campagne');
  const campagneNommeUnPost = campagne.rows[0]?.nomme === true;

  // Cle, doublons fusionnes, et problemes de saisie classes sans toucher la base.
  type Entree = { cle: string; lead: LeadManuel; url: string | null; email: string | null; saisieInvalide: boolean; postInvalide: boolean };
  const parCle = new Map<string, Entree>();
  let anonymes = 0;
  for (const lead of leads) {
    const url = lead.linkedinUrl ? cleUrlProfil(lead.linkedinUrl) : null;
    const email = lead.email ? lead.email.toLowerCase() : null;
    const saisieInvalide = !!lead.linkedinUrl && url === null;
    // Le post saisi n'est jamais cru : seule une adresse de post LinkedIn passe, rendue sous sa forme normalisee (le
    // worker en fait une fiche et envoie le navigateur connecte la-bas).
    const postNormalise = lead.postUrl ? urlDePostLinkedin(lead.postUrl) : null;
    const postInvalide = !!lead.postUrl && postNormalise === null;
    if (lead.postUrl && postNormalise !== null) lead.postUrl = postNormalise;
    const cle = url ?? email ?? lead.linkedinUrl ?? `#${(anonymes += 1)}`;
    const existant = parCle.get(cle);
    if (existant) {
      existant.lead = fusionner(existant.lead, lead);
      existant.email ??= email;
      existant.saisieInvalide ||= saisieInvalide;
      existant.postInvalide = !!existant.lead.postUrl && urlDePostLinkedin(existant.lead.postUrl) === null;
    } else {
      parCle.set(cle, { cle, lead, url, email, saisieInvalide, postInvalide });
    }
  }
  const entrees = [...parCle.values()];

  // Les problemes de saisie passent avant tout : inutile de les lire en base.
  const aClasser = entrees.filter((e) => !e.saisieInvalide && !e.postInvalide && (e.url !== null || (e.email !== null && !!e.lead.prenom)));
  const sql = new Map<Entree, LigneSql>();
  if (aClasser.length > 0) {
    const res = await ctx.ex.query<LigneSql>(SQL_CLASSER, [
      ctx.organisationId,
      campagneId,
      aClasser.map((e) => e.url ?? ''),
      aClasser.map((e) => e.email ?? ''),
    ]);
    for (const row of res.rows) {
      const e = aClasser[Number(row.i) - 1];
      if (e) sql.set(e, row);
    }
  }

  const lignes = entrees.map((e) => {
    const lead: LeadManuel = { ...e.lead };
    let classe: ClasseApercu;
    const ligne = sql.get(e);
    if (e.saisieInvalide) classe = { etat: 'refuse', motif: 'url_invalide' };
    else if (e.postInvalide) classe = { etat: 'refuse', motif: 'post_invalide' };
    else if (e.url === null && e.email === null) classe = { etat: 'refuse', motif: 'sans_identite' };
    else if (e.url === null && !lead.prenom) classe = { etat: 'refuse', motif: 'prenom_manquant' };
    else if (ligne?.ne_plus_contacter) classe = { etat: 'refuse', motif: 'ne_plus_contacter' };
    else if (ligne?.exclusion_date) classe = { etat: 'refuse', motif: 'exclusion', date: iso(ligne.exclusion_date) };
    else if (ligne?.a_repondu) {
      classe = { etat: 'refuse', motif: 'a_repondu', ...(ligne.repondu_le ? { date: iso(ligne.repondu_le) } : {}) };
    } else if (ligne?.deja_ici) classe = { etat: 'deja_ici' };
    else if (ligne?.ailleurs_campagne != null && ligne.ailleurs_depuis != null) {
      classe = {
        etat: 'deja_ailleurs',
        campagne: ligne.ailleurs_campagne,
        depuis: iso(ligne.ailleurs_depuis),
        contacte: ligne.ailleurs_contacte === true,
        forcable: ligne.ailleurs_vivant !== true,
      };
    } else classe = { etat: 'ajoutable' };
    return { cle: e.cle, lead, classe };
  });

  return { lignes, campagneNommeUnPost };
}

// ---------------------------------------------------------------------------
// Enregistrement : inscription directe (lead complet, sans post) ou demande.
// ---------------------------------------------------------------------------

export const schemaAjout = z.object({
  campagneId: z.string().uuid(),
  leads: z.array(schemaLead).min(1).max(200),
  // Cles `deja_ailleurs` que l'operateur a acceptees. Jamais crues sur parole : le classement est refait ici.
  forcer: z.array(z.string().max(600)).max(200).default([]),
  // Absent : le réglage de l'organisation décide ; sans réglage, l'adresse saisie entre en `valid` (#228).
  verifierAdresses: z.boolean().optional(),
}) as unknown as z.ZodType<{ campagneId: string; leads: LeadManuel[]; forcer: string[]; verifierAdresses?: boolean }>;

export interface ResultatAjout {
  inscrits: number;
  enAttente: number;
  ignores: { cle: string; classe: ClasseApercu }[];
  /** Leads dont l'enregistrement a echoue (le reste du lot est traite) : jamais avales en silence. */
  erreurs: { cle: string; message: string; code?: string; contrainte?: string }[];
  /** Leads à adresse laissés ou créés en `unknown` pour que le balayage Reoon les vérifie. Absent sans vérification : le résultat reste celui de #228. */
  adressesEnVerification?: number;
  /** Jours que le plafond Reoon demande pour vérifier ce lot ; `null` si tout passe dans la journée. Présent avec `adressesEnVerification`. */
  delaiVerificationJours?: number | null;
}

/**
 * Retrouve le contact d'un lead, ou le cree. Dedoublonnage par adresse de profil (`app.url_linkedin_normalisee`,
 * insensible a la casse : un contact stocke en `/in/Jean-Fictif` est le meme que `/in/jean-fictif`), puis par email.
 * L'adresse ECRITE est celle de `normaliserUrlProfil` (casse conservee), jamais la cle minuscule.
 */
export async function contactDuLead(
  ex: Executeur,
  ctx: Contexte,
  lead: LeadManuel,
  url: string | null,
  listId: string,
  /** Vrai : l'adresse saisie entre en `valid` (défaut, #228). Faux : elle reste `unknown` pour la vérification Reoon. */
  confiance = true,
): Promise<string> {
  const email = lead.email ?? null;
  const resoudre = async (): Promise<string | undefined> => {
    const r = await ex.query<{ id: string }>(
      `select ct.id from contacts ct /* jr:ajout_contact_lire */
        where ct.organization_id = $1
          and (($2::text is not null and app.url_linkedin_normalisee(ct.linkedin_url) = app.url_linkedin_normalisee($2::text))
            or ($3::text is not null and lower(ct.email) = lower($3::text)))
        order by (app.url_linkedin_normalisee(ct.linkedin_url) is not distinct from app.url_linkedin_normalisee($2::text)) desc,
                 ct.created_at
        limit 1`,
      [ctx.organisationId, url, email],
    );
    return r.rows[0]?.id;
  };

  let id = await resoudre();
  if (id) {
    // Le saisi ne fait que combler ce qui manque ; l'email n'est ajoute que s'il n'appartient a aucune autre fiche.
    await ex.query(
      `update contacts ct set /* jr:ajout_contact_combler */
         first_name = coalesce(ct.first_name, $3), last_name = coalesce(ct.last_name, $4),
         job_title = coalesce(ct.job_title, $5),
         linkedin_url = coalesce(ct.linkedin_url, case when $6::text is not null and not exists (
           select 1 from contacts o where o.organization_id = $1 and o.linkedin_url = $6::text) then $6::text end),
         email = coalesce(ct.email, case when $7::text is not null and not exists (
           select 1 from contacts o where o.organization_id = $1 and lower(o.email) = lower($7::text)) then $7::text end),
         account_id = coalesce(ct.account_id, $8::uuid),
         source_list_id = coalesce(ct.source_list_id, $9::uuid),
         -- adresse fournie par l'utilisateur, qui la vérifie avant (décision produit du 09/12/2026) ;
         -- un verdict de vérification déjà posé n'est jamais écrasé (seul 'unknown' passe à 'valid').
         email_status = case when ct.email_status = 'unknown' and $10::boolean and $7::text is not null and (
             lower(ct.email) = lower($7::text)
             or (ct.email is null and not exists (
               select 1 from contacts o where o.organization_id = $1 and lower(o.email) = lower($7::text))))
           then 'valid'::email_status else ct.email_status end
       where ct.id = $2 and ct.organization_id = $1`,
      [ctx.organisationId, id, lead.prenom ?? null, lead.nom ?? null, lead.titre ?? null, url, email, await compteDe(ex, ctx, lead), listId, confiance],
    );
    return id;
  }

  const compteId = await compteDe(ex, ctx, lead);
  const valeurs = [ctx.organisationId, lead.prenom ?? null, lead.nom ?? null, email, lead.titre ?? null, url, compteId, listId, confiance];
  const colonnes = `(organization_id, first_name, last_name, email, job_title, linkedin_url, account_id, source_list_id, email_status)`;
  // Adresse fournie par l'utilisateur, qui la vérifie avant (décision produit du 09/12/2026) ;
  // un verdict de vérification déjà posé n'est jamais écrasé. Sans adresse, le statut reste 'unknown'.
  const statut = `case when $9::boolean then case when $4::text is not null then 'valid'::email_status else 'unknown'::email_status end else 'unknown'::email_status end`;
  // `on conflict` avec le predicat EXACT de l'index qui peut refuser : `contacts_org_linkedin_url_uidx` pour une
  // adresse, `contacts_org_email_uidx` pour un email seul. Perdre la course = relire la fiche du gagnant.
  const cree = url
    ? await ex.query<{ id: string }>(
        `insert into contacts ${colonnes} /* jr:ajout_contact_creer_url */ values ($1, $2, $3, $4, $5, $6, $7, $8, ${statut})
         on conflict (organization_id, linkedin_url) where linkedin_url is not null do nothing returning id`,
        valeurs,
      )
    : await ex.query<{ id: string }>(
        `insert into contacts ${colonnes} /* jr:ajout_contact_creer_email */ values ($1, $2, $3, $4, $5, $6, $7, $8, ${statut})
         on conflict (organization_id, lower(email)) where email is not null do nothing returning id`,
        valeurs,
      );
  id = cree.rows[0]?.id ?? (await resoudre());
  if (!id) throw new ErreurIntrouvable('Contact');
  return id;
}

/** Le compte (entreprise) d'un lead : retrouve par nom, ou cree non resolu, comme l'import de fichier sans SIREN. */
async function compteDe(ex: Executeur, ctx: Contexte, lead: LeadManuel): Promise<string | null> {
  if (!lead.entreprise) return null;
  const lu = await ex.query<{ id: string }>(
    `select id from accounts /* jr:ajout_compte_lire */
      where organization_id = $1 and lower(btrim(name)) = lower(btrim($2)) order by created_at limit 1`,
    [ctx.organisationId, lead.entreprise],
  );
  if (lu.rows[0]) return lu.rows[0].id;
  const cree = await ex.query<{ id: string }>(
    `insert into accounts (organization_id, name, resolution_status) /* jr:ajout_compte_creer */
     values ($1, $2, 'unresolved') returning id`,
    [ctx.organisationId, lead.entreprise],
  );
  return cree.rows[0]?.id ?? null;
}

export interface OptionsAjout {
  /** Liste d'un fichier importe : membre et inscription s'y rattachent a la place de la liste manuelle. */
  listeFichier?: string;
}

/**
 * Enregistre des leads saisis a la main : classement refait cote serveur (jamais l'apercu du client), puis, pour
 * chaque lead retenu, contact cree ou retrouve, membre d'une liste, et soit inscrit maintenant (lead complet :
 * prenom, et email ou adresse, sans post), soit une demande `en_attente` que le worker traitera. Le plafond
 * quotidien de la campagne ne s'applique pas.
 */
export async function ajouterManuellement(
  ctx: Contexte,
  entree: unknown,
  options: OptionsAjout = {},
): Promise<ResultatAjout> {
  exiger(ctx, 'operator');
  const { campagneId, leads, forcer, verifierAdresses } = valider(schemaAjout, entree);
  const accepte = new Set(forcer);
  // Décidé une fois, avant toute écriture : une vérification voulue sans clé Reoon refuse tout le lot.
  const verifier = await resoudreVerificationAdresses(ctx.ex, ctx.organisationId, verifierAdresses);

  const { lignes } = await apercuAjoutManuel(ctx, { campagneId, leads });
  const resultat: ResultatAjout = { inscrits: 0, enAttente: 0, ignores: [], erreurs: [] };
  const enVerification = new Set<string>(); // contacts réellement en `unknown` avec l'adresse saisie, une fois chacun
  if (verifier) {
    resultat.adressesEnVerification = 0;
    resultat.delaiVerificationJours = null;
  }
  const retenues = lignes.filter((l) => {
    const ok =
      l.classe.etat === 'ajoutable' ||
      (l.classe.etat === 'deja_ailleurs' && l.classe.forcable && accepte.has(l.cle));
    if (!ok) resultat.ignores.push({ cle: l.cle, classe: l.classe });
    return ok;
  });
  if (retenues.length === 0) return resultat;

  const manuelle = await sourceManuelleDeCampagne(ctx, campagneId);
  const listeMembre = options.listeFichier ?? manuelle.listId;

  for (const ligne of retenues) {
    const { lead, cle } = ligne;
    const url = lead.linkedinUrl ? normaliserUrlProfil(lead.linkedinUrl) : null;
    const unLead = () =>
      dansUneTransaction(ctx.ex, async (tx) => {
        const contactId = await contactDuLead(tx, ctx, lead, url, listeMembre, !verifier);
        await tx.query(
          `insert into list_members (list_id, contact_id, raw_row) /* jr:ajout_membre */ values ($1, $2, $3::jsonb)
           on conflict (list_id, contact_id) do nothing`,
          [listeMembre, contactId, JSON.stringify(lead)],
        );
        // Le prenom connu est celui de la saisie OU celui de la fiche retrouvee : lire un profil dont on a deja le
        // prenom coute deux visites sur un plafond hebdomadaire pour rien.
        const fiche = await tx.query<{ first_name: string | null; email: string | null; email_status: string }>(
          `select first_name, email, email_status::text as email_status from contacts /* jr:ajout_contact_prenom */ where id = $1 and organization_id = $2`,
          [contactId, ctx.organisationId],
        );
        // Compté seulement si la fiche est réellement en `unknown` avec l'adresse saisie (un verdict déjà posé, ou une
        // fiche qui garde une autre adresse, ne sera jamais vérifié par ce lot).
        const f = fiche.rows[0];
        const enVerif =
          verifier && !!lead.email && f?.email_status === 'unknown' && (f.email ?? '').toLowerCase() === lead.email.toLowerCase()
            ? contactId
            : null;
        const prenomConnu = !!lead.prenom || (fiche.rows[0]?.first_name ?? '').trim() !== '';
        const complet = prenomConnu && (url !== null || !!lead.email);
        if (complet && !lead.postUrl) {
          const r = await inscrireAvecGarde(tx, {
            organisationId: ctx.organisationId,
            campagneId,
            contactId,
            listId: listeMembre,
          });
          return r.inscrit ? ({ type: 'inscrit', enVerif } as const) : ({ type: 'refuse', motif: r.motif } as const);
        }
        await creerDemandeAjout(tx, {
          organisationId: ctx.organisationId,
          campagneId,
          contactId,
          listId: options.listeFichier ?? null,
          linkedinUrl: url,
          postUrl: lead.postUrl ?? null,
          lireProfil: !prenomConnu,
          creePar: ctx.utilisateurId,
        });
        return { type: 'demande', enVerif } as const;
      });
    // Un lead qui echoue ne fait pas tomber le lot : une violation d'unicite (un autre appel a cree la fiche entre
    // la lecture et l'ecriture) est rejouee UNE fois, la relecture trouvant alors la fiche ; toute autre erreur est
    // rendue dans `erreurs`, et les leads suivants sont traites.
    let issue: Awaited<ReturnType<typeof unLead>>;
    try {
      try {
        issue = await unLead();
      } catch (err) {
        if ((err as { code?: string }).code !== '23505') throw err;
        issue = await unLead();
      }
    } catch (err) {
      const pgErr = err as { code?: unknown; constraint?: unknown };
      resultat.erreurs.push({
        cle,
        message: err instanceof Error ? err.message : String(err),
        code: typeof pgErr.code === 'string' ? pgErr.code : undefined,
        contrainte: typeof pgErr.constraint === 'string' ? pgErr.constraint : undefined,
      });
      continue;
    }
    if (issue.type === 'inscrit' || issue.type === 'demande') {
      if (issue.type === 'inscrit') resultat.inscrits += 1;
      else resultat.enAttente += 1;
      if (issue.enVerif) enVerification.add(issue.enVerif);
    } else {
      // Le contact a bascule entre l'apercu et l'INSERT (ou une inscription est apparue) : la garde a refuse.
      const classe: ClasseApercu =
        issue.motif === 'ne_plus_contacter' || issue.motif === 'exclusion'
          ? { etat: 'refuse', motif: issue.motif }
          : issue.motif === 'deja_ailleurs' && ligne.classe.etat === 'deja_ailleurs'
            ? ligne.classe
            : { etat: 'deja_ici' };
      resultat.ignores.push({ cle, classe });
    }
  }
  if (verifier) {
    resultat.adressesEnVerification = enVerification.size;
    if (enVerification.size > 0) {
      const { plafondJour } = await lireVerificationAdresses(ctx);
      resultat.delaiVerificationJours = delaiVerificationJours(enVerification.size, plafondJour);
    }
  }
  return resultat;
}

/** Visites de profil laissées à la collecte et à l'envoi : la lecture manuelle ne mange jamais cette réserve. Source unique, le worker l'importe d'ici. */
export const RESERVE_VISITES_AJOUT_MANUEL = 20;
/** Visites que coûte la lecture d'UNE personne : résolution d'une adresse à URN, puis la page du profil. Source unique, le worker l'importe d'ici. */
export const VISITES_PAR_PERSONNE = 2;
const JOUR_MS = 24 * 60 * 60 * 1000;

/** Profils que la réserve laisse lire : visites libres (plafond - visites - réserve) divisées par le coût d'une personne. Pure. */
export function lecturesProfilRestantesDe(plafond: number, visites: number): number {
  return Math.floor(Math.max(0, plafond - visites - RESERVE_VISITES_AJOUT_MANUEL) / VISITES_PAR_PERSONNE);
}

/**
 * Profils que la lecture manuelle peut encore lire : plafond hebdomadaire, moins les visites de la fenêtre glissante
 * de sept jours (comptées comme le worker), moins la réserve, en personnes (`VISITES_PAR_PERSONNE` visites chacune).
 */
export async function lecturesProfilRestantes(ctx: Contexte): Promise<number> {
  exiger(ctx, 'viewer');
  const [plafond, visites] = await Promise.all([
    lirePlafondLinkedIn(ctx, 'linkedin_visites_profil_par_semaine'),
    compterVisitesProfilLinkedIn(ctx, new Date(Date.now() - 7 * JOUR_MS)),
  ]);
  return lecturesProfilRestantesDe(plafond, visites);
}

export type DemandeAjout = {
  id: string;
  cle: string | null;
  status: 'en_attente' | 'echec' | 'refuse';
  motif: string | null;
  tentatives: number;
  postUrl: string | null;
  lireProfil: boolean;
  createdAt: string;
};

/** Les demandes d'une campagne qui ne sont pas inscrites (en attente, échec, refus), la plus récente d'abord. */
export async function listerDemandesAjout(ctx: Contexte, campagneId: string): Promise<DemandeAjout[]> {
  exiger(ctx, 'viewer');
  const { campagneId: id } = valider(z.object({ campagneId: z.string().uuid() }), { campagneId });
  const res = await ctx.ex.query<{
    id: string;
    cle: string | null;
    status: DemandeAjout['status'];
    motif: string | null;
    tentatives: number;
    post_url: string | null;
    lire_profil: boolean;
    created_at: Date | string;
  }>(
    `select am.id, coalesce(am.linkedin_url, lower(ct.email)) as cle, am.status, am.motif, am.tentatives,
            am.post_url, am.lire_profil, am.created_at /* jr:ajout_demandes_lister */
       from ajouts_manuels am
       left join contacts ct on ct.id = am.contact_id and ct.organization_id = am.organization_id
      where am.organization_id = $1 and am.campaign_id = $2 and am.status in ('en_attente', 'echec', 'refuse')
      order by am.created_at desc, am.id`,
    [ctx.organisationId, id],
  );
  return res.rows.map((r) => ({
    id: r.id,
    cle: r.cle,
    status: r.status,
    motif: r.motif,
    tentatives: r.tentatives,
    postUrl: r.post_url,
    lireProfil: r.lire_profil,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}

/**
 * Retire une demande en échec ou refusée. Une demande en attente n'est pas retirable (le worker la traite) : refus
 * typé. Le contact est conservé. Filtrée par organisation ET campagne : l'identifiant d'une autre organisation ou campagne est « introuvable ».
 */
export async function retirerDemandeAjout(
  ctx: Contexte,
  campagneId: string,
  demandeId: string,
): Promise<{ retiree: true } | { retiree: false; motif: 'en_attente' | 'introuvable' }> {
  exiger(ctx, 'operator');
  const { demandeId: id, campagneId: camp } = valider(
    z.object({ campagneId: z.string().uuid(), demandeId: z.string().uuid() }),
    { campagneId, demandeId },
  );
  const del = await ctx.ex.query(
    `delete from ajouts_manuels /* jr:ajout_demande_retirer */
      where id = $1 and organization_id = $2 and campaign_id = $3 and status in ('echec', 'refuse')`,
    [id, ctx.organisationId, camp],
  );
  if (del.rowCount === 1) return { retiree: true };
  const reste = await ctx.ex.query<{ status: string }>(
    `select status from ajouts_manuels where id = $1 and organization_id = $2 and campaign_id = $3`,
    [id, ctx.organisationId, camp],
  );
  return { retiree: false, motif: reste.rows[0]?.status === 'en_attente' ? 'en_attente' : 'introuvable' };
}
