import { describe, expect, it } from 'vitest';
import type { Executeur } from '../executeur.js';
import { ForbiddenError } from '../roles.js';
import { ErreurEntree, ErreurIntrouvable, type Contexte } from './contexte.js';
import { RESERVE_VISITES_AJOUT_MANUEL, VISITES_PAR_PERSONNE, ajouterManuellement, contactDuLead, apercuAjoutManuel, cleUrlProfil, lecturesProfilRestantesDe, schemaAjout, schemaApercuAjout } from './ajout-manuel.js';
import { urlDePostLinkedin } from './ajout-manuel-demande.js';
import { inscrireAvecGarde } from './inscription-gardee.js';

const CAMPAGNE = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';

type Rep = Record<string, unknown[]>;
function faux(reponses: Rep) {
  const appels: { texte: string; params: unknown[] }[] = [];
  const ex: Executeur = {
    query: async <T,>(texte: string, params: unknown[] = []) => {
      appels.push({ texte, params });
      const marque = /jr:(\w+)/.exec(texte)?.[1] ?? '';
      const rows = (reponses[marque] ?? []) as T[];
      return { rows, rowCount: rows.length };
    },
  };
  return { ex, appels };
}
const ctx = (ex: Executeur, role: Contexte['role'] = 'viewer'): Contexte => ({ ex, organisationId: ORG, utilisateurId: null, role });
const base = { ne_plus_contacter: false, exclusion_date: null, a_repondu: false, repondu_le: null, deja_ici: false, ailleurs_campagne: null, ailleurs_depuis: null, ailleurs_contacte: null };

describe('cleUrlProfil', () => {
  it('meme profil, memes URL', () => {
    expect(cleUrlProfil('https://LinkedIn.com/in/Jean-Test/')).toBe('https://www.linkedin.com/in/jean-test');
    expect(cleUrlProfil('linkedin.com/in/jean-test?utm=x')).toBe('https://www.linkedin.com/in/jean-test');
  });
  it('refuse ce qui n est pas un profil', () => {
    expect(cleUrlProfil('https://www.linkedin.com/company/x')).toBeNull();
    expect(cleUrlProfil('https://www.linkedin.com/in/')).toBeNull();
    expect(cleUrlProfil('https://exemple.fr')).toBeNull();
  });
});

describe('schemaApercuAjout', () => {
  it('1 a 200 leads', () => {
    const lead = { email: 'a@exemple.test' };
    expect(schemaApercuAjout.safeParse({ campagneId: CAMPAGNE, leads: [] }).success).toBe(false);
    expect(schemaApercuAjout.safeParse({ campagneId: CAMPAGNE, leads: Array(201).fill(lead) }).success).toBe(false);
    expect(schemaApercuAjout.safeParse({ campagneId: CAMPAGNE, leads: Array(200).fill(lead) }).success).toBe(true);
  });
});

describe('apercuAjoutManuel', () => {
  it('classe les problemes de saisie sans requete de classement, et fusionne les doublons', async () => {
    const { ex, appels } = faux({ apercu_campagne: [{ nomme: true }] });
    const r = await apercuAjoutManuel(ctx(ex), {
      campagneId: CAMPAGNE,
      leads: [
        { linkedinUrl: 'https://www.linkedin.com/company/x' },
        { linkedinUrl: 'https://exemple.fr', email: 'a@exemple.test', prenom: 'A' },
        {},
        { email: 'seul@exemple.test' },
        { email: 'Seul@Exemple.test' },
      ],
    });
    const motifs = r.lignes.map((l) => (l.classe.etat === 'refuse' ? l.classe.motif : l.classe.etat));
    expect(motifs).toEqual(['url_invalide', 'url_invalide', 'sans_identite', 'prenom_manquant']);
    expect(r.lignes[3]?.cle).toBe('seul@exemple.test');
    expect(r.campagneNommeUnPost).toBe(true);
    expect(appels.filter((a) => a.texte.includes('jr:apercu_classer'))).toHaveLength(0);
  });

  it('une requete de lecture pour tous les leads, ordre des motifs respecte', async () => {
    const { ex, appels } = faux({
      apercu_campagne: [{ nomme: false }],
      apercu_classer: [
        { i: 1, ...base, ne_plus_contacter: true, deja_ici: true },
        { i: 2, ...base, exclusion_date: '2026-11-01T10:00:00Z', a_repondu: true },
        { i: 3, ...base, a_repondu: true, repondu_le: '2026-11-02T10:00:00Z', ailleurs_campagne: 'X' },
        { i: 4, ...base, deja_ici: true, ailleurs_campagne: 'X', ailleurs_depuis: '2026-11-03T10:00:00Z', ailleurs_contacte: true },
        { i: 5, ...base, ailleurs_campagne: 'Autre', ailleurs_depuis: '2026-11-04T10:00:00Z', ailleurs_contacte: false, forcable: true },
        { i: 6, ...base },
      ],
    });
    const leads = [1, 2, 3, 4, 5, 6].map((n) => ({ linkedinUrl: `https://www.linkedin.com/in/p${n}`, prenom: 'P' }));
    const r = await apercuAjoutManuel(ctx(ex), { campagneId: CAMPAGNE, leads });
    expect(appels.filter((a) => a.texte.includes('jr:apercu_classer'))).toHaveLength(1);
    expect(r.lignes.map((l) => l.classe)).toEqual([
      { etat: 'refuse', motif: 'ne_plus_contacter' },
      { etat: 'refuse', motif: 'exclusion', date: '2026-11-01T10:00:00.000Z' },
      { etat: 'refuse', motif: 'a_repondu', date: '2026-11-02T10:00:00.000Z' },
      { etat: 'deja_ici' },
      { etat: 'deja_ailleurs', campagne: 'Autre', depuis: '2026-11-04T10:00:00.000Z', contacte: false, forcable: true },
      { etat: 'ajoutable' },
    ]);
  });

  it('une URL sans prenom est ajoutable', async () => {
    const { ex } = faux({ apercu_campagne: [{ nomme: false }], apercu_classer: [{ i: 1, ...base }] });
    const r = await apercuAjoutManuel(ctx(ex), { campagneId: CAMPAGNE, leads: [{ linkedinUrl: 'linkedin.com/in/x' }] });
    expect(r.lignes[0]?.classe).toEqual({ etat: 'ajoutable' });
  });

  it('viewer suffit ; hors organisation : introuvable ; entree invalide : ErreurEntree', async () => {
    const { ex } = faux({});
    await expect(apercuAjoutManuel(ctx(ex), { campagneId: CAMPAGNE, leads: [{ email: 'a@b.test' }] })).rejects.toBeInstanceOf(ErreurIntrouvable);
    await expect(apercuAjoutManuel(ctx(ex), { campagneId: 'x', leads: [] })).rejects.toBeInstanceOf(ErreurEntree);
    await expect(apercuAjoutManuel(ctx(ex, null), { campagneId: CAMPAGNE, leads: [{ email: 'a@b.test' }] })).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('ajouterManuellement', () => {
  it('exige operator, valide l entree, forcer vaut [] par defaut', async () => {
    const { ex } = faux({});
    await expect(ajouterManuellement(ctx(ex, 'viewer'), { campagneId: CAMPAGNE, leads: [{ email: 'a@b.test' }] })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(ajouterManuellement(ctx(ex, 'operator'), { campagneId: 'x', leads: [] })).rejects.toBeInstanceOf(ErreurEntree);
    expect(schemaAjout.safeParse({ campagneId: CAMPAGNE, leads: [{ email: 'a@b.test' }] })).toMatchObject({ success: true, data: { forcer: [] } });
  });

  it('ne cree ni source ni contact quand tout est ignore', async () => {
    const { ex, appels } = faux({ apercu_campagne: [{ nomme: false }], apercu_classer: [{ i: 1, ...base, deja_ici: true }] });
    const r = await ajouterManuellement(ctx(ex, 'operator'), { campagneId: CAMPAGNE, leads: [{ linkedinUrl: 'linkedin.com/in/x', prenom: 'P' }] });
    expect(r).toEqual({ inscrits: 0, enAttente: 0, erreurs: [], ignores: [{ cle: 'https://www.linkedin.com/in/x', classe: { etat: 'deja_ici' } }] });
    expect(appels.some((a) => a.texte.includes('insert'))).toBe(false);
  });
});

describe('inscrireAvecGarde', () => {
  const p = { organisationId: ORG, campagneId: CAMPAGNE, contactId: '33333333-3333-4333-8333-333333333333', listId: null };
  it('une seule ecriture, avec ses gardes dans la requete', async () => {
    const { ex, appels } = faux({ inscription_gardee: [{ id: 'e1' }] });
    expect(await inscrireAvecGarde(ex, p)).toEqual({ inscrit: true, enrollmentId: 'e1' });
    expect(appels).toHaveLength(1);
    const sql = appels[0]!.texte;
    expect(sql).toMatch(/status <> 'do_not_contact'/);
    expect(sql).toMatch(/from suppressions/);
    expect(sql).toMatch(/e\.campaign_id = \$2::uuid/);
  });
  it('refuse : le motif vient du diagnostic', async () => {
    const f = (d: object[]) => faux({ inscription_gardee_motif: d });
    expect(await inscrireAvecGarde(f([]).ex, p)).toEqual({ inscrit: false, motif: 'contact_introuvable' });
    expect(await inscrireAvecGarde(f([{ dnc: true, exclu: true, ici: true }]).ex, p)).toEqual({ inscrit: false, motif: 'ne_plus_contacter' });
    expect(await inscrireAvecGarde(f([{ dnc: false, exclu: true, ici: true }]).ex, p)).toEqual({ inscrit: false, motif: 'exclusion' });
    expect(await inscrireAvecGarde(f([{ dnc: false, exclu: false, ici: true }]).ex, p)).toEqual({ inscrit: false, motif: 'deja_inscrit' });
    expect(await inscrireAvecGarde(f([{ dnc: false, exclu: false, ici: false }]).ex, p)).toEqual({ inscrit: false, motif: 'deja_ailleurs' });
  });
});

describe('urlDePostLinkedin', () => {
  it('reconnait un post, refuse un intitule ou un profil', () => {
    expect(urlDePostLinkedin('https://www.linkedin.com/posts/exemple-123/?utm=x')).toBe('https://www.linkedin.com/posts/exemple-123');
    expect(urlDePostLinkedin('linkedin.com/feed/update/urn:li:activity:1')).toBe('https://www.linkedin.com/feed/update/urn:li:activity:1');
    expect(urlDePostLinkedin('Directeur commercial')).toBeNull();
    expect(urlDePostLinkedin('https://www.linkedin.com/in/x')).toBeNull();
  });
});

describe('ajouterManuellement : un lead en echec', () => {
  it('rejoue une fois sur 23505, puis rapporte l erreur sans faire tomber le lot', async () => {
    let essais = 0;
    const ex: Executeur = {
      query: async <T,>(texte: string) => {
        const marque = /jr:(\w+)/.exec(texte)?.[1] ?? '';
        const rows: unknown[] =
          marque === 'apercu_campagne' ? [{ nomme: false }]
          : marque === 'apercu_classer' ? [{ i: 1, ...base }, { i: 2, ...base }]
          : marque === 'manuel_campagne' ? [{ x: 1 }] : marque === 'manuel_liste' ? [{ id: 'L' }] : marque === 'manuel_source' ? [{ id: 'S' }]
          : marque === 'ajout_contact_lire' ? [{ id: 'c' }] : marque === 'inscription_gardee' ? [{ id: 'e' }] : [];
        if (marque === 'ajout_contact_combler') {
          essais += 1;
          if (essais === 1) throw Object.assign(new Error('unique'), { code: '23505' });
          if (essais >= 3) throw new Error('casse');
        }
        return { rows: rows as T[], rowCount: rows.length };
      },
    };
    const r = await ajouterManuellement(ctx(ex, 'operator'), {
      campagneId: CAMPAGNE,
      leads: [{ linkedinUrl: 'linkedin.com/in/a', prenom: 'A' }, { linkedinUrl: 'linkedin.com/in/b', prenom: 'B' }],
    });
    expect(r.inscrits).toBe(1);
    expect(r.erreurs).toEqual([{ cle: 'https://www.linkedin.com/in/b', message: 'casse' }]);
  });
});

describe('lecturesProfilRestantesDe', () => {
  it('rend des PROFILS : 9 visites, plafond 30, réserve 20 -> 0 (le worker exige 2 visites par personne)', () => {
    expect(RESERVE_VISITES_AJOUT_MANUEL).toBe(20);
    expect(lecturesProfilRestantesDe(30, 9)).toBe(0);
  });
  it('divise les visites libres par le coût d une personne, au plancher', () => {
    expect(VISITES_PAR_PERSONNE).toBe(2);
    expect(lecturesProfilRestantesDe(30, 8)).toBe(1);
    expect(lecturesProfilRestantesDe(100, 0)).toBe(40);
    expect(lecturesProfilRestantesDe(100, 1)).toBe(39);
  });
  it('jamais négatif', () => {
    expect(lecturesProfilRestantesDe(30, 500)).toBe(0);
  });
});

const REPONSES_ECRITURE: Rep = {
  apercu_campagne: [{ nomme: false }],
  apercu_classer: [{ i: 1, ...base }],
  manuel_campagne: [{ x: 1 }],
  manuel_liste: [{ id: 'L' }],
  manuel_source: [{ id: 'S' }],
  ajout_contact_lire: [{ id: 'c' }],
  inscription_gardee: [{ id: 'e' }],
};

describe('adresse du post saisie', () => {
  const POSTS_REFUSES = ['https://exemple.test/posts/abc', 'file:///etc/passwd', 'https://www.linkedin.com/pulse/un-article-abc'];

  it.each(POSTS_REFUSES)('l apercu refuse %s : post_invalide, rien lu en base', async (postUrl) => {
    const { ex, appels } = faux({ apercu_campagne: [{ nomme: false }] });
    const r = await apercuAjoutManuel(ctx(ex), { campagneId: CAMPAGNE, leads: [{ linkedinUrl: 'linkedin.com/in/x', postUrl }] });
    expect(r.lignes[0]?.classe).toEqual({ etat: 'refuse', motif: 'post_invalide' });
    expect(appels.filter((a) => a.texte.includes('jr:apercu_classer'))).toHaveLength(0);
  });

  it.each(POSTS_REFUSES)('ajouterManuellement refuse %s sans rien ecrire, quoi que dise l apercu', async (postUrl) => {
    const { ex, appels } = faux(REPONSES_ECRITURE);
    const r = await ajouterManuellement(ctx(ex, 'operator'), { campagneId: CAMPAGNE, leads: [{ linkedinUrl: 'linkedin.com/in/x', postUrl }] });
    expect(r.enAttente).toBe(0);
    expect(r.ignores[0]?.classe).toEqual({ etat: 'refuse', motif: 'post_invalide' });
    expect(appels.some((a) => a.texte.includes('insert'))).toBe(false);
  });

  it('un post LinkedIn valide est stocke sous sa forme normalisee, jamais la saisie brute', async () => {
    const { ex, appels } = faux(REPONSES_ECRITURE);
    const r = await ajouterManuellement(ctx(ex, 'operator'), {
      campagneId: CAMPAGNE,
      leads: [{ linkedinUrl: 'linkedin.com/in/x', postUrl: ' LinkedIn.com/posts/abc-123/?utm_source=x ' }],
    });
    expect(r.enAttente).toBe(1);
    const demande = appels.find((a) => a.texte.includes('jr:ajout_demande'));
    expect(demande?.params[5]).toBe('https://www.linkedin.com/posts/abc-123');
  });
});

describe('contact deja connu avec son prenom', () => {
  it('URL seule : inscrit tout de suite, aucune demande', async () => {
    const { ex, appels } = faux({ ...REPONSES_ECRITURE, ajout_contact_prenom: [{ first_name: 'Ana' }] });
    const r = await ajouterManuellement(ctx(ex, 'operator'), { campagneId: CAMPAGNE, leads: [{ linkedinUrl: 'linkedin.com/in/x' }] });
    expect(r.inscrits).toBe(1);
    expect(appels.some((a) => a.texte.includes('jr:ajout_demande'))).toBe(false);
  });

  it('avec un post : demande sans lecture de profil', async () => {
    const { ex, appels } = faux({ ...REPONSES_ECRITURE, ajout_contact_prenom: [{ first_name: 'Ana' }] });
    await ajouterManuellement(ctx(ex, 'operator'), { campagneId: CAMPAGNE, leads: [{ linkedinUrl: 'linkedin.com/in/x', postUrl: 'linkedin.com/posts/abc' }] });
    expect(appels.find((a) => a.texte.includes('jr:ajout_demande'))?.params[6]).toBe(false);
  });

  it('prenom inconnu : la demande lit le profil', async () => {
    const { ex, appels } = faux({ ...REPONSES_ECRITURE, ajout_contact_prenom: [{ first_name: null }] });
    await ajouterManuellement(ctx(ex, 'operator'), { campagneId: CAMPAGNE, leads: [{ linkedinUrl: 'linkedin.com/in/x' }] });
    expect(appels.find((a) => a.texte.includes('jr:ajout_demande'))?.params[6]).toBe(true);
  });
});

describe('contactDuLead : statut de l adresse saisie', () => {
  const lead = { prenom: 'Camille', nom: 'Fictif', email: 'camille@exemple.fr', url: null } as unknown as Parameters<typeof contactDuLead>[2];
  const LISTE = '33333333-3333-4333-8333-333333333333';

  it('creation avec adresse : email_status vaut valid dans le SQL envoye (email seul)', async () => {
    const { ex, appels } = faux({ ajout_contact_creer_email: [{ id: 'c1' }] });
    await contactDuLead(ex, ctx(ex), lead, null, LISTE);
    const sql = appels.find((a) => a.texte.includes('jr:ajout_contact_creer_email'))!.texte;
    expect(sql).toMatch(/\(organization_id,[^)]*email_status\)/);
    expect(sql).toMatch(/case when \$4::text is not null then 'valid'::email_status else 'unknown'::email_status end/);
  });

  it('creation avec adresse de profil : meme ecriture de valid', async () => {
    const { ex, appels } = faux({ ajout_contact_creer_url: [{ id: 'c1' }] });
    await contactDuLead(ex, ctx(ex), lead, 'https://www.linkedin.com/in/camille-fictif', LISTE);
    const sql = appels.find((a) => a.texte.includes('jr:ajout_contact_creer_url'))!.texte;
    expect(sql).toMatch(/'valid'::email_status/);
  });

  // Le pool factice n'execute pas le SQL : ces cas lisent le texte REELLEMENT envoye et verifient que l'ecriture
  // de `valid` est gardee par `unknown`. Le comportement par statut est prouve par le harnais pg-verify, pas ici.
  it.each(['valid', 'risky', 'invalid'])('contact existant en %s : le SQL ne reecrit le statut que depuis unknown', async () => {
    const { ex, appels } = faux({ ajout_contact_lire: [{ id: 'c1' }] });
    await contactDuLead(ex, ctx(ex), lead, null, LISTE);
    const sql = appels.find((a) => a.texte.includes('jr:ajout_contact_combler'))!.texte;
    const m = /email_status = (case when[\s\S]*?end)\s+where/.exec(sql);
    expect(m).not.toBeNull();
    const clause = m![1]!;
    expect(clause).toMatch(/case when ct\.email_status = 'unknown' and/);
    expect(clause).toMatch(/then 'valid'::email_status else ct\.email_status end/);
    // seul unknown est cite dans la garde : aucun autre statut n'est ecrit.
    expect(clause.match(/'(\w+)'::email_status|= '(\w+)'/g)?.every((s) => /unknown|valid/.test(s))).toBe(true);
  });
});

describe('verification des adresses saisies', () => {
  const lead = { prenom: 'Camille', nom: 'Fictif', email: 'camille@exemple.fr' } as unknown as Parameters<typeof contactDuLead>[2];
  const LISTE = '33333333-3333-4333-8333-333333333333';
  const ECRITURE = {
    apercu_campagne: [{ nomme: false }], apercu_classer: [{ i: 1, ...base }, { i: 2, ...base }, { i: 3, ...base }],
    manuel_campagne: [{ x: 1 }], manuel_liste: [{ id: 'L' }], manuel_source: [{ id: 'S' }],
    ajout_contact_creer_email: [{ id: 'c' }], ajout_contact_creer_url: [{ id: 'c' }], inscription_gardee: [{ id: 'e' }],
  };

  it('contactDuLead : confiance vaut true par defaut (creation et releve)', async () => {
    const creer = faux({ ajout_contact_creer_email: [{ id: 'c1' }] });
    await contactDuLead(creer.ex, ctx(creer.ex), lead, null, LISTE);
    expect(creer.appels.find((a) => a.texte.includes('jr:ajout_contact_creer_email'))!.params[8]).toBe(true);
    const lire = faux({ ajout_contact_lire: [{ id: 'c1' }] });
    await contactDuLead(lire.ex, ctx(lire.ex), lead, null, LISTE);
    expect(lire.appels.find((a) => a.texte.includes('jr:ajout_contact_combler'))!.params[9]).toBe(true);
  });

  it('contactDuLead : confiance false est portee par l insertion et par le releve', async () => {
    const creer = faux({ ajout_contact_creer_url: [{ id: 'c1' }] });
    await contactDuLead(creer.ex, ctx(creer.ex), lead, 'https://www.linkedin.com/in/camille-fictif', LISTE, false);
    expect(creer.appels.find((a) => a.texte.includes('jr:ajout_contact_creer_url'))!.params[8]).toBe(false);
    const lire = faux({ ajout_contact_lire: [{ id: 'c1' }] });
    await contactDuLead(lire.ex, ctx(lire.ex), lead, null, LISTE, false);
    const combler = lire.appels.find((a) => a.texte.includes('jr:ajout_contact_combler'))!;
    expect(combler.params[9]).toBe(false);
    expect(combler.texte).toMatch(/case when ct\.email_status = 'unknown' and \$10::boolean and/);
  });

  it('sans demande ni reglage : confiance true et resultat de #228 (aucun champ de verification)', async () => {
    const { ex, appels } = faux(ECRITURE);
    const r = await ajouterManuellement(ctx(ex, 'operator'), { campagneId: CAMPAGNE, leads: [{ email: 'a@exemple.fr', prenom: 'A' }] });
    expect(appels.find((a) => a.texte.includes('jr:ajout_contact_creer_email'))!.params[8]).toBe(true);
    expect(r).toEqual({ inscrits: 1, enAttente: 0, erreurs: [], ignores: [] });
  });

  it('verifierAdresses false avec reglage « true » : confiance true', async () => {
    const { ex, appels } = faux({ ...ECRITURE, verif_adresses_reglage: [{ value: 'true' }] });
    await ajouterManuellement(ctx(ex, 'operator'), { campagneId: CAMPAGNE, verifierAdresses: false, leads: [{ email: 'a@exemple.fr', prenom: 'A' }] });
    const creer = appels.find((a) => a.texte.includes('jr:ajout_contact_creer_email'))!;
    expect(creer.params[8]).toBe(true);
  });

  /** Executeur qui rend, par adresse, le contact et le statut en base ; deux saisies de la meme adresse = meme contact. */
  function fauxAjout(statuts: Record<string, string>, plafond: string) {
    const ex: Executeur = {
      query: async <T,>(texte: string, params: unknown[] = []) => {
        const marque = /jr:(\w+)/.exec(texte)?.[1] ?? '';
        let rows: unknown[] = (ECRITURE as Record<string, unknown[]>)[marque] ?? [];
        if (marque === 'verif_adresses_cle') rows = [{ daily_cap: plafond }];
        if (marque === 'apercu_classer') rows = [1, 2, 3, 4].map((i) => ({ i, ...base }));
        if (marque === 'ajout_contact_creer_email') rows = [{ id: `c-${String(params[3]).toLowerCase()}` }];
        if (marque === 'ajout_contact_creer_url') rows = [{ id: 'c-url' }];
        if (marque === 'ajout_contact_prenom') {
          const id = String(params[0]);
          const adresse = id.startsWith('c-') && id !== 'c-url' ? id.slice(2) : null;
          rows = [{ first_name: 'A', email: adresse, email_status: (adresse && statuts[adresse]) || 'unknown' }];
        }
        return { rows: rows as T[], rowCount: rows.length };
      },
    };
    return ex;
  }

  it('verifierAdresses true avec cle : confiance false, contacts unknown comptes, delai au plafond', async () => {
    const ex = fauxAjout({}, '1');
    const r = await ajouterManuellement(ctx(ex, 'operator'), {
      campagneId: CAMPAGNE,
      verifierAdresses: true,
      leads: [{ email: 'a@exemple.fr', prenom: 'A' }, { email: 'b@exemple.fr', prenom: 'B' }, { linkedinUrl: 'linkedin.com/in/c', prenom: 'C' }],
    });
    expect(r.inscrits).toBe(3);
    expect(r.adressesEnVerification).toBe(2);
    expect(r.delaiVerificationJours).toBe(2);
  });

  it('verifierAdresses true : confiance false dans les ecritures', async () => {
    const { ex, appels } = faux({ ...ECRITURE, verif_adresses_cle: [{ daily_cap: '1' }] });
    await ajouterManuellement(ctx(ex, 'operator'), { campagneId: CAMPAGNE, verifierAdresses: true, leads: [{ email: 'a@exemple.fr', prenom: 'A' }, { linkedinUrl: 'linkedin.com/in/c', prenom: 'C' }] });
    const ecritures = appels.filter((x) => /jr:ajout_contact_creer_(email|url)/.test(x.texte));
    expect(ecritures.length).toBeGreaterThan(0);
    for (const a of ecritures) expect(a.params[8]).toBe(false);
  });

  it('verifierAdresses true : un contact connu risky et un doublon du meme lot ne comptent pas', async () => {
    const ex = fauxAjout({ 'risque@exemple.fr': 'risky' }, '1');
    const r = await ajouterManuellement(ctx(ex, 'operator'), {
      campagneId: CAMPAGNE,
      verifierAdresses: true,
      leads: [{ email: 'a@exemple.fr', prenom: 'A' }, { email: 'risque@exemple.fr', prenom: 'B' }, { email: 'A@exemple.fr', prenom: 'C' }],
    });
    expect(r.adressesEnVerification).toBe(1);
    expect(r.delaiVerificationJours).toBeNull();
  });

  it('verifierAdresses true sans cle Reoon : refus avant toute ecriture', async () => {
    const { ex, appels } = faux(ECRITURE);
    await expect(ajouterManuellement(ctx(ex, 'operator'), { campagneId: CAMPAGNE, verifierAdresses: true, leads: [{ email: 'a@exemple.fr', prenom: 'A' }] }))
      .rejects.toBeInstanceOf(ErreurEntree);
    expect(appels.some((a) => /\binsert\b/i.test(a.texte))).toBe(false);
  });
});
