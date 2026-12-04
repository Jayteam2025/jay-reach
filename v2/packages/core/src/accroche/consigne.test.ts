import { describe, expect, it } from 'vitest';
import { construireConsigne } from './consigne.js';
import type { EntreesAccroche } from './types.js';

const entrees: EntreesAccroche = { prenom: 'Camille', titre: 'Responsable RH', entreprise: 'Atelier Test' };

const base = {
  entrees,
  corpsEtape: 'Bonjour {{prenom}}, je vous écris au sujet du recrutement.',
  langue: 'fr' as const,
  plafond: 180,
  exemples: ['Exemple appris un.'],
  regles: 'Pas de jargon.',
  taux: [],
  angleImpose: null,
};

const balises = (s: string) => (s.match(/<example>/g) ?? []).length;

describe('construireConsigne', () => {
  it("contient l'angle imposé quand il y en a un", () => {
    const { system, user } = construireConsigne({ ...base, angleImpose: 'nomination' });
    expect(`${system}\n${user}`).toContain('nomination');
    expect(system).toMatch(/impos/i);
  });

  it('ne contient aucun taux quand rien n’est mesuré', () => {
    const { system, user } = construireConsigne(base);
    expect(`${system}\n${user}`).not.toMatch(/%/);
    expect(`${system}\n${user}`).not.toMatch(/taux/i);
  });

  it('donne les taux mesurés comme préférence quand il y en a', () => {
    const { system } = construireConsigne({ ...base, taux: [{ angle: 'titre', taux: 0.123, envois: 40 }] });
    expect(system).toContain('titre');
    expect(system).toContain('12');
  });

  it('liste les champs fournis avec leur clé et les angles permis plus autre', () => {
    const { user, system } = construireConsigne(base);
    expect(user).toContain('prenom');
    expect(user).toContain('Camille');
    expect(user).toContain('Atelier Test');
    expect(user).not.toContain('tailleEntreprise');
    for (const a of ['titre', 'entreprise', 'autre']) expect(system + user).toContain(a);
    expect(user).toContain(base.corpsEtape);
  });

  it('balise entre 3 et 5 exemples, opérateur d’abord puis appris', () => {
    const { system } = construireConsigne(base);
    const n = balises(system);
    expect(n).toBeGreaterThanOrEqual(3);
    expect(n).toBeLessThanOrEqual(5);
    expect(system.indexOf('Exemple appris un.')).toBeGreaterThan(system.indexOf('<example>'));
    const avecPlus = construireConsigne({ ...base, exemples: ['a', 'b', 'c', 'd', 'e', 'f'] });
    expect(balises(avecPlus.system)).toBe(5);
  });

  it('demande la langue de sortie, le plafond, le refus et la recopie des valeurs', () => {
    const fr = construireConsigne(base).system;
    expect(fr).toContain('180');
    expect(fr).toContain('{"refus"');
    expect(fr).toMatch(/français/i);
    expect(construireConsigne({ ...base, langue: 'en' }).system).toMatch(/English/);
    expect(construireConsigne({ ...base, langue: 'nl' }).system).toMatch(/Nederlands|Dutch/);
  });

  it('transmet les règles de l’organisation', () => {
    expect(construireConsigne(base).system).toContain('Pas de jargon.');
  });
});
