import { describe, expect, it } from 'vitest';
import {
  PART_EXPLORATION,
  SEUIL_MESURE,
  choisirAngleImpose,
  selectionnerExemplesAppris,
  tauxMesures,
  type CompteAngle,
} from './apprentissage.js';
import type { Angle, Famille } from './types.js';

const compte = (angle: Angle, envois: number, reponses: number, famille: Famille = 'autre'): CompteAngle => ({
  famille,
  angle,
  envois,
  reponses,
});

describe('tauxMesures', () => {
  it('ignore une case à 29 envois et garde celle à 30', () => {
    expect(SEUIL_MESURE).toBe(30);
    const r = tauxMesures([compte('titre', 29, 10), compte('entreprise', 30, 3)], 'autre');
    expect(r).toEqual([{ angle: 'entreprise', taux: 0.1, envois: 30 }]);
  });

  it('trie par taux décroissant et ne mélange pas les familles', () => {
    const r = tauxMesures(
      [
        compte('titre', 40, 4),
        compte('entreprise', 40, 12),
        compte('nomination', 100, 90, 'engageur'),
      ],
      'autre',
    );
    expect(r.map((x) => x.angle)).toEqual(['entreprise', 'titre']);
  });
});

describe('choisirAngleImpose', () => {
  const permis: Angle[] = ['titre', 'entreprise'];

  it('renvoie null quand alea = 0.2 (borne exclue)', () => {
    expect(PART_EXPLORATION).toBe(0.2);
    expect(choisirAngleImpose(() => 0.2, permis, [], 'autre')).toBeNull();
  });

  it('renvoie null sans angle permis', () => {
    expect(choisirAngleImpose(() => 0, [], [], 'autre')).toBeNull();
  });

  it("choisit l'angle permis le moins envoyé dans la famille", () => {
    const comptes = [compte('titre', 50, 5), compte('entreprise', 10, 1), compte('entreprise', 500, 0, 'engageur')];
    expect(choisirAngleImpose(() => 0.1, permis, comptes, 'autre')).toBe('entreprise');
  });

  it('compte un angle jamais envoyé pour zéro et départage les égalités par alea', () => {
    const vals = [0.1, 0.99];
    const alea = () => vals.shift() ?? 0;
    expect(choisirAngleImpose(alea, permis, [], 'autre')).toBe('entreprise');
    const vals2 = [0.1, 0];
    expect(choisirAngleImpose(() => vals2.shift() ?? 0, permis, [], 'autre')).toBe('titre');
  });
});

describe('selectionnerExemplesAppris', () => {
  it('plafonne à 2 par case et 5 au total, plus récents d’abord', () => {
    const appris = [
      ...['a1', 'a2', 'a3'].map((body) => ({ body, angle: 'titre' as const, famille: 'autre' as const })),
      ...['b1', 'b2', 'b3'].map((body) => ({ body, angle: 'entreprise' as const, famille: 'autre' as const })),
      ...['c1', 'c2'].map((body) => ({ body, angle: 'titre' as const, famille: 'engageur' as const })),
      { body: 'd1', angle: 'nomination' as const, famille: 'autre' as const },
    ];
    expect(selectionnerExemplesAppris(appris)).toEqual(['a1', 'a2', 'b1', 'b2', 'c1']);
  });
});
