/**
 * Écriture des accroches : la logique de décision, avec des dépendances factices. Le SQL (création des
 * lignes, garde de 36 h, relâche) n'est PAS prouvé ici : un pool factice ne prouve rien, c'est le rôle de
 * `test/pg-verify/accroche-balayage.sh`.
 */
import { describe, expect, it, vi } from 'vitest';
import { QUEUES, type ContexteEcriture } from '@jay-reach/core';
import { FILES_AVEC_NAVIGATEUR, FILES_BRANCHEES } from '../traitements.js';
import { entreesDe, traiterEcritureAccroche, type DependancesAccroche, type JobAccroche } from './accroche.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const ACC = '22222222-2222-4222-8222-222222222222';
const ENR = '33333333-3333-4333-8333-333333333333';
const JOB: JobAccroche = { organisationId: ORG, accrocheId: ACC };

const CONTEXTE: ContexteEcriture = {
  statut: 'pending',
  creeeLe: new Date('2026-12-04T08:00:00Z'),
  ecrivable: true,
  tentatives: 0,
  campagneId: '44444444-4444-4444-8444-444444444444',
  enrollmentId: ENR,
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

const BONNE_SORTIE = JSON.stringify({
  angle: 'titre',
  phrase: 'Comment organisez-vous la logistique au quotidien ?',
  faits: [{ champ: 'titre', valeur: 'Responsable logistique' }],
});

/** Dépendances factices typées d'après l'interface réelle : chaque test ne surcharge que ce qui l'intéresse. */
function deps(surcharge: Partial<DependancesAccroche> = {}) {
  const complete = vi.fn<(req: { user: string }) => Promise<{ text: string; usage: { input_tokens: number; output_tokens: number } }>>(
    async () => ({ text: BONNE_SORTIE, usage: { input_tokens: 1, output_tokens: 1 } }),
  );
  const d: DependancesAccroche = {
    lireContexte: vi.fn(async () => CONTEXTE),
    lireEtapes: vi.fn(async () => [{ position: 0, canal: 'email', corps: '{{accroche_ia}}\n\nBonne journée.', dansLeCorps: true }]),
    longueurSansAccroche: vi.fn(async () => 100),
    lireRegles: vi.fn(async () => ''),
    lireComptes: vi.fn(async () => []),
    lireExemples: vi.fn(async () => ({ operateur: [], appris: [] })),
    modelePour: vi.fn(async () => ({ modele: 'modele-test', complete })),
    prendreCredit: vi.fn(async () => true),
    alea: () => 0.9,
    compterTentative: vi.fn(async () => undefined),
    repousserAuLendemain: vi.fn(async () => undefined),
    repousserDansMinutes: vi.fn(async () => undefined),
    terminerSansTexte: vi.fn(async () => undefined),
    ecrire: vi.fn(async () => undefined),
    relacher: vi.fn(async () => undefined),
    ...surcharge,
  };
  return { d, complete };
}

describe('la file accroche.ecrire', () => {
  it('est déclarée, `stately`, avec deux reprises, et consommée par le worker sans navigateur', () => {
    const file = QUEUES.find((q) => q.name === 'accroche.ecrire');
    expect(file?.retry).toEqual({ retryLimit: 2, retryBackoff: true });
    expect(file?.policy).toBe('stately');
    expect(FILES_BRANCHEES).toContain('accroche.ecrire');
    expect(FILES_AVEC_NAVIGATEUR).not.toContain('accroche.ecrire');
  });
});

describe('traiterEcritureAccroche', () => {
  it('écrit l\'accroche, la relâche, et compte une tentative', async () => {
    const { d } = deps();
    const issue = await traiterEcritureAccroche(d, JOB);
    expect(issue).toEqual({ etat: 'terminee', statut: 'written', motif: null });
    expect(d.ecrire).toHaveBeenCalledWith(ORG, ACC, expect.objectContaining({ angle: 'titre', famille: 'autre', exploration: false, modele: 'modele-test' }));
    expect(d.compterTentative).toHaveBeenCalledTimes(1);
    expect(d.relacher).toHaveBeenCalledWith(ORG, ENR);
  });

  it('ligne absente ou pas pending : rien, aucune dépense', async () => {
    for (const contexte of [null, { ...CONTEXTE, statut: 'written' as const }]) {
      const { d, complete } = deps({ lireContexte: vi.fn(async () => contexte) });
      const issue = await traiterEcritureAccroche(d, JOB);
      expect(issue.etat).toBe('rien');
      expect(d.prendreCredit).not.toHaveBeenCalled();
      expect(complete).not.toHaveBeenCalled();
      expect(d.relacher).not.toHaveBeenCalled();
    }
  });

  it('accroche non écrivable (campagne en pause, inscription inactive, suppression, post à relire) : rien, aucun crédit', async () => {
    const { d, complete } = deps({ lireContexte: vi.fn(async () => ({ ...CONTEXTE, ecrivable: false })) });
    expect(await traiterEcritureAccroche(d, JOB)).toEqual({ etat: 'rien', raison: 'non_ecrivable' });
    expect(d.prendreCredit).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(d.terminerSansTexte).not.toHaveBeenCalled();
    expect(d.relacher).not.toHaveBeenCalled();
  });

  it('deux appels déjà faits : failed erreur_llm, relâche, sans crédit ni appel', async () => {
    const { d, complete } = deps({ lireContexte: vi.fn(async () => ({ ...CONTEXTE, tentatives: 2 })) });
    expect(await traiterEcritureAccroche(d, JOB)).toEqual({ etat: 'terminee', statut: 'failed', motif: 'erreur_llm' });
    expect(d.prendreCredit).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(d.relacher).toHaveBeenCalledWith(ORG, ENR);
  });

  it('une tentative déjà faite : un seul appel de plus, puis json_invalide', async () => {
    const complete = vi.fn(async () => ({ text: 'x', usage: { input_tokens: 1, output_tokens: 1 } }));
    const { d } = deps({ lireContexte: vi.fn(async () => ({ ...CONTEXTE, tentatives: 1 })), modelePour: vi.fn(async () => ({ modele: 'm', complete })) });
    expect(await traiterEcritureAccroche(d, JOB)).toEqual({ etat: 'terminee', statut: 'failed', motif: 'json_invalide' });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('complete qui lève une fois : reprise dans 30 minutes, pas d\'exception, tentative comptée', async () => {
    const complete = vi.fn(async () => {
      throw new Error('429');
    });
    const { d } = deps({ modelePour: vi.fn(async () => ({ modele: 'm', complete })) });
    expect(await traiterEcritureAccroche(d, JOB)).toEqual({ etat: 'reportee' });
    expect(d.repousserDansMinutes).toHaveBeenCalledWith(ORG, ACC, 30);
    expect(d.compterTentative).toHaveBeenCalledTimes(1);
    expect(d.terminerSansTexte).not.toHaveBeenCalled();
    expect(d.relacher).not.toHaveBeenCalled();
  });

  it('complete qui lève à la seconde tentative : failed erreur_llm et relâche', async () => {
    const complete = vi.fn(async () => {
      throw new Error('500');
    });
    const { d } = deps({ lireContexte: vi.fn(async () => ({ ...CONTEXTE, tentatives: 1 })), modelePour: vi.fn(async () => ({ modele: 'm', complete })) });
    expect(await traiterEcritureAccroche(d, JOB)).toEqual({ etat: 'terminee', statut: 'failed', motif: 'erreur_llm' });
    expect(d.repousserDansMinutes).not.toHaveBeenCalled();
    expect(d.relacher).toHaveBeenCalledWith(ORG, ENR);
  });

  it('plafond sous 40 caractères : guard_failed longueur, sans crédit ni appel', async () => {
    const { d, complete } = deps({
      lireEtapes: vi.fn(async () => [{ position: 0, canal: 'linkedin_invite', corps: '{{accroche_ia}}', dansLeCorps: true }]),
      longueurSansAccroche: vi.fn(async () => 270),
    });
    expect(await traiterEcritureAccroche(d, JOB)).toEqual({ etat: 'terminee', statut: 'guard_failed', motif: 'longueur' });
    expect(d.prendreCredit).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(d.relacher).toHaveBeenCalledTimes(1);
  });

  it('une variable seulement dans l\'objet n\'abaisse pas le plafond d\'une invitation', async () => {
    const { d } = deps({
      lireEtapes: vi.fn(async () => [{ position: 0, canal: 'linkedin_invite', corps: 'Bonjour', dansLeCorps: false }]),
      longueurSansAccroche: vi.fn(async () => 270),
    });
    await traiterEcritureAccroche(d, JOB);
    expect(d.longueurSansAccroche).not.toHaveBeenCalled();
  });

  it('crédit refusé repousse au lendemain sans tentative ni échec', async () => {
    const { d, complete } = deps({ prendreCredit: vi.fn(async () => false) });
    expect(await traiterEcritureAccroche(d, JOB)).toEqual({ etat: 'reportee' });
    expect(d.repousserAuLendemain).toHaveBeenCalledWith(ORG, ACC);
    expect(d.compterTentative).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(d.terminerSansTexte).not.toHaveBeenCalled();
    expect(d.relacher).not.toHaveBeenCalled();
  });

  it('sans clé Anthropic : failed sans_cle, sans consommer de crédit, et relâche', async () => {
    const { d } = deps({ modelePour: vi.fn(async () => null) });
    expect(await traiterEcritureAccroche(d, JOB)).toEqual({ etat: 'terminee', statut: 'failed', motif: 'sans_cle' });
    expect(d.prendreCredit).not.toHaveBeenCalled();
    expect(d.relacher).toHaveBeenCalledWith(ORG, ENR);
  });

  it('JSON invalide deux fois : failed json_invalide, deux appels, deux tentatives, relâche', async () => {
    const complete = vi.fn(async () => ({ text: 'pas du json', usage: { input_tokens: 1, output_tokens: 1 } }));
    const { d } = deps({ modelePour: vi.fn(async () => ({ modele: 'm', complete })) });
    expect(await traiterEcritureAccroche(d, JOB)).toEqual({ etat: 'terminee', statut: 'failed', motif: 'json_invalide' });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(d.compterTentative).toHaveBeenCalledTimes(2);
    expect(d.relacher).toHaveBeenCalledTimes(1);
  });

  it('la seconde tentative reçoit l\'erreur exacte de la première', async () => {
    const reponses = ['{"angle": "titre"}', BONNE_SORTIE];
    const requetes: string[] = [];
    const complete = vi.fn(async (req: { user: string }) => {
      requetes.push(req.user);
      return { text: reponses.shift() ?? '', usage: { input_tokens: 1, output_tokens: 1 } };
    });
    const { d } = deps({ modelePour: vi.fn(async () => ({ modele: 'm', complete })) });
    const issue = await traiterEcritureAccroche(d, JOB);
    expect(issue.etat === 'terminee' && issue.statut).toBe('written');
    expect(requetes).toHaveLength(2);
    expect(requetes[1]).toContain('JSON non conforme : phrase :');
    expect(requetes[1]).toContain('faits :');
    expect(d.prendreCredit).toHaveBeenCalledTimes(2);
  });

  it('crédit refusé à la seconde tentative : reporté, la première tentative reste comptée', async () => {
    const prendre = vi.fn<DependancesAccroche['prendreCredit']>().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const complete = vi.fn(async () => ({ text: '{}', usage: { input_tokens: 1, output_tokens: 1 } }));
    const { d } = deps({ prendreCredit: prendre, modelePour: vi.fn(async () => ({ modele: 'm', complete })) });
    expect(await traiterEcritureAccroche(d, JOB)).toEqual({ etat: 'reportee' });
    expect(d.compterTentative).toHaveBeenCalledTimes(1);
    expect(d.terminerSansTexte).not.toHaveBeenCalled();
  });

  it('refus du modèle : refused avec son motif, et relâche', async () => {
    const complete = vi.fn(async () => ({ text: '{"refus": "rien de solide"}', usage: { input_tokens: 1, output_tokens: 1 } }));
    const { d } = deps({ modelePour: vi.fn(async () => ({ modele: 'm', complete })) });
    expect(await traiterEcritureAccroche(d, JOB)).toEqual({ etat: 'terminee', statut: 'refused', motif: 'rien de solide' });
    expect(d.terminerSansTexte).toHaveBeenCalledWith(ORG, ACC, 'refused', 'rien de solide', expect.objectContaining({ famille: 'autre' }));
    expect(d.relacher).toHaveBeenCalledTimes(1);
    expect(d.ecrire).not.toHaveBeenCalled();
  });

  it("« LinkedIn » en milieu de phrase n'est pas un nom propre inventé", async () => {
    const sortie = JSON.stringify({
      angle: 'titre',
      phrase: 'Responsable logistique, comme on le voit sur LinkedIn : quel est votre plus gros défi ?',
      faits: [{ champ: 'titre', valeur: 'Responsable logistique' }],
    });
    const complete = vi.fn(async () => ({ text: sortie, usage: { input_tokens: 1, output_tokens: 1 } }));
    const { d } = deps({ modelePour: vi.fn(async () => ({ modele: 'm', complete })) });
    const issue = await traiterEcritureAccroche(d, JOB);
    expect(issue).toEqual({ etat: 'terminee', statut: 'written', motif: null });
  });

  it('garde KO : guard_failed avec le motif de garde, rien d\'écrit, et relâche', async () => {
    const inventee = JSON.stringify({
      angle: 'titre',
      phrase: 'Vous dirigez la logistique chez Imaginaire ?',
      faits: [{ champ: 'titre', valeur: 'Responsable logistique' }],
    });
    const complete = vi.fn(async () => ({ text: inventee, usage: { input_tokens: 1, output_tokens: 1 } }));
    const { d } = deps({ modelePour: vi.fn(async () => ({ modele: 'm', complete })) });
    const issue = await traiterEcritureAccroche(d, JOB);
    expect(issue).toEqual({ etat: 'terminee', statut: 'guard_failed', motif: 'nom_propre' });
    expect(d.ecrire).not.toHaveBeenCalled();
    expect(d.relacher).toHaveBeenCalledTimes(1);
  });

  it('plafond : 280 hors invitation ; 300 moins le modèle rendu pour une invitation, le plus strict l\'emporte', async () => {
    const longue = JSON.stringify({
      angle: 'titre',
      phrase: `Responsable logistique ${'x'.repeat(150)}`,
      faits: [{ champ: 'titre', valeur: 'Responsable logistique' }],
    });
    const complete = vi.fn(async () => ({ text: longue, usage: { input_tokens: 1, output_tokens: 1 } }));
    const modelePour = vi.fn(async () => ({ modele: 'm', complete }));
    // Email seul : 280, la phrase de 173 caractères passe.
    const email = deps({ modelePour });
    expect((await traiterEcritureAccroche(email.d, JOB)).etat).toBe('terminee');
    expect(email.d.ecrire).toHaveBeenCalledTimes(1);
    // Une invitation dont le modèle rendu fait 200 caractères : plafond 100, la même phrase échoue.
    const invitation = deps({
      modelePour,
      lireEtapes: vi.fn(async () => [
        { position: 0, canal: 'email', corps: '{{accroche_ia}}', dansLeCorps: true },
        { position: 1, canal: 'linkedin_invite', corps: '{{accroche_ia}} et la suite', dansLeCorps: true },
      ]),
      longueurSansAccroche: vi.fn(async () => 200),
    });
    expect(await traiterEcritureAccroche(invitation.d, JOB)).toEqual({ etat: 'terminee', statut: 'guard_failed', motif: 'longueur' });
    expect(invitation.d.longueurSansAccroche).toHaveBeenCalledTimes(1);
  });

  it('le corps envoyé au modèle est celui de la PREMIÈRE étape qui utilise la variable', async () => {
    const requetes: string[] = [];
    const complete = vi.fn(async (req: { user: string }) => {
      requetes.push(req.user);
      return { text: BONNE_SORTIE, usage: { input_tokens: 1, output_tokens: 1 } };
    });
    const { d } = deps({
      modelePour: vi.fn(async () => ({ modele: 'm', complete })),
      lireEtapes: vi.fn(async () => [
        { position: 1, canal: 'email', corps: 'PREMIERE {{accroche_ia}}', dansLeCorps: true },
        { position: 3, canal: 'email', corps: 'SECONDE {{accroche_ia}}', dansLeCorps: true },
      ]),
    });
    await traiterEcritureAccroche(d, JOB);
    expect(requetes[0]).toContain('PREMIERE');
    expect(requetes[0]).not.toContain('SECONDE');
  });

  it('exploration : un tirage sous 20 % impose un angle, et l\'accroche est marquée explorée', async () => {
    const { d } = deps({ alea: () => 0.05 });
    await traiterEcritureAccroche(d, JOB);
    expect(d.ecrire).toHaveBeenCalledWith(ORG, ACC, expect.objectContaining({ exploration: true }));
  });

  it('chaque issue terminale relâche : sans_cle, json_invalide, refused, guard_failed, written', async () => {
    const sorties: [string, Partial<DependancesAccroche>][] = [
      ['sans_cle', { modelePour: vi.fn(async () => null) }],
      ['json_invalide', { modelePour: vi.fn(async () => ({ modele: 'm', complete: async () => ({ text: 'x', usage: { input_tokens: 1, output_tokens: 1 } }) })) }],
      ['refused', { modelePour: vi.fn(async () => ({ modele: 'm', complete: async () => ({ text: '{"refus":"non"}', usage: { input_tokens: 1, output_tokens: 1 } }) })) }],
      [
        'guard_failed',
        {
          modelePour: vi.fn(async () => ({
            modele: 'm',
            complete: async () => ({ text: JSON.stringify({ angle: 'titre', phrase: 'Bonjour', faits: [] }), usage: { input_tokens: 1, output_tokens: 1 } }),
          })),
        },
      ],
      ['written', {}],
    ];
    for (const [nom, surcharge] of sorties) {
      const { d } = deps(surcharge);
      const issue = await traiterEcritureAccroche(d, JOB);
      expect(issue.etat, nom).toBe('terminee');
      expect(d.relacher, nom).toHaveBeenCalledWith(ORG, ENR);
    }
  });
});

describe('entreesDe', () => {
  it('écarte les champs vides et ne cite un post que relu', () => {
    const e = entreesDe({ ...CONTEXTE, titre: '  ', post: { etat: 'relu', auteur: null, sujet: 'La logistique du dernier kilomètre' } });
    expect(e.titre).toBeUndefined();
    expect(e.post).toEqual({ relu: true, sujet: 'La logistique du dernier kilomètre' });
    expect(entreesDe(CONTEXTE).post).toBeUndefined();
  });
});
