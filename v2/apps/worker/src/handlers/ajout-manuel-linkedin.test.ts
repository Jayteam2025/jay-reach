/**
 * Ajout manuel de leads, tache 4 : L'ENCHAINEMENT des decisions du passage (budget, session, 404, nom, ordre des
 * ecritures d'un post). Le pool est factice : le SQL reel (fiche selectionnee, signal, inscription, tick) se prouve
 * dans `test/pg-verify/ajout-manuel-linkedin.mjs`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import type { Pilote } from '../linkedin/navigateur.js';
import { ErreurCollecte } from '../linkedin/engageurs.js';

const m = vi.hoisted(() => ({
  verrou: vi.fn(),
  tracerResolution: vi.fn(),
  tracerTaille: vi.fn(),
  inscrire: vi.fn(),
  session: { v: { etat: 'active', ipAttendue: '203.0.113.7' } as { etat: string; ipAttendue: string } | null },
  visites: { v: 0 },
  sessionErreur: { v: false },
  plafond: { v: 100 },
  lireProfil: vi.fn(),
  resoudre: vi.fn(),
  employeur: vi.fn(),
}));

vi.mock('@jay-reach/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@jay-reach/core')>();
  return {
    ...original,
    prendreVerrouLinkedIn: m.verrou,
    tracerResolutionProfil: m.tracerResolution,
    tracerTailleManuelle: m.tracerTaille,
    inscrireAvecGarde: m.inscrire,
    sourceManuelleDeCampagne: vi.fn(async () => ({ sourceId: 'src-manuelle', listId: 'liste-manuelle' })),
    lireSessionLinkedIn: vi.fn(async () => { if (m.sessionErreur.v) throw new Error('connexion perdue'); return m.session.v; }),
    lireHeuresEnvoiLinkedIn: vi.fn(async () => ({ fuseau: 'Europe/Paris', debutHeure: 9, finHeure: 18 })),
    lirePlafondLinkedIn: vi.fn(async (_c: unknown, cle: string) => (cle === 'linkedin_visites_profil_par_semaine' ? m.plafond.v : 60)),
    compterVisitesProfilLinkedIn: vi.fn(async () => m.visites.v),
    compterRequetesLinkedIn: vi.fn(async () => 0),
    contactDuLead: vi.fn(async () => 'contact-neuf'),
    plafondDuJour: vi.fn(async () => 28),
  };
});
vi.mock('../linkedin/controle-sortie.js', () => ({ controlerSortie: vi.fn(async () => ({ ok: true })) }));
vi.mock('../linkedin/profils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../linkedin/profils.js')>()),
  lireProfil: m.lireProfil,
  resoudreNomPublic: m.resoudre,
}));
vi.mock('../linkedin/taille-entreprise.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../linkedin/taille-entreprise.js')>()),
  releverEmployeur: m.employeur,
}));

import { RESERVE_VISITES_AJOUT_MANUEL, separerNom, traiterAjoutManuelLinkedIn, type DependancesAjoutManuel } from './ajout-manuel-linkedin.js';

const ORG = 'org-1';
const MAINTENANT = new Date('2026-12-08T10:00:00Z');
type Ligne = Record<string, unknown>;
const demande = (i: number, o: Partial<Ligne> = {}): Ligne => ({
  id: `d${i}`, campaign_id: 'camp', contact_id: `c${i}`, list_id: null,
  linkedin_url: `https://www.linkedin.com/in/personne-${i}`, post_url: null, lire_profil: true, ...o,
});

function monde(demandes: Ligne[], opts: { refus?: string; tentatives?: number } = {}) {
  const tags: string[] = [];
  const sqls: string[] = [];
  const parametres: Record<string, unknown[]> = {};
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    const tag = /insert into linkedin_posts/.test(sql) ? 'FICHE' : /insert into signals/.test(sql) ? 'SIGNAL' : /update signals set linkedin_post_id/.test(sql) ? 'RATTACHER' : (/jr:(\w+)/.exec(sql)?.[1] ?? '');
    tags.push(tag);
    sqls.push(sql);
    parametres[tag] = params ?? [];
    if (tag === 'ajout_manuel_demandes') return { rows: demandes, rowCount: demandes.length };
    if (tag === 'ajout_manuel_contact') return { rows: [{ id: params?.[0], linkedin_url: 'https://www.linkedin.com/in/x' }], rowCount: 1 };
    if (tag === 'ajout_manuel_tentative') return { rows: [{ tentatives: opts.tentatives ?? 1 }], rowCount: 1 };
    if (tag === 'ajout_manuel_liste') return { rows: [{}], rowCount: 1 };
    if (tag === 'FICHE') return { rows: [{ id: 'fiche-1', nouvelle: true }], rowCount: 1 };
    if (tag === 'SIGNAL') return { rows: [{ id: 'signal-1' }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  const pool: Pool = Object.assign(Object.create(Pool.prototype), {
    query,
    connect: async () => ({ query: async (s: string, p?: unknown[]) => query(s, p), release: () => undefined }),
  });
  m.inscrire.mockImplementation(async () => (opts.refus ? { inscrit: false, motif: opts.refus } : { inscrit: true, enrollmentId: 'e1' }));
  return { pool, tags, sqls, parametres };
}

function pilote(): Pilote {
  return {
    aller: vi.fn(async () => undefined), url: vi.fn(async () => 'https://www.linkedin.com/feed/'),
    saisir: vi.fn(async () => undefined), presserEntree: vi.fn(async () => undefined), texte: vi.fn(async () => ''),
    attendre: vi.fn(async () => false), effacerCookies: vi.fn(async () => undefined), fermer: vi.fn(async () => undefined),
    requete: vi.fn(async () => ({ statut: 200, corps: '' })),
  };
}
function dependances(pool: Pool, p: Pilote): DependancesAjoutManuel {
  return {
    pool, env: { JAY_REACH_LINKEDIN: '1' }, ouvrirNavigateur: vi.fn(async () => p), releverSortie: vi.fn(async () => ({ ip: '203.0.113.7' })),
    pause: vi.fn(async () => undefined), maintenant: () => MAINTENANT,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.verrou.mockResolvedValue(true);
  m.session.v = { etat: 'active', ipAttendue: '203.0.113.7' };
  m.visites.v = 0;
  m.sessionErreur.v = false;
  m.plafond.v = 100;
  m.lireProfil.mockResolvedValue({ nom: 'Jean Test Exemple', intitule: 'Directeur commercial' });
  m.resoudre.mockResolvedValue('jean-test');
  m.employeur.mockResolvedValue({ inconnue: 'sans_poste_en_cours' });
});

describe('separerNom', () => {
  it('premier mot = prenom, le reste = nom', () => {
    expect(separerNom('Jean Test Exemple')).toEqual({ prenom: 'Jean', nom: 'Test Exemple' });
    expect(separerNom('  Jean ')).toEqual({ prenom: 'Jean', nom: null });
    expect(separerNom('')).toEqual({ prenom: null, nom: null });
  });
});

describe('traiterAjoutManuelLinkedIn', () => {
  it('budget epuise : zero lecture, la demande n est pas touchee', async () => {
    m.visites.v = 100 - RESERVE_VISITES_AJOUT_MANUEL - 1; // visites + 2 > plafond - reserve
    const { pool, tags } = monde([demande(1)]);
    const p = pilote();
    const d = dependances(pool, p);
    const b = await traiterAjoutManuelLinkedIn(d, { organizationId: ORG });
    expect(m.lireProfil).not.toHaveBeenCalled();
    expect(d.ouvrirNavigateur).not.toHaveBeenCalled();
    expect(tags).not.toContain('ajout_manuel_fermer');
    expect(b).toMatchObject({ inscrits: 0, echecs: 0, reportees: 1 });
  });

  it('budget juste suffisant (visites + 2 == plafond - reserve) : la lecture part', async () => {
    m.visites.v = 100 - RESERVE_VISITES_AJOUT_MANUEL - 2;
    const { pool } = monde([demande(1)]);
    await traiterAjoutManuelLinkedIn(dependances(pool, pilote()), { organizationId: ORG });
    expect(m.lireProfil).toHaveBeenCalledTimes(1);
  });

  it('profil 404 : echec / profil_introuvable, le passage continue', async () => {
    m.lireProfil.mockResolvedValueOnce(null);
    const { pool, parametres } = monde([demande(1), demande(2)]);
    const b = await traiterAjoutManuelLinkedIn(dependances(pool, pilote()), { organizationId: ORG });
    expect(b).toMatchObject({ echecs: 1, inscrits: 1 });
    expect(m.lireProfil).toHaveBeenCalledTimes(2);
    expect(parametres.ajout_manuel_fermer).toEqual([ORG, 'd2', 'inscrit', null]);
  });

  it('echec de la premiere : motif profil_introuvable', async () => {
    m.lireProfil.mockResolvedValueOnce(null);
    const { pool, parametres } = monde([demande(1)]);
    await traiterAjoutManuelLinkedIn(dependances(pool, pilote()), { organizationId: ORG });
    expect(parametres.ajout_manuel_fermer).toEqual([ORG, 'd1', 'echec', 'profil_introuvable']);
  });

  it('nom « Jean Test Exemple » : prenom Jean, nom « Test Exemple », complete sans ecraser', async () => {
    const { pool, parametres, sqls } = monde([demande(1)]);
    await traiterAjoutManuelLinkedIn(dependances(pool, pilote()), { organizationId: ORG });
    expect(parametres.ajout_manuel_completer).toEqual([ORG, 'c1', 'Jean', 'Test Exemple', 'Directeur commercial']);
    const sql = sqls.find((s) => s.includes('jr:ajout_manuel_completer')) ?? '';
    expect(sql).toMatch(/case when btrim\(coalesce\(first_name/);
  });

  it('session absente : le passage de lecture s arrete, la demande reste en attente avec le motif', async () => {
    m.session.v = null;
    const { pool, tags, parametres } = monde([demande(1), demande(2)]);
    const d = dependances(pool, pilote());
    const b = await traiterAjoutManuelLinkedIn(d, { organizationId: ORG });
    expect(d.ouvrirNavigateur).not.toHaveBeenCalled();
    expect(m.lireProfil).not.toHaveBeenCalled();
    expect(tags).not.toContain('ajout_manuel_fermer');
    expect(tags.filter((t) => t === 'ajout_manuel_session_absente')).toHaveLength(2);
    expect(parametres.ajout_manuel_session_absente).toEqual([ORG, 'd2']);
    expect(b).toMatchObject({ echecs: 0, reportees: 2 });
  });

  it('post joint : fiche, signal, rattachement, puis inscription avec signalId', async () => {
    const { pool, tags } = monde([demande(1, { lire_profil: false, post_url: 'https://www.linkedin.com/posts/fictif-1_x-activity-1-abc' })]);
    const b = await traiterAjoutManuelLinkedIn(dependances(pool, pilote()), { organizationId: ORG });
    const ordre = tags.filter((t) => ['FICHE', 'SIGNAL', 'RATTACHER', 'ajout_manuel_fermer'].includes(t));
    expect(ordre).toEqual(['FICHE', 'SIGNAL', 'RATTACHER', 'ajout_manuel_fermer']);
    expect(m.inscrire).toHaveBeenCalledWith(expect.anything(), { organisationId: ORG, campagneId: 'camp', contactId: 'c1', listId: 'liste-manuelle', signalId: 'signal-1' });
    expect(b.inscrits).toBe(1);
  });

  it('une adresse de post qui n est pas LinkedIn : echec post_invalide, aucune fiche, aucune navigation', async () => {
    const { pool, tags, parametres } = monde([demande(1, { lire_profil: false, post_url: 'file:///etc/passwd' })]);
    const p = pilote();
    const b = await traiterAjoutManuelLinkedIn(dependances(pool, p), { organizationId: ORG });
    expect(parametres.ajout_manuel_fermer).toEqual([ORG, 'd1', 'echec', 'post_invalide']);
    expect(tags).not.toContain('FICHE');
    expect(p.aller).not.toHaveBeenCalled();
    expect(b.echecs).toBe(1);
  });

  it('la garde refuse : la demande passe refuse avec son motif, le point de reprise est defait', async () => {
    const { pool, tags, parametres } = monde([demande(1, { lire_profil: false, post_url: 'https://www.linkedin.com/posts/fictif-1_x-activity-1-abc' })], { refus: 'exclusion' });
    const b = await traiterAjoutManuelLinkedIn(dependances(pool, pilote()), { organizationId: ORG });
    expect(parametres.ajout_manuel_fermer).toEqual([ORG, 'd1', 'refuse', 'exclusion']);
    expect(tags.join(' ')).not.toMatch(/errur/);
    expect(b).toMatchObject({ refuses: 1, inscrits: 0 });
  });

  it('un post seul n ouvre jamais le navigateur, meme session absente', async () => {
    m.session.v = null;
    const { pool } = monde([demande(1, { lire_profil: false, post_url: 'https://www.linkedin.com/posts/fictif-1_x-activity-1-abc' })]);
    const d = dependances(pool, pilote());
    const b = await traiterAjoutManuelLinkedIn(d, { organizationId: ORG });
    expect(d.ouvrirNavigateur).not.toHaveBeenCalled();
    expect(b.inscrits).toBe(1);
  });

  it('donnee refusee par la base (classe 22/23 hors 23505) : echec avec le code enregistrement_refuse, sans SQL en base', async () => {
    const { pool, parametres } = monde([demande(1), demande(2)]);
    m.inscrire.mockRejectedValueOnce(Object.assign(new Error('null value in column "x" violates not-null constraint'), { code: '23502' }));
    const b = await traiterAjoutManuelLinkedIn(dependances(pool, pilote()), { organizationId: ORG });
    expect(b).toMatchObject({ echecs: 1, inscrits: 1 });
    expect(parametres.ajout_manuel_fermer).toEqual([ORG, 'd2', 'inscrit', null]);
    expect(JSON.stringify(parametres)).not.toMatch(/not-null/);
  });

  it('course 23505 apres une lecture reussie : la transaction est rejouee une fois, sans relire le profil', async () => {
    const { pool, parametres } = monde([demande(1)]);
    m.inscrire.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }));
    const b = await traiterAjoutManuelLinkedIn(dependances(pool, pilote()), { organizationId: ORG });
    expect(b).toMatchObject({ echecs: 0, inscrits: 1 });
    expect(m.lireProfil).toHaveBeenCalledTimes(1);
    expect(m.inscrire).toHaveBeenCalledTimes(2);
    expect(parametres.ajout_manuel_fermer).toEqual([ORG, 'd1', 'inscrit', null]);
  });

  it('23505 qui persiste apres le rejeu : une tentative de plus, pas d echec immediat', async () => {
    const { pool, tags } = monde([demande(1)], { tentatives: 1 });
    m.inscrire.mockRejectedValue(Object.assign(new Error('duplicate key'), { code: '23505' }));
    const b = await traiterAjoutManuelLinkedIn(dependances(pool, pilote()), { organizationId: ORG });
    expect(m.inscrire).toHaveBeenCalledTimes(2);
    expect(tags).toContain('ajout_manuel_tentative');
    expect(tags).not.toContain('ajout_manuel_fermer');
    expect(b).toMatchObject({ echecs: 0, inscrits: 0, reportees: 1 });
  });

  it('derniere tentative : echec avec le code essais_epuises', async () => {
    const { pool, parametres } = monde([demande(1)], { tentatives: 3 });
    m.lireProfil.mockRejectedValueOnce(new Error('Navigation timeout'));
    await traiterAjoutManuelLinkedIn(dependances(pool, pilote()), { organizationId: ORG });
    expect(parametres.ajout_manuel_fermer).toEqual([ORG, 'd1', 'echec', 'essais_epuises']);
  });

  it('lecture illisible (ErreurCollecte) : echec avec le code collecte_illisible, le message n est pas en base', async () => {
    const { pool, parametres } = monde([demande(1)]);
    m.lireProfil.mockRejectedValueOnce(new ErreurCollecte('Page de profil incomprise.', 'ProfilIllisible', false));
    await traiterAjoutManuelLinkedIn(dependances(pool, pilote()), { organizationId: ORG });
    expect(parametres.ajout_manuel_fermer).toEqual([ORG, 'd1', 'echec', 'collecte_illisible']);
    expect(JSON.stringify(parametres)).not.toMatch(/incomprise/);
  });

  it('nom vide a la lecture : echec prenom_manquant, aucune inscription', async () => {
    m.lireProfil.mockResolvedValueOnce({ nom: '  ', intitule: 'Directeur commercial' });
    const { pool, parametres } = monde([demande(1)]);
    const b = await traiterAjoutManuelLinkedIn(dependances(pool, pilote()), { organizationId: ORG });
    expect(m.inscrire).not.toHaveBeenCalled();
    expect(parametres.ajout_manuel_fermer).toEqual([ORG, 'd1', 'echec', 'prenom_manquant']);
    expect(b).toMatchObject({ echecs: 1, inscrits: 0 });
  });

  it('budget epuise : le motif session_absente d un ancien passage est efface', async () => {
    m.visites.v = 100 - RESERVE_VISITES_AJOUT_MANUEL - 1;
    const { pool, tags, parametres } = monde([demande(1)]);
    await traiterAjoutManuelLinkedIn(dependances(pool, pilote()), { organizationId: ORG });
    expect(tags).toContain('ajout_manuel_session_effacer');
    expect(tags).not.toContain('ajout_manuel_session_absente');
    expect(parametres.ajout_manuel_session_effacer).toEqual([ORG, 'd1']);
  });

  describe('un refus de lecture (403/401) : la session n est bloquee que si elle est reellement refusee', () => {
    const refus = (statut: number) => new ErreurCollecte('refus', 'FrictionLinkedIn', true, { type: 'cookie_refuse', statut });
    const piloteMe = (statutMe: number): Pilote => ({ ...pilote(), requete: vi.fn(async () => ({ statut: statutMe, corps: '{}' })) });

    it('403 et /me en 200 : session intacte, la demande echoue seule et le passage continue', async () => {
      m.lireProfil.mockRejectedValueOnce(refus(403));
      const { pool, tags } = monde([demande(1), demande(2)]);
      const b = await traiterAjoutManuelLinkedIn(dependances(pool, piloteMe(200)), { organizationId: ORG });
      expect(tags).not.toContain('linkedin_session_bloquer');
      expect(m.lireProfil).toHaveBeenCalledTimes(2);
      expect(b.echecs).toBe(1);
    });

    it('403 et /me en 403 : session bloquee, passage arrete', async () => {
      m.lireProfil.mockRejectedValue(refus(403));
      const { pool, tags } = monde([demande(1), demande(2)]);
      await traiterAjoutManuelLinkedIn(dependances(pool, piloteMe(403)), { organizationId: ORG });
      expect(tags).toContain('linkedin_session_bloquer');
      expect(m.lireProfil).toHaveBeenCalledTimes(1);
    });

    it('401 : session bloquee sans appeler /me', async () => {
      m.lireProfil.mockRejectedValue(refus(401));
      const { pool, tags } = monde([demande(1)]);
      const p = piloteMe(200);
      await traiterAjoutManuelLinkedIn(dependances(pool, p), { organizationId: ORG });
      expect(tags).toContain('linkedin_session_bloquer');
      expect(p.requete).not.toHaveBeenCalled();
    });
  });

  describe('une panne qui ne tient pas a UNE personne ne compte aucun essai', () => {
    const sansEssai = async (rendre: (d: DependancesAjoutManuel) => void): Promise<void> => {
      const { pool, tags } = monde([demande(1)]);
      const d = dependances(pool, pilote());
      rendre(d);
      const b = await traiterAjoutManuelLinkedIn(d, { organizationId: ORG });
      expect(tags).not.toContain('ajout_manuel_tentative');
      expect(tags).not.toContain('ajout_manuel_fermer');
      expect(b).toMatchObject({ echecs: 0, inscrits: 0, reportees: 1 });
    };
    it('navigateur qui ne demarre pas', () => sansEssai((d) => { d.ouvrirNavigateur = vi.fn(async () => { throw new Error('Failed to launch the browser process'); }); }));
    it('releve de sortie qui plante', () => sansEssai((d) => { d.releverSortie = vi.fn(async () => { throw new Error('proxy injoignable'); }); }));
    it('verrou LinkedIn qui plante', () => sansEssai(() => { m.verrou.mockRejectedValue(new Error('connexion perdue')); }));
    it('lecture de la session qui plante', () => sansEssai(() => { m.sessionErreur.v = true; }));
  });
});
