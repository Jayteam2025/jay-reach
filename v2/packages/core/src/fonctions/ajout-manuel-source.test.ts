import { describe, expect, it } from 'vitest';
import type { Executeur } from '../executeur.js';
import { ForbiddenError } from '../roles.js';
import { ErreurEntree, ErreurIntrouvable, type Contexte } from './contexte.js';
import { sourceManuelleDeCampagne } from './ajout-manuel-source.js';

const CAMPAGNE = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';

/** Un executeur qui repond par marqueur `jr:` ; garde les requetes. Le SQL reel est joue par le harnais pg-verify. */
function faux(reponses: Record<string, unknown[]>) {
  const appels: string[] = [];
  const ex: Executeur = {
    query: async <T,>(texte: string) => {
      appels.push(texte);
      const marque = /jr:(\w+)/.exec(texte)?.[1] ?? '';
      const rows = (reponses[marque] ?? []) as T[];
      return { rows, rowCount: rows.length };
    },
  };
  return { ex, appels };
}
const ctx = (ex: Executeur, role: Contexte['role'] = 'operator'): Contexte => ({
  ex,
  organisationId: ORG,
  utilisateurId: null,
  role,
});

describe('sourceManuelleDeCampagne', () => {
  it('cree : renvoie les identifiants de la liste et de la source', async () => {
    const { ex } = faux({ manuel_campagne: [{}], manuel_liste: [{ id: 'L' }], manuel_source: [{ id: 'S' }] });
    expect(await sourceManuelleDeCampagne(ctx(ex), CAMPAGNE)).toEqual({ sourceId: 'S', listId: 'L' });
  });

  it('retrouve : quand le conflit ne rend rien, relit la ligne existante', async () => {
    const { ex, appels } = faux({
      manuel_campagne: [{}],
      manuel_liste_lire: [{ id: 'L0' }],
      manuel_source_lire: [{ id: 'S0' }],
    });
    expect(await sourceManuelleDeCampagne(ctx(ex), CAMPAGNE)).toEqual({ sourceId: 'S0', listId: 'L0' });
    expect(appels.some((a) => a.includes('jr:manuel_lien') && a.includes('on conflict do nothing'))).toBe(true);
  });

  it('source inactive, fournisseur manual, rattachee a la campagne', async () => {
    const { ex, appels } = faux({ manuel_campagne: [{}], manuel_liste: [{ id: 'L' }], manuel_source: [{ id: 'S' }] });
    await sourceManuelleDeCampagne(ctx(ex), CAMPAGNE);
    const insertion = appels.find((a) => a.includes('jr:manuel_source'))!;
    expect(insertion).toMatch(/'manual'/);
    expect(insertion).toMatch(/false\)/);
  });

  it('campagne hors organisation : ErreurIntrouvable, rien n est ecrit', async () => {
    const { ex, appels } = faux({});
    await expect(sourceManuelleDeCampagne(ctx(ex), CAMPAGNE)).rejects.toBeInstanceOf(ErreurIntrouvable);
    expect(appels).toHaveLength(1);
  });

  it('identifiant invalide : ErreurEntree ; viewer : ForbiddenError', async () => {
    const { ex } = faux({});
    await expect(sourceManuelleDeCampagne(ctx(ex), 'pas-un-uuid')).rejects.toBeInstanceOf(ErreurEntree);
    await expect(sourceManuelleDeCampagne(ctx(ex, 'viewer'), CAMPAGNE)).rejects.toBeInstanceOf(ForbiddenError);
  });
});
