import { describe, it, expect } from 'vitest';
import { composeTick, type ComposeTickInput, type TickStep } from './tick.js';

const steps: TickStep[] = [
  { id: 'step-a', channel: 'linkedin_invite', delayHours: 0 },
  { id: 'step-b', channel: 'linkedin_message', delayHours: 48 },
];

const base: ComposeTickInput = {
  now: 1_000_000_000_000,
  enrollmentId: 'enr-1',
  currentStep: 0,
  steps,
  suppressed: false,
  requiresApproval: false,
  sendable: true,
};

describe('composeTick', () => {
  it('émet la 1re étape, avance, mais NE planifie PAS la suivante (issue #111 : elle attend le départ réel)', () => {
    const r = composeTick(base);
    expect(r.action?.status).toBe('scheduled');
    expect(r.action?.channel).toBe('linkedin_invite');
    expect(r.action?.idempotencyKey).toBe('enr-1:step-a:0');
    expect(r.dispatch).toBe(true);
    expect(r.nextStep).toBe(1);
    expect(r.nextStatus).toBe('active');
    // Et non `base.now + 48 * 3_600_000` : poser l'échéance à la création
    // suppose que l'envoi part aussitôt, ce qui est faux dès qu'un lot
    // s'étale sur plusieurs jours (expéditeurs saturés). L'échéance est
    // posée au départ réel par le gestionnaire d'envoi (`echeanceEtapeSuivante`).
    expect(r.nextActionAtMs).toBeNull();
  });

  it('dernière étape → completed, plus de prochaine action', () => {
    const r = composeTick({ ...base, currentStep: 1 });
    expect(r.action?.channel).toBe('linkedin_message');
    expect(r.nextStatus).toBe('completed');
    expect(r.nextActionAtMs).toBeNull();
    expect(r.dispatch).toBe(true);
  });

  it('étapes épuisées → completed sans action', () => {
    const r = composeTick({ ...base, currentStep: 2 });
    expect(r.action).toBeNull();
    expect(r.nextStatus).toBe('completed');
  });

  it('suppression → action bloquée, inscription arrêtée', () => {
    const r = composeTick({ ...base, suppressed: true });
    expect(r.action?.status).toBe('blocked');
    expect(r.action?.blockReason).toBe('suppression');
    expect(r.nextStatus).toBe('stopped');
    expect(r.dispatch).toBe(false);
    expect(r.nextStep).toBe(0); // n'avance pas
  });

  it('canal non envoyable → bloqué + arrêt', () => {
    const r = composeTick({ ...base, sendable: false });
    expect(r.action?.blockReason).toBe('not_sendable');
    expect(r.nextStatus).toBe('stopped');
    expect(r.dispatch).toBe(false);
  });

  it('validation requise → pending_approval, pas d’avancement ni de dispatch', () => {
    const r = composeTick({ ...base, requiresApproval: true });
    expect(r.action?.status).toBe('pending_approval');
    expect(r.dispatch).toBe(false);
    expect(r.nextStep).toBe(0);
    expect(r.nextStatus).toBe('active');
    expect(r.nextActionAtMs).toBeNull();
  });

  it('variable non résolue → bloqué missing_variable, pas d’arrêt (récupérable)', () => {
    const r = composeTick({ ...base, unresolvedVariables: ['prenom'] });
    expect(r.action?.status).toBe('blocked');
    expect(r.action?.blockReason).toBe('missing_variable');
    expect(r.dispatch).toBe(false);
    expect(r.nextStep).toBe(0); // n'avance pas
    expect(r.nextStatus).toBe('active'); // pas arrêtée : le contact peut être complété
    expect(r.nextActionAtMs).toBeNull();
  });

  it('post non relu → bloqué post_a_relire, pas d’arrêt : il suffit de relire le post', () => {
    const r = composeTick({ ...base, postARelire: true });
    expect(r.action?.status).toBe('blocked');
    // Un motif à part, et pas `missing_variable` : l'adresse d'un post existe dès la création de
    // sa fiche, donc rien ne manque. Dire « post_url manquante » enverrait chercher ce qui est là.
    expect(r.action?.blockReason).toBe('post_a_relire');
    expect(r.dispatch).toBe(false);
    expect(r.nextStep).toBe(0); // n'avance pas
    expect(r.nextStatus).toBe('active');
    expect(r.nextActionAtMs).toBeNull();
  });

  it('une variable réellement vide se dit AVANT le post : elle est plus fondamentale', () => {
    const r = composeTick({ ...base, postARelire: true, unresolvedVariables: ['prenom'] });
    expect(r.action?.blockReason).toBe('missing_variable');
  });

  it('composeTick bloque post_a_relire avant accroche_en_attente', () => {
    const r = composeTick({ ...base, postARelire: true, accrocheEnAttente: true });
    expect(r.action?.blockReason).toBe('post_a_relire');
  });

  it('composeTick bloque accroche_en_attente sans avancer', () => {
    const r = composeTick({ ...base, accrocheEnAttente: true });
    expect(r.action?.status).toBe('blocked');
    expect(r.action?.blockReason).toBe('accroche_en_attente');
    expect(r.nextStep).toBe(0);
    expect(r.nextStatus).toBe('active');
    expect(r.dispatch).toBe(false);
  });

  it('composeTick ne nomme pas accroche_ia manquante quand elle est en attente', () => {
    const r = composeTick({ ...base, accrocheEnAttente: true, unresolvedVariables: ['accroche_ia'] });
    expect(r.action?.blockReason).toBe('accroche_en_attente');
  });

  it('composeTick garde missing_variable pour les autres variables, même avec une accroche en attente', () => {
    const r = composeTick({ ...base, accrocheEnAttente: true, unresolvedVariables: ['accroche_ia', 'prenom'] });
    expect(r.action?.blockReason).toBe('missing_variable');
  });

  it('composeTick nomme accroche_ia manquante quand elle n’est pas en attente (refusée, en échec)', () => {
    const r = composeTick({ ...base, unresolvedVariables: ['accroche_ia'] });
    expect(r.action?.blockReason).toBe('missing_variable');
  });

  it('variante de langue absente → bloqué missing_locale', () => {
    const r = composeTick({ ...base, missingLocale: true });
    expect(r.action?.blockReason).toBe('missing_locale');
    expect(r.nextStatus).toBe('active');
    expect(r.dispatch).toBe(false);
  });

  it('missing_variable prime sur l’approbation', () => {
    const r = composeTick({ ...base, requiresApproval: true, unresolvedVariables: ['entreprise'] });
    expect(r.action?.blockReason).toBe('missing_variable');
  });

  it('la suppression prime sur une variable manquante (arrêt)', () => {
    const r = composeTick({ ...base, suppressed: true, unresolvedVariables: ['prenom'] });
    expect(r.action?.blockReason).toBe('suppression');
    expect(r.nextStatus).toBe('stopped');
  });

  it('rejeu : même clé d’idempotence pour la même (inscription, étape)', () => {
    const a = composeTick(base).action?.idempotencyKey;
    const b = composeTick(base).action?.idempotencyKey;
    expect(a).toBe(b);
  });
});
