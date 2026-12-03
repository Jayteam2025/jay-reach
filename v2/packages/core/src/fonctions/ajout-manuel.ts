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
import { normaliserUrlProfil } from './sources.js';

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
  | { etat: 'deja_ailleurs'; campagne: string; depuis: string; contacte: boolean }
  | {
      etat: 'refuse';
      motif: 'ne_plus_contacter' | 'exclusion' | 'a_repondu' | 'url_invalide' | 'sans_identite' | 'prenom_manquant';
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
    select l.i, ct.id, ct.status, ct.account_id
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
        and ((sp.scope = 'email' and l.email is not null and lower(sp.value) = l.email)
          or (sp.scope = 'linkedin' and l.url is not null
              and app.url_linkedin_normalisee(sp.value) = app.url_linkedin_normalisee(l.url))
          or (sp.scope = 'account' and sp.value in (select m.account_id::text from m where m.i = l.i)))
    ) as exclusion_date,
    exists (select 1 from m join enrollments e on e.contact_id = m.id
             where m.i = l.i and e.organization_id = $1::uuid and e.status = 'replied') as a_repondu,
    (select max(coalesce(e.ended_at, e.started_at)) from m join enrollments e on e.contact_id = m.id
      where m.i = l.i and e.organization_id = $1::uuid and e.status = 'replied') as repondu_le,
    exists (select 1 from m join enrollments e on e.contact_id = m.id
             where m.i = l.i and e.organization_id = $1::uuid and e.campaign_id = $2::uuid) as deja_ici,
    ail.nom as ailleurs_campagne, ail.depuis as ailleurs_depuis, ail.contacte as ailleurs_contacte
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
  type Entree = { cle: string; lead: LeadManuel; url: string | null; email: string | null; saisieInvalide: boolean };
  const parCle = new Map<string, Entree>();
  let anonymes = 0;
  for (const lead of leads) {
    const url = lead.linkedinUrl ? cleUrlProfil(lead.linkedinUrl) : null;
    const email = lead.email ? lead.email.toLowerCase() : null;
    const saisieInvalide = !!lead.linkedinUrl && url === null;
    const cle = url ?? email ?? lead.linkedinUrl ?? `#${(anonymes += 1)}`;
    const existant = parCle.get(cle);
    if (existant) {
      existant.lead = fusionner(existant.lead, lead);
      existant.email ??= email;
      existant.saisieInvalide ||= saisieInvalide;
    } else {
      parCle.set(cle, { cle, lead, url, email, saisieInvalide });
    }
  }
  const entrees = [...parCle.values()];

  // Les problemes de saisie passent avant tout : inutile de les lire en base.
  const aClasser = entrees.filter((e) => !e.saisieInvalide && (e.url !== null || (e.email !== null && !!e.lead.prenom)));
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
      };
    } else classe = { etat: 'ajoutable' };
    return { cle: e.cle, lead, classe };
  });

  return { lignes, campagneNommeUnPost };
}
