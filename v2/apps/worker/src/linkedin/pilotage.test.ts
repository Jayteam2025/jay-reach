import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import type { Contexte, Sortie, Titulaire } from '@jay-reach/core';
import type { Pilote } from './navigateur.js';
import { executerCommande, type Dependances } from './pilotage.js';

interface Appel {
  sql: string;
  params: unknown[];
}

type Ligne = Record<string, unknown>;

function ligneSession(o: Partial<Ligne> = {}): Ligne {
  return {
    status: 'active',
    blocked_reason: null,
    connected_at: new Date('2026-10-05T08:00:00Z'),
    blocked_at: null,
    expected_egress_ip: '203.0.113.7',
    last_egress_ip: '203.0.113.7',
    last_egress_org: 'AS64500 Exemple',
    last_egress_country: 'FR',
    last_collect_at: null,
    ...o,
  };
}

/** Contexte factice : `session` repond a la lecture, tout le reste reussit et est consigne. */
function ctxFaux(session: Ligne | null, requetesFaites = 0): { ctx: Contexte; appels: Appel[] } {
  const appels: Appel[] = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    appels.push({ sql, params });
    if (/linkedin_session_lire/.test(sql))
      return { rows: session ? [session] : [], rowCount: session ? 1 : 0 };
    if (/linkedin_requetes_compter/.test(sql)) return { rows: [{ n: requetesFaites }], rowCount: 1 };
    return { rows: [{}], rowCount: 1 };
  });
  return {
    ctx: {
      ex: { query } as unknown as Contexte['ex'],
      organisationId: 'org-1',
      utilisateurId: null,
      role: null,
    },
    appels,
  };
}

/**
 * Pilote factice : `urls` est la suite des URL rendues (la derniere se repete), `presents` les
 * selecteurs trouves, `textes` le texte rendu par selecteur (vide si absent).
 */
const CODE = 'input[autocomplete="one-time-code"], input[name="pin"]';
const ERREUR = '[aria-live="assertive"]';

function piloteFaux(
  urls: string[] = [],
  presents: string[] = [],
  textes: Record<string, string> = {},
): { p: Pilote; saisies: [string, string][]; entrees: string[] } {
  const saisies: [string, string][] = [];
  const entrees: string[] = [];
  const file = [...urls];
  const p: Pilote = {
    aller: vi.fn(async () => undefined),
    url: async () => (file.length > 1 ? file.shift()! : (file[0] ?? 'about:blank')),
    saisir: async (s, v) => void saisies.push([s, v]),
    presserEntree: async (s) => void entrees.push(s),
    texte: async (s) => textes[s] ?? '',
    attendre: async (s) => presents.includes(s),
    requete: async () => ({ statut: 200, corps: '' }),
    effacerCookies: vi.fn(async () => undefined),
    fermer: vi.fn(async () => undefined),
  };
  return { p, saisies, entrees };
}

function dependances(o: {
  env?: Record<string, string>;
  session?: Ligne | null;
  pilote?: Pilote;
  sortie?: Sortie;
  titulaire?: Titulaire | null | Error;
  ipServeur?: string;
  demander?: (i: string) => Promise<string>;
  demanderMasque?: (i: string) => Promise<string>;
  requetesFaites?: number;
}): {
  d: Dependances;
  sortie: string[];
  appels: Appel[];
  ouvrir: ReturnType<typeof vi.fn>;
  contexte: ReturnType<typeof vi.fn>;
} {
  const { ctx, appels } = ctxFaux(o.session ?? null, o.requetesFaites ?? 0);
  const sortie: string[] = [];
  const ouvrir = vi.fn(async () => {
    if (!o.pilote) throw new Error('navigateur non prevu');
    return o.pilote;
  });
  const contexte = vi.fn(async () => ctx);
  const interdit = (nom: string) => async (): Promise<string> => {
    throw new Error(`${nom} ne doit pas etre appele`);
  };
  return {
    d: {
      env: o.env ?? {},
      ecrire: (l) => void sortie.push(l),
      contexte,
      ouvrirNavigateur: ouvrir,
      releverSortie: async () => o.sortie ?? { ip: '203.0.113.7' },
      releverTitulaire: async () => {
        if (o.titulaire instanceof Error) throw o.titulaire;
        return o.titulaire ?? null;
      },
      ipDuProcessus: async () => o.ipServeur ?? '10.255.255.1',
      demander: o.demander ?? interdit('demander'),
      demanderMasque: o.demanderMasque ?? interdit('demanderMasque'),
      pause: async () => undefined,
    },
    sortie,
    appels,
    ouvrir,
    contexte,
  };
}

const ACTIF = { JAY_REACH_LINKEDIN: '1' };

describe('la commande statut', () => {
  it("affiche l'etat sans demander d'identifiants ni ouvrir le navigateur", async () => {
    const { d, sortie, ouvrir } = dependances({ session: ligneSession() });
    const code = await executerCommande(['statut'], d);
    expect(code).toBe(0);
    expect(ouvrir).not.toHaveBeenCalled();
    const texte = sortie.join('\n');
    expect(texte).toMatch(/active/);
    expect(texte).toMatch(/203\.0\.113\.7/);
  });

  it("dit 'absente' quand aucune session n'existe, et fonctionne sans JAY_REACH_LINKEDIN", async () => {
    const { d, sortie } = dependances({ session: null, env: {} });
    expect(await executerCommande(['statut'], d)).toBe(0);
    expect(sortie.join('\n')).toMatch(/absente/);
  });

  it('affiche le motif quand la session est bloquee', async () => {
    const { d, sortie } = dependances({
      session: ligneSession({ status: 'bloquee', blocked_reason: 'defi' }),
    });
    await executerCommande(['statut'], d);
    expect(sortie.join('\n')).toMatch(/bloquee/);
    expect(sortie.join('\n')).toMatch(/defi/);
  });
});

describe('la commande connecter', () => {
  it("refuse si JAY_REACH_LINKEDIN n'est pas pose, avant toute base ou navigateur", async () => {
    const { d, sortie, ouvrir, contexte } = dependances({ env: {} });
    const code = await executerCommande(['connecter'], d);
    expect(code).not.toBe(0);
    expect(sortie.join('\n')).toMatch(/JAY_REACH_LINKEDIN/);
    expect(ouvrir).not.toHaveBeenCalled();
    expect(contexte).not.toHaveBeenCalled();
  });

  it('refuse aussi quand la variable vaut autre chose que 1', async () => {
    const { d, ouvrir } = dependances({ env: { JAY_REACH_LINKEDIN: '0' } });
    expect(await executerCommande(['connecter'], d)).not.toBe(0);
    expect(ouvrir).not.toHaveBeenCalled();
  });

  it("fige l'IP attendue sur la sortie vue quand elle est vide, et n'ecrit aucun secret", async () => {
    const { p, saisies } = piloteFaux([
      'https://www.linkedin.com/login',
      'https://www.linkedin.com/feed/',
    ]);
    const { d, sortie, appels } = dependances({
      env: ACTIF,
      session: null,
      pilote: p,
      sortie: { ip: '198.51.100.9' },
      demander: async () => 'moi@exemple.fr',
      demanderMasque: async () => 'mot-de-passe-secret',
    });
    expect(await executerCommande(['connecter'], d)).toBe(0);
    const activation = appels.find(
      (a) =>
        /status\s*,?.*'active'|'active'/.test(a.sql) && /jr:linkedin_session_activer/.test(a.sql),
    );
    expect(activation?.params).toEqual(['org-1', '198.51.100.9']);
    // La relève consigne ce que l'écran affichera (last_egress_*), dès la première connexion.
    expect(appels.find((a) => /jr:linkedin_session_observer/.test(a.sql))?.params).toEqual([
      'org-1',
      '198.51.100.9',
      null,
      null,
    ]);
    expect(saisies).toContainEqual(['input[autocomplete="current-password"]', 'mot-de-passe-secret']);
    const tout = JSON.stringify([sortie, appels]);
    expect(tout).not.toMatch(/mot-de-passe-secret/);
    expect(tout).not.toMatch(/moi@exemple\.fr/);
  });

  it("garde l'IP attendue existante quand la sortie est conforme", async () => {
    const { p } = piloteFaux(['https://www.linkedin.com/login', 'https://www.linkedin.com/feed/']);
    const { d, appels } = dependances({
      env: ACTIF,
      session: ligneSession({
        status: 'bloquee',
        blocked_reason: 'cookie_refuse',
        expected_egress_ip: '203.0.113.7',
      }),
      pilote: p,
      sortie: { ip: '203.0.113.7' },
      demander: async () => 'a@b.fr',
      demanderMasque: async () => 'x',
    });
    expect(await executerCommande(['connecter'], d)).toBe(0);
    expect(appels.find((a) => /jr:linkedin_session_activer/.test(a.sql))?.params).toEqual([
      'org-1',
      '203.0.113.7',
    ]);
  });

  it("refuse de figer l'IP du serveur : le navigateur sort en direct, pas par le proxy", async () => {
    const { p, saisies } = piloteFaux([
      'https://www.linkedin.com/login',
      'https://www.linkedin.com/feed/',
    ]);
    const { d, sortie, appels } = dependances({
      env: ACTIF,
      session: null,
      pilote: p,
      sortie: { ip: '198.51.100.9' },
      ipServeur: '198.51.100.9',
      demander: async () => 'a@b.fr',
      demanderMasque: async () => 'x',
    });
    expect(await executerCommande(['connecter'], d)).not.toBe(0);
    expect(saisies).toEqual([]);
    expect(appels.some((a) => /jr:linkedin_session_activer/.test(a.sql))).toBe(false);
    expect(sortie.join('\n')).toMatch(/IP du serveur/);
    // La relève a déjà été consignée : ne pas affirmer que « rien » n'est enregistré.
    expect(sortie.join('\n')).toMatch(/IP attendue n’est pas posée/);
    expect(sortie.join('\n')).not.toMatch(/rien n’est enregistré/i);
  });

  it("n'ouvre ni ne demande rien quand le profil est deja connecte", async () => {
    const { p, saisies } = piloteFaux(['https://www.linkedin.com/feed/']);
    const { d, appels } = dependances({ env: ACTIF, session: null, pilote: p });
    expect(await executerCommande(['connecter'], d)).toBe(0);
    expect(saisies).toEqual([]);
    expect(appels.some((a) => /jr:linkedin_session_activer/.test(a.sql))).toBe(true);
  });

  // Mesure du 13/10 : LinkedIn repond `/flagship-web/login/?errorKey=challenge_global_internal_error`,
  // qui n'est ni /feed ni /checkpoint. La boucle attendait ses 90 s pour conclure « delai » alors que
  // la reponse etait dans l'URL des la premiere seconde, et l'ecran annoncait un delai sans raison.
  it('quand LinkedIn pose une cle d’erreur dans l’URL, conclut tout de suite et la nomme', async () => {
    const { p } = piloteFaux([
      'https://www.linkedin.com/login',
      'https://www.linkedin.com/flagship-web/login/?errorKey=challenge_global_internal_error&trk=jeton-secret',
    ]);
    const pauses: number[] = [];
    const { d, sortie, appels } = dependances({
      env: ACTIF,
      session: null,
      pilote: p,
      demander: async () => 'a@b.fr',
      demanderMasque: async () => 'x',
    });
    d.pause = async (ms) => void pauses.push(ms);
    expect(await executerCommande(['connecter'], d)).not.toBe(0);
    const texte = sortie.join('\n');
    expect(texte).toMatch(/challenge_global_internal_error/);
    expect(texte).toMatch(/réessayer plus tard/);
    // Ni un refus d'identifiants, ni un delai : les deux diagnostics qu'on a faits a tort ce matin.
    expect(texte).not.toMatch(/incorrect|Délai dépassé/);
    // Le reste de la requete peut porter des jetons : seule la cle sort.
    expect(texte).not.toMatch(/jeton-secret/);
    // Conclu avant la deuxieme iteration : la boucle ne tourne pas 90 fois pour rien.
    expect(pauses.length).toBeLessThan(2);
    // Une panne du defi chez LinkedIn ne prouve rien contre le compte : on ne bloque pas la session.
    expect(appels.some((a) => /jr:linkedin_session_bloquer/.test(a.sql))).toBe(false);
  });

  it('au delai, annonce le chemin atteint et non un mot de passe incorrect', async () => {
    const { p } = piloteFaux([
      'https://www.linkedin.com/login',
      'https://www.linkedin.com/check/add-phone?token=secret',
    ]);
    const { d, sortie, appels } = dependances({
      env: ACTIF,
      session: null,
      pilote: p,
      demander: async () => 'a@b.fr',
      demanderMasque: async () => 'x',
    });
    expect(await executerCommande(['connecter'], d)).not.toBe(0);
    const texte = sortie.join('\n');
    expect(texte).toMatch(/\/check\/add-phone/);
    expect(texte).not.toMatch(/incorrect/);
    expect(texte).not.toMatch(/rien n’est enregistré/i);
    expect(texte).toMatch(/session n’est pas activée/);
    expect(texte).not.toMatch(/secret/);
    expect(appels.some((a) => /jr:linkedin_session_(activer|bloquer)/.test(a.sql))).toBe(false);
  });

  it('laisse dix secondes au champ du code avant de conclure a un defi', async () => {
    const delais: number[] = [];
    const { p } = piloteFaux(
      [
        'https://www.linkedin.com/login',
        'https://www.linkedin.com/checkpoint/x',
        'https://www.linkedin.com/feed/',
      ],
      [CODE],
    );
    const attendre = p.attendre;
    p.attendre = async (s, ms) => (delais.push(ms), attendre(s, ms));
    const { d } = dependances({
      env: ACTIF,
      session: null,
      pilote: p,
      demander: async () => 'a@b.fr',
      demanderMasque: async () => '1',
    });
    await executerCommande(['connecter'], d);
    expect(delais).toContain(10_000);
  });

  it("n'ouvre pas LinkedIn quand la sortie n'est pas celle attendue, et bloque la session", async () => {
    const { p, saisies } = piloteFaux([
      'https://www.linkedin.com/login',
      'https://www.linkedin.com/feed/',
    ]);
    const { d, appels } = dependances({
      env: ACTIF,
      session: ligneSession({ expected_egress_ip: '203.0.113.7' }),
      pilote: p,
      sortie: { ip: '192.0.2.55' },
      demander: async () => 'a@b.fr',
      demanderMasque: async () => 'x',
    });
    expect(await executerCommande(['connecter'], d)).not.toBe(0);
    expect(saisies).toEqual([]);
    expect(p.aller).not.toHaveBeenCalledWith(expect.stringContaining('linkedin.com'));
    expect(
      appels.some(
        (a) => /jr:linkedin_session_bloquer/.test(a.sql) && a.params.includes('sortie_inattendue'),
      ),
    ).toBe(true);
    expect(p.fermer).toHaveBeenCalled();
  });

  it('demande le code masque quand LinkedIn en reclame un, puis aboutit', async () => {
    const { p, saisies } = piloteFaux(
      [
        'https://www.linkedin.com/login',
        'https://www.linkedin.com/checkpoint/challenge/abc',
        'https://www.linkedin.com/checkpoint/challenge/abc',
        'https://www.linkedin.com/feed/',
      ],
      [CODE],
    );
    const masque = vi.fn(async (i: string) => (/code/i.test(i) ? '123456' : 'mdp'));
    const { d, sortie, appels } = dependances({
      env: ACTIF,
      session: null,
      pilote: p,
      demander: async () => 'a@b.fr',
      demanderMasque: masque,
    });
    expect(await executerCommande(['connecter'], d)).toBe(0);
    expect(saisies).toContainEqual([CODE, '123456']);
    expect(JSON.stringify([sortie, appels])).not.toMatch(/123456/);
  });

  // Mesure du 14/10 : sur ce defi, LinkedIn n'offre aucun champ a remplir — il attend un
  // « Oui, c'est moi » sur l'application mobile, et sa notification arrive une vingtaine de
  // secondes apres la tentative. L'ancien code abandonnait a quinze : la demande etait perdue
  // d'avance, quoi que fasse l'operateur.
  it('attend l’approbation mobile, et aboutit quand elle est donnee', async () => {
    const { p } = piloteFaux([
      'https://www.linkedin.com/login',
      'https://www.linkedin.com/checkpoint/challenge/abc',
      'https://www.linkedin.com/feed/',
    ]);
    const lignes: string[] = [];
    const { d, appels } = dependances({
      env: ACTIF,
      session: null,
      pilote: p,
      demander: async () => 'a@b.fr',
      demanderMasque: async () => 'x',
    });
    const ecrireOrigine = d.ecrire.bind(d);
    d.ecrire = (l: string) => {
      lignes.push(l);
      ecrireOrigine(l);
    };
    expect(await executerCommande(['connecter'], d)).toBe(0);
    expect(lignes.join('\n')).toContain('approbation sur l’application mobile');
    // Elle a abouti : aucun blocage posé.
    expect(appels.some((a) => /jr:linkedin_session_bloquer/.test(a.sql))).toBe(false);
  });

  it('bloque en defi quand l’approbation mobile ne vient jamais', async () => {
    const { p } = piloteFaux([
      'https://www.linkedin.com/login',
      'https://www.linkedin.com/checkpoint/challenge/abc',
    ]);
    const { d, appels } = dependances({
      env: ACTIF,
      session: null,
      pilote: p,
      demander: async () => 'a@b.fr',
      demanderMasque: async () => 'x',
    });
    expect(await executerCommande(['connecter'], d)).not.toBe(0);
    expect(
      appels.some((a) => /jr:linkedin_session_bloquer/.test(a.sql) && a.params.includes('defi')),
    ).toBe(true);
  });

  // Le chemin du code reste intact : un defi AVEC champ se remplit, il ne s'attend pas.
  it('saisit le code quand le defi en propose un, sans passer par l’approbation', async () => {
    const CODE = 'input[autocomplete="one-time-code"], input[name="pin"]';
    const { p, saisies } = piloteFaux(
      [
        'https://www.linkedin.com/login',
        'https://www.linkedin.com/checkpoint/challenge/abc',
        'https://www.linkedin.com/feed/',
      ],
      [CODE],
    );
    const lignes: string[] = [];
    const { d } = dependances({
      env: ACTIF,
      session: null,
      pilote: p,
      demander: async () => 'a@b.fr',
      demanderMasque: async () => '123456',
    });
    const ecrireOrigine = d.ecrire.bind(d);
    d.ecrire = (l: string) => {
      lignes.push(l);
      ecrireOrigine(l);
    };
    expect(await executerCommande(['connecter'], d)).toBe(0);
    expect(saisies.some(([sel, v]) => sel === CODE && v === '123456')).toBe(true);
    expect(lignes.join('\n')).not.toContain('approbation sur l’application mobile');
  });

  it('saisit identifiant puis mot de passe, et presse Entree sur le mot de passe, pas sur un bouton', async () => {
    const { p, saisies, entrees } = piloteFaux([
      'https://www.linkedin.com/login',
      'https://www.linkedin.com/feed/',
    ]);
    const { d } = dependances({
      env: ACTIF,
      session: null,
      pilote: p,
      demander: async () => 'a@b.fr',
      demanderMasque: async () => 'mdp',
    });
    expect(await executerCommande(['connecter'], d)).toBe(0);
    expect(saisies).toEqual([
      ['input[autocomplete^="username"]', 'a@b.fr'],
      ['input[autocomplete="current-password"]', 'mdp'],
    ]);
    expect(entrees).toEqual(['input[autocomplete="current-password"]']);
  });

  it.each(['', '   ', '\n\t '])(
    'une region aria-live presente mais vide (%j) ne donne pas refuse : etat normal avant soumission',
    async (vide) => {
      const { p } = piloteFaux(['https://www.linkedin.com/login'], [ERREUR], { [ERREUR]: vide });
      const { d, sortie, appels } = dependances({
        env: ACTIF,
        session: null,
        pilote: p,
        demander: async () => 'a@b.fr',
        demanderMasque: async () => 'x',
      });
      expect(await executerCommande(['connecter'], d)).not.toBe(0);
      expect(sortie.join('\n')).not.toMatch(/incorrect/);
      expect(appels.some((a) => /jr:linkedin_session_activer/.test(a.sql))).toBe(false);
    },
  );

  it("presse Entree sur le champ du code de verification", async () => {
    const { p, entrees } = piloteFaux(
      [
        'https://www.linkedin.com/login',
        'https://www.linkedin.com/checkpoint/challenge/abc',
        'https://www.linkedin.com/feed/',
      ],
      [CODE],
    );
    const { d } = dependances({
      env: ACTIF,
      session: null,
      pilote: p,
      demander: async () => 'a@b.fr',
      demanderMasque: async () => '123456',
    });
    expect(await executerCommande(['connecter'], d)).toBe(0);
    expect(entrees).toEqual(['input[autocomplete="current-password"]', CODE]);
  });

  it("n'active ni ne bloque rien quand les identifiants sont refuses", async () => {
    const { p } = piloteFaux(
      ['https://www.linkedin.com/login'],
      [],
      { '[aria-live="assertive"]': 'Adresse e-mail ou mot de passe incorrect.' },
    );
    const { d, appels } = dependances({
      env: ACTIF,
      session: null,
      pilote: p,
      demander: async () => 'a@b.fr',
      demanderMasque: async () => 'x',
    });
    expect(await executerCommande(['connecter'], d)).not.toBe(0);
    expect(appels.some((a) => /jr:linkedin_session_(activer|bloquer)/.test(a.sql))).toBe(false);
  });

  it('libere le verrou quand la saisie est interrompue (Ctrl+C)', async () => {
    const { p } = piloteFaux(['https://www.linkedin.com/login']);
    const { d, appels } = dependances({
      env: ACTIF,
      session: null,
      pilote: p,
      demander: async () => 'a@b.fr',
      demanderMasque: async () => {
        throw new Error('Saisie interrompue');
      },
    });
    expect(await executerCommande(['connecter'], d)).not.toBe(0);
    const verrous = appels.filter((a) => /jr:linkedin_session_verrou/.test(a.sql));
    expect(verrous.at(-1)?.params[2]).toBe(0);
    expect(p.fermer).toHaveBeenCalled();
  });

  it("libere le verrou et ferme le navigateur meme en cas d'echec", async () => {
    const { p } = piloteFaux(
      ['https://www.linkedin.com/login'],
      [],
      { '[aria-live="assertive"]': 'Adresse e-mail ou mot de passe incorrect.' },
    );
    const { d, appels } = dependances({
      env: ACTIF,
      session: null,
      pilote: p,
      demander: async () => 'a@b.fr',
      demanderMasque: async () => 'x',
    });
    await executerCommande(['connecter'], d);
    const verrous = appels.filter((a) => /jr:linkedin_session_verrou/.test(a.sql));
    expect(verrous.length).toBe(2);
    expect(verrous[1]!.params[2]).toBe(0);
    expect(p.fermer).toHaveBeenCalled();
  });
});

describe('la commande ip', () => {
  it("n'ecrit pas l'IP attendue sans --confirmer", async () => {
    const { p } = piloteFaux();
    const { d, appels } = dependances({
      env: ACTIF,
      session: ligneSession(),
      pilote: p,
      sortie: { ip: '192.0.2.55' },
    });
    expect(await executerCommande(['ip'], d)).toBe(0);
    expect(appels.some((a) => /jr:linkedin_session_confirmer_ip/.test(a.sql))).toBe(false);
  });

  it('avec --confirmer, pose la sortie observee comme IP attendue', async () => {
    const { p } = piloteFaux();
    const { d, appels } = dependances({
      env: ACTIF,
      session: ligneSession(),
      pilote: p,
      sortie: { ip: '192.0.2.55' },
    });
    expect(await executerCommande(['ip', '--confirmer'], d)).toBe(0);
    expect(appels.find((a) => /jr:linkedin_session_confirmer_ip/.test(a.sql))?.params).toEqual([
      'org-1',
      '192.0.2.55',
    ]);
  });

  it("refuse de confirmer l'IP du serveur comme IP attendue", async () => {
    const { p } = piloteFaux();
    const { d, appels, sortie } = dependances({
      env: ACTIF,
      session: ligneSession(),
      pilote: p,
      sortie: { ip: '192.0.2.55' },
      ipServeur: '192.0.2.55',
    });
    expect(await executerCommande(['ip', '--confirmer'], d)).not.toBe(0);
    expect(sortie.join('\n')).toMatch(/IP attendue n’est pas posée/);
    expect(appels.some((a) => /jr:linkedin_session_confirmer_ip/.test(a.sql))).toBe(false);
  });

  it("consigne l'observation dans les deux cas", async () => {
    const { p } = piloteFaux();
    const { d, appels } = dependances({
      env: ACTIF,
      session: ligneSession(),
      pilote: p,
      sortie: { ip: '192.0.2.55' },
    });
    await executerCommande(['ip'], d);
    expect(appels.some((a) => /jr:linkedin_session_observer/.test(a.sql))).toBe(true);
  });
});

describe('la connexion garantit l expediteur', () => {
  it('apres l activation de la session, avec l identite lue par /me', async () => {
    const { p } = piloteFaux(['https://www.linkedin.com/login', 'https://www.linkedin.com/feed/']);
    p.requete = async () => ({
      statut: 200,
      corps: JSON.stringify({
        data: { '*miniProfile': 'urn:li:fs_miniProfile:ACoAAA1' },
        included: [{ entityUrn: 'urn:li:fs_miniProfile:ACoAAA1', publicIdentifier: 'prenom-nom-test' }],
      }),
    });
    const { d, appels } = dependances({
      env: ACTIF,
      session: null,
      pilote: p,
      demander: async () => 'moi@exemple.fr',
      demanderMasque: async () => 'mot-de-passe-secret',
    });
    expect(await executerCommande(['connecter'], d)).toBe(0);
    const iActive = appels.findIndex((a) => /jr:linkedin_session_activer/.test(a.sql));
    const iGarantie = appels.findIndex((a) => /jr:expediteur_linkedin_reprendre/.test(a.sql));
    expect(iActive).toBeGreaterThanOrEqual(0);
    expect(iGarantie).toBeGreaterThan(iActive);
    expect(appels[iGarantie]?.params.slice(1, 3)).toEqual(['prenom-nom-test', 'prenom-nom-test (LinkedIn)']);
    expect(JSON.stringify(appels)).not.toMatch(/mot-de-passe-secret|moi@exemple\.fr/);
  });

  it('une panne de /me ne defait pas la connexion : repli sur l identite connue de la session', async () => {
    const { p } = piloteFaux(['https://www.linkedin.com/feed/']);
    p.requete = async () => {
      throw new Error('panne');
    };
    const { d, appels } = dependances({
      env: ACTIF,
      session: ligneSession({ account_public_id: 'ancien-compte-linkedin' }),
      pilote: p,
    });
    expect(await executerCommande(['connecter'], d)).toBe(0);
    expect(appels.find((a) => /jr:expediteur_linkedin_reprendre/.test(a.sql))?.params[1]).toBe('ancien-compte-linkedin');
  });
});

describe('la commande deconnecter', () => {
  it('revoque la session', async () => {
    const { p } = piloteFaux();
    const { d, appels } = dependances({ env: ACTIF, session: ligneSession(), pilote: p });
    expect(await executerCommande(['deconnecter'], d)).toBe(0);
    expect(
      appels.some(
        (a) => /jr:linkedin_session_bloquer/.test(a.sql) && a.params.includes('revoquee'),
      ),
    ).toBe(true);
  });

  it('efface les cookies APRES la navigation de deconnexion, AVANT la revocation, puis desactive l expediteur', async () => {
    const ordre: string[] = [];
    const { p } = piloteFaux();
    p.aller = vi.fn(async () => void ordre.push('aller'));
    p.effacerCookies = vi.fn(async () => void ordre.push('effacer'));
    p.fermer = vi.fn(async () => void ordre.push('fermer'));
    const { d, appels } = dependances({ env: ACTIF, session: ligneSession(), pilote: p });
    const query = (await d.contexte()).ex.query as unknown as { mock: { calls: unknown[][] } };
    const base = query.mock.calls.length;
    expect(await executerCommande(['deconnecter'], d)).toBe(0);
    expect(ordre).toEqual(['aller', 'effacer', 'fermer']);
    expect(p.aller).toHaveBeenCalledWith('https://www.linkedin.com/m/logout/');
    const sqls = appels.slice(base).map((a) => a.sql);
    const iRevoque = sqls.findIndex((x) => /jr:linkedin_session_bloquer/.test(x));
    const iDesactive = sqls.findIndex((x) => /jr:expediteur_linkedin_desactiver/.test(x));
    expect(iRevoque).toBeGreaterThanOrEqual(0);
    expect(iDesactive).toBeGreaterThan(iRevoque);
    expect(appels.find((a) => /jr:expediteur_linkedin_desactiver/.test(a.sql))?.params).toEqual(['org-1']);
  });

  it('un effacement de cookies en echec revoque et desactive quand meme, mais ne se dit pas reussi', async () => {
    const { p } = piloteFaux();
    p.effacerCookies = vi.fn(async () => {
      const e = new Error('detail sensible http://u:mdp@proxy');
      e.name = 'EffacementCookies';
      throw e;
    });
    const { d, appels, sortie } = dependances({ env: ACTIF, session: ligneSession(), pilote: p });
    expect(await executerCommande(['deconnecter'], d)).toBe(1);
    expect(appels.some((a) => /jr:linkedin_session_bloquer/.test(a.sql))).toBe(true);
    expect(appels.some((a) => /jr:expediteur_linkedin_desactiver/.test(a.sql))).toBe(true);
    const dit = sortie.join('\n');
    expect(dit).toMatch(/EffacementCookies/);
    expect(dit).not.toMatch(/mdp/);
  });

  it('navigateur injoignable : revoque et desactive quand meme, mais ne se dit PAS reussi (les cookies n ont pas ete effaces)', async () => {
    const { d, appels, sortie } = dependances({ env: ACTIF, session: ligneSession() });
    expect(await executerCommande(['deconnecter'], d)).toBe(1);
    expect(appels.some((a) => a.params.includes('revoquee'))).toBe(true);
    expect(appels.some((a) => /jr:expediteur_linkedin_desactiver/.test(a.sql))).toBe(true);
    expect(sortie.join('\n')).toMatch(/NON aboutie/);
  });

  it('une navigation de deconnexion qui leve n empeche PAS l effacement, qui seul decide du succes', async () => {
    const { p } = piloteFaux();
    p.aller = vi.fn(async () => {
      const e = new Error('timeout http://u:mdp@proxy');
      e.name = 'TimeoutError';
      throw e;
    });
    const { d, sortie } = dependances({ env: ACTIF, session: ligneSession(), pilote: p });
    expect(await executerCommande(['deconnecter'], d)).toBe(0);
    expect(p.effacerCookies).toHaveBeenCalledTimes(1);
    expect(sortie.join('\n')).not.toMatch(/mdp/);
  });

  it('navigation en echec ET effacement en echec : echec, jamais 0', async () => {
    const { p } = piloteFaux();
    p.aller = vi.fn(async () => {
      throw new Error('timeout');
    });
    p.effacerCookies = vi.fn(async () => {
      throw new Error('cdp');
    });
    const { d } = dependances({ env: ACTIF, session: ligneSession(), pilote: p });
    expect(await executerCommande(['deconnecter'], d)).toBe(1);
    expect(p.fermer).toHaveBeenCalledTimes(1);
  });
});

describe('une garantie d expediteur en echec fait echouer la connexion', () => {
  it('revoque la session et rend 1, au lieu de la laisser active sans expediteur', async () => {
    const { p } = piloteFaux(['https://www.linkedin.com/feed/']);
    const { d, appels, sortie } = dependances({ env: ACTIF, session: ligneSession(), pilote: p });
    const ctx = await d.contexte();
    const base = ctx.ex.query as unknown as (sql: string, params?: unknown[]) => Promise<unknown>;
    ctx.ex.query = (async (sql: string, params?: unknown[]) => {
      if (/jr:expediteur_linkedin_cible/.test(sql)) throw new Error('base');
      return base(sql, params);
    }) as typeof ctx.ex.query;
    expect(await executerCommande(['connecter'], d)).toBe(1);
    expect(appels.some((a) => /jr:linkedin_session_bloquer/.test(a.sql) && a.params.includes('revoquee'))).toBe(true);
    expect(sortie.join('\n')).toMatch(/non garanti/);
  });
});

describe("l'usage", () => {
  it('refuse une commande inconnue et un argument superflu', async () => {
    const a = dependances({});
    expect(await executerCommande(['pirater'], a.d)).toBe(2);
    const b = dependances({ session: null });
    expect(await executerCommande(['statut', '--mot-de-passe=x'], b.d)).toBe(2);
  });
});

describe('le titulaire de l’IP', () => {
  const EXEMPLEVILLE = {
    nom: 'EXEMPLE-NET',
    paysDeclare: 'FR',
    adresses: ['Exempleville, Bulgaria Rue Test 12'],
  };
  const PARIS = { nom: 'Orange', paysDeclare: 'FR', adresses: ['Paris, France'] };

  async function jouer(commande: string[], titulaire: Titulaire | null | Error) {
    const { p } = piloteFaux(['https://www.linkedin.com/login', 'https://www.linkedin.com/feed/']);
    const r = dependances({
      env: ACTIF,
      session: ligneSession(),
      pilote: p,
      sortie: { ip: '203.0.113.7' },
      titulaire,
      demander: async () => 'a@b.fr',
      demanderMasque: async () => 'x',
    });
    const code = await executerCommande(commande, r.d);
    return { code, texte: r.sortie.join('\n'), appels: r.appels.map((a) => [a.sql, a.params]) };
  }

  for (const commande of [['ip'], ['connecter']]) {
    describe(`avec « ${commande[0]} »`, () => {
      it('nomme le titulaire et avertit en cas de desaccord, sans rien changer d’autre', async () => {
        const sans = await jouer(commande, null);
        const avec = await jouer(commande, EXEMPLEVILLE);
        expect(avec.texte).toMatch(/EXEMPLE-NET/);
        expect(avec.texte).toMatch(/Attention : .*France.*Exempleville, Bulgaria/);
        expect(avec.code).toBe(sans.code);
        expect(avec.appels).toEqual(sans.appels);
      });

      it('n’avertit pas quand l’adresse confirme le pays', async () => {
        const r = await jouer(commande, PARIS);
        expect(r.texte).toMatch(/Orange/);
        expect(r.texte).not.toMatch(/Attention/);
      });

      it('ignore une panne du registre', async () => {
        const sans = await jouer(commande, null);
        const r = await jouer(commande, new Error('http://u:secret@proxy:1080'));
        expect(r.code).toBe(sans.code);
        expect(r.texte).not.toMatch(/secret|Titulaire/);
      });
    });
  }
});

describe('la commande reclasser', () => {
  function sansFil() {
    const r = dependances({});
    const requetes: string[] = [];
    r.d.contexte = async () => ({
      ex: {
        query: async (sql: string) => {
          requetes.push(sql);
          return { rows: [], rowCount: 0 };
        },
      } as unknown as Contexte['ex'],
      organisationId: 'org-1',
      utilisateurId: null,
      role: null,
    });
    return { ...r, requetes };
  }

  it('sans option, elle tourne a blanc, sans le drapeau LinkedIn ni navigateur', async () => {
    const { d, sortie, ouvrir } = sansFil();
    expect(await executerCommande(['reclasser'], d)).toBe(0);
    expect(ouvrir).not.toHaveBeenCalled();
    const texte = sortie.join('\n');
    expect(texte).toMatch(/à blanc/);
    expect(texte).toMatch(/relus : 0/);
    expect(texte).toMatch(/exclus : 0/);
    expect(texte).toMatch(/envois LinkedIn en file annulés : 0/);
  });

  it("--appliquer l'annonce, avec le meme compte-rendu", async () => {
    const { d, sortie } = sansFil();
    expect(await executerCommande(['reclasser', '--appliquer'], d)).toBe(0);
    const texte = sortie.join('\n');
    expect(texte).toMatch(/APPLIQUÉ/);
    expect(texte).toMatch(/reclassés : 0/);
  });

  it('une option inconnue affiche le mode d’emploi, sans rien lire', async () => {
    const { d, requetes } = sansFil();
    expect(await executerCommande(['reclasser', '--force'], d)).toBe(2);
    expect(requetes).toHaveLength(0);
  });
});

describe('la commande taille', () => {
  const charger = (nom: string): string => readFileSync(new URL(`./fixtures/taille/${nom}`, import.meta.url), 'utf8');
  const MORT = z.object({ statut: z.number(), corps: z.string() }).parse(JSON.parse(charger('comptage-queryid-mort.json')));

  /** Pilote qui rend les fixtures de la tache 1 selon l'URL demandee ; `arrivee` = URL rendue apres une navigation. */
  function piloteTaille(o: { postes?: string; ventes?: { statut: number; corps: string }; arrivee?: string; depart?: string } = {}): {
    p: Pilote;
    requetes: string[];
    pages: string[];
  } {
    const requetes: string[] = [];
    const pages: string[] = [];
    let courante = o.depart ?? 'https://www.linkedin.com/feed/';
    const { p: base } = piloteFaux();
    const p: Pilote = {
      ...base,
      aller: async (u) => {
        pages.push(u);
        courante = o.arrivee ?? u;
      },
      url: async () => courante,
      requete: async (u) => {
        // Comme le vrai navigateur : hors d'une page LinkedIn, lire le jeton dans document.cookie leve une DOMException.
        if (!/^https:\/\/www\.linkedin\.com\//.test(courante)) throw new DOMException('Access is denied for this document.', 'SecurityError');
        requetes.push(u);
        if (/positionGroups/.test(u)) return { statut: 200, corps: o.postes ?? charger('positionGroups-deux-postes.json') };
        return o.ventes ?? { statut: 200, corps: charger('comptage-ventes.json') };
      },
    };
    return { p, requetes, pages };
  }

  it('sans JAY_REACH_LINKEDIN : refuse, sans rien ouvrir', async () => {
    const { d, sortie, ouvrir } = dependances({ session: ligneSession() });
    expect(await executerCommande(['taille', 'jean-dupont'], d)).toBe(1);
    expect(ouvrir).not.toHaveBeenCalled();
    expect(sortie.join('\n')).toMatch(/JAY_REACH_LINKEDIN=1/);
  });

  it('sans argument, ou avec deux : usage, code 2', async () => {
    const { d, ouvrir } = dependances({ env: ACTIF, session: ligneSession() });
    expect(await executerCommande(['taille'], d)).toBe(2);
    expect(await executerCommande(['taille', 'a', 'b'], d)).toBe(2);
    expect(ouvrir).not.toHaveBeenCalled();
  });

  it('le texte d usage annonce la commande', async () => {
    const { d, sortie } = dependances({});
    await executerCommande([], d);
    expect(sortie.join('\n')).toMatch(/taille <url-ou-nom-public>/);
  });

  it('imprime employeur, page, tranche, categorie estimee et nombre en Ventes ; trace deux requetes taille sans origine', async () => {
    const { p, requetes } = piloteTaille();
    const { d, sortie, appels } = dependances({ env: ACTIF, session: ligneSession(), pilote: p });
    expect(await executerCommande(['taille', 'https://www.linkedin.com/in/jean-dupont/'], d)).toBe(0);
    const texte = sortie.join('\n');
    expect(texte).toContain('Entreprise fictive 7001');
    expect(texte).toContain('/company/entreprise-fictive-7001/');
    expect(texte).toContain('201 à 500');
    expect(texte).toMatch(/ETI \(estimée\)/);
    expect(texte).toMatch(/95/);
    expect(requetes).toHaveLength(2);
    const traces = appels.filter((a) => /linkedin_taille_manuelle_tracer/.test(a.sql));
    expect(traces).toHaveLength(2);
    expect(traces.every((t) => t.params.length === 1)).toBe(true);
  });

  it('partie de la page neutre laissee par la releve de sortie, elle revient sur LinkedIn avant la premiere requete', async () => {
    const { p, pages, requetes } = piloteTaille({ depart: 'about:blank' });
    const { d, sortie } = dependances({ env: ACTIF, session: ligneSession(), pilote: p });
    expect(await executerCommande(['taille', 'jean-dupont'], d), sortie.join('\n')).toBe(0);
    expect(pages).toEqual(['https://www.linkedin.com/feed/']);
    expect(requetes).toHaveLength(2);
  });

  it('un nom public nu est accepte, sans navigation', async () => {
    const { p, pages, requetes } = piloteTaille();
    const { d } = dependances({ env: ACTIF, session: ligneSession(), pilote: p });
    expect(await executerCommande(['taille', 'jean-dupont'], d)).toBe(0);
    expect(requetes[0]).toContain('/profiles/jean-dupont/positionGroups');
    expect(pages).not.toContain('https://www.linkedin.com/in/jean-dupont/');
  });

  it('une URL a URN seul est resolue en nom public (une visite de profil tracee a part)', async () => {
    const { p, requetes, pages } = piloteTaille({ arrivee: 'https://www.linkedin.com/in/jean-dupont/' });
    const { d, appels } = dependances({ env: ACTIF, session: ligneSession(), pilote: p });
    expect(await executerCommande(['taille', 'https://www.linkedin.com/in/ACoAAB123/'], d)).toBe(0);
    expect(pages).toContain('https://www.linkedin.com/in/ACoAAB123/');
    expect(requetes[0]).toContain('/profiles/jean-dupont/positionGroups');
    expect(appels.filter((a) => /linkedin_resolution_tracer/.test(a.sql))).toHaveLength(1);
  });

  it('comptage illisible : imprime le motif, code non nul', async () => {
    const { p } = piloteTaille({ ventes: MORT });
    const { d, sortie } = dependances({ env: ACTIF, session: ligneSession(), pilote: p });
    expect(await executerCommande(['taille', 'jean-dupont'], d)).toBe(1);
    expect(sortie.join('\n')).toContain('comptage_illisible');
  });

  it('entreprise inconnue : motif imprime, aucun comptage, code 0', async () => {
    const f = z.object({ data: z.unknown(), included: z.array(z.record(z.string(), z.unknown())) }).parse(JSON.parse(charger('positionGroups-deux-postes.json')));
    const sans = { ...f, included: f.included.map((l) => (typeof l.$type === 'string' && l.$type.endsWith('.Position') ? { ...l, timePeriod: { startDate: { year: 2020, month: 1 }, endDate: { year: 2021, month: 1 } } } : l)) };
    const { p, requetes } = piloteTaille({ postes: JSON.stringify(sans) });
    const { d, sortie } = dependances({ env: ACTIF, session: ligneSession(), pilote: p });
    expect(await executerCommande(['taille', 'jean-dupont'], d)).toBe(0);
    expect(sortie.join('\n')).toContain('sans_poste_en_cours');
    expect(requetes).toHaveLength(1);
  });

  it('reponse non comprise : motif imprime, code non nul', async () => {
    const { p } = piloteTaille({ postes: '<html>' });
    const { d, sortie } = dependances({ env: ACTIF, session: ligneSession(), pilote: p });
    expect(await executerCommande(['taille', 'jean-dupont'], d)).toBe(1);
    expect(sortie.join('\n')).toContain('reponse_non_comprise');
  });

  it('plafond horaire atteint : message clair, code non nul, aucune requete LinkedIn', async () => {
    const { p, requetes } = piloteTaille();
    const { d, sortie } = dependances({ env: ACTIF, session: ligneSession(), pilote: p, requetesFaites: 100000 });
    expect(await executerCommande(['taille', 'jean-dupont'], d)).toBe(1);
    expect(requetes).toHaveLength(0);
    const texte = sortie.join(' ');
    expect(texte).toMatch(/Plafond horaire atteint, réessayer plus tard/);
    expect(texte).not.toContain('reponse_non_comprise');
  });

  it('session non active : refuse sans ouvrir le navigateur', async () => {
    const { d, ouvrir } = dependances({ env: ACTIF, session: ligneSession({ status: 'bloquee', blocked_reason: 'defi' }) });
    expect(await executerCommande(['taille', 'jean-dupont'], d)).toBe(1);
    expect(ouvrir).not.toHaveBeenCalled();
  });

  it('prend le verrou de session puis le relache, navigateur ferme', async () => {
    const { p } = piloteTaille();
    const { d, appels } = dependances({ env: ACTIF, session: ligneSession(), pilote: p });
    await executerCommande(['taille', 'jean-dupont'], d);
    const verrous = appels.filter((a) => /linkedin_session_verrou/.test(a.sql));
    expect(verrous).toHaveLength(2);
    expect(verrous[0]?.params[1]).toMatch(/^cli-/);
    expect(verrous[1]?.params[2]).toBe(0);
    expect(p.fermer).toHaveBeenCalled();
  });
});
