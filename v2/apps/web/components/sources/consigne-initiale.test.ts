import { describe, expect, it } from 'vitest';
import { consigneAProposer, consigneInitiale, consigneStockeeDe } from './consigne-initiale';

const proposition = { consigne: 'Consigne recopiée', sourceNom: 'France Travail' };

describe('consigneInitiale', () => {
  it('création : propose la consigne d une autre source', () => {
    expect(consigneInitiale(null, proposition)).toEqual({ consigne: 'Consigne recopiée', copieeDe: 'France Travail' });
  });
  it('création sans proposition : champ vide', () => {
    expect(consigneInitiale(null, null)).toEqual({ consigne: '', copieeDe: undefined });
  });
  it('modification avec consigne vide ou blanche : propose', () => {
    expect(consigneInitiale({ consigneStockee: undefined }, proposition).copieeDe).toBe('France Travail');
    expect(consigneInitiale({ consigneStockee: '   \n' }, proposition).consigne).toBe('Consigne recopiée');
  });
  it('modification sans proposition possible : garde la valeur stockée', () => {
    expect(consigneInitiale({ consigneStockee: '  ' }, null)).toEqual({ consigne: '  ', copieeDe: undefined });
  });
  it('modification avec consigne existante : la garde, sans note', () => {
    expect(consigneInitiale({ consigneStockee: 'Ma consigne' }, proposition)).toEqual({
      consigne: 'Ma consigne',
      copieeDe: undefined,
    });
  });
});

describe('consigneAProposer', () => {
  it('oui en création et pour une consigne vide, non sinon', () => {
    expect(consigneAProposer(null)).toBe(true);
    expect(consigneAProposer({ consigneStockee: ' ' })).toBe(true);
    expect(consigneAProposer({ consigneStockee: undefined })).toBe(true);
    expect(consigneAProposer({ consigneStockee: 'x' })).toBe(false);
  });
});

describe('consigneStockeeDe', () => {
  it('lit la chaîne, ignore le reste', () => {
    expect(consigneStockeeDe({ consigneNotation: 'a' })).toBe('a');
    expect(consigneStockeeDe({ consigneNotation: 3 })).toBeUndefined();
    expect(consigneStockeeDe(null)).toBeUndefined();
  });
});
