import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('../../lib/contexte', () => ({ contexteCourant: vi.fn() }));
vi.mock('@jay-reach/core', async (importOriginal) => {
  const reel = await importOriginal<typeof import('@jay-reach/core')>();
  return { ...reel, ecrireVerificationAdresses: vi.fn(), lireVerificationAdresses: vi.fn() };
});

import { revalidatePath } from 'next/cache';
import { contexteCourant } from '../../lib/contexte';
import { ecrireVerificationAdresses, ErreurEntree, ForbiddenError, lireVerificationAdresses } from '@jay-reach/core';
import { actionEcrireVerificationAdresses, actionLireVerificationAdresses } from './verification-adresses';

beforeEach(() => {
  vi.mocked(revalidatePath).mockReset();
  vi.mocked(contexteCourant).mockResolvedValue({ organisationId: 'org-1' } as unknown as Awaited<ReturnType<typeof contexteCourant>>);
  vi.mocked(ecrireVerificationAdresses).mockReset();
  vi.mocked(lireVerificationAdresses).mockReset();
});

describe('actionEcrireVerificationAdresses', () => {
  it('appelle le cœur avec { active } et revalide Fournisseurs', async () => {
    vi.mocked(ecrireVerificationAdresses).mockResolvedValue(undefined);
    expect(await actionEcrireVerificationAdresses(true)).toEqual({ ok: true });
    expect(ecrireVerificationAdresses).toHaveBeenCalledWith(expect.anything(), { active: true });
    expect(revalidatePath).toHaveBeenCalledWith('/settings/providers');
  });

  it('transmet false tel quel', async () => {
    vi.mocked(ecrireVerificationAdresses).mockResolvedValue(undefined);
    await actionEcrireVerificationAdresses(false);
    expect(ecrireVerificationAdresses).toHaveBeenCalledWith(expect.anything(), { active: false });
  });

  it('un viewer est refusé sans revalidation', async () => {
    vi.mocked(ecrireVerificationAdresses).mockRejectedValue(new ForbiddenError('viewer', 'operator'));
    expect(await actionEcrireVerificationAdresses(true)).toEqual({ ok: false, error: 'Droit opérateur requis.' });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('rend le message du cœur quand la clé Reoon manque', async () => {
    vi.mocked(ecrireVerificationAdresses).mockRejectedValue(new ErreurEntree({ formErrors: ['Ajoutez une clé Reoon.'], fieldErrors: {} }));
    expect(await actionEcrireVerificationAdresses(true)).toEqual({ ok: false, error: 'Ajoutez une clé Reoon.' });
  });
});

describe('actionLireVerificationAdresses', () => {
  it('rend l\'état lu', async () => {
    vi.mocked(lireVerificationAdresses).mockResolvedValue({ active: true, cleReoon: true, plafondJour: 20 });
    expect(await actionLireVerificationAdresses()).toEqual({ ok: true, active: true, cleReoon: true, plafondJour: 20 });
  });
});
