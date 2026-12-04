/**
 * Accroche IA : ce que le séquenceur fait d'une accroche pas encore écrite.
 *
 * Une étape dont le corps utilise `{{accroche_ia}}` ne part pas tant que son accroche n'est pas
 * `written`. Elle est bloquée `accroche_en_attente` (et non `missing_variable`, qui est un
 * cul-de-sac : personne ne relâche une variable manquante), puis relâchée à l'écriture.
 */
import type { Executeur } from '../executeur.js';
import { sqlEtatApresDeblocage } from '../sequencer/approbation.js';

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
