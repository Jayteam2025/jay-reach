/**
 * La source « Ajouts manuels » d'une campagne, et sa liste.
 *
 * Chaque campagne a au plus UNE source `provider_id = 'manual'` (inactive, jamais planifiée : aucun lanceur
 * ne la prend, ils filtrent tous `provider_id is distinct from 'manual'`) et UNE liste `origin = 'manual'`.
 * L'unicite est portee par deux index uniques partiels (migration 20261203150000) ; le `on conflict do nothing`
 * ci-dessous en tire parti : deux appels simultanes ne creent jamais deux lignes, le perdant relit celle du gagnant.
 */
import { dansUneTransaction } from '../transaction.js';
import { ErreurIntrouvable, exiger, valider, type Contexte } from './contexte.js';
import { z } from 'zod';

export const NOM_SOURCE_MANUELLE = 'Ajouts manuels';
export const FOURNISSEUR_MANUEL = 'manual';

const schemaCampagneId = z.string().uuid();

/** Cree ou retrouve, de facon idempotente et sure en concurrence, la source et la liste manuelles d'une campagne. */
export async function sourceManuelleDeCampagne(
  ctx: Contexte,
  campagneId: string,
): Promise<{ sourceId: string; listId: string }> {
  exiger(ctx, 'operator');
  const id = valider(schemaCampagneId, campagneId);

  return dansUneTransaction(ctx.ex, async (tx) => {
    const campagne = await tx.query(
      `select 1 from campaigns /* jr:manuel_campagne */ where id = $1 and organization_id = $2`,
      [id, ctx.organisationId],
    );
    if (campagne.rows.length === 0) throw new ErreurIntrouvable('Campagne');

    // Liste d'abord : la source en porte l'identifiant.
    const listeCreee = await tx.query<{ id: string }>(
      `insert into lists (organization_id, name, context_note, origin, campaign_id) /* jr:manuel_liste */
       values ($1, $2, '', 'manual', $3)
       on conflict (campaign_id) where origin = 'manual' do nothing
       returning id`,
      [ctx.organisationId, NOM_SOURCE_MANUELLE, id],
    );
    let listId = listeCreee.rows[0]?.id;
    if (!listId) {
      const lue = await tx.query<{ id: string }>(
        `select id from lists /* jr:manuel_liste_lire */ where campaign_id = $1 and origin = 'manual' and organization_id = $2`,
        [id, ctx.organisationId],
      );
      listId = lue.rows[0]?.id;
    }
    if (!listId) throw new ErreurIntrouvable('Liste manuelle');

    const sourceCreee = await tx.query<{ id: string }>(
      `insert into sources (organization_id, provider_id, name, config, is_active) /* jr:manuel_source */
       values ($1, 'manual', $2, jsonb_build_object('campaignId', $3::text, 'listId', $4::text), false)
       on conflict ((config ->> 'campaignId')) where provider_id = 'manual' do nothing
       returning id`,
      [ctx.organisationId, NOM_SOURCE_MANUELLE, id, listId],
    );
    let sourceId = sourceCreee.rows[0]?.id;
    if (!sourceId) {
      const lue = await tx.query<{ id: string }>(
        `select id from sources /* jr:manuel_source_lire */
          where provider_id = 'manual' and config ->> 'campaignId' = $1 and organization_id = $2`,
        [id, ctx.organisationId],
      );
      sourceId = lue.rows[0]?.id;
    }
    if (!sourceId) throw new ErreurIntrouvable('Source manuelle');

    await tx.query(
      `insert into campaign_sources (campaign_id, source_id) /* jr:manuel_lien */ values ($1, $2) on conflict do nothing`,
      [id, sourceId],
    );
    return { sourceId, listId };
  });
}
