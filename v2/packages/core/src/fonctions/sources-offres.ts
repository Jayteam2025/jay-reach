// Feuille : n'importe rien de `sources.ts` ni de `scorabilite.ts` (évite leur cycle d'imports).

/**
 * Les types LinkedIn que le serveur sait collecter. **Une seule liste, partout.**
 *
 * Elle était recopiée à quatre endroits — le producteur, le handler, l'écran de création d'une
 * source et ici. Brancher un type de plus en oubliant une seule copie donne un défaut pénible à
 * diagnostiquer : le producteur enfile un passage, le handler ne reconnaît pas la source, et
 * l'opérateur lit « cette source n'est reliée à aucune campagne active » devant une campagne
 * parfaitement active.
 */
export const TYPES_LINKEDIN_COLLECTES: readonly string[] = [
  'linkedin_post_engagers',
  'linkedin_competitor_posts',
  'linkedin_creator_posts',
  'linkedin_keywords',
  'linkedin_job_change',
];

/** Longueur minimale (après trim) d'une consigne de notation exploitable : en dessous, le worker ne note pas. */
export const LONGUEUR_MIN_CONSIGNE_NOTATION = 200;

/**
 * Expression SQL booléenne : vraie quand la source d'alias `aliasSource` est une source d'offres
 * (Adzuna, France Travail). Deux repères : `config.sourceType`, OU un `source_providers` réel
 * (les sources migrées de la v1 n'ont pas de `sourceType`). Valeurs constantes du code.
 */
export function sqlEstSourceOffres(aliasSource: string): string {
  return `(${aliasSource}.config->>'sourceType' = any('{adzuna,france_travail}'::text[])
    or exists (select 1 from source_providers spo
                where spo.source_id = ${aliasSource}.id
                  and spo.provider_id = any('{adzuna,francetravail}'::text[])))`;
}
