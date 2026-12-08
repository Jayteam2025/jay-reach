/**
 * Verrou de séquence partagé (#219).
 *
 * Supprimer une étape d'une campagne lancée décale `enrollments.current_step` (un rang, pas un
 * identifiant). Tout écrivain de `current_step`, ou toute pause posée sur un rang, doit donc être
 * sérialisé avec cette suppression : il prend ce verrou, PUIS relit l'état (rang, étapes) et
 * n'écrit rien de périmé.
 *
 * `FOR KEY SHARE` sur la ligne de la campagne : compatible avec les autres écrivains (ticks,
 * insertions par clé étrangère, changements de statut de campagne), incompatible avec le
 * `FOR UPDATE` de la suppression. Jamais `FOR SHARE` ni `FOR NO KEY UPDATE`.
 *
 * Règles d'emploi :
 *  - premier verrou de la transaction, appelé seulement dans `dansUneTransaction(pool, ...)` ;
 *  - tout ce qui suit passe par le MÊME `tx` (jamais par le pool : la transaction s'attendrait
 *    elle-même côté Node, sans que Postgres voie d'interblocage) ;
 *  - toute lecture de rang se fait APRÈS le verrou (nouvel instantané en READ COMMITTED) ;
 *  - jamais tenu pendant un appel réseau (fournisseur, LinkedIn).
 */
import type { Executeur } from '../executeur.js';

export const SQL_VERROUILLER_SEQUENCE = `select 1 from campaigns /* jr:sequence_verrou_partage */
  where id = $1 and organization_id = $2 for key share`;

/** Rend false quand la campagne n'existe plus (ou n'est pas de cette organisation) : rien à écrire. */
export async function verrouillerSequence(tx: Executeur, campagneId: string, organisationId: string): Promise<boolean> {
  const res = await tx.query(SQL_VERROUILLER_SEQUENCE, [campagneId, organisationId]);
  return (res.rowCount ?? 0) > 0;
}
