/**
 * Accroche IA : ce que le séquenceur fait d'une accroche pas encore écrite.
 *
 * Une étape dont le corps utilise `{{accroche_ia}}` ne part pas tant que son accroche n'est pas
 * `written`. Elle est bloquée `accroche_en_attente` (et non `missing_variable`, qui est un
 * cul-de-sac : personne ne relâche une variable manquante), puis relâchée à l'écriture.
 */
import type { Executeur } from '../executeur.js';
import { sqlEtatApresDeblocage } from '../sequencer/approbation.js';
import type { Angle, Famille } from '../accroche/types.js';
import { EXEMPLES_OPERATEUR_MAX } from '../accroche/consigne.js';
import type { CompteAngle } from '../accroche/apprentissage.js';
import { CLE_TON_REGLES, fuseauDeLOrganisation } from './plafonds.js';
import { categorieDeTranche } from './taille-entreprise.js';
import { utiliseAccroche } from '../messages/variables.js';

/** Statuts réels de la colonne `accroches.status`. */
export type StatutAccroche = 'pending' | 'written' | 'refused' | 'guard_failed' | 'failed';

/** État FRAIS de l'accroche d'une inscription : le statut et, si elle est écrite, son texte. */
export interface EtatAccroche {
  readonly statut: StatutAccroche;
  readonly texte: string | null;
}

/**
 * Lit l'état de l'accroche d'une inscription, en UNE requête, et c'est la source de vérité du rendu :
 * l'appelant en injecte le texte dans ses valeurs avant de calculer les variables manquantes. Une
 * valeur lue plus tôt (jointure du chargement de la ligne) peut être périmée : l'accroche écrite entre
 * les deux ferait passer `accroche_ia` pour manquante, et `missing_variable` est un cul-de-sac.
 *
 * Une ligne absente est créée `pending` (idempotent) : c'est ce qui met l'inscription dans la file
 * d'écriture. `refused`, `guard_failed` et `failed` : l'accroche n'arrivera pas, la variable reste
 * réellement manquante et l'action finit `missing_variable`, nommée. Rend `null` si l'inscription
 * n'existe pas dans l'organisation. L'appelant ne l'invoque que si le gabarit utilise la variable
 * (`utiliseAccroche`) : une campagne sans accroche ne lit ni n'écrit rien.
 */
export async function etatAccrochePour(
  ex: Executeur,
  organisationId: string,
  enrollmentId: string,
): Promise<EtatAccroche | null> {
  const res = await ex.query<{ status: StatutAccroche; text: string | null }>(
    `insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status) /* jr:accroche_etat */
     select e.organization_id, e.id, e.contact_id, e.campaign_id, 'pending'
       from enrollments e
      where e.id = $2 and e.organization_id = $1
     on conflict (enrollment_id) do update set enrollment_id = excluded.enrollment_id
       where accroches.organization_id = excluded.organization_id
     returning status, text`,
    [organisationId, enrollmentId],
  );
  const ligne = res.rows[0];
  return ligne ? { statut: ligne.status, texte: ligne.text } : null;
}

/** Texte à injecter dans `accroche_ia` : seulement une accroche écrite, jamais un blanc. */
export function texteAccrocheEcrite(etat: EtatAccroche | null): string | null {
  if (etat?.statut !== 'written') return null;
  return etat.texte?.trim() || null;
}

/**
 * Relâche les actions que l'accroche d'UNE inscription retenait. Même geste que
 * `relacherLesRetenuesDuPost` (posts.ts) : l'action redevient `scheduled` (ou `pending_approval`
 * si un humain doit l'approuver), `next_action_at` n'est PAS posé, les balayages de rattrapage
 * l'enfilent. Le corps n'est pas gelé à ce stade ; il est re-rendu au départ, avec l'accroche.
 *
 * `block_reason = 'accroche_en_attente'` seul : une action bloquée pour un autre motif ne doit rien
 * à l'accroche, et la relâcher la ferait partir sans que sa cause ait été traitée. Appelée aussi
 * quand l'accroche finit `failed`/`refused` : l'action repart alors, se re-rend, et se bloque
 * `missing_variable` avec `accroche_ia` nommée.
 */
export async function relacherActionsEnAttenteDAccroche(
  ex: Executeur,
  organisationId: string,
  enrollmentId: string,
): Promise<number> {
  const res = await ex.query(
    `update actions a /* jr:relacher_attente_accroche */
        set status = ${sqlEtatApresDeblocage('a', 'camp')},
            block_reason = null, body_frozen_at = null
       from enrollments e
       join campaigns camp on camp.id = e.campaign_id
      where a.enrollment_id = e.id
        and e.organization_id = $1 and a.organization_id = $1
        and a.enrollment_id = $2
        and a.status = 'blocked'
        and a.block_reason = 'accroche_en_attente'
        and a.dispatched_at is null
        and e.status = 'active'`,
    [organisationId, enrollmentId],
  );
  return res.rowCount ?? 0;
}

/**
 * Filet contre la course tick / écriture : le tick lit `pending`, l'écriture finit et relâche,
 * PUIS l'action bloquée est insérée : personne ne la relâcherait plus. Ce balayage relâche toute
 * action `accroche_en_attente` dont l'accroche n'est plus `pending`, toutes organisations (la
 * jointure garde l'organisation cohérente sur l'action, l'inscription et l'accroche).
 */
export async function relacherAttentesResolues(ex: Executeur): Promise<number> {
  const res = await ex.query(
    `update actions a /* jr:relacher_attentes_resolues */
        set status = ${sqlEtatApresDeblocage('a', 'camp')},
            block_reason = null, body_frozen_at = null
       from enrollments e
       join campaigns camp on camp.id = e.campaign_id
       join accroches acc on acc.enrollment_id = e.id and acc.organization_id = e.organization_id
      where a.enrollment_id = e.id
        and a.organization_id = e.organization_id
        and a.status = 'blocked'
        and a.block_reason = 'accroche_en_attente'
        and a.dispatched_at is null
        and e.status = 'active'
        and acc.status <> 'pending'`,
  );
  return res.rowCount ?? 0;
}

/**
 * Les inscriptions COMPTÉES, une ligne par accroche : une inscription compte dès qu'une action dont
 * le modèle (corps ou objet, toute langue de l'étape) utilise `{{accroche_ia}}` est partie
 * (`dispatched_at` non nul) SANS `body_override` (un message retouché à la main ne mesure plus
 * l'accroche) et que l'accroche est `written`. `premier_depart` borne les réponses : une réponse
 * antérieure n'est pas celle de ce message. Même tolérance aux espaces que `utiliseAccroche`.
 * Paramètre `$1` : l'organisation.
 */
const SQL_ACCROCHES_COMPTEES = `
  select acc.id as accroche_id, acc.famille, acc.angle, acc.text, p.enrollment_id,
         exists (
           select 1
             from actions a2
             join outcomes o on o.action_id = a2.id
            where a2.enrollment_id = p.enrollment_id
              and a2.organization_id = $1
              and o.type = 'replied'
              and o.occurred_at > p.premier_depart
         ) as repondu
    from (
      select a.enrollment_id, min(a.dispatched_at) as premier_depart
        from actions a
        join sequence_steps s on s.id = a.step_id
       where a.organization_id = $1
         and a.dispatched_at is not null
         and a.body_override is null
         and exists (
           select 1
             from message_templates t
            where t.organization_id = $1
              and (t.id = s.template_parent_id or t.parent_id = s.template_parent_id)
              and (t.body ~* '\\{\\{\\s*accroche_ia\\s*(\\|[^}]*)?\\}\\}'
                   or coalesce(t.subject, '') ~* '\\{\\{\\s*accroche_ia\\s*(\\|[^}]*)?\\}\\}')
         )
       group by a.enrollment_id
    ) p
    join accroches acc on acc.enrollment_id = p.enrollment_id
                      and acc.organization_id = $1
                      and acc.status = 'written'
                      and acc.famille is not null
                      and acc.angle is not null`;

/**
 * Envois et réponses par famille et par angle, pour l'apprentissage du choix de l'angle et pour
 * l'écran « Ton des messages ». Une inscription distincte compte une fois ; les accroches
 * d'exploration comptent comme les autres.
 */
export async function lireComptesAngles(ex: Executeur, organisationId: string): Promise<CompteAngle[]> {
  const res = await ex.query<{ famille: Famille; angle: Angle; envois: number; reponses: number }>(
    `select c.famille, c.angle, count(*)::int as envois, (count(*) filter (where c.repondu))::int as reponses
       from (${SQL_ACCROCHES_COMPTEES}) c /* jr:comptes_angles */
      group by c.famille, c.angle
      order by c.famille, c.angle`,
    [organisationId],
  );
  return res.rows.map((r) => ({ famille: r.famille, angle: r.angle, envois: r.envois, reponses: r.reponses }));
}

/**
 * Fait de chaque accroche comptée qui a obtenu une réponse un exemple appris. `accroche_id` est
 * unique : rejouer ne crée rien de plus. Un texte vide ou plus long que la colonne (1000) est écarté
 * plutôt que de faire échouer tout le lot. Rend le nombre d'exemples créés.
 */
export async function apprendreExemples(ex: Executeur, organisationId: string): Promise<number> {
  const res = await ex.query(
    `insert into ton_exemples (organization_id, body, origin, accroche_id) /* jr:apprendre_exemples */
     select $1, btrim(c.text), 'learned', c.accroche_id
       from (${SQL_ACCROCHES_COMPTEES}) c
      where c.repondu
        and btrim(coalesce(c.text, '')) <> ''
        and char_length(btrim(c.text)) <= 1000
     on conflict (accroche_id) do nothing`,
    [organisationId],
  );
  return res.rowCount ?? 0;
}

/** Les exemples qui nourrissent la consigne du modèle : ceux de l'opérateur et ceux appris dans la famille. */
export interface ExemplesPourConsigne {
  /** Corps des exemples de l'opérateur actifs (les `EXEMPLES_OPERATEUR_MAX` plus récents), du plus ancien au plus récent (toutes familles). */
  operateur: string[];
  /** Exemples appris actifs de cette famille, du plus récent au plus ancien. */
  appris: { body: string; angle: Angle; famille: Famille }[];
}

export async function lireExemplesPourConsigne(
  ex: Executeur,
  organisationId: string,
  famille: Famille,
): Promise<ExemplesPourConsigne> {
  const [operateur, appris] = await Promise.all([
    ex.query<{ body: string }>(
      `select body from (
         select body, created_at, id from ton_exemples /* jr:exemples_operateur */
          where organization_id = $1 and origin = 'operator' and active
          order by created_at desc, id desc limit $2
       ) recents
        order by created_at asc, id asc`,
      [organisationId, EXEMPLES_OPERATEUR_MAX],
    ),
    ex.query<{ body: string; angle: Angle; famille: Famille }>(
      `select e.body, acc.angle, acc.famille from ton_exemples e /* jr:exemples_appris */
         join accroches acc on acc.id = e.accroche_id and acc.organization_id = e.organization_id
        where e.organization_id = $1 and e.origin = 'learned' and e.active
          and acc.famille = $2 and acc.angle is not null
        order by e.created_at desc, e.id desc`,
      [organisationId, famille],
    ),
  ]);
  return {
    operateur: operateur.rows.map((r) => r.body),
    appris: appris.rows.map((r) => ({ body: r.body, angle: r.angle, famille: r.famille })),
  };
}

// ---------------------------------------------------------------------------
// Écriture en arrière-plan (worker). Chaque requête filtre par organisation :
// le worker utilise la clé de service, la RLS ne le protège pas.
// ---------------------------------------------------------------------------

/** Motif POSIX d'une accroche dans un corps : même tolérance que `utiliseAccroche` (espaces, repli). */
const MOTIF_ACCROCHE_SQL = '\\{\\{\\s*accroche_ia\\s*(\\|[^}]*)?\\}\\}';

/** Suppression active couvrant le contact `c` (même règle que le tick, `hasActiveSuppression`). */
const SQL_SUPPRESSION_ACTIVE = (contact: string, org: string): string => `exists (
          select 1 from suppressions sp
           where sp.organization_id = ${org}
             and (sp.expires_at is null or sp.expires_at > now())
             and (
               (sp.scope = 'email' and sp.value = ${contact}.email) or
               (sp.scope = 'linkedin' and app.url_linkedin_normalisee(sp.value) = app.url_linkedin_normalisee(${contact}.linkedin_url)) or
               (sp.scope = 'account' and sp.value = ${contact}.account_id::text)
             )
        )`;

/**
 * « Écrivable » : le prédicat UNIQUE qui dit si une accroche `pending` peut être écrite maintenant. Inscription
 * active, campagne active, aucune suppression active pour le contact, post du lead pas en attente de relecture.
 * Réutilisé par l'enfilage, l'horloge de 36 h et le contexte de l'écriture : trois lectures du même critère ne
 * peuvent pas diverger. `alias` est celui de la table `accroches` dans la requête appelante.
 */
export function sqlEcrivable(alias: string, opts: { campagneNonArchivee?: boolean } = {}): string {
  // Passage à blanc sur une campagne désignée : brouillon et pause comptent (rien n'est enregistré ni envoyé).
  const statutCampagne = opts.campagneNonArchivee ? `camp_w.status <> 'archived'` : `camp_w.status = 'active'`;
  return `exists (
    select 1
      from enrollments e_w
      join campaigns camp_w on camp_w.id = e_w.campaign_id and camp_w.organization_id = e_w.organization_id
      join contacts c_w on c_w.id = e_w.contact_id and c_w.organization_id = e_w.organization_id
      left join signals sig_w on sig_w.id = e_w.signal_id and sig_w.organization_id = e_w.organization_id
      left join linkedin_posts lp_w on lp_w.id = sig_w.linkedin_post_id and lp_w.organization_id = e_w.organization_id
     where e_w.id = ${alias}.enrollment_id and e_w.organization_id = ${alias}.organization_id
       and e_w.status = 'active' and ${statutCampagne}
       and (lp_w.id is null or lp_w.review_status = 'approved')
       and not ${SQL_SUPPRESSION_ACTIVE('c_w', `${alias}.organization_id`)}
  )`;
}

/** Délai d'écrivabilité au-delà duquel une accroche encore `pending` est abandonnée (spec précision 13 : plus de 24 h). */
export const DELAI_MAX_ACCROCHE_HEURES = 36;

/** Tout ce que l'écriture d'UNE accroche lit sur le lead, en une requête. */
export interface ContexteEcriture {
  readonly statut: StatutAccroche;
  readonly creeeLe: Date;
  /** `sqlEcrivable` : inscription et campagne actives, pas de suppression, post relu. Sinon on ne dépense rien. */
  readonly ecrivable: boolean;
  /** Appels au modèle déjà faits pour cette accroche, toutes exécutions confondues (2 au plus). */
  readonly tentatives: number;
  readonly enrollmentId: string;
  readonly campagneId: string;
  readonly locale: string | null;
  readonly nomOrganisation: string;
  readonly prenom: string | null;
  readonly titre: string | null;
  readonly entreprise: string | null;
  readonly tailleEntreprise: string | null;
  readonly categorieEntreprise: string | null;
  readonly signal: { kind: 'job_posting' | 'appointment' | 'tradeshow'; titre: string | null; date: string | null } | null;
  /** `aucun` : le lead n'a pas de post ; `a_relire` : fiche pas encore approuvée (on attend) ; `relu` : approuvée. */
  readonly post: { etat: 'aucun' } | { etat: 'a_relire' } | { etat: 'relu'; auteur: string | null; sujet: string | null };
}

interface LigneContexte {
  status: StatutAccroche;
  created_at: Date;
  ecrivable: boolean;
  attempts: number;
  enrollment_id: string;
  campaign_id: string;
  locale: string | null;
  org_name: string;
  first_name: string | null;
  job_title: string | null;
  company_name: string | null;
  taille_min: number | null;
  taille_max: number | null;
  signal_kind: string | null;
  signal_title: string | null;
  signal_date: string | null;
  post_id: string | null;
  review_status: string | null;
  post_subject: string | null;
  post_author: string | null;
}

/** La ligne `accroches` lue par le contexte (production). */
const SOURCE_ACCROCHE = 'accroches acc';
/**
 * Passage à blanc : une ligne virtuelle `pending`, sans tentative, pour l'inscription `$2`. Même forme que la table
 * `accroches` pour les colonnes que la requête lit, donc la MÊME requête sert aux deux (aucune copie du SQL).
 * La jointure sur `enrollments` filtre l'organisation : une inscription d'une autre organisation ne rend rien.
 */
const SOURCE_ESSAI = `(select e0.id as id, e0.id as enrollment_id, e0.organization_id, 'pending'::text as status,
                              e0.started_at as created_at, 0::int as attempts
                         from enrollments e0
                        where e0.id = $2 and e0.organization_id = $1) acc`;

async function lireContexte(
  ex: Executeur,
  organisationId: string,
  id: string,
  source: string,
  opts: { campagneNonArchivee?: boolean } = {},
): Promise<ContexteEcriture | null> {
  const res = await ex.query<LigneContexte>(
    `select acc.status, acc.created_at, acc.attempts, acc.enrollment_id, ${sqlEcrivable('acc', opts)} as ecrivable,
            e.campaign_id, org.name as org_name,
            c.locale, c.first_name, c.job_title,
            a.name as company_name, a.taille_tranche_min as taille_min, a.taille_tranche_max as taille_max,
            sig.kind::text as signal_kind, sig.title as signal_title,
            to_char(sig.occurred_at, 'YYYY-MM-DD') as signal_date,
            lp.id as post_id, lp.review_status, lp.subject as post_subject, lp.author_display_name as post_author
       from ${source} /* jr:accroche_contexte */
       join enrollments e on e.id = acc.enrollment_id and e.organization_id = acc.organization_id
       join organizations org on org.id = acc.organization_id
       join contacts c on c.id = e.contact_id and c.organization_id = e.organization_id
       left join accounts a on a.id = c.account_id and a.organization_id = e.organization_id
       left join signals sig on sig.id = e.signal_id and sig.organization_id = e.organization_id
       left join linkedin_posts lp on lp.id = sig.linkedin_post_id and lp.organization_id = e.organization_id
      where acc.id = $2 and acc.organization_id = $1`,
    [organisationId, id],
  );
  const l = res.rows[0];
  if (!l) return null;
  const kindsConnus = ['job_posting', 'appointment', 'tradeshow'] as const;
  const kind = kindsConnus.find((k) => k === l.signal_kind);
  const post: ContexteEcriture['post'] =
    l.post_id === null
      ? { etat: 'aucun' }
      : l.review_status === 'approved'
        ? { etat: 'relu', auteur: l.post_author, sujet: l.post_subject }
        : { etat: 'a_relire' };
  const tranche = l.taille_min === null ? null : { min: l.taille_min, max: l.taille_max };
  return {
    statut: l.status,
    creeeLe: l.created_at,
    ecrivable: l.ecrivable,
    tentatives: l.attempts,
    enrollmentId: l.enrollment_id,
    campagneId: l.campaign_id,
    locale: l.locale,
    nomOrganisation: l.org_name,
    prenom: l.first_name,
    titre: l.job_title,
    entreprise: l.company_name,
    tailleEntreprise: tranche ? (tranche.max === null ? `${tranche.min}+` : `${tranche.min}-${tranche.max}`) : null,
    categorieEntreprise: tranche ? categorieDeTranche(tranche) : null,
    signal: kind ? { kind, titre: l.signal_title, date: l.signal_date } : null,
    post,
  };
}

export async function lireContexteEcriture(ex: Executeur, organisationId: string, accrocheId: string): Promise<ContexteEcriture | null> {
  return lireContexte(ex, organisationId, accrocheId, SOURCE_ACCROCHE);
}

/**
 * Le contexte d'écriture d'une inscription, SANS ligne `accroches` : `statut = 'pending'`, `tentatives = 0`.
 * Sert au passage à blanc, qui n'enregistre rien. `null` si l'inscription n'est pas à l'organisation.
 */
export async function lireContexteEssai(ex: Executeur, organisationId: string, enrollmentId: string): Promise<ContexteEcriture | null> {
  return lireContexte(ex, organisationId, enrollmentId, SOURCE_ESSAI, { campagneNonArchivee: true });
}

/**
 * Les inscriptions à passer à blanc : écrivables (même prédicat que l'écriture), les plus récentes d'abord. Lecture seule.
 *
 * Sans `campagneId` : dans une campagne ACTIVE dont une étape utilise la variable. Avec : dans cette campagne, quel que
 * soit son statut sauf archivée (brouillon et pause servent à la recette avant l'activation), sans exiger que la variable
 * soit déjà dans un modèle (le passage à blanc prend alors la première étape à message, voir `lirePremiereEtapeAMessage`).
 */
export async function lireInscriptionsPourEssai(
  ex: Executeur,
  organisationId: string,
  nombre: number,
  campagneId?: string,
): Promise<{ enrollmentId: string; contactId: string }[]> {
  const res = await ex.query<{ enrollment_id: string; contact_id: string }>(
    `select acc.enrollment_id, acc.contact_id /* jr:accroche_essai_inscriptions */
       from (select e.id as enrollment_id, e.organization_id, e.contact_id, e.campaign_id, e.started_at
               from enrollments e where e.organization_id = $1) acc
      where ${campagneId ? `acc.campaign_id = $3::uuid and ${sqlEcrivable('acc', { campagneNonArchivee: true })}` : `${sqlEcrivable('acc')} and ${sqlCampagneUtiliseAccroche('acc')}`}
      order by acc.started_at desc, acc.enrollment_id
      limit $2`,
    campagneId ? [organisationId, nombre, campagneId] : [organisationId, nombre],
  );
  return res.rows.map((r) => ({ enrollmentId: r.enrollment_id, contactId: r.contact_id }));
}

/** La personne choisie pour « Voir un exemple » : de quoi l'afficher, jamais le nom de famille entier. */
export interface CandidatExemple {
  readonly enrollmentId: string;
  readonly prenom: string | null;
  /** Première lettre de `last_name`, majuscule. */
  readonly initialeNom: string | null;
  readonly titre: string | null;
  readonly entreprise: string | null;
  readonly campagneNom: string;
  readonly memeCampagne: boolean;
}

interface LigneCandidat {
  enrollment_id: string;
  first_name: string | null;
  initiale_nom: string | null;
  job_title: string | null;
  company_name: string | null;
  campaign_name: string;
}

/**
 * Une personne réelle pour l'exemple d'accroche : écrivable (même prédicat que l'écriture, campagne non archivée),
 * hors `exclure`, tirée au hasard parmi les 50 inscriptions les plus récentes. D'abord la campagne éditée ; si elle
 * n'en offre aucune, les autres campagnes de l'organisation. Lecture seule, toujours filtrée par organisation.
 */
export async function lireCandidatExemple(
  ex: Executeur,
  organisationId: string,
  campagneId: string,
  exclure: readonly string[],
  alea: () => number,
): Promise<CandidatExemple | null> {
  const lire = async (memeCampagne: boolean): Promise<CandidatExemple | null> => {
    const res = await ex.query<LigneCandidat>(
      `select acc.enrollment_id, c.first_name, upper(left(c.last_name, 1)) as initiale_nom,
              c.job_title, a.name as company_name, camp.name as campaign_name /* jr:accroche_exemple_candidat */
         from (select e.id as enrollment_id, e.organization_id, e.contact_id, e.campaign_id, e.started_at
                 from enrollments e
                where e.organization_id = $1
                  and not (e.id = any($2::uuid[]))
                  and e.campaign_id ${memeCampagne ? '=' : '<>'} $3::uuid) acc
         join campaigns camp on camp.id = acc.campaign_id and camp.organization_id = acc.organization_id
         join contacts c on c.id = acc.contact_id and c.organization_id = acc.organization_id
         left join accounts a on a.id = c.account_id and a.organization_id = acc.organization_id
        where ${sqlEcrivable('acc', { campagneNonArchivee: true })}
        order by acc.started_at desc, acc.enrollment_id
        limit 50`,
      [organisationId, [...exclure], campagneId],
    );
    if (res.rows.length === 0) return null;
    const r = res.rows[Math.min(res.rows.length - 1, Math.floor(alea() * res.rows.length))];
    if (!r) return null;
    return {
      enrollmentId: r.enrollment_id,
      prenom: r.first_name,
      initialeNom: r.initiale_nom || null,
      titre: r.job_title,
      entreprise: r.company_name,
      campagneNom: r.campaign_name,
      memeCampagne,
    };
  };
  return (await lire(true)) ?? (await lire(false));
}

/**
 * Passage à blanc d'une campagne dont aucune étape n'utilise encore la variable : la première étape à message (email,
 * message ou invitation LinkedIn), variante de la langue du contact, sert de modèle. `dansLeCorps` reste faux : le
 * plafond est celui des autres canaux (280), pas celui d'une invitation.
 */
export async function lirePremiereEtapeAMessage(
  ex: Executeur,
  organisationId: string,
  campagneId: string,
  locale: string | null,
): Promise<EtapeAvecAccroche | null> {
  const res = await ex.query<{ position: number; channel: string; body: string }>(
    `select s.position, s.channel::text as channel, t.body /* jr:accroche_premiere_etape */
       from sequence_steps s
       join campaigns camp on camp.id = s.campaign_id and camp.organization_id = $1
       join lateral (
         select t.body from message_templates t
          where t.organization_id = $1
            and (t.id = s.template_parent_id or t.parent_id = s.template_parent_id)
            and t.is_active
            and ($3::text is null or t.locale = $3)
          order by t.version desc limit 1
       ) t on true
      where s.campaign_id = $2 and s.channel in ('email', 'linkedin_message', 'linkedin_invite')
      order by s.position
      limit 1`,
    [organisationId, campagneId, locale],
  );
  const r = res.rows[0];
  return r ? { position: r.position, canal: r.channel, corps: r.body, dansLeCorps: false } : null;
}

/** Une étape de la campagne dont le modèle (variante de la langue du contact) utilise `{{accroche_ia}}`. */
export interface EtapeAvecAccroche {
  readonly position: number;
  readonly canal: string;
  readonly corps: string;
  /** La variable est dans le corps (pas seulement dans l'objet) : seul ce cas pèse sur le plafond d'une invitation. */
  readonly dansLeCorps: boolean;
}

/**
 * Les étapes qui utilisent la variable (corps OU objet), par position croissante. Variante de langue : même règle que
 * `resolveTemplate` du worker (version active de la locale du contact ; sans locale, la dernière active).
 * Une étape sans variante pour la langue n'apparaît pas : le tick la bloque `missing_locale`.
 */
export async function lireEtapesAvecAccroche(
  ex: Executeur,
  organisationId: string,
  campagneId: string,
  locale: string | null,
): Promise<EtapeAvecAccroche[]> {
  const res = await ex.query<{ position: number; channel: string; body: string; subject: string | null }>(
    `select s.position, s.channel::text as channel, t.body, t.subject /* jr:accroche_etapes */
       from sequence_steps s
       join campaigns camp on camp.id = s.campaign_id and camp.organization_id = $1
       join lateral (
         select t.body, t.subject from message_templates t
          where t.organization_id = $1
            and (t.id = s.template_parent_id or t.parent_id = s.template_parent_id)
            and t.is_active
            and ($3::text is null or t.locale = $3)
          order by t.version desc limit 1
       ) t on true
      where s.campaign_id = $2
      order by s.position`,
    [organisationId, campagneId, locale],
  );
  return res.rows
    .filter((r) => utiliseAccroche(r.body) || utiliseAccroche(r.subject ?? ''))
    .map((r) => ({ position: r.position, canal: r.channel, corps: r.body, dansLeCorps: utiliseAccroche(r.body) }));
}

/** Les règles de style de l'opérateur (texte libre, vide par défaut). */
export async function lireReglesDeTon(ex: Executeur, organisationId: string): Promise<string> {
  const res = await ex.query<{ value: unknown }>(
    `select value from organization_settings where organization_id = $1 and key = $2 /* jr:ton_regles */`,
    [organisationId, CLE_TON_REGLES],
  );
  const brut = res.rows[0]?.value;
  return typeof brut === 'string' ? brut : '';
}

/** Compte un appel au modèle réellement fait (pas un report pour crédit). */
export async function compterTentativeAccroche(ex: Executeur, organisationId: string, accrocheId: string): Promise<void> {
  await ex.query(
    `update accroches set attempts = attempts + 1, updated_at = now() /* jr:accroche_tentative */
      where id = $2 and organization_id = $1 and status = 'pending'`,
    [organisationId, accrocheId],
  );
}

/** Crédit du jour épuisé : rien d'autre ne change que l'heure du prochain essai, le début du lendemain (fuseau de l'organisation). */
export async function repousserAccrocheAuLendemain(ex: Executeur, organisationId: string, accrocheId: string): Promise<void> {
  const fuseau = await fuseauDeLOrganisation(ex, organisationId);
  await ex.query(
    `update accroches /* jr:accroche_repousser */
        set next_attempt_at = (((now() at time zone $3)::date + 1)::timestamp at time zone $3), updated_at = now()
      where id = $2 and organization_id = $1 and status = 'pending'`,
    [organisationId, accrocheId, fuseau],
  );
}

/** Erreur technique du modèle : nouvel essai dans `minutes`, sans rien dire d'autre (la tentative est déjà comptée). */
export async function repousserAccrocheDansMinutes(
  ex: Executeur,
  organisationId: string,
  accrocheId: string,
  minutes: number,
): Promise<void> {
  await ex.query(
    `update accroches set next_attempt_at = now() + make_interval(mins => $3), updated_at = now() /* jr:accroche_repousser_minutes */
      where id = $2 and organization_id = $1 and status = 'pending'`,
    [organisationId, accrocheId, minutes],
  );
}

export type StatutTerminalAccroche = Exclude<StatutAccroche, 'pending'>;

/** Issue terminale sans texte : `refused`, `guard_failed` ou `failed`, avec son motif. Ne touche qu'une ligne encore `pending`. */
export async function terminerAccrocheSansTexte(
  ex: Executeur,
  organisationId: string,
  accrocheId: string,
  statut: Exclude<StatutTerminalAccroche, 'written'>,
  motif: string,
  extra: { angle?: Angle | null; famille: Famille | null; model: string | null } = { famille: null, model: null },
): Promise<boolean> {
  const res = await ex.query(
    `update accroches /* jr:accroche_terminer */
        set status = $3, error = $4, famille = $5, angle = $6, model = $7, next_attempt_at = null, updated_at = now()
      where id = $2 and organization_id = $1 and status = 'pending'`,
    [organisationId, accrocheId, statut, motif, extra.famille, extra.angle ?? null, extra.model],
  );
  return (res.rowCount ?? 0) > 0;
}

export interface AccrocheEcrite {
  readonly angle: Angle;
  readonly famille: Famille;
  readonly texte: string;
  readonly sources: { champ: string; valeur: string }[];
  readonly exploration: boolean;
  readonly modele: string;
}

export async function ecrireAccroche(ex: Executeur, organisationId: string, accrocheId: string, a: AccrocheEcrite): Promise<boolean> {
  const res = await ex.query(
    `update accroches /* jr:accroche_ecrire */
        set status = 'written', angle = $3, famille = $4, text = $5, sources = $6::jsonb, explored = $7, model = $8,
            error = null, next_attempt_at = null, written_at = now(), updated_at = now()
      where id = $2 and organization_id = $1 and status = 'pending'`,
    [organisationId, accrocheId, a.angle, a.famille, a.texte, JSON.stringify(a.sources), a.exploration, a.modele],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Une étape de la campagne de l'inscription `alias` a une variante active qui utilise la variable (corps ou objet). */
function sqlCampagneUtiliseAccroche(alias: string): string {
  return `exists (
          select 1
            from sequence_steps s
            join message_templates t on t.organization_id = ${alias}.organization_id
                                    and (t.id = s.template_parent_id or t.parent_id = s.template_parent_id)
           where s.campaign_id = ${alias}.campaign_id and t.is_active
             and (t.body ~* '${MOTIF_ACCROCHE_SQL}' or coalesce(t.subject, '') ~* '${MOTIF_ACCROCHE_SQL}')
        )`;
}

/**
 * Comme `sqlCampagneUtiliseAccroche`, mais seulement pour une étape de rang >= `current_step` de l'inscription `alias`
 * (`position` n'est pas un rang : le rang est `row_number() - 1` sur la campagne, comme `order by position offset current_step`).
 * Une étape déjà passée ne rendra plus jamais son accroche : l'écrire dépenserait le crédit partagé pour rien.
 */
function sqlEtapeAVenirUtiliseAccroche(alias: string): string {
  return `exists (
          select 1
            from (select s0.template_parent_id,
                         row_number() over (order by s0.position) - 1 as rang
                    from sequence_steps s0
                   where s0.campaign_id = ${alias}.campaign_id) s
            join message_templates t on t.organization_id = ${alias}.organization_id
                                    and (t.id = s.template_parent_id or t.parent_id = s.template_parent_id)
           where s.rang >= ${alias}.current_step and t.is_active
             and (t.body ~* '${MOTIF_ACCROCHE_SQL}' or coalesce(t.subject, '') ~* '${MOTIF_ACCROCHE_SQL}')
        )`;
}

/**
 * Crée la ligne `pending` de chaque inscription ACTIVE d'une campagne ACTIVE dont une étape À VENIR (rang >= current_step)
 * utilise la variable (variante active, toute langue), sans ligne et sans suppression active pour le contact.
 * Idempotent (`on conflict do nothing`). Toutes organisations : chaque ligne porte celle de l'inscription.
 */
export async function creerAccrochesManquantes(ex: Executeur): Promise<number> {
  const res = await ex.query(
    `insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status) /* jr:accroche_creer_manquantes */
     select e.organization_id, e.id, e.contact_id, e.campaign_id, 'pending'
       from enrollments e
       join campaigns camp on camp.id = e.campaign_id and camp.organization_id = e.organization_id
       join contacts c on c.id = e.contact_id and c.organization_id = e.organization_id
      where e.status = 'active' and camp.status = 'active'
        and ${sqlEtapeAVenirUtiliseAccroche('e')}
        and not exists (
          select 1 from suppressions sp
           where sp.organization_id = e.organization_id
             and (sp.expires_at is null or sp.expires_at > now())
             and (
               (sp.scope = 'email' and sp.value = c.email) or
               (sp.scope = 'linkedin' and app.url_linkedin_normalisee(sp.value) = app.url_linkedin_normalisee(c.linkedin_url)) or
               (sp.scope = 'account' and sp.value = c.account_id::text)
             )
        )
     on conflict (enrollment_id) do nothing`,
  );
  return res.rowCount ?? 0;
}

/** Les accroches `pending` à enfiler : écrivables (le reste ne dépense rien et encombrerait la file) et dont l'heure d'essai est passée ou absente. */
export async function lireAccrochesAEnfiler(ex: Executeur): Promise<{ id: string; organisationId: string }[]> {
  const res = await ex.query<{ id: string; organization_id: string }>(
    `select id, organization_id from accroches /* jr:accroche_a_enfiler */
      where status = 'pending' and (next_attempt_at is null or next_attempt_at <= now())
        and ${sqlEcrivable('accroches')}
      order by created_at asc
      limit 500`,
  );
  return res.rows.map((r) => ({ id: r.id, organisationId: r.organization_id }));
}

/**
 * Tient `ecrivable_depuis` à jour : posée (`now()`) sur les `pending` écrivables où elle est nulle, remise à nul sur
 * les `pending` qui ne le sont plus. `updated_at` ne bouge que si la valeur change. Rend le nombre de lignes touchées.
 */
export async function majHorlogeEcrivable(ex: Executeur): Promise<number> {
  const pose = await ex.query(
    `update accroches set ecrivable_depuis = now(), updated_at = now() /* jr:accroche_horloge_pose */
      where status = 'pending' and ecrivable_depuis is null and ${sqlEcrivable('accroches')}`,
  );
  const retire = await ex.query(
    `update accroches set ecrivable_depuis = null, updated_at = now() /* jr:accroche_horloge_retire */
      where status = 'pending' and ecrivable_depuis is not null and not ${sqlEcrivable('accroches')}`,
  );
  return (pose.rowCount ?? 0) + (retire.rowCount ?? 0);
}

/**
 * Garde de temps : une accroche `pending` écrivable depuis plus de `DELAI_MAX_ACCROCHE_HEURES` h passe `failed`
 * (`delai_depasse`). L'horloge (`ecrivable_depuis`) ne tourne que pendant l'écrivabilité : une pause de campagne
 * ne condamne personne, et à la reprise le délai repart de zéro. Rend les inscriptions concernées : l'appelant relâche leurs actions bloquées.
 */
export async function expirerAccrochesEnAttente(ex: Executeur): Promise<{ organisationId: string; enrollmentId: string }[]> {
  const res = await ex.query<{ organization_id: string; enrollment_id: string }>(
    `update accroches /* jr:accroche_expirer */
        set status = 'failed', error = 'delai_depasse', next_attempt_at = null, updated_at = now()
      where status = 'pending' and ecrivable_depuis < now() - make_interval(hours => $1)
      returning organization_id, enrollment_id`,
    [DELAI_MAX_ACCROCHE_HEURES],
  );
  return res.rows.map((r) => ({ organisationId: r.organization_id, enrollmentId: r.enrollment_id }));
}

/** Organisations qui ont au moins une accroche écrite : celles dont on matérialise les exemples appris. */
export async function organisationsAvecAccroches(ex: Executeur): Promise<string[]> {
  const res = await ex.query<{ organization_id: string }>(
    `select distinct organization_id from accroches where status = 'written' /* jr:accroche_organisations */`,
  );
  return res.rows.map((r) => r.organization_id);
}
