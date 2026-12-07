import { describe, expect, it } from 'vitest';
import { TON_STATUT_CAMPAGNE } from './statut-campagne';

describe('TON_STATUT_CAMPAGNE', () => {
  it('donne un ton différent à chacun des quatre statuts', () => {
    const tons = Object.values(TON_STATUT_CAMPAGNE);
    expect(tons).toHaveLength(4);
    expect(new Set(tons).size).toBe(4);
  });
  it('affiche le brouillon en ton info', () => {
    expect(TON_STATUT_CAMPAGNE.draft).toBe('info');
  });
});
