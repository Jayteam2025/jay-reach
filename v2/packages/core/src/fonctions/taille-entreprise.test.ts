import { describe, expect, it } from 'vitest';
import {
  categorieDeTranche,
  deciderTaille,
  lireReglageTaille,
  reglageTaille,
  reglageTailleActif,
  DELAI_MAX_TAILLE_JOURS,
  sqlAttendLaMesureDeTaille,
  sqlReglageDeTailleSansResolution,
} from './taille-entreprise.js';
import {
  configLinkedInChangementPoste,
  configLinkedInConcurrent,
  configLinkedInCreateur,
  configLinkedInMotsCles,
  configLinkedInPost,
} from './sources.js';

describe('categorieDeTranche', () => {
  it.each([
    [1, 10, 'tpe'],
    [5, 20, 'tpe'],
    [2, 10, 'tpe'],
    [11, 50, 'pme'],
    [51, 200, 'pme'],
    [201, 500, 'eti'],
    [1001, 5000, 'eti'],
    [5001, 10000, 'grand_compte'],
    [10001, null, 'grand_compte'],
  ] as const)('{%i,%s} -> %s', (min, max, attendu) => {
    expect(categorieDeTranche({ min, max })).toBe(attendu);
  });
});

describe('deciderTaille', () => {
  const mesure = (tranche: { min: number; max: number | null } | null, commerciaux: number | null) => ({
    tranche,
    commerciaux,
  });

  it('garde sans réglage ou sans mesure', () => {
    expect(deciderTaille(undefined, mesure({ min: 1, max: 10 }, 1))).toEqual({ garder: true });
    expect(deciderTaille({ categories: ['pme'] }, null)).toEqual({ garder: true });
  });

  it('exclut une catégorie non retenue', () => {
    expect(deciderTaille({ categories: ['pme'] }, mesure({ min: 201, max: 500 }, null))).toEqual({
      garder: false,
      critere: 'categorie',
    });
  });

  it('garde une catégorie retenue ou une tranche inconnue', () => {
    expect(deciderTaille({ categories: ['eti'] }, mesure({ min: 201, max: 500 }, null))).toEqual({ garder: true });
    expect(deciderTaille({ categories: ['pme'] }, mesure(null, null))).toEqual({ garder: true });
  });

  it('applique minCommerciaux', () => {
    expect(deciderTaille({ minCommerciaux: 5 }, mesure(null, 4))).toEqual({ garder: false, critere: 'commerciaux' });
    expect(deciderTaille({ minCommerciaux: 5 }, mesure(null, 5))).toEqual({ garder: true });
    expect(deciderTaille({ minCommerciaux: 5 }, mesure(null, null))).toEqual({ garder: true });
  });

it('réglage vide : garde', () => {    expect(deciderTaille({}, mesure({ min: 1, max: 10 }, 0))).toEqual({ garder: true });  });  it('les deux échouent : la catégorie prime', () => {    expect(deciderTaille({ categories: ['pme'], minCommerciaux: 5 }, mesure({ min: 201, max: 500 }, 2))).toEqual({      garder: false,      critere: 'categorie',    });  });  it('catégorie exclue avec commerciaux inconnus', () => {    expect(deciderTaille({ categories: ['pme'], minCommerciaux: 5 }, mesure({ min: 201, max: 500 }, null))).toEqual({      garder: false,      critere: 'categorie',    });  });
  it('les deux critères : commerciaux trop bas est signalé', () => {
    expect(deciderTaille({ categories: ['pme'], minCommerciaux: 5 }, mesure({ min: 51, max: 200 }, 2))).toEqual({
      garder: false,
      critere: 'commerciaux',
    });
  });
});

describe('reglageTaille', () => {
  it('refuse les valeurs invalides', () => {
    expect(reglageTaille.safeParse({ categories: [] }).success).toBe(false);
    expect(reglageTaille.safeParse({ minCommerciaux: 0 }).success).toBe(false);
    expect(reglageTaille.safeParse({ autre: 1 }).success).toBe(false);
  });

  it('reglageTailleActif', () => {
    expect(reglageTailleActif(undefined)).toBe(false);
    expect(reglageTailleActif({})).toBe(false);
    expect(reglageTailleActif({ categories: ['tpe'] })).toBe(true);
    expect(reglageTailleActif({ minCommerciaux: 3 })).toBe(true);
  });

  it('lireReglageTaille est tolérante', () => {
    expect(lireReglageTaille({ taille: { minCommerciaux: 3 } })).toEqual({ minCommerciaux: 3 });
    expect(lireReglageTaille({ taille: { categories: [] } })).toBeUndefined();
    expect(lireReglageTaille({})).toBeUndefined();
    expect(lireReglageTaille(null)).toBeUndefined();
  });
});

describe('schémas de config LinkedIn et taille', () => {
  const bases = [
    [configLinkedInPost, { urlPost: 'https://x', garder: ['commente'] }],
    [configLinkedInConcurrent, { pagesConcurrentes: ['a'], garder: ['reagi'] }],
    [configLinkedInCreateur, { profilsCreateurs: ['a'], garder: ['reagi'] }],
    [configLinkedInMotsCles, { sujets: ['a'] }],
    [configLinkedInChangementPoste, {}],
  ] as const;

  it.each(bases)('accepte avec et sans taille', (schema, base) => {
    expect(schema.safeParse(base).success).toBe(true);
    expect(schema.safeParse({ ...base, taille: { categories: ['pme'], minCommerciaux: 5 } }).success).toBe(true);
    expect(schema.safeParse({ ...base, taille: { categories: [] } }).success).toBe(false);
  });
});

describe('sqlAttendLaMesureDeTaille', () => {
  it('lit le réglage de la source et la résolution du signal, sous les alias donnés', () => {
    const sql = sqlAttendLaMesureDeTaille('sg', 'src', 'ctc');
    expect(sql).toContain("src.config -> 'taille'");
    expect(sql).toContain('sg.taille_resolue_le is null');
    expect(sql).not.toMatch(/\b(so|s)\./);
  });

  it('une personne sans adresse de profil n attend aucune mesure (alias du contact)', () => {
    expect(sqlAttendLaMesureDeTaille('sg', 'src', 'ctc')).toContain('ctc.linkedin_url is not null');
  });

  it('ne retient qu un signal qualified, note depuis moins de DELAI_MAX_TAILLE_JOURS jours (constante du core)', () => {
    const sql = sqlAttendLaMesureDeTaille('sg', 'src', 'ctc');
    expect(sql).toContain("sg.status = 'qualified'");
    expect(sql).toContain('coalesce(sg.scored_at, sg.created_at)');
    expect(sql).toContain(`make_interval(days => ${DELAI_MAX_TAILLE_JOURS})`);
  });

  it('la selection du job (sans statut ni age) ne porte ni l un ni l autre', () => {
    const sql = sqlReglageDeTailleSansResolution('sg', 'src');
    expect(sql).toContain('sg.taille_resolue_le is null');
    expect(sql).not.toContain('status');
    expect(sql).not.toContain('scored_at');
  });
});
