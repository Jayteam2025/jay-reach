import { describe, expect, it } from 'vitest';
import { anglesPermis, champsDisponibles, familleDe } from './entrees.js';
import type { EntreesAccroche } from './types.js';

describe('entrees', () => {
  it("anglesPermis n'offre pas post_reagi sur un post non relu", () => {
    const e: EntreesAccroche = { titre: 'DRH', post: { sujet: 'Recrutement', relu: false } };
    expect(anglesPermis(e)).toEqual(['titre']);
  });

  it('anglesPermis offre post_reagi, nomination et entreprise selon les données', () => {
    const e: EntreesAccroche = {
      entreprise: 'Néolia',
      signal: { kind: 'appointment' },
      post: { sujet: 'Recrutement', relu: true },
    };
    expect(anglesPermis(e)).toEqual(['post_reagi', 'nomination', 'entreprise']);
    expect(anglesPermis({ signal: { kind: 'job_posting' } })).toEqual(['offre_emploi']);
    expect(anglesPermis({})).toEqual([]);
  });

  it('familleDe : engageur ssi post présent', () => {
    expect(familleDe({ post: { relu: false } })).toBe('engageur');
    expect(familleDe({ titre: 'DRH' })).toBe('autre');
  });

  it('champsDisponibles : clés plates, sans valeur vide ni post non relu', () => {
    const e: EntreesAccroche = {
      prenom: 'Claire',
      titre: ' ',
      entreprise: 'Néolia',
      signal: { kind: 'job_posting', titre: 'Chef de projet' },
      post: { auteur: 'Claire', sujet: 'Recrutement', relu: false },
    };
    expect(champsDisponibles(e)).toEqual({
      prenom: 'Claire',
      entreprise: 'Néolia',
      'signal.titre': 'Chef de projet',
    });
    expect(champsDisponibles({ post: { sujet: 'S', auteur: 'A', relu: true } })).toEqual({
      'post.sujet': 'S',
      'post.auteur': 'A',
    });
  });
});
