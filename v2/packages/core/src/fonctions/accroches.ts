/**
 * Accroche IA : ce que le séquenceur fait d'une accroche pas encore écrite.
 *
 * Une étape dont le corps utilise `{{accroche_ia}}` ne part pas tant que son accroche n'est pas
 * `written`. Elle est bloquée `accroche_en_attente` (et non `missing_variable`, qui est un
 * cul-de-sac : personne ne relâche une variable manquante), puis relâchée à l'écriture.
 */
import type { Executeur } from '../executeur.js';
import { utiliseAccroche } from '../messages/variables.js';
import { sqlEtatApresDeblocage } from '../sequencer/approbation.js';

/**
 * Vrai si le corps utilise `{{accroche_ia}}` et que l'accroche de l'inscription est en attente.
 *
 * Une ligne absente est créée `pending` (idempotent) : c'est ce qui met l'inscription dans la file
 * d'écriture. `refused`, `guard_failed` et `failed` rendent faux : l'accroche n'arrivera pas, la
 * variable reste alors réellement manquante et l'action finit `missing_variable`, nommée.
 * Une campagne dont le corps n'utilise pas la variable ne lit ni n'écrit rien.
 */
export async function accrocheEnAttentePour(
  ex: Executeur,
  organisationId: string,
  enrollmentId: string,
  corps: string,
): Promise<boolean> {
  if (!utiliseAccroche(corps)) return false;
  await ex.query(
    `insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status) /* jr:accroche_creer_pending */
     select e.organization_id, e.id, e.contact_id, e.campaign_id, 'pending'
       from enrollments e
      where e.id = $2 and e.organization_id = $1
     on conflict (enrollment_id) do nothing`,
    [organisationId, enrollmentId],
  );
  const res = await ex.query<{ status: string }>(
    `select status from accroches where enrollment_id = $2 and organization_id = $1 /* jr:accroche_statut */`,
    [organisationId, enrollmentId],
  );
  return res.rows[0]?.status === 'pending';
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
