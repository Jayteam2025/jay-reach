/**
 * Passage à blanc des accroches, dépendances factices. Le SQL (contexte virtuel, sélection des leads, absence
 * d'écriture) n'est PAS prouvé ici : c'est le rôle de `test/pg-verify/accroche-essai.sh`.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ContexteEcriture } from '@jay-reach/core';
import type { DependancesAccroche } from './accroche.js';
import { executerCommande, type DependancesEssai, type LecturesAccroche } from './accroche-essai.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const ENR_A = '33333333-3333-4333-8333-333333333331';
const ENR_B = '33333333-3333-4333-8333-333333333332';
const CT_A = '55555555-5555-4555-8555-555555555551';
const CT_B = '55555555-5555-4555-8555-555555555552';

const CONTEXTE: ContexteEcriture = {
  statut: 'pending',
  creeeLe: new Date('2026-12-04T08:00:00Z'),
  ecrivable: true,
  tentatives: 0,
  campagneId: '44444444-4444-4444-8444-444444444444',
  enrollmentId: ENR_A,
  locale: 'fr',
  nomOrganisation: 'Atelier Exemple',
  prenom: 'Camille',
  titre: 'Responsable logistique',
  entreprise: 'Société Fictive',
  tailleEntreprise: null,
  categorieEntreprise: null,
  signal: null,
  post: { etat: 'aucun' },
};
const BONNE = JSON.stringify({
  angle: 'titre',
  phrase: 'Comment organisez-vous la logistique au quotidien ?',
  faits: [{ champ: 'titre', valeur: 'Responsable logistique' }],
});
const FAUSSE = JSON.stringify({
  angle: 'titre',
  phrase: 'Vous dirigez la logistique chez Imaginaire ?',
  faits: [{ champ: 'titre', valeur: 'Responsable logistique' }],
});

function montage(opts: { textes?: string[]; credit?: boolean[] } = {}) {
  const textes = [...(opts.textes ?? [BONNE])];
  const credits = [...(opts.credit ?? [])];
  const sorties: string[] = [];
  const ecritures = {
    compterTentative: vi.fn(async () => undefined),
    repousserAuLendemain: vi.fn(async () => undefined),
    repousserDansMinutes: vi.fn(async () => undefined),
    terminerSansTexte: vi.fn(async () => undefined),
    ecrire: vi.fn(async () => undefined),
    relacher: vi.fn(async () => undefined),
  };
  const lectures: LecturesAccroche = {
    lireContexte: vi.fn(async () => null),
    lireEtapes: vi.fn(async () => [{ position: 0, canal: 'email', corps: '{{accroche_ia}}\n\nBonne journée.', dansLeCorps: true }]),
    longueurSansAccroche: vi.fn(async () => 100),
    lireRegles: vi.fn(async () => ''),
    lireComptes: vi.fn(async () => []),
    lireExemples: vi.fn(async () => ({ operateur: [], appris: [] })),
    modelePour: vi.fn(async () => ({
      modele: 'modele-test',
      complete: async () => ({ text: textes.shift() ?? BONNE, usage: { input_tokens: 1, output_tokens: 1 } }),
    })),
    prendreCredit: vi.fn(async () => credits.shift() ?? true),
    alea: () => 0.9,
  };
  // Le type `LecturesAccroche` n'a pas les écritures : une base de production complète est passée en plus, pour
  // prouver qu'AUCUNE n'est appelée.
  const base: DependancesAccroche = { ...lectures, ...ecritures };
  const d: DependancesEssai = {
    ecrire: (l) => sorties.push(l),
    lireInscriptions: vi.fn(async () => [
      { enrollmentId: ENR_A, contactId: CT_A },
      { enrollmentId: ENR_B, contactId: CT_B },
    ]),
    lireContexteEssai: vi.fn(async (_org, enr) => ({ ...CONTEXTE, enrollmentId: enr })),
    lirePremiereEtape: vi.fn(async () => ({ position: 0, canal: 'email', corps: 'Bonjour {{prenom}}', dansLeCorps: false })),
    base,
  };
  return { d, base, ecritures, sorties };
}

describe('jay-reach accroche essai', () => {
  it("l'essai n'écrit aucune ligne accroches et ne relâche rien", async () => {
    const { d, ecritures, sorties } = montage();
    const code = await executerCommande(['essai', '--organisation', ORG, '--nombre', '2'], d);
    expect(code).toBe(0);
    for (const f of Object.values(ecritures)) expect(f).not.toHaveBeenCalled();
    expect(d.base.lireContexte).not.toHaveBeenCalled();
    expect(d.base.prendreCredit).toHaveBeenCalledTimes(2);
    expect(sorties).toHaveLength(3);
    expect(JSON.parse(sorties[0] ?? '')).toEqual({
      contact_id: CT_A,
      angle: 'titre',
      phrase: 'Comment organisez-vous la logistique au quotidien ?',
      explored: false,
      verdict: 'written',
      jetons: { entree: 1, sortie: 1 },
    });
    expect(JSON.parse(sorties[2] ?? '')).toEqual({
      total: 2, written: 2, refused: 0, guard_failed: 0, failed: 0, reportees: 0, taux_guard_failed: 0, credit_atteint: false, arret: null,
      jetons_entree: 2, jetons_sortie: 2, modele: 'modele-test',
    });
  });

  it('une garde en échec ne relâche rien, garde la phrase refusée et compte dans le taux', async () => {
    const { d, ecritures, sorties } = montage({ textes: [FAUSSE, BONNE] });
    await executerCommande(['essai', '--organisation', ORG], d);
    for (const f of Object.values(ecritures)) expect(f).not.toHaveBeenCalled();
    const premiere = JSON.parse(sorties[0] ?? '');
    expect(premiere).toMatchObject({ contact_id: CT_A, angle: 'titre', phrase: 'Vous dirigez la logistique chez Imaginaire ?', verdict: 'guard_failed:nom_propre' });
    expect(JSON.parse(sorties[2] ?? '')).toMatchObject({ total: 2, written: 1, guard_failed: 1, taux_guard_failed: 0.5 });
  });

  it("le plafond de crédit atteint arrête l'essai et le dit", async () => {
    const { d, ecritures, sorties } = montage({ credit: [true, false] });
    await executerCommande(['essai', '--organisation', ORG], d);
    for (const f of Object.values(ecritures)) expect(f).not.toHaveBeenCalled();
    expect(sorties).toHaveLength(3);
    expect(JSON.parse(sorties[1] ?? '')).toMatchObject({ contact_id: CT_B, verdict: 'reportee' });
    expect(JSON.parse(sorties[2] ?? '')).toMatchObject({ total: 2, written: 1, reportees: 1, credit_atteint: true, arret: 'credit_atteint' });
    expect(d.base.prendreCredit).toHaveBeenCalledTimes(2);
  });

  it("la première erreur du modèle arrête l'essai : synthèse et motif, aucun crédit pour les leads suivants", async () => {
    const { d, ecritures, sorties } = montage();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    d.base.modelePour = vi.fn(async () => ({
      modele: 'modele-test',
      complete: async () => {
        throw new Error('cle revoquee');
      },
    }));
    await executerCommande(['essai', '--organisation', ORG], d);
    for (const f of Object.values(ecritures)) expect(f).not.toHaveBeenCalled();
    expect(d.base.prendreCredit).toHaveBeenCalledTimes(1);
    expect(sorties).toHaveLength(2);
    expect(JSON.parse(sorties[0] ?? '')).toMatchObject({ contact_id: CT_A, verdict: 'reportee' });
    expect(JSON.parse(sorties[1] ?? '')).toMatchObject({ total: 1, reportees: 1, credit_atteint: false, arret: 'erreur_modele' });
  });

  it("sans étape utilisant la variable (rien:sans_modele), l'essai s'arrête et le dit", async () => {
    const { d, sorties } = montage();
    d.base.lireEtapes = vi.fn(async () => []);
    await executerCommande(['essai', '--organisation', ORG], d);
    expect(d.base.prendreCredit).not.toHaveBeenCalled();
    expect(sorties).toHaveLength(2);
    expect(JSON.parse(sorties[0] ?? '')).toMatchObject({ verdict: 'rien:sans_modele' });
    expect(JSON.parse(sorties[1] ?? '')).toMatchObject({ total: 1, arret: 'sans_modele' });
  });

  it('prend le crédit demandé et le nombre par défaut est 20', async () => {
    const { d } = montage();
    await executerCommande(['essai', '--organisation', ORG], d);
    expect(d.lireInscriptions).toHaveBeenCalledWith(ORG, 20, undefined);
  });

  it('--campagne : passée à la sélection, et la première étape à message sert de modèle si aucune n\'utilise la variable', async () => {
    const CAMP = '33333333-3333-4333-8333-333333333333';
    const { d, ecritures } = montage();
    d.base.lireEtapes = vi.fn(async () => []);
    await executerCommande(['essai', '--organisation', ORG, '--campagne', CAMP], d);
    expect(d.lireInscriptions).toHaveBeenCalledWith(ORG, 20, CAMP);
    expect(d.lirePremiereEtape).toHaveBeenCalled();
    expect(d.base.prendreCredit).toHaveBeenCalledTimes(2);
    for (const f of Object.values(ecritures)) expect(f).not.toHaveBeenCalled();
  });

  it('sans --campagne : aucune étape avec la variable reste un arrêt sans_modele, la première étape n\'est pas lue', async () => {
    const { d, sorties } = montage();
    d.base.lireEtapes = vi.fn(async () => []);
    await executerCommande(['essai', '--organisation', ORG], d);
    expect(d.lirePremiereEtape).not.toHaveBeenCalled();
    expect(JSON.parse(sorties[sorties.length - 1] ?? '')).toMatchObject({ arret: 'sans_modele' });
  });

  describe('--corps', () => {
    const CAMP = '33333333-3333-4333-8333-333333333333';
    const CORPS = 'Bonjour {{prenom}},\n\n{{ accroche_ia }}\n\nBonne journée.';

    it.each([
      [['essai', '--organisation', ORG, '--corps', CORPS]],
      [['essai', '--organisation', ORG, '--campagne', CAMP, '--corps', 'Bonjour {{prenom}}']],
      [['essai', '--organisation', ORG, '--campagne', CAMP, '--corps', `${'a'.repeat(5000)}{{accroche_ia}}`]],
    ])('--corps refusé %j : code 2, usage, rien lu', async (argv) => {
      const { d, sorties } = montage();
      expect(await executerCommande(argv, d)).toBe(2);
      expect(sorties.join('\n')).toContain('Usage');
      expect(d.lireInscriptions).not.toHaveBeenCalled();
      expect(d.base.prendreCredit).not.toHaveBeenCalled();
    });

    it("le corps fourni remplace celui de l'étape de référence, sans rien écrire", async () => {
      const { d, ecritures } = montage();
      const lireEtapesBase = vi.fn(async () => []);
      d.base.lireEtapes = lireEtapesBase;
      const requetes: string[] = [];
      d.base.modelePour = vi.fn(async () => ({
        modele: 'modele-test',
        complete: async (req: { user: string }) => {
          requetes.push(req.user);
          return { text: BONNE, usage: { input_tokens: 1, output_tokens: 1 } };
        },
      }));
      await executerCommande(['essai', '--organisation', ORG, '--campagne', CAMP, '--corps', CORPS, '--nombre', '2'], d);
      expect(requetes).toHaveLength(2);
      for (const u of requetes) {
        expect(u).toContain('{{ accroche_ia }}\n\nBonne journée.');
        expect(u).not.toContain('Bonjour {{prenom}}"');
      }
      for (const f of Object.values(ecritures)) expect(f).not.toHaveBeenCalled();
    });

    it("l'étape qui utilise déjà la variable est celle dont le corps change", async () => {
      const { d } = montage();
      d.base.lireEtapes = vi.fn(async () => [{ position: 3, canal: 'email', corps: 'ancien texte {{accroche_ia}}', dansLeCorps: true }]);
      const requetes: string[] = [];
      d.base.modelePour = vi.fn(async () => ({
        modele: 'modele-test',
        complete: async (req: { user: string }) => {
          requetes.push(req.user);
          return { text: BONNE, usage: { input_tokens: 1, output_tokens: 1 } };
        },
      }));
      await executerCommande(['essai', '--organisation', ORG, '--campagne', CAMP, '--corps', CORPS, '--nombre', '2'], d);
      expect(requetes[0]).toContain('Bonne journée.');
      expect(requetes[0]).not.toContain('ancien texte');
      expect(d.lirePremiereEtape).not.toHaveBeenCalled();
    });
  });

  describe('jetons', () => {
    it('somme par lead, totaux et modèle au bilan', async () => {
      const { d, sorties } = montage();
      const usages = [
        { input_tokens: 100, output_tokens: 10 },
        { input_tokens: 200, output_tokens: 20 },
      ];
      d.base.modelePour = vi.fn(async () => ({
        modele: 'modele-test',
        complete: async () => ({ text: BONNE, usage: usages.shift() ?? { input_tokens: 0, output_tokens: 0 } }),
      }));
      await executerCommande(['essai', '--organisation', ORG], d);
      expect(JSON.parse(sorties[0] ?? '')).toMatchObject({ jetons: { entree: 100, sortie: 10 } });
      expect(JSON.parse(sorties[1] ?? '')).toMatchObject({ jetons: { entree: 200, sortie: 20 } });
      expect(JSON.parse(sorties[2] ?? '')).toMatchObject({ jetons_entree: 300, jetons_sortie: 30, modele: 'modele-test' });
    });

    it('un lead sans appel au modèle a jetons null ; sans modèle, modele null', async () => {
      const { d, sorties } = montage();
      d.base.lireEtapes = vi.fn(async () => []);
      await executerCommande(['essai', '--organisation', ORG], d);
      expect(JSON.parse(sorties[0] ?? '')).toMatchObject({ verdict: 'rien:sans_modele', jetons: null });
      expect(JSON.parse(sorties[1] ?? '')).toMatchObject({ jetons_entree: 0, jetons_sortie: 0, modele: null });
    });
  });

  it.each([
    [[]],
    [['autre', '--organisation', ORG]],
    [['essai']],
    [['essai', '--organisation', 'pas-un-uuid']],
    [['essai', '--organisation', ORG, '--nombre', '0']],
    [['essai', '--organisation', ORG, '--nombre', '51']],
    [['essai', '--organisation', ORG, '--nombre', 'beaucoup']],
    [['essai', '--organisation', ORG, '--nombre', '2.5']],
    [['essai', '--organisation', ORG, '--inconnu', 'x']],
    [['essai', '--organisation']],
  ])('arguments invalides %j : code 2, usage, rien lu ni dépensé', async (argv) => {
    const { d, sorties } = montage();
    expect(await executerCommande(argv, d)).toBe(2);
    expect(sorties.join('\n')).toContain('Usage');
    expect(d.lireInscriptions).not.toHaveBeenCalled();
    expect(d.base.prendreCredit).not.toHaveBeenCalled();
  });
});
