import { describe, expect, it } from 'vitest';
import type { CompteAngle } from '@jay-reach/core';
import { grouperMesures, remplir } from './ton-affichage';

const SEUIL = 30;
const comptes: CompteAngle[] = [
  { famille: 'autre', angle: 'nomination', envois: 12, reponses: 2 },
  { famille: 'engageur', angle: 'titre', envois: 14, reponses: 3 },
  { famille: 'engageur', angle: 'post_reagi', envois: 34, reponses: 11 },
  { famille: 'engageur', angle: 'entreprise', envois: 10, reponses: 1 },
];

describe('grouperMesures', () => {
  it('range les engageurs avant les autres sources, et les angles les plus envoyés d\'abord', () => {
    const familles = grouperMesures(comptes, SEUIL);
    expect(familles.map((f) => f.famille)).toEqual(['engageur', 'autre']);
    expect(familles[0]?.lignes.map((l) => l.angle)).toEqual(['post_reagi', 'titre', 'entreprise']);
  });

  it('additionne les envois de la famille', () => {
    expect(grouperMesures(comptes, SEUIL).map((f) => f.envois)).toEqual([58, 12]);
  });

  it('ne donne un taux qu\'à partir du seuil : 34 envois et 11 réponses font 32 %, 14 envois n\'en font aucun', () => {
    const [engageur] = grouperMesures(comptes, SEUIL);
    expect(engageur?.lignes.map((l) => l.taux)).toEqual([32, null, null]);
  });

  it('compte l\'angle dès que le seuil est atteint, pas un envoi plus tard', () => {
    const pile: CompteAngle[] = [{ famille: 'autre', angle: 'titre', envois: SEUIL, reponses: 3 }];
    const sous: CompteAngle[] = [{ famille: 'autre', angle: 'titre', envois: SEUIL - 1, reponses: 3 }];
    expect(grouperMesures(pile, SEUIL)[0]?.lignes[0]?.taux).toBe(10);
    expect(grouperMesures(sous, SEUIL)[0]?.lignes[0]?.taux).toBeNull();
  });

  it('omet une famille sans aucun envoi', () => {
    expect(grouperMesures([], SEUIL)).toEqual([]);
    expect(grouperMesures([comptes[0]!], SEUIL).map((f) => f.famille)).toEqual(['autre']);
  });
});

describe('remplir', () => {
  it('remplace les noms connus et laisse les autres', () => {
    expect(remplir('{a} sur {b} ({c})', { a: 1, b: 'deux' })).toBe('1 sur deux ({c})');
  });
});
