import { describe, expect, it, vi, beforeEach } from 'vitest';
import type * as JayReachCore from '@jay-reach/core';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('../../lib/contexte', () => ({ contexteCourant: vi.fn() }));
vi.mock('@jay-reach/core', async (importOriginal) => {
  const reel = await importOriginal<typeof JayReachCore>();
  return { ...reel, envoyerTest: vi.fn() };
});

import { contexteCourant } from '../../lib/contexte';
import { envoyerTest, ErreurEntree } from '@jay-reach/core';
import { actionEnvoyerTest } from './step-message';

beforeEach(() => {
  vi.mocked(contexteCourant).mockReset();
  vi.mocked(envoyerTest).mockReset();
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
