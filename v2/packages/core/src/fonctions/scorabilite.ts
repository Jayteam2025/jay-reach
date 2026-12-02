import type { Contexte } from './contexte.js';
import { exiger } from './contexte.js';
import { LONGUEUR_MIN_CONSIGNE_NOTATION, sqlEstSourceOffres, TYPES_LINKEDIN_COLLECTES } from './sources-offres.js';

/** Pourquoi les signaux d'une source ne seront jamais notés : la consigne de la source, ou celle de son persona. */
export type MotifNonScorable = 'consigne_source' | 'consigne_persona';

export interface SourceNonScorable {
  readonly sourceId: string;
  readonly nom: string;
  readonly motif: MotifNonScorable;
}

/**
 * Les sources ACTIVES d'une campagne dont les signaux restent en `new` pour toujours, sans erreur :
 *
 * - source d'offres (Adzuna, France Travail) : `sources.config.scoring_prompt` plus court que
 *   `LONGUEUR_MIN_CONSIGNE_NOTATION` après trim ;
 * - source LinkedIn (les cinq types collectés produisent des `post_engagement`, `people_search` ou
 *   `job_change`, tous jugés par la consigne du persona) : persona introuvable, ou consigne trop
 *   courte. Le persona se résout comme `JOINTURE_PERSONA` du worker (`score.ts`) : `personaId` de la
 *   source, sinon l'unique persona de CETTE campagne.
 *
 * Toute autre source (csv, liste, annuaire) n'est jamais signalée. Chaque booléen est rendu non NULL
 * (`coalesce`) : une source v1 sans `sourceType` donnerait sinon NULL, ni vrai ni faux.
 */
export async function sourcesNonScorables(ctx: Contexte, campagneId: string): Promise<SourceNonScorable[]> {
  exiger(ctx, 'viewer');
  const res = await ctx.ex.query<{ source_id: string; nom: string; motif: MotifNonScorable }>(
    `select so.id as source_id, so.name as nom, /* jr:sources_non_scorables */
            case when coalesce(${sqlEstSourceOffres('so')}, false)
                 then 'consigne_source' else 'consigne_persona' end as motif
       from campaign_sources cs
       join campaigns c on c.id = cs.campaign_id
       join sources so on so.id = cs.source_id
      where cs.campaign_id = $1
        and c.organization_id = $2
        and so.organization_id = $2
        and so.is_active
        and (
          (coalesce(${sqlEstSourceOffres('so')}, false)
           and length(trim(coalesce(so.config->>'scoring_prompt', ''))) < $3)
          or
          (coalesce(so.config->>'sourceType' = any($4::text[]), false)
           and not exists (
             select 1 from personas p
              where p.organization_id = $2
                and p.id::text = coalesce(
                      nullif(so.config->>'personaId', ''),
                      case when jsonb_typeof(c.entry_rules->'personas') = 'array'
                                and jsonb_array_length(c.entry_rules->'personas') = 1
                           then c.entry_rules->'personas'->>0 end)
                and length(trim(coalesce(p.scoring_prompt, ''))) >= $3))
        )
      order by so.name, so.id`,
    [campagneId, ctx.organisationId, LONGUEUR_MIN_CONSIGNE_NOTATION, TYPES_LINKEDIN_COLLECTES],
  );
  return res.rows.map((r) => ({ sourceId: r.source_id, nom: r.nom, motif: r.motif }));
}
