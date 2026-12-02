/**
 * Handler de scoring des signaux (T12) : pré-filtre blacklist/NAF/fraîcheur, puis
 * scoring LLM par SOURCE (le « déclencheur »), persistance (score/statut) et
 * auto-apprentissage de la blacklist. Le modèle est injecté (`SignalScorer`) : le
 * worker branche l'adaptateur Anthropic réel, les tests un scorer déterministe.
 *
 * Le prompt de scoring et le seuil vivent dans `sources.config` (jsonb) : le
 * scoring qualifie le signal via sa source, pas via une persona (arbitrage
 * option A, cf. QUESTIONS.md). Chaque source impose son prompt et son seuil.
 *
 * Le worker utilise la clé de service (bypass RLS) → filtre par organisation.
 */
import type { Pool } from 'pg';
import {
  buildScoringUserMessage,
  isCabinetVerdict,
  isRecruitmentAgency,
  lienProfilDeduit,
  meetsScoreThreshold,
  passesRules,
  type Score,
  type ScoringProspect, estSignalDePersonne, sqlEstSignalDePersonne, LONGUEUR_MIN_CONSIGNE_NOTATION} from '@jay-reach/core';
import { loadRecruitmentBlacklist, learnRecruitmentAgency } from '../blacklist.js';
import { ecarterSignalDePersonne, sqlAdresseResolvable, sqlSourceSansEmail, type FragmentSql } from './post-engagement.js';

/**
 * Injection du modèle. Reçoit les prospects et le prompt système (de la source),
 * renvoie un score par prospect. L'implémentation réelle appelle Anthropic ;
 * les tests fournissent une fonction pure.
 */
export type SignalScorer = (
  prospects: readonly ScoringProspect[],
  systemPrompt: string,
) => Promise<Score[]>;

// Longueur minimale d'un prompt de scoring exploitable (repris de
// signal-scoring-core : en-dessous, la source est considérée non configurée).
// Exportée : `compterSignauxScorables` doit appliquer exactement la même
// condition pour ne créditer que ce que `runScore` scorera réellement.
export const MIN_SCORING_PROMPT_LENGTH = LONGUEUR_MIN_CONSIGNE_NOTATION;
const DEFAULT_MIN_SCORE = 60;
const DEFAULT_FRESHNESS_DAYS = 30;
export const DEFAULT_BATCH = 50;

export interface ScoreSignalsInput {
  readonly pool: Pool;
  readonly organizationId: string;
  readonly scorer: SignalScorer;
  readonly minScore?: number;
  readonly freshnessWindowDays?: number;
  readonly batchSize?: number;
  readonly now?: number;
}

export interface ScoreSummary {
  readonly considered: number;
  readonly prefiltered: number;
  readonly scored: number;
  readonly qualified: number;
  readonly discarded: number;
  readonly learned: number;
  readonly skippedNoPrompt: boolean;
}

interface CandidateRow {
  id: string;
  company: string | null;
  title: string | null;
  location: string | null;
  description: string | null;
  texte_post: string | null;
  occurred_at: string;
  naf_code: string | null;
  opposition: boolean | null;
  kind: string;
  // Config de scoring portée par la source du signal (sources.config) ; pour un
  // `post_engagement`, la consigne du PERSONA (voir `consigneDeScoring`).
  source_id: string | null;
  scoring_prompt: string | null;
  match_threshold: number | null;
}

async function markDiscarded(pool: Pool, org: string, c: CandidateRow, reason: string): Promise<void> {
  const id = c.id;
  // Une personne écartée s'efface avec son contact : ne reste que sa mémoire d'écart.
  if (estSignalDePersonne(c.kind)) {
    await ecarterSignalDePersonne(pool, org, id, { juge: false });
    return;
  }
  await pool.query(
    `update public.signals
        set status = 'discarded', discard_reason = $2, scored_at = now()
      where id = $1`,
    [id, reason],
  );
}

async function persistScore(
  pool: Pool,
  org: string,
  c: CandidateRow,
  score: number,
  reason: string,
  status: 'qualified' | 'discarded',
  discardReason: string | null,
): Promise<void> {
  const id = c.id;
  if (status === 'discarded' && estSignalDePersonne(c.kind)) {
    // Si la personne a été contactée, la fonction CONSERVE le signal (marqué
    // `contacted`) au lieu de l'effacer : le score et le motif d'écart ne sont alors
    // pas écrits, volontairement, et l'issue n'a pas à être relue ici.
    await ecarterSignalDePersonne(pool, org, id);
    return;
  }
  await pool.query(
    `update public.signals
        set score = $2, score_reason = $3, status = $4, discard_reason = $5, scored_at = now()
      where id = $1`,
    [id, score, reason, status, discardReason],
  );
}

/**
 * Jointure SQL (alias `pe`, après `so`) vers la persona dont la consigne juge un
 * `post_engagement`. Le prompt de la source est écrit pour des offres d'emploi
 * et jugerait une personne de travers : c'est la consigne du persona qui dit
 * qui on cherche. Le persona est celui que la source porte (`personaId`), à
 * défaut l'unique persona de la campagne qui la nourrit.
 */
const JOINTURE_PERSONA = `left join lateral (
          select p.scoring_prompt
            from public.personas p
           where ${sqlEstSignalDePersonne('s')}
             and p.organization_id = s.organization_id
             and p.id::text = coalesce(
                   nullif(so.config ->> 'personaId', ''),
                   (select c.entry_rules -> 'personas' ->> 0
                      from public.campaigns c
                     where c.organization_id = s.organization_id
                       and (c.source_id = so.id
                            or exists (select 1 from public.campaign_sources cs
                                        where cs.campaign_id = c.id and cs.source_id = so.id))
                       and jsonb_typeof(c.entry_rules -> 'personas') = 'array'
                       and jsonb_array_length(c.entry_rules -> 'personas') = 1
                     limit 1))
        ) pe on true`;

/** La consigne qui juge le signal : celle du persona pour une personne, de la source sinon. */
const CONSIGNE_DE_SCORING = `case when ${sqlEstSignalDePersonne('s')} then pe.scoring_prompt
             else so.config ->> 'scoring_prompt' end`;

/**
 * Fragment SQL : le signal (alias `s`, avec `so` et `pe`) porte une consigne de
 * scoring exploitable — même seuil que le pré-filtre de `runScore`. Partagé par
 * `compterSignauxScorables` et par la sélection de `runScore` : le crédit est
 * décompté sur le premier compte AVANT l'appel au modèle, donc les deux
 * requêtes doivent isoler EXACTEMENT le même ensemble de signaux, sous peine de
 * créditer un lot dont une partie ne sera jamais scorée (I1, revue du
 * 10/09/2026 ; second passage du même jour : la sélection filtrait moins que le
 * compteur, un signal sans prompt exploitable pouvait alors occuper toute la
 * file d'attente `created_at asc` sans jamais être écarté). `$paramIndex` est
 * le numéro du paramètre lié à `MIN_SCORING_PROMPT_LENGTH` dans la requête
 * appelante.
 *
 * Sans la branche `post_engagement`, une source d'engageurs (qui n'a pas de
 * prompt de source) laisserait ses signaux `new` indéfiniment, sans erreur.
 */
function conditionSourceScorable(paramIndex: number, paramPrefixeDeduit: number): string {
  return `length(trim(coalesce(${CONSIGNE_DE_SCORING}, ''))) >= $${paramIndex}
        -- Un engageur dont le contact n'a qu'une adresse DÉDUITE de son URN (la réponse Voyager
        -- n'a pas fourni l'identifiant public) n'est ni cherchable ni enrichissable : le
        -- producteur d'enrichissement l'exclut en SQL, et l'achat le refuserait. Le scorer
        -- paierait des jetons pour une personne qui sera effacée à quatorze jours. Le signal
        -- reste new, sans mémoire d'écart : périmé, il est effacé puis recréé par un passage
        -- qui lirait enfin l'identifiant public, et alors scorable.
        -- Même définition que le producteur (sqlAdresseResolvable), et ICI parce que le
        -- compteur de crédit et la sélection doivent isoler EXACTEMENT le même ensemble.
        and (not ${sqlEstSignalDePersonne('s')}
             or not exists (
              select 1 from public.contacts c
               where c.organization_id = s.organization_id and c.source_signal_id = s.id
                 and not ${sqlAdresseResolvable('c' as FragmentSql, `$${paramPrefixeDeduit}` as FragmentSql)})
             -- …SAUF si la campagne n'envoie que par LinkedIn. L'exclusion ci-dessus vise
             -- l'EMAIL : une adresse deduite n'est ni cherchable ni enrichissable. Mais pour
             -- ecrire un message LinkedIn, l'URN suffit : resoudreProfil interroge
             -- voyagerIdentityDashProfiles avec memberIdentity, qui accepte l'URN aussi bien
             -- qu'un nom public.
             --
             -- Sans cette reserve, la source « posts d'un concurrent » ne produit JAMAIS rien :
             -- un post de page ne livre pas les noms publics de ses reacteurs, donc TOUTES ses
             -- personnes ont une adresse deduite, donc aucune n'etait scoree. Mesure le 09/10 :
             -- 37 personnes collectees, 37 laissees en « new » pour toujours.
             -- La campagne doit AVOIR une sequence : une campagne qui n'envoie rien encore ne
             -- beneficie pas de la reserve, sinon on paierait des jetons pour des personnes que
             -- personne ne contactera.
             or ${sqlSourceSansEmail('s.source_id' as FragmentSql)})`;
}

/**
 * Compte les signaux qu'un appel à `runScore` sélectionnerait ET scorerait
 * réellement pour cette organisation : `status = 'new'`, `score is null`, et
 * une source dont le prompt de scoring est exploitable (même seuil de
 * longueur que le pré-filtre par source de `runScore`, ci-dessous). Un signal
 * dont la source n'a pas de prompt exploitable reste `new` indéfiniment
 * (déclencheur non configuré) : il ne doit jamais être compté ici, sous peine
 * de créditer un lot qui ne scorera jamais rien (I1, revue du 10/09/2026).
 */
export async function compterSignauxScorables(pool: Pool, organizationId: string): Promise<number> {
  const res = await pool.query<{ count: string }>(
    `select count(*)::text as count
       from public.signals s
       join public.sources so on so.id = s.source_id
       ${JOINTURE_PERSONA}
      where s.organization_id = $1
        and s.status = 'new'
        and s.score is null
        and ${conditionSourceScorable(2, 3)}`,
    [organizationId, MIN_SCORING_PROMPT_LENGTH, lienProfilDeduit('')],
  );
  return Number(res.rows[0]?.count ?? 0);
}

/**
 * Score un lot de signaux « new » (non encore scorés) d'une organisation.
 * Retourne un récapitulatif. Idempotent au niveau job : ne reprend que les
 * signaux `status='new'` et `score is null`.
 */
export async function runScore(input: ScoreSignalsInput): Promise<ScoreSummary> {
  const minScore = input.minScore ?? DEFAULT_MIN_SCORE;
  const freshnessWindowDays = input.freshnessWindowDays ?? DEFAULT_FRESHNESS_DAYS;
  const batchSize = input.batchSize ?? DEFAULT_BATCH;
  const now = input.now ?? Date.now();
  const pool = input.pool;
  const org = input.organizationId;

  const blacklist = await loadRecruitmentBlacklist(pool, org);

  // Candidats : signaux « new » non scorés, accompagnés de la config de scoring
  // de leur SOURCE (le « déclencheur »). Le prompt et le seuil vivent dans
  // `sources.config` (option A) : le scoring qualifie le signal via sa source.
  const candRes = await pool.query<CandidateRow>(
    `select s.id,
            coalesce(a.name, s.company_hint) as company,
            s.title, s.location,
            s.raw ->> 'description' as description,
            -- Le texte du post qui a fait réagir un engageur. Jointure gauche, qui ne filtre rien :
            -- la condition de sélection reste celle du compteur.
            lp.text_excerpt as texte_post,
            s.occurred_at, a.naf_code, a.prospecting_opposition as opposition,
            s.kind::text as kind,
            s.source_id,
            ${CONSIGNE_DE_SCORING} as scoring_prompt,
            nullif(so.config ->> 'match_threshold', '')::double precision as match_threshold
       from public.signals s
       left join public.accounts a on a.id = s.account_id
       left join public.sources so on so.id = s.source_id
       left join public.linkedin_posts lp
         on lp.id = s.linkedin_post_id and lp.organization_id = s.organization_id
       ${JOINTURE_PERSONA}
      where s.organization_id = $1 and s.status = 'new' and s.score is null
        -- Un signal dont la source n'a pas de prompt exploitable doit être
        -- exclu ICI, pas seulement au regroupement par source plus bas : le
        -- crédit consommé avant l'appel au modèle (traiterScore) est compté
        -- sur compterSignauxScorables, qui applique la même condition. Sans
        -- elle, ces signaux jamais scorés restaient les plus anciens de la
        -- file (created_at asc) et monopolisaient chaque lot, payé pour rien.
        and ${conditionSourceScorable(3, 4)}
      -- Les plus RECENTS d'abord. Depuis le 10/09/2026 le scoring est plafonné
      -- (300 signaux par jour par défaut) alors que la collecte en apporte
      -- plusieurs milliers : on ne scorera jamais tout, autant dépenser le
      -- plafond sur les offres les plus fraîches, celles qui valent un contact.
      -- Le choix inverse du 28/08 (ordre d'arrivée, contre la famine des vieux
      -- signaux) datait d'un moteur sans plafond, où tout finissait par passer :
      -- la famine n'est plus un risque à borner, c'est la règle d'ancienneté
      -- (ecarterSignauxTropAnciens, quatorze jours) qui écarte gratuitement ce
      -- que le plafond n'a pas atteint. Quand le débit dépasse l'arrivée, la
      -- file reste courte et l'ordre n'a plus d'importance.
      order by s.occurred_at desc, s.created_at desc
      limit $2`,
    [org, batchSize, MIN_SCORING_PROMPT_LENGTH, lienProfilDeduit('')],
  );
  const candidates = candRes.rows;
  const empty: ScoreSummary = {
    considered: 0, prefiltered: 0, scored: 0, qualified: 0, discarded: 0, learned: 0, skippedNoPrompt: false,
  };
  if (candidates.length === 0) return empty;

  let prefiltered = 0;
  let qualified = 0;
  let discarded = 0;
  let learned = 0;

  // 1) Pré-filtre bon marché : cabinets (blacklist + NAF) et signaux périmés.
  const survivors: CandidateRow[] = [];
  for (const c of candidates) {
    const company = c.company ?? '';
    // Opposition au démarchage (Sirene) : filtre NON désactivable — l'entreprise a
    // refusé la diffusion publique, on ne la prospecte jamais.
    if (c.opposition === true) {
      await markDiscarded(pool, org, c, 'prospecting_opposition');
      prefiltered++;
      discarded++;
      continue;
    }
    const isAgency = isRecruitmentAgency({ name: company, naf: c.naf_code }, blacklist);
    if (isAgency) {
      await markDiscarded(pool, org, c, 'recruitment_agency');
      prefiltered++;
      discarded++;
      continue;
    }
    const fresh = passesRules({
      company,
      naf: c.naf_code,
      occurredAt: c.occurred_at,
      freshnessWindowDays,
      now,
      recruitmentBlacklist: blacklist,
    });
    if (!fresh) {
      await markDiscarded(pool, org, c, 'stale');
      prefiltered++;
      discarded++;
      continue;
    }
    survivors.push(c);
  }

  // 2) Scoring LLM, groupé par SOURCE : chaque source impose SON prompt et SON
  //    seuil. Une source sans prompt exploitable (< MIN) n'est pas scorée : ses
  //    signaux restent « new » (déclencheur non configuré). Le seuil de la source
  //    (`match_threshold`) prime ; à défaut, on retombe sur `minScore`.
  const bySource = new Map<string, CandidateRow[]>();
  for (const c of survivors) {
    const key = c.source_id ?? '__none__';
    const arr = bySource.get(key);
    if (arr) arr.push(c);
    else bySource.set(key, [c]);
  }

  let scored = 0;
  for (const group of bySource.values()) {
    const first = group[0];
    if (!first) continue;
    const prompt = first.scoring_prompt;
    if (!prompt || prompt.trim().length < MIN_SCORING_PROMPT_LENGTH) {
      continue; // source non configurée pour le scoring → signaux laissés « new »
    }
    const threshold = first.match_threshold ?? minScore;

    const prospects: ScoringProspect[] = group.map((c) => ({
      id: c.id,
      company: c.company ?? '',
      title: c.title ?? '',
      location: c.location ?? undefined,
      description: c.description ?? undefined,
      texteDePost: c.texte_post ?? undefined,
    }));
    const scores = await input.scorer(prospects, prompt);
    const byId = new Map(scores.map((s) => [s.id, s]));
    scored += group.length;

    for (const c of group) {
      const s = byId.get(c.id);
      if (!s) {
        // Le modèle n'a pas renvoyé ce prospect : on le laisse « new » (retry).
        continue;
      }
      // Auto-apprentissage : score nul + motif « cabinet » → blacklist de l'org.
      // (Une personne n'est pas un cabinet : pas d'apprentissage pour elle.)
      if (s.score === 0 && isCabinetVerdict(s.reason) && !estSignalDePersonne(c.kind)) {
        await learnRecruitmentAgency(pool, org, c.company ?? '');
        await persistScore(pool, org, c, s.score, s.reason, 'discarded', 'recruitment_agency');
        learned++;
        discarded++;
        continue;
      }
      if (meetsScoreThreshold(s.score, threshold)) {
        await persistScore(pool, org, c, s.score, s.reason, 'qualified', null);
        qualified++;
      } else {
        await persistScore(pool, org, c, s.score, s.reason, 'discarded', 'low_score');
        discarded++;
      }
    }
  }

  return {
    considered: candidates.length,
    prefiltered,
    scored,
    qualified,
    discarded,
    learned,
    // Des signaux ont survécu au pré-filtre mais aucun n'a été scoré = aucune
    // source configurée avec un prompt exploitable.
    skippedNoPrompt: survivors.length > 0 && scored === 0,
  };
}

// Ré-exporté pour l'assemblage du message côté adaptateur réel (voir scorer-anthropic).
export { buildScoringUserMessage };
