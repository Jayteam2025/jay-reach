import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('../../lib/contexte', () => ({ contexteCourant: vi.fn() }));
vi.mock('../../lib/revalidation-layouts', () => ({ revaliderLayoutCampagne: vi.fn() }));
vi.mock('@jay-reach/core', async (importOriginal) => {
  const reel = await importOriginal<typeof import('@jay-reach/core')>();
  return { ...reel, importerCsv: vi.fn() };
});

import { contexteCourant } from '../../lib/contexte';
import { importerCsv, ErreurEntree } from '@jay-reach/core';
import { actionImporterCsvDansCampagne } from './import';

beforeEach(() => {
  vi.mocked(contexteCourant).mockResolvedValue({ organisationId: 'org-1' } as unknown as Awaited<ReturnType<typeof contexteCourant>>);
  vi.mocked(importerCsv).mockReset();
});

describe('actionImporterCsvDansCampagne', () => {
  it('transmet verifierAdresses du formulaire et rend les comptes de vérification', async () => {
    vi.mocked(importerCsv).mockResolvedValue({
      lignesLues: 3, contactsNouveaux: 3, dejaConnus: 0, sansEmailValide: 0, adressesEnVerification: 3, delaiVerificationJours: 2,
    } as unknown as Awaited<ReturnType<typeof importerCsv>>);
    const r = await actionImporterCsvDansCampagne('camp-1', { nom: 'x', verifierAdresses: true });
    expect(importerCsv).toHaveBeenCalledWith(expect.anything(), { nom: 'x', verifierAdresses: true, campagneId: 'camp-1' });
    expect(r).toMatchObject({ ok: true, adressesEnVerification: 3, delaiVerificationJours: 2 });
  });

  it('transmet verifierAdresses: false explicitement', async () => {
    vi.mocked(importerCsv).mockResolvedValue({ lignesLues: 1, contactsNouveaux: 1, dejaConnus: 0, sansEmailValide: 0 } as unknown as Awaited<ReturnType<typeof importerCsv>>);
    await actionImporterCsvDansCampagne('camp-1', { verifierAdresses: false });
    expect(importerCsv).toHaveBeenCalledWith(expect.anything(), { verifierAdresses: false, campagneId: 'camp-1' });
  });

  it('une vérification demandée sans clé Reoon remonte le message du cœur', async () => {
    vi.mocked(importerCsv).mockRejectedValue(new ErreurEntree({ formErrors: ['Ajoutez une clé Reoon pour faire vérifier les adresses, ou décochez la vérification.'], fieldErrors: {} }));
    const r = await actionImporterCsvDansCampagne('camp-1', { verifierAdresses: true });
    expect(r).toEqual({ ok: false, error: 'Entrée invalide.', issues: ['Ajoutez une clé Reoon pour faire vérifier les adresses, ou décochez la vérification.'] });
  });
});
