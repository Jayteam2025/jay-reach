import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('../../lib/contexte', () => ({ contexteCourant: vi.fn() }));
vi.mock('@jay-reach/core', async (importOriginal) => {
  const reel = await importOriginal<typeof import('@jay-reach/core')>();
  return { ...reel, apercuAjoutManuel: vi.fn(), ajouterManuellement: vi.fn(), retirerDemandeAjout: vi.fn() };
});

import { revalidatePath } from 'next/cache';
import { contexteCourant } from '../../lib/contexte';
import {
  ajouterManuellement,
  apercuAjoutManuel,
  ErreurEntree,
  ForbiddenError,
  retirerDemandeAjout,
} from '@jay-reach/core';
import { actionAjouterPersonnes, actionApercuAjout, actionRetirerDemandeAjout } from './ajout-manuel';

const leads = [{ email: 'ana@exemple.test', prenom: 'Ana' }];

beforeEach(() => {
  vi.mocked(revalidatePath).mockReset();
  vi.mocked(contexteCourant).mockResolvedValue({ organisationId: 'org-1' } as unknown as Awaited<ReturnType<typeof contexteCourant>>);
  vi.mocked(apercuAjoutManuel).mockReset();
  vi.mocked(ajouterManuellement).mockReset();
  vi.mocked(retirerDemandeAjout).mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('actionApercuAjout', () => {
  it('rend les lignes et ne revalide rien', async () => {
    vi.mocked(apercuAjoutManuel).mockResolvedValue({ lignes: [], campagneNommeUnPost: false });
    const r = await actionApercuAjout('camp-1', leads);
    expect(r).toEqual({ ok: true, lignes: [], campagneNommeUnPost: false });
    expect(apercuAjoutManuel).toHaveBeenCalledWith(expect.anything(), { campagneId: 'camp-1', leads });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('ForbiddenError donne une clé de libellé', async () => {
    vi.mocked(apercuAjoutManuel).mockRejectedValue(new ForbiddenError('viewer', 'operator'));
    expect(await actionApercuAjout('camp-1', leads)).toEqual({ ok: false, error: 'forbidden', messageKey: 'ajoutManuel.droitRequis' });
  });

  it('une entrée invalide rend une clé de libellé, jamais les messages de validation', async () => {
    vi.mocked(apercuAjoutManuel).mockRejectedValue(new ErreurEntree({ formErrors: ['trop de leads'], fieldErrors: { leads: ['min 1'] } }));
    expect(await actionApercuAjout('camp-1', [])).toEqual({ ok: false, error: 'invalid', messageKey: 'ajoutManuel.entreeInvalide' });
  });
});

describe('actionAjouterPersonnes', () => {
  it('un succès revalide les contacts de la campagne et passe forcer', async () => {
    vi.mocked(ajouterManuellement).mockResolvedValue({ inscrits: 1, enAttente: 0, ignores: [], erreurs: [] });
    const r = await actionAjouterPersonnes('camp-1', leads, ['https://www.linkedin.com/in/ana-exemple']);
    expect(r).toEqual({ ok: true, inscrits: 1, enAttente: 0, ignores: [], erreurs: [] });
    expect(ajouterManuellement).toHaveBeenCalledWith(expect.anything(), { campagneId: 'camp-1', leads, forcer: ['https://www.linkedin.com/in/ana-exemple'] });
    expect(revalidatePath).toHaveBeenCalledWith('/campaigns/camp-1/contacts');
  });

  it('transmet verifierAdresses reçu du formulaire, vrai comme faux', async () => {
    vi.mocked(ajouterManuellement).mockResolvedValue({ inscrits: 1, enAttente: 0, ignores: [], erreurs: [], adressesEnVerification: 1, delaiVerificationJours: null });
    const r = await actionAjouterPersonnes('camp-1', leads, [], true);
    expect(ajouterManuellement).toHaveBeenLastCalledWith(expect.anything(), { campagneId: 'camp-1', leads, forcer: [], verifierAdresses: true });
    expect(r).toMatchObject({ ok: true, adressesEnVerification: 1, delaiVerificationJours: null });
    await actionAjouterPersonnes('camp-1', leads, [], false);
    expect(ajouterManuellement).toHaveBeenLastCalledWith(expect.anything(), { campagneId: 'camp-1', leads, forcer: [], verifierAdresses: false });
  });

  it('ForbiddenError donne une clé de libellé, sans revalider', async () => {
    vi.mocked(ajouterManuellement).mockRejectedValue(new ForbiddenError('viewer', 'operator'));
    expect(await actionAjouterPersonnes('camp-1', leads, [])).toEqual({ ok: false, error: 'forbidden', messageKey: 'ajoutManuel.droitRequis' });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('une entrée invalide rend une clé de libellé', async () => {
    vi.mocked(ajouterManuellement).mockRejectedValue(new ErreurEntree({ formErrors: [], fieldErrors: { leads: ['min 1'] } }));
    expect(await actionAjouterPersonnes('camp-1', [], [])).toEqual({ ok: false, error: 'invalid', messageKey: 'ajoutManuel.entreeInvalide' });
  });

  it('le message brut de la base ne part jamais au client : clé de libellé, journal serveur', async () => {
    vi.mocked(ajouterManuellement).mockResolvedValue({
      inscrits: 0,
      enAttente: 0,
      ignores: [],
      erreurs: [{ cle: 'ana@exemple.test', message: 'duplicate key DETAIL (email)=(zed@exemple.test)', code: '23505', contrainte: 'x_idx' }],
    });
    const r = await actionAjouterPersonnes('camp-1', leads, []);
    expect(r).toMatchObject({ ok: true, erreurs: [{ cle: 'ana@exemple.test', messageKey: 'ajoutManuel.erreurLead' }] });
    expect(JSON.stringify(r)).not.toContain('duplicate key');
    expect(console.error).toHaveBeenCalledWith(expect.any(String), { ligne: 0, code: '23505', contrainte: 'x_idx' });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('ana@exemple.test');
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('zed@');
  });
});

describe('actionRetirerDemandeAjout', () => {
  it('un identifiant invalide est refusé avant tout appel', async () => {
    expect(await actionRetirerDemandeAjout('camp-1', 'd1')).toEqual({ ok: false, error: 'invalid', messageKey: 'ajoutManuel.entreeInvalide' });
    expect(retirerDemandeAjout).not.toHaveBeenCalled();
  });

  it('une erreur imprévue ne renvoie pas son message brut', async () => {
    vi.mocked(retirerDemandeAjout).mockRejectedValue(Object.assign(new Error('Key (email)=(ana@exemple.test) exists'), { code: '23505' }));
    const r = await actionRetirerDemandeAjout('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222');
    expect(r).toEqual({ ok: false, error: 'unexpected', messageKey: 'ajoutManuel.erreurInattendue' });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('ana@exemple.test');
  });

  it('un retrait réussi revalide', async () => {
    vi.mocked(retirerDemandeAjout).mockResolvedValue({ retiree: true });
    expect(await actionRetirerDemandeAjout('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222')).toEqual({ ok: true });
    expect(retirerDemandeAjout).toHaveBeenCalledWith(expect.anything(), '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222');
    expect(revalidatePath).toHaveBeenCalledWith('/campaigns/11111111-1111-4111-8111-111111111111/contacts');
  });

  it('une demande en attente est refusée avec une clé de libellé', async () => {
    vi.mocked(retirerDemandeAjout).mockResolvedValue({ retiree: false, motif: 'en_attente' });
    expect(await actionRetirerDemandeAjout('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222')).toEqual({ ok: false, error: 'pending', messageKey: 'ajoutManuel.retraitEnAttente' });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('ForbiddenError donne une clé de libellé', async () => {
    vi.mocked(retirerDemandeAjout).mockRejectedValue(new ForbiddenError('viewer', 'operator'));
    expect(await actionRetirerDemandeAjout('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222')).toEqual({ ok: false, error: 'forbidden', messageKey: 'ajoutManuel.droitRequis' });
  });
});
