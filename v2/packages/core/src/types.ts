/**
 * Types de domaine — squelette (T1).
 * Le détail canonique vit dans `docs/02-data-model.md` ; ces types seront
 * complétés et générés (Supabase) au fil des tickets. Aucun SDK externe ici.
 */

export type ChannelKind = 'email' | 'linkedin' | 'mail';
/**
 * Les natures de signal, telles que l'enum `signal_kind` les porte en base.
 *
 * Ce type en ignorait deux : `post_engagement` existait depuis le lot 4a et n'a jamais été
 * ajouté ici, ce qui n'a rien cassé parce que rien ne s'en sert pour décider. Le laisser faux
 * entretenait l'idée qu'il n'y avait que trois natures.
 */
export type SignalKind =
  | 'job_posting'
  | 'appointment'
  | 'tradeshow'
  | 'post_engagement'
  | 'people_search'
  | 'job_change';

/**
 * Les signaux qui décrivent une PERSONNE, par opposition à une entreprise (une offre d'emploi,
 * un salon). Scoring, écart, purge, enrichissement et origine les traitent tous pareil, et
 * différemment des signaux d'entreprise.
 *
 * Cette liste existe parce que la question « est-ce un signal de personne ? » était écrite
 * `kind = 'post_engagement'` à vingt et un endroits, dans sept fichiers. Chacun de ces endroits
 * aurait dû être retrouvé et corrigé à l'ajout d'une source de personnes, et en oublier un
 * n'aurait produit aucune erreur : juste des gens jamais scorés, jamais purgés, ou dont
 * l'origine ne s'affiche pas. C'est le défaut qui a coûté trois corrections le 09/10 (voir
 * `sqlCampagneSansEmail`) — brancher une troisième source de personnes ne doit toucher que
 * cette ligne.
 */
export const KINDS_PERSONNE = ['post_engagement', 'people_search', 'job_change'] as const satisfies readonly SignalKind[];
export type KindPersonne = (typeof KINDS_PERSONNE)[number];

/**
 * Le prédicat de l'index unique partiel `signals_personne_uidx`, mot pour mot.
 *
 * Un `on conflict (cols) where <prédicat>` n'infère un index partiel que si le prédicat
 * CORRESPOND. Écrit à la main dans chaque insertion, il finit par ne plus couvrir un kind qu'on
 * vient d'ajouter — et Postgres refuse alors l'insertion (« no unique or exclusion constraint
 * matching »), au premier enregistrement réel et nulle part avant. Un harnais vérifie que
 * l'index en base porte exactement ce prédicat.
 */
export function sqlPredicatUniciteDePersonne(): string {
  return `kind in (${KINDS_PERSONNE.map((k) => `'${k}'`).join(', ')})`;
}

/** Vrai quand ce signal décrit une personne. À préférer à toute comparaison en dur. */
export function estSignalDePersonne(kind: string): kind is KindPersonne {
  return (KINDS_PERSONNE as readonly string[]).includes(kind);
}

/**
 * Fragment SQL : « ce signal décrit une personne », pour l'alias de table donné.
 *
 * Les valeurs viennent d'une constante du code, jamais d'une saisie : rien à paramétrer.
 */
export function sqlEstSignalDePersonne(alias: string): string {
  return `${alias}.kind = any('{${KINDS_PERSONNE.join(',')}}'::signal_kind[])`;
}

/**
 * Condition de la mention d'origine des données pour une inscription (`$1` organisation, `$2` inscription) :
 * `premier_email` (aucun email déjà parti pour ce contact) et `ne_de_l_engageur` (fiche née d'un engageur).
 * UNE seule définition, lue par le worker (`mentionOrigineDuMessage`) et par l'aperçu (`apercuEnvoi`).
 */
export const SQL_MENTION_ORIGINE = `select c.locale,
            (${sqlEstSignalDePersonne('s')} and c.created_at >= s.occurred_at) as ne_de_l_engageur,
            not exists (
              select 1 from actions a join enrollments e2 on e2.id = a.enrollment_id
               where e2.organization_id = c.organization_id and e2.contact_id = c.id
                 and a.channel = 'email' and a.status in ('dispatched', 'delivered')
            ) as premier_email
       from enrollments en
       join contacts c on c.id = en.contact_id and c.organization_id = en.organization_id
       left join signals s on s.id = c.source_signal_id and s.organization_id = c.organization_id
      where en.id = $2 and en.organization_id = $1`;

export interface RawSignal {
  readonly externalId: string;
  readonly raw: unknown;
}

export interface Signal {
  readonly externalId: string;
  readonly kind: SignalKind;
  readonly occurredAt: string;
  readonly companyHint?: string;
  readonly title?: string;
  readonly url?: string;
}

export interface RunContext {
  readonly organizationId: string;
  readonly cursor?: unknown;
}

export interface Outcome {
  readonly type: string;
  readonly occurredAt: string;
  readonly raw?: unknown;
}

export interface OutboundAction {
  readonly id: string;
  readonly channel: ChannelKind;
  readonly payload: unknown;
}

export interface DispatchResult {
  readonly providerRef?: string;
  readonly costEur?: number;
}
