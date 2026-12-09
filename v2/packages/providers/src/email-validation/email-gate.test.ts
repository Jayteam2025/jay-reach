import { describe, expect, it } from 'vitest';
import { emailGateAllows, type GateInput } from './email-gate.js';

function entree(surcharge: Partial<GateInput>): GateInput {
  return {
    email: 'alice.martin@exemple.fr',
    email_source: 'fullenrich',
    email_validation_status: null,
    deliverability_status: 'unknown',
    deliverability_reason: null,
    first_name: 'Alice',
    last_name: 'Martin',
    domain_pattern: null,
    ...surcharge,
  };
}

describe('emailGateAllows : source fullenrich sans pattern solide', () => {
  it('unknown : refus avec le motif lisible email_non_verifie', () => {
    expect(emailGateAllows(entree({ deliverability_status: 'unknown' }))).toEqual({
      allow: false,
      reason: 'email_non_verifie',
    });
  });

  it('risky : refus avec le motif historique fullenrich_risky_no_pattern', () => {
    expect(emailGateAllows(entree({ deliverability_status: 'risky' }))).toEqual({
      allow: false,
      reason: 'fullenrich_risky_no_pattern',
    });
  });

  it('unknown ou risky sur un domaine à pattern solide : autorisé', () => {
    const pattern = {
      pattern: '{first}.{last}', confidence: 0.9, tier: 'high' as const, sample_count: 30,
      empirical_sends: 0, empirical_bounces: 0, downgraded_at: null,
    };
    for (const statut of ['unknown', 'risky'] as const) {
      expect(emailGateAllows(entree({ deliverability_status: statut, domain_pattern: pattern }))).toEqual({
        allow: true,
        reason: 'fullenrich_risky_pattern_high',
      });
    }
  });
});
