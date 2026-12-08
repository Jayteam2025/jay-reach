import { describe, expect, it, vi, beforeEach } from 'vitest';
import type * as JayReachCore from '@jay-reach/core';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('../../lib/contexte', () => ({ contexteCourant: vi.fn() }));
vi.mock('@jay-reach/core', async (importOriginal) => {
  const reel = await importOriginal<typeof JayReachCore>();
  return { ...reel, envoyerTest: vi.fn(), supprimerEtape: vi.fn() };
});

import { contexteCourant } from '../../lib/contexte';
import { envoyerTest, supprimerEtape, ErreurConflit, ErreurEntree } from '@jay-reach/core';
import { actionEnvoyerTest, actionSupprimerEtape } from './step-message';

beforeEach(() => {
  vi.mocked(contexteCourant).mockReset();
  vi.mocked(envoyerTest).mockReset();
  vi.mocked(supprimerEtape).mockReset();
});

describe('actionEnvoyerTest', () => {
  it('rend le code accroche_test au composant, qui le traduit sans relire le texte du cœur', async () => {
    vi.mocked(envoyerTest).mockRejectedValue(
      new ErreurEntree({ formErrors: ['texte du cœur'], fieldErrors: {}, code: 'accroche_test' }),
    );
    const res = await actionEnvoyerTest('camp-1', 'etape-1');
    expect(res).toMatchObject({ ok: false, code: 'accroche_test' });
  });

  it('une entrée invalide sans code n’en invente pas', async () => {
    vi.mocked(envoyerTest).mockRejectedValue(new ErreurEntree({ formErrors: ['x'], fieldErrors: {} }));
    const res = await actionEnvoyerTest('camp-1', 'etape-1');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBeUndefined();
  });
});

describe('actionSupprimerEtape', () => {
  it('un interblocage Postgres (40P01) devient le code reessayer : rien n’a été modifié', async () => {
    vi.mocked(supprimerEtape).mockRejectedValue(Object.assign(new Error('deadlock detected'), { code: '40P01' }));
    const res = await actionSupprimerEtape('camp-1', 'etape-1');
    expect(res).toMatchObject({ ok: false, code: 'reessayer' });
  });

  it('un autre code Postgres ne devient pas reessayer', async () => {
    vi.mocked(supprimerEtape).mockRejectedValue(Object.assign(new Error('x'), { code: '40001' }));
    const res = await actionSupprimerEtape('camp-1', 'etape-1');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBeUndefined();
  });

  it('le refus de l’invitation suivie d’un message garde son texte, sans code', async () => {
    vi.mocked(supprimerEtape).mockRejectedValue(new ErreurConflit('Supprimez d’abord le message.'));
    const res = await actionSupprimerEtape('camp-1', 'etape-1');
    expect(res).toEqual({ ok: false, error: 'Supprimez d’abord le message.' });
  });
});
