/**
 * « Voir un exemple » : écriture d'une accroche sans rien enregistrer, dépendances factices. Le SQL (choix de la
 * personne, crédit, absence d'écriture) n'est PAS prouvé ici : c'est le rôle de `test/pg-verify/accroche-exemple.sh`.
 */
import { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CandidatExemple, ContexteEcriture } from '@jay-reach/core';
import { dependancesExempleReelles, ecrireExempleAccroche, type DemandeExemple, type DependancesExemple } from './accroche-exemple.js';
import type { LecturesAccroche } from './accroche-essai.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const CAMPAGNE = '44444444-4444-4444-8444-444444444444';
const ENR = '33333333-3333-4333-8333-333333333331';

const CONTEXTE: ContexteEcriture = {
  statut: 'pending',
  creeeLe: new Date('2026-12-04T08:00:00Z'),
  ecrivable: true,
  tentatives: 0,
  campagneId: CAMPAGNE,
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
const PERSONNE: CandidatExemple = {
  enrollmentId: ENR,
  prenom: 'Camille',
  initialeNom: 'D',
  titre: 'Responsable logistique',
  entreprise: 'Société Fictive',
  campagneNom: 'Autre campagne',
  memeCampagne: false,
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
const DEMANDE: DemandeExemple = {
  organisationId: ORG,
  campagneId: CAMPAGNE,
  canal: 'email',
  corps: 'Bonjour {{prenom}}\n\n{{accroche_ia}}\n\nBonne journée.',
  sujet: null,
  locale: null,
  exclure: [],
};

function montage(opts: { textes?: string[]; credit?: boolean; candidat?: CandidatExemple | null; cle?: boolean } = {}) {
  const textes = [...(opts.textes ?? [BONNE])];
  const requetes: string[] = [];
  const systemes: string[] = [];
  const complete = vi.fn(async (req: { user: string; system: string }) => {
    requetes.push(req.user);
    systemes.push(req.system);
    return { text: textes.shift() ?? BONNE, usage: { input_tokens: 1, output_tokens: 1 } };
  });
  const base: LecturesAccroche = {
    lireContexte: vi.fn(async () => CONTEXTE),
    lireEtapes: vi.fn(async () => [{ position: 0, canal: 'email', corps: 'corps de la campagne de la personne {{accroche_ia}}', dansLeCorps: true }]),
    longueurSansAccroche: vi.fn(async () => 100),
    lireRegles: vi.fn(async () => ''),
    lireComptes: vi.fn(async () => []),
    lireExemples: vi.fn(async () => ({ operateur: [], appris: [] })),
    modelePour: vi.fn(async () => (opts.cle === false ? null : { modele: 'modele-test', complete })),
    prendreCredit: vi.fn(async () => true),
    alea: () => 0.9,
  };
  const d: DependancesExemple = {
    lireCandidat: vi.fn(async () => (opts.candidat === undefined ? PERSONNE : opts.candidat)),
    base,
    prendreCreditExemple: vi.fn(async () => opts.credit ?? true),
    rendre: vi.fn(async (_org, _id, corps, sujet, accroche) => ({
      message: corps.replace('{{accroche_ia}}', accroche).replace('{{prenom}}', 'Camille'),
      sujet,
      manquantes: [],
    })),
  };
  return { d, base, complete, requetes, systemes };
}

afterEach(() => vi.restoreAllMocks());

describe('ecrireExempleAccroche', () => {
  it("passe seulement l'étape éditée au modèle", async () => {
    const { d, base, requetes } = montage();
    const r = await ecrireExempleAccroche(d, DEMANDE);
    expect(r.etat).toBe('ecrit');
    expect(requetes[0]).toContain('Bonne journée.');
    expect(requetes[0]).not.toContain('corps de la campagne de la personne');
    expect(base.lireEtapes).not.toHaveBeenCalled();
  });

  it("écrit dans la langue de l'étape, pas dans celle du contact", async () => {
    const { d, base, systemes } = montage();
    base.lireContexte = vi.fn(async () => ({ ...CONTEXTE, locale: 'en' }));
    await ecrireExempleAccroche(d, { ...DEMANDE, locale: 'fr' });
    expect(systemes[0]).toContain('Langue de la phrase : français.');
    expect(systemes[0]).not.toContain('Langue de la phrase : English.');
  });

  it("sans langue d'étape, garde celle du contact", async () => {
    const { d, base, systemes } = montage();
    base.lireContexte = vi.fn(async () => ({ ...CONTEXTE, locale: 'en' }));
    await ecrireExempleAccroche(d, DEMANDE);
    expect(systemes[0]).toContain('Langue de la phrase : English.');
  });

  it('prend une seule unité de crédit même avec deux appels au modèle', async () => {
    // Un JSON invalide fait relancer le modèle ; un garde en échec, lui, termine tout de suite.
    const { d, base, complete } = montage({ textes: ['pas du json', BONNE] });
    const r = await ecrireExempleAccroche(d, DEMANDE);
    expect(r.etat).toBe('ecrit');
    expect(complete).toHaveBeenCalledTimes(2);
    expect(d.prendreCreditExemple).toHaveBeenCalledTimes(1);
    expect(base.prendreCredit).not.toHaveBeenCalled();
  });

  it('plafond atteint : le modèle n\'est jamais appelé', async () => {
    const { d, complete } = montage({ credit: false });
    expect(await ecrireExempleAccroche(d, DEMANDE)).toEqual({ etat: 'plafond_atteint' });
    expect(complete).not.toHaveBeenCalled();
  });

  it('sans clé : aucun crédit pris', async () => {
    const { d } = montage({ cle: false });
    expect(await ecrireExempleAccroche(d, DEMANDE)).toEqual({ etat: 'sans_cle' });
    expect(d.prendreCreditExemple).not.toHaveBeenCalled();
  });

  it('aucun contact', async () => {
    const { d, complete } = montage({ candidat: null });
    expect(await ecrireExempleAccroche(d, DEMANDE)).toEqual({ etat: 'aucun_contact' });
    expect(complete).not.toHaveBeenCalled();
  });

  it("n'envoie à la lecture que des uuid dans exclure", async () => {
    const { d } = montage();
    await ecrireExempleAccroche(d, { ...DEMANDE, exclure: [ENR, 'pas-un-uuid', "x'; drop table"] });
    expect(d.lireCandidat).toHaveBeenCalledWith(ORG, CAMPAGNE, [ENR]);
  });

  it('rend le message complet', async () => {
    const { d } = montage();
    const invite = await ecrireExempleAccroche(d, { ...DEMANDE, canal: 'linkedin_invite', corps: '{{accroche_ia}}' });
    expect(d.rendre).toHaveBeenCalledWith(ORG, ENR, '{{accroche_ia}}', null, 'Comment organisez-vous la logistique au quotidien ?');
    expect(invite).toMatchObject({ etat: 'ecrit', personne: PERSONNE, message: 'Comment organisez-vous la logistique au quotidien ?', longueur: 'Comment organisez-vous la logistique au quotidien ?'.length, limite: 300, angle: 'titre' });
    const mail = await ecrireExempleAccroche(montage().d, DEMANDE);
    expect(mail).toMatchObject({ etat: 'ecrit', limite: null });
    if (mail.etat === 'ecrit') expect(mail.longueur).toBe(mail.message.length);
  });

  it('un refus du modèle ou du garde rend un état sans texte, sans rendre le message', async () => {
    const refus = montage({ textes: ['{"refus":"rien de citable"}'] });
    expect(await ecrireExempleAccroche(refus.d, DEMANDE)).toEqual({ etat: 'sans_texte', personne: PERSONNE, statut: 'refused', motif: 'rien de citable' });
    const garde = montage({ textes: [FAUSSE] });
    expect(await ecrireExempleAccroche(garde.d, DEMANDE)).toMatchObject({ etat: 'sans_texte', statut: 'guard_failed', motif: 'nom_propre' });
    expect(garde.d.rendre).not.toHaveBeenCalled();
    expect(garde.d.prendreCreditExemple).toHaveBeenCalledTimes(1);
  });

  it("erreur du modèle : indisponible, et son message n'apparaît dans aucun journal", async () => {
    const { d, base } = montage();
    const secret = 'cle-sk-ant-secrete-revoquee';
    base.modelePour = vi.fn(async () => ({
      modele: 'modele-test',
      complete: async () => {
        throw new Error(secret);
      },
    }));
    const espions = [vi.spyOn(console, 'error'), vi.spyOn(console, 'log'), vi.spyOn(console, 'warn')].map((s) => s.mockImplementation(() => undefined));
    expect(await ecrireExempleAccroche(d, DEMANDE)).toEqual({ etat: 'indisponible' });
    for (const e of espions) expect(JSON.stringify(e.mock.calls)).not.toContain(secret);
    expect(base.prendreCredit).not.toHaveBeenCalled();
  });

  it("rendu impossible : indisponible, et son message n'apparaît dans aucun journal", async () => {
    const { d } = montage();
    const secret = 'detail-interne-du-rendu';
    d.rendre = vi.fn(async () => {
      throw new Error(secret);
    });
    const espions = [vi.spyOn(console, 'error'), vi.spyOn(console, 'log'), vi.spyOn(console, 'warn')].map((s) => s.mockImplementation(() => undefined));
    expect(await ecrireExempleAccroche(d, DEMANDE)).toEqual({ etat: 'indisponible' });
    for (const e of espions) expect(JSON.stringify(e.mock.calls)).not.toContain(secret);
  });

  it("la vraie dépendance `rendre` lève quand l'inscription est introuvable", async () => {
    const pool: Pool = Object.assign(new Pool(), { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) });
    const reelle = dependancesExempleReelles(pool);
    await expect(reelle.rendre(ORG, ENR, '{{accroche_ia}}', null, 'x')).rejects.toThrow();
  });
});
