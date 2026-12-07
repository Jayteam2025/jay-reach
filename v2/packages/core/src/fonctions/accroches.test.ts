import { describe, expect, it, vi } from 'vitest';
import type { Executeur } from '../executeur.js';
import { lireCandidatExemple, sqlEcrivable } from './accroches.js';

type Ligne = Awaited<ReturnType<Executeur['query']>>['rows'][number];

function ligne(id: string, extra: Record<string, unknown> = {}): Ligne {
  return { enrollment_id: id, first_name: 'Awa', initiale_nom: 'D', job_title: 'DRH', company_name: 'Acme', campaign_name: 'Camp', ...extra };
}

/** Exécuteur factice : rend les réponses dans l'ordre, garde les requêtes émises. */
function faux(reponses: Ligne[][]) {
  const query = vi.fn(async () => {
    const rows = reponses.shift() ?? [];
    return { rows, rowCount: rows.length };
  }) as unknown as Executeur['query'];
  const appels = () => (query as unknown as ReturnType<typeof vi.fn>).mock.calls as unknown as [string, unknown[]][];
  return { ex: { query } satisfies Executeur, appels };
}

describe('lireCandidatExemple', () => {
  it("prend d'abord la campagne éditée", async () => {
    const { ex, appels } = faux([[ligne('e1')]]);
    const c = await lireCandidatExemple(ex, 'org-1', 'camp-1', [], () => 0);
    expect(c).toEqual({
      enrollmentId: 'e1', prenom: 'Awa', initialeNom: 'D', titre: 'DRH', entreprise: 'Acme', campagneNom: 'Camp', memeCampagne: true,
    });
    expect(appels()).toHaveLength(1);
    expect(appels()[0]?.[1]).toContain('camp-1');
  });

  it("se replie sur les autres campagnes de l'organisation", async () => {
    const { ex, appels } = faux([[], [ligne('e2')]]);
    const c = await lireCandidatExemple(ex, 'org-1', 'camp-1', [], () => 0);
    expect(c?.memeCampagne).toBe(false);
    expect(appels()).toHaveLength(2);
    expect(appels()[0]?.[0]).toMatch(/e\.campaign_id = \$3::uuid/);
    expect(appels()[1]?.[0]).toMatch(/e\.campaign_id <> \$3::uuid/);
  });

  it('tire au hasard parmi les lignes', async () => {
    const { ex } = faux([[ligne('a'), ligne('b'), ligne('c')]]);
    const c = await lireCandidatExemple(ex, 'org-1', 'camp-1', [], () => 0.99);
    expect(c?.enrollmentId).toBe('c');
  });

  it('rend null quand tout est exclu', async () => {
    const { ex } = faux([[], []]);
    expect(await lireCandidatExemple(ex, 'org-1', 'camp-1', ['x'], () => 0)).toBeNull();
  });

  it('les deux requêtes portent borne, ordre, organisation, exclusion et prédicat écrivable', async () => {
    const { ex, appels } = faux([[], []]);
    await lireCandidatExemple(ex, 'org-1', 'camp-1', ['x', 'y'], () => 0);
    for (const [sql, valeurs] of appels()) {
      expect(sql).toMatch(/limit 50/);
      expect(sql).toMatch(/order by acc\.started_at desc/);
      expect(sql).toMatch(/organization_id = \$1/);
      expect(sql).toMatch(/not \(e\.id = any\(\$2::uuid\[\]\)\)/);
      expect(sql).toContain(sqlEcrivable('acc', { campagneNonArchivee: true }));
      expect(valeurs[0]).toBe('org-1');
      expect(valeurs[1]).toEqual(['x', 'y']);
    }
  });
});
