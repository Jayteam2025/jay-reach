import { describe, expect, it } from 'vitest';
import { construireConsigne, EXEMPLES_OPERATEUR_MAX } from './consigne.js';
import type { EntreesAccroche } from './types.js';

const entrees: EntreesAccroche = { prenom: 'Camille', titre: 'Responsable RH', entreprise: 'Atelier Test' };

const base = {
  entrees,
  corpsEtape: 'Bonjour {{prenom}}, je vous écris au sujet du recrutement.',
  langue: 'fr' as const,
  plafond: 180,
  exemplesOperateur: ['Exemple operateur un.', 'Exemple operateur deux.', 'Exemple operateur trois.'],
  exemplesAppris: ['Exemple appris un.'],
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

  it("les exemples de l'opérateur sont tous présents, avant les appris", () => {
    const { system } = construireConsigne({
      ...base,
      exemplesOperateur: ['op1', 'op2', 'op3', 'op4'],
      exemplesAppris: ['ap1', 'ap2'],
    });
    expect(balises(system)).toBe(6);
    const pos = ['op1', 'op2', 'op3', 'op4', 'ap1', 'ap2'].map((x) => system.indexOf(`<example>${x}</example>`));
    expect(pos.every((x) => x >= 0)).toBe(true);
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
  });

  it("au plus dix exemples de l'opérateur, les plus récents (la liste arrive du plus ancien au plus récent)", () => {
    const op = Array.from({ length: 12 }, (_, i) => `op${i + 1}`);
    const { system } = construireConsigne({ ...base, exemplesOperateur: op, exemplesAppris: ['ap1'] });
    expect(EXEMPLES_OPERATEUR_MAX).toBe(10);
    expect(balises(system)).toBe(11);
    expect(system).not.toContain('<example>op1</example>');
    expect(system).not.toContain('<example>op2</example>');
    expect(system).toContain('<example>op3</example>');
    expect(system).toContain('<example>op12</example>');
  });

  it('sans aucun exemple, la consigne ne contient aucune balise <example>', () => {
    const { system } = construireConsigne({ ...base, exemplesOperateur: [], exemplesAppris: [] });
    expect(system).not.toContain('<example>');
  });

  it('un angle imposé supprime les taux de la consigne', () => {
    const { system } = construireConsigne({
      ...base,
      angleImpose: 'titre',
      taux: [{ angle: 'entreprise', taux: 0.5, envois: 40 }],
    });
    expect(system).not.toMatch(/%/);
    expect(system).not.toContain('entreprise');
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
