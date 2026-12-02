import { describe, expect, it, vi } from 'vitest';
import { ForbiddenError } from '../roles.js';
import type { Executeur } from '../executeur.js';
import type { Contexte } from './contexte.js';
import { LONGUEUR_MIN_CONSIGNE_NOTATION, TYPES_LINKEDIN_COLLECTES } from './sources.js';
import { sourcesNonScorables } from './scorabilite.js';

function faux(rows: Record<string, unknown[]>, role: Contexte['role'] = 'viewer') {
  const appels: Array<[string, unknown[] | undefined]> = [];
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    appels.push([sql, values]);
    for (const [motif, r] of Object.entries(rows)) {
      if (new RegExp(motif, 'i').test(sql)) return { rows: r, rowCount: r.length };
    }
    return { rows: [], rowCount: 0 };
  }) as unknown as Executeur['query'];
  const ctx: Contexte = { ex: { query }, organisationId: 'org-1', utilisateurId: 'user-1', role };
  return { ctx, appels };
}

const CAMPAGNE = '11111111-1111-1111-1111-111111111111';

describe('sourcesNonScorables', () => {
  it('refuse un contexte sans rôle', async () => {
    await expect(sourcesNonScorables(faux({}, null).ctx, CAMPAGNE)).rejects.toThrow(ForbiddenError);
  });

  it('source d’offres sans consigne : rend la ligne avec son motif', async () => {
    const { ctx } = faux({
      'jr:sources_non_scorables': [{ source_id: 's1', nom: 'France Travail', motif: 'consigne_source' }],
    });
    expect(await sourcesNonScorables(ctx, CAMPAGNE)).toEqual([
      { sourceId: 's1', nom: 'France Travail', motif: 'consigne_source' },
    ]);
  });

  it('rend le motif consigne_persona pour une source de personnes', async () => {
    const { ctx } = faux({
      'jr:sources_non_scorables': [{ source_id: 's2', nom: 'Mots-clés', motif: 'consigne_persona' }],
    });
    expect((await sourcesNonScorables(ctx, CAMPAGNE))[0]?.motif).toBe('consigne_persona');
  });

  it('aucune ligne : liste vide', async () => {
    expect(await sourcesNonScorables(faux({}).ctx, CAMPAGNE)).toEqual([]);
  });

  it('une seule requête, filtrée sur l’organisation, seuil et types en paramètres liés', async () => {
    const { ctx, appels } = faux({});
    await sourcesNonScorables(ctx, CAMPAGNE);
    expect(appels).toHaveLength(1);
    const [sql, values] = appels[0]!;
    expect(values).toEqual([CAMPAGNE, 'org-1', LONGUEUR_MIN_CONSIGNE_NOTATION, TYPES_LINKEDIN_COLLECTES]);
    expect(sql).not.toMatch(/\b200\b/);
    expect(sql).toMatch(/so\.is_active/);
    expect(sql).toMatch(/so\.organization_id = \$2/);
    expect(sql).toMatch(/p\.organization_id = \$2/);
  });
});
