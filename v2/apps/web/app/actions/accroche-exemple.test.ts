import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ResultatExemple } from '@jay-reach/worker/handlers/accroche-exemple';

vi.mock('../../lib/contexte', () => ({ contexteCourant: vi.fn() }));
vi.mock('../../lib/db', () => ({ getPool: vi.fn(() => ({})) }));
vi.mock('@jay-reach/worker/handlers/accroche-exemple', () => ({
  ecrireExempleAccroche: vi.fn(),
  dependancesExempleReelles: vi.fn(() => ({})),
}));

import { ecrireExempleAccroche } from '@jay-reach/worker/handlers/accroche-exemple';
import { contexteCourant } from '../../lib/contexte';
import { actionVoirExempleAccroche } from './accroche-exemple';

const ORG = 'org-du-contexte';
const CAMPAGNE = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const VALIDE = { canal: 'email', corps: 'Bonjour {{accroche_ia}}', sujet: 'Objet', exclure: [] };

function contexte(role: 'viewer' | 'operator' | 'admin', campagneTrouvee = true) {
  const query = vi.fn(async () =>
    campagneTrouvee
      ? { rows: [{ name: 'C', source_id: null, locale: 'fr' }], rowCount: 1 }
      : { rows: [], rowCount: 0 },
  );
  vi.mocked(contexteCourant).mockResolvedValue({
    ex: { query },
    organisationId: ORG,
    utilisateurId: 'u',
    role,
    utilisateur: { nomAffiche: 'u' },
  } as unknown as Awaited<ReturnType<typeof contexteCourant>>);
}

const RESULTAT: ResultatExemple = { etat: 'aucun_contact' };

beforeEach(() => {
  vi.mocked(contexteCourant).mockReset();
  vi.mocked(ecrireExempleAccroche).mockReset();
  vi.mocked(ecrireExempleAccroche).mockResolvedValue(RESULTAT);
});

describe('actionVoirExempleAccroche', () => {
  it('refuse un non-administrateur', async () => {
    contexte('operator');
    expect(await actionVoirExempleAccroche(CAMPAGNE, VALIDE)).toEqual({ ok: false, code: 'droits' });
    expect(ecrireExempleAccroche).not.toHaveBeenCalled();
  });

  it('refuse un corps sans {{accroche_ia}}', async () => {
    contexte('admin');
    expect(await actionVoirExempleAccroche(CAMPAGNE, { ...VALIDE, corps: 'Bonjour' })).toEqual({ ok: false, code: 'entree' });
    expect(ecrireExempleAccroche).not.toHaveBeenCalled();
  });

  it('refuse le canal letter', async () => {
    contexte('admin');
    expect(await actionVoirExempleAccroche(CAMPAGNE, { ...VALIDE, canal: 'letter' })).toEqual({ ok: false, code: 'entree' });
    expect(ecrireExempleAccroche).not.toHaveBeenCalled();
  });

  it('refuse une campagne d’une autre organisation', async () => {
    contexte('admin', false);
    expect(await actionVoirExempleAccroche(CAMPAGNE, VALIDE)).toEqual({ ok: false, code: 'introuvable' });
    expect(ecrireExempleAccroche).not.toHaveBeenCalled();
  });

  it('transmet l’organisation du contexte, jamais celle de l’entrée', async () => {
    contexte('admin');
    const r = await actionVoirExempleAccroche(CAMPAGNE, { ...VALIDE, organisationId: 'autre-org' });
    expect(r).toEqual({ ok: true, resultat: RESULTAT });
    const demande = vi.mocked(ecrireExempleAccroche).mock.calls[0]?.[1];
    expect(demande?.organisationId).toBe(ORG);
    expect(demande?.campagneId).toBe(CAMPAGNE);
    expect(demande?.locale).toBe('fr');
  });

  it('une exception du worker rend le code erreur sans son message', async () => {
    contexte('admin');
    vi.mocked(ecrireExempleAccroche).mockRejectedValue(new Error('secret sk-123'));
    const r = await actionVoirExempleAccroche(CAMPAGNE, VALIDE);
    expect(r).toEqual({ ok: false, code: 'erreur' });
    expect(JSON.stringify(r)).not.toContain('sk-123');
  });
});
