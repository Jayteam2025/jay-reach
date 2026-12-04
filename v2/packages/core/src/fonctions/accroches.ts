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
import type { CompteAngle } from '../accroche/apprentissage.js';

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
  /** Corps des exemples de l'opérateur actifs, du plus ancien au plus récent (toutes familles). */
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
      `select body from ton_exemples /* jr:exemples_operateur */
        where organization_id = $1 and origin = 'operator' and active
        order by created_at asc, id asc`,
      [organisationId],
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
