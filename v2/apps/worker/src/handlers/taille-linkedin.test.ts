/**
 * Lot taille d'entreprise, tache 4 : L'ENCHAINEMENT des decisions du passage de mesure (qui est
 * mesure, qui est ecarte, ce qui coute une requete, une tentative, une notification).
 * Le pool est factice : le SQL (selection, upsert, rattachement, notification du jour) se prouve en
 * reel dans `test/pg-verify/taille-linkedin.mjs`. Les corps de reponse viennent des fixtures
 * anonymisees de la tache 1, jamais d'objets ecrits a la main.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { Pilote } from '../linkedin/navigateur.js';

const m = vi.hoisted(() => ({
  notifier: vi.fn(),
  tracer: vi.fn(),
  ecarter: vi.fn(),
  budgetRestant: { v: 60 },
}));

vi.mock('@jay-reach/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@jay-reach/core')>();
  return {
    ...original,
    notifier: m.notifier,
    tracerRequeteLinkedIn: m.tracer,
    prendreVerrouLinkedIn: vi.fn(async () => true),
    lireSessionLinkedIn: vi.fn(async () => ({ etat: 'active', ipAttendue: '1.2.3.4' })),
    lireHeuresEnvoiLinkedIn: vi.fn(async () => ({ fuseau: 'Europe/Paris', debutHeure: 9, finHeure: 18 })),
    lireFuseauLinkedIn: vi.fn(async () => 'Europe/Paris'),
    lirePlafondLinkedIn: vi.fn(async () => 60),
    compterRequetesLinkedIn: vi.fn(async () => 60 - m.budgetRestant.v),
  };
});
vi.mock('../linkedin/controle-sortie.js', () => ({ controlerSortie: vi.fn(async () => ({ ok: true })) }));
vi.mock('./post-engagement.js', () => ({ ecarterSignalDePersonne: m.ecarter }));

import { traiterTailleLinkedIn, type DependancesTaille } from './taille-linkedin.js';

const ORG = 'org-1';
/** Un mardi, 11 h a Paris : dans la plage. */
const MAINTENANT = new Date('2026-12-08T10:00:00Z');
const charger = (nom: string): string => readFileSync(new URL(`../linkedin/fixtures/taille/${nom}`, import.meta.url), 'utf8');
const EMPLOYEUR = { statut: 200, corps: charger('positionGroups-deux-postes.json') };
const COMPTAGE = { statut: 200, corps: charger('comptage-ventes.json') };
const COMPTAGE_MORT = JSON.parse(charger('comptage-queryid-mort.json')) as { statut: number; corps: string };

type Ligne = Record<string, unknown>;
type Reglage = Record<string, unknown>;
const candidat = (i: number, o: { reglage?: Reglage; scoredLe?: Date; tentatives?: number } = {}): Ligne => ({
  signal_id: `s${i}`,
  scored_at: o.scoredLe ?? new Date(MAINTENANT.getTime() - 3_600_000),
  taille_tentatives: o.tentatives ?? 0,
  source_id: 'src',
  source_run_id: 'run',
  config: { taille: o.reglage ?? { categories: ['eti'] } },
  contact_id: `c${i}`,
  contact_url: `https://www.linkedin.com/in/personne-${i}`,
  account_id: null,
  account_url: null,
});

function monde(lignes: Ligne[], opts: { compteFrais?: boolean; dejaNotifie?: boolean; tentativesApres?: number } = {}) {
  const sqls: string[] = [];
  const query = vi.fn(async (sql: string) => {
    const tag = /jr:(\w+)/.exec(sql)?.[1] ?? '';
    sqls.push(tag);
    if (tag === 'taille_candidats') return { rows: lignes, rowCount: lignes.length };
    if (tag === 'taille_compte_lire') {
      return opts.compteFrais
        ? {
            rows: [{ id: 'a1', taille_tranche_min: 201, taille_tranche_max: 500, commerciaux_linkedin: 95, taille_statut: 'mesuree', taille_motif: null, fraiche: true }],
            rowCount: 1,
          }
        : { rows: [], rowCount: 0 };
    }
    if (tag === 'taille_notification_du_jour') return opts.dejaNotifie ? { rows: [{}], rowCount: 1 } : { rows: [], rowCount: 0 };
    if (tag === 'taille_tentative') return { rows: [{ taille_tentatives: opts.tentativesApres ?? 1 }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  const pool = {
    query,
    connect: async () => ({ query: async (sql: string) => query(sql), release: () => undefined }),
  };
  return { pool: pool as unknown as Pool, sqls };
}

function pilote(reponses: (url: string) => { statut: number; corps: string }) {
  const appels: string[] = [];
  const base = {
    aller: vi.fn(async () => undefined),
    url: vi.fn(async () => 'https://www.linkedin.com/feed/'),
    fermer: vi.fn(async () => undefined),
    requete: vi.fn(async (url: string) => {
      appels.push(url);
      return reponses(url);
    }),
  };
  // Le handler ne touche que ces quatre methodes : le reste du type n'a pas d'objet a doubler.
  return { p: base as unknown as Pilote, appels };
}
const parUrl = (url: string): { statut: number; corps: string } => (url.includes('positionGroups') ? EMPLOYEUR : COMPTAGE);
const sansComptage = (url: string): { statut: number; corps: string } => (url.includes('positionGroups') ? EMPLOYEUR : COMPTAGE_MORT);
const illisible = (): { statut: number; corps: string } => ({ statut: 200, corps: 'pas du json' });

function dependances(pool: Pool, p: Pilote, maintenant: Date = MAINTENANT): DependancesTaille {
  return {
    pool,
    env: { JAY_REACH_LINKEDIN: '1' },
    ouvrirNavigateur: vi.fn(async () => p),
    releverSortie: vi.fn(async () => ({ ip: '1.2.3.4' }) as never),
    pause: vi.fn(async () => undefined),
    maintenant: () => maintenant,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.budgetRestant.v = 60;
  m.ecarter.mockResolvedValue('efface');
});

describe('traiterTailleLinkedIn', () => {
  it('source sans reglage : aucun candidat, zero appel au pilote', async () => {
    const { pool } = monde([candidat(1, { reglage: {} })]);
    const { p, appels } = pilote(parUrl);
    const d = dependances(pool, p);
    const b = await traiterTailleLinkedIn(d, { organizationId: ORG });
    expect(appels).toHaveLength(0);
    expect(d.ouvrirNavigateur).not.toHaveBeenCalled();
    expect(m.tracer).not.toHaveBeenCalled();
    expect(b).toMatchObject({ mesurees: 0, depuisCache: 0, ecartees: 0, inconnues: 0, reportees: 0 });
  });

  it('mesure fraiche : employeur puis comptage, tracees `taille`, signal resolu', async () => {
    const { pool, sqls } = monde([candidat(1)]);
    const { p, appels } = pilote(parUrl);
    const b = await traiterTailleLinkedIn(dependances(pool, p), { organizationId: ORG });
    expect(appels).toHaveLength(2);
    expect(m.tracer).toHaveBeenCalledTimes(2);
    expect(m.tracer.mock.calls.every((c) => c[1] === 'run' && c[2] === 'taille')).toBe(true);
    expect(b).toMatchObject({ mesurees: 1, ecartees: 0, reportees: 0 });
    expect(sqls).toContain('taille_compte_upsert');
    expect(sqls).toContain('taille_signal_resoudre');
    expect(m.ecarter).not.toHaveBeenCalled();
  });

  it('entreprise deja mesuree depuis moins de 90 jours : une seule requete (l employeur), decision avec le reglage de SA source', async () => {
    const { pool, sqls } = monde([candidat(1, { reglage: { minCommerciaux: 100 } })], { compteFrais: true });
    const { p, appels } = pilote(parUrl);
    const b = await traiterTailleLinkedIn(dependances(pool, p), { organizationId: ORG });
    expect(appels).toHaveLength(1);
    expect(appels[0]).toContain('positionGroups');
    expect(sqls).not.toContain('taille_compte_upsert');
    // Le cache dit 95 commerciaux ; le reglage de cette source en veut 100.
    expect(m.ecarter).toHaveBeenCalledWith(pool, ORG, 's1');
    expect(b).toMatchObject({ depuisCache: 1, mesurees: 0, ecartees: 1 });
  });

  it('hors cible : ecarterSignalDePersonne appele, signal non resolu a la main', async () => {
    const { pool, sqls } = monde([candidat(1, { reglage: { categories: ['pme'] } })]);
    const { p } = pilote(parUrl);
    const b = await traiterTailleLinkedIn(dependances(pool, p), { organizationId: ORG });
    expect(m.ecarter).toHaveBeenCalledWith(pool, ORG, 's1');
    expect(b.ecartees).toBe(1);
    expect(sqls).not.toContain('taille_signal_resoudre');
  });

  it('comptage_illisible : aucun ecart sur les commerciaux, une notification, un seul comptage par passage', async () => {
    const { pool } = monde([candidat(1, { reglage: { minCommerciaux: 1000 } }), candidat(2, { reglage: { minCommerciaux: 1000 } })]);
    const { p, appels } = pilote(sansComptage);
    const b = await traiterTailleLinkedIn(dependances(pool, p), { organizationId: ORG });
    expect(m.ecarter).not.toHaveBeenCalled();
    expect(b.comptagesIllisibles).toBe(1);
    expect(m.notifier).toHaveBeenCalledTimes(1);
    // Deux employeurs et UN seul comptage : la deuxieme personne ne retente pas un comptage mort.
    expect(appels.filter((u) => u.includes('graphql'))).toHaveLength(1);
  });

  it('comptage_illisible un jour ou la notification est deja partie : pas de seconde notification', async () => {
    const { pool } = monde([candidat(1)], { dejaNotifie: true });
    const { p } = pilote(sansComptage);
    const b = await traiterTailleLinkedIn(dependances(pool, p), { organizationId: ORG });
    expect(b.comptagesIllisibles).toBe(1);
    expect(m.notifier).not.toHaveBeenCalled();
  });

  it('plafond horaire atteint : aucune requete, aucune tentative consommee, reportees', async () => {
    m.budgetRestant.v = 0;
    const { pool, sqls } = monde([candidat(1), candidat(2)]);
    const { p, appels } = pilote(parUrl);
    const b = await traiterTailleLinkedIn(dependances(pool, p), { organizationId: ORG });
    expect(appels).toHaveLength(0);
    expect(m.tracer).not.toHaveBeenCalled();
    expect(sqls).not.toContain('taille_tentative');
    expect(b.reportees).toBe(2);
  });

  it('hors de la plage horaire : aucune requete, aucune tentative', async () => {
    const { pool, sqls } = monde([candidat(1)]);
    const { p, appels } = pilote(parUrl);
    const b = await traiterTailleLinkedIn(dependances(pool, p, new Date('2026-12-08T02:00:00Z')), { organizationId: ORG });
    expect(appels).toHaveLength(0);
    expect(sqls).not.toContain('taille_tentative');
    expect(b.reportees).toBe(1);
  });

  it('une reponse non comprise consomme une tentative sans resoudre ; la troisieme declare la taille inconnue', async () => {
    const un = monde([candidat(1)], { tentativesApres: 1 });
    await traiterTailleLinkedIn(dependances(un.pool, pilote(illisible).p), { organizationId: ORG });
    expect(un.sqls).toContain('taille_tentative');
    expect(un.sqls).not.toContain('taille_signal_resoudre');

    const trois = monde([candidat(1, { tentatives: 2 })], { tentativesApres: 3 });
    const b = await traiterTailleLinkedIn(dependances(trois.pool, pilote(illisible).p), { organizationId: ORG });
    expect(trois.sqls).toContain('taille_contact_inconnu');
    expect(trois.sqls).toContain('taille_signal_resoudre');
    expect(b.inconnues).toBe(1);
  });

  it('une friction de session arrete le passage SANS consommer de tentative', async () => {
    const { pool, sqls } = monde([candidat(1), candidat(2)]);
    const { p, appels } = pilote(() => ({ statut: 403, corps: '' }));
    await traiterTailleLinkedIn(dependances(pool, p), { organizationId: ORG });
    expect(appels).toHaveLength(1);
    expect(sqls).not.toContain('taille_tentative');
  });

  it('notee il y a six jours : taille inconnue sans aucune requete ni navigateur', async () => {
    const vieux = new Date(MAINTENANT.getTime() - 6 * 86_400_000);
    const { pool, sqls } = monde([candidat(1, { scoredLe: vieux })]);
    const { p, appels } = pilote(parUrl);
    const d = dependances(pool, p);
    const b = await traiterTailleLinkedIn(d, { organizationId: ORG });
    expect(appels).toHaveLength(0);
    expect(d.ouvrirNavigateur).not.toHaveBeenCalled();
    expect(sqls).toContain('taille_contact_inconnu');
    expect(sqls).toContain('taille_signal_resoudre');
    expect(b.inconnues).toBe(1);
  });

  it('reglage retenu par le producteur mais refuse par Zod : signal resolu, aucune requete, aucune ecriture de taille', async () => {
    const { pool, sqls } = monde([candidat(1, { reglage: { categories: ['geante'] } })]);
    const { p, appels } = pilote(parUrl);
    const d = dependances(pool, p);
    const b = await traiterTailleLinkedIn(d, { organizationId: ORG });
    expect(sqls).toContain('taille_signal_reglage_illisible');
    expect(appels).toHaveLength(0);
    expect(d.ouvrirNavigateur).not.toHaveBeenCalled();
    expect(m.ecarter).not.toHaveBeenCalled();
    expect(sqls).not.toContain('taille_contact_inconnu');
    expect(sqls).not.toContain('taille_contact_mesure');
    expect(b).toMatchObject({ mesurees: 0, ecartees: 0, inconnues: 0 });
  });
});
