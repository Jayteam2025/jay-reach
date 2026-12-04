/**
 * Composition pure d'un « tick » de séquence pour UNE inscription due.
 * Décide l'action à émettre pour l'étape courante et le nouvel état de
 * l'inscription. Aucune I/O : le worker fournit les données (étapes,
 * suppression, approbation) et applique le résultat en base.
 *
 * S'appuie sur les helpers purs existants (`actionIdempotencyKey`, machine à
 * états). Le pacing d'envoi LinkedIn reste appliqué en aval (file + serveur).
 */
import { actionIdempotencyKey } from './actions.js';
import type { EnrollmentStatus } from './state-machine.js';

/** Canaux tels que stockés en base (`channel_kind`). */
export type TickChannel = 'email' | 'linkedin_invite' | 'linkedin_message' | 'letter' | 'call';

/** Statut d'action à la création (sous-ensemble de `action_status`). */
export type EmitStatus = 'scheduled' | 'pending_approval' | 'blocked';

export interface TickStep {
  readonly id: string;
  readonly channel: TickChannel;
  readonly delayHours: number;
}

export interface ComposeTickInput {
  readonly now: number;
  readonly enrollmentId: string;
  readonly currentStep: number;
  /** Étapes de la campagne, triées par position croissante. */
  readonly steps: readonly TickStep[];
  /** Une suppression active couvre ce contact (email/domaine/linkedin/compte). */
  readonly suppressed: boolean;
  /** L'étape requiert une validation humaine (courrier, mode manuel, politique). */
  readonly requiresApproval: boolean;
  /** Le canal est envoyable (ex. URL LinkedIn présente). Sinon → bloqué. */
  readonly sendable: boolean;
  /**
   * Variables du message non résolues (vides et sans repli). Non vide → action
   * bloquée `missing_variable` (CLAUDE.md #2 : jamais un `{{champ}}` littéral).
   * L'inscription n'est PAS arrêtée : elle attend que le contact soit complété.
   */
  readonly unresolvedVariables?: readonly string[];
  /**
   * La variante de langue du message (locale du contact) est absente de la
   * famille de templates → action bloquée `missing_locale` (spec §84-88).
   */
  readonly missingLocale?: boolean;
  /**
   * Le message nomme un post que personne n'a relu → action bloquée
   * `post_a_relire`. Même effet qu'une variable non résolue, pour une raison
   * voisine : la valeur EXISTE (l'adresse d'un post est renseignée dès la
   * création de sa fiche), mais elle n'a pas le droit de partir — « on
   * n'inscrit personne, et on ne dépense rien, sur un post qu'un humain n'a pas
   * relu » ne vaudrait rien si l'envoi, lui, passait.
   *
   * Un motif DISTINCT de `missing_variable`, et pas un ajout à
   * `unresolvedVariables` : dire « post_url manquante » d'une adresse qui est
   * là enverrait l'opérateur chercher ce qui ne manque pas.
   */
  readonly postARelire?: boolean;
  /**
   * Le message utilise `{{accroche_ia}}` et l'accroche de l'inscription n'est pas encore écrite
   * (`pending`) → action bloquée `accroche_en_attente`. Elle n'est pas « manquante » : elle arrive, et
   * son écriture relâche l'action. `accroche_ia` est donc RETIRÉE des variables non résolues ici ;
   * une accroche refusée ou en échec, elle, reste nommée par `missing_variable`.
   */
  readonly accrocheEnAttente?: boolean;
}

export interface EmittedAction {
  readonly idempotencyKey: string;
  readonly stepId: string;
  readonly channel: TickChannel;
  readonly scheduledForMs: number;
  readonly status: EmitStatus;
  readonly blockReason?: string;
}

export interface ComposeTickResult {
  /** Action à insérer (idempotente), ou null si plus rien à faire. */
  readonly action: EmittedAction | null;
  readonly nextStatus: EnrollmentStatus;
  readonly nextStep: number;
  readonly nextActionAtMs: number | null;
  readonly stopReason: string | null;
  /** Faut-il enfiler un job d'envoi (`actions.dispatch`) ? */
  readonly dispatch: boolean;
}

/**
 * Décide l'action de l'étape courante et l'avancement de l'inscription.
 * - Étapes épuisées → `completed`.
 * - Suppression active → action `blocked`, inscription `stopped`.
 * - Canal non envoyable → action `blocked`, inscription `stopped`.
 * - Validation requise → action `pending_approval`, on N'AVANCE PAS (attente
 *   humaine ; `next_action_at` remis à null jusqu'à approbation).
 * - Sinon → action `scheduled`, on avance ; `dispatch = true`.
 */
export function composeTick(input: ComposeTickInput): ComposeTickResult {
  const { now, enrollmentId, currentStep, steps } = input;

  if (currentStep >= steps.length) {
    return { action: null, nextStatus: 'completed', nextStep: currentStep, nextActionAtMs: null, stopReason: null, dispatch: false };
  }

  const step = steps[currentStep]!;
  const isLast = currentStep === steps.length - 1;
  const idempotencyKey = actionIdempotencyKey(enrollmentId, step.id);
  const base = { idempotencyKey, stepId: step.id, channel: step.channel, scheduledForMs: now } as const;

  if (input.suppressed) {
    return {
      action: { ...base, status: 'blocked', blockReason: 'suppression' },
      nextStatus: 'stopped',
      nextStep: currentStep,
      nextActionAtMs: null,
      stopReason: 'suppression',
      dispatch: false,
    };
  }

  if (!input.sendable) {
    return {
      action: { ...base, status: 'blocked', blockReason: 'not_sendable' },
      nextStatus: 'stopped',
      nextStep: currentStep,
      nextActionAtMs: null,
      stopReason: 'not_sendable',
      dispatch: false,
    };
  }

  // Variante de langue absente → bloqué, on N'AVANCE PAS (attend l'ajout de la
  // variante). L'inscription reste active (récupérable), pas arrêtée.
  if (input.missingLocale) {
    return {
      action: { ...base, status: 'blocked', blockReason: 'missing_locale' },
      nextStatus: 'active',
      nextStep: currentStep,
      nextActionAtMs: null,
      stopReason: null,
      dispatch: false,
    };
  }

  // Variable(s) non résolue(s) → bloqué, en attente de complétion du contact.
  // Jamais d'envoi avec un champ vide (CLAUDE.md #2).
  const manquantes = input.accrocheEnAttente
    ? (input.unresolvedVariables ?? []).filter((v) => v !== 'accroche_ia')
    : (input.unresolvedVariables ?? []);
  if (manquantes.length > 0) {
    return {
      action: { ...base, status: 'blocked', blockReason: 'missing_variable' },
      nextStatus: 'active',
      nextStep: currentStep,
      nextActionAtMs: null,
      stopReason: null,
      dispatch: false,
    };
  }

  // Le message nomme un post qu'aucun humain n'a relu → bloqué, on N'AVANCE PAS.
  // Après `unresolvedVariables` : un champ réellement vide se dit d'abord, c'est plus fondamental.
  if (input.postARelire) {
    return {
      action: { ...base, status: 'blocked', blockReason: 'post_a_relire' },
      nextStatus: 'active',
      nextStep: currentStep,
      nextActionAtMs: null,
      stopReason: null,
      dispatch: false,
    };
  }

  // L'accroche arrive : après le post, car relire un post est un geste humain qui débloque l'écriture.
  if (input.accrocheEnAttente) {
    return {
      action: { ...base, status: 'blocked', blockReason: 'accroche_en_attente' },
      nextStatus: 'active',
      nextStep: currentStep,
      nextActionAtMs: null,
      stopReason: null,
      dispatch: false,
    };
  }

  if (input.requiresApproval) {
    // File d'attente : on garde l'étape courante, en attente de validation.
    return {
      action: { ...base, status: 'pending_approval' },
      nextStatus: 'active',
      nextStep: currentStep,
      nextActionAtMs: null,
      stopReason: null,
      dispatch: false,
    };
  }

  const nextStep = currentStep + 1;
  // L'échéance de l'étape suivante n'est plus posée ICI, à la création de
  // l'action (issue #111) : elle attend le DÉPART RÉEL de cette action
  // (transition `scheduled -> dispatched`), posée par le gestionnaire d'envoi
  // concerné (`echeanceEtapeSuivante`, scheduling.ts). La poser à la création
  // suppose que l'envoi part aussitôt ; quand un lot s'étale sur plusieurs
  // jours (expéditeurs saturés), l'étape suivante devenait due avant même que
  // celle-ci ne soit partie.
  const nextActionAtMs = null;
  return {
    action: { ...base, status: 'scheduled' },
    nextStatus: isLast ? 'completed' : 'active',
    nextStep,
    nextActionAtMs,
    stopReason: null,
    dispatch: true,
  };
}
