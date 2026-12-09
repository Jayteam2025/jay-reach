import { describe, expect, it, vi } from 'vitest';
import { ForbiddenError } from '../roles.js';
import type { Executeur } from '../executeur.js';
import type { Contexte } from './contexte.js';
import { ErreurEntree, ErreurIntrouvable } from './contexte.js';
import {
  ajouterDepuisAnnuaire,
  ajouterDepuisListe,
  activerSource,
  collecteImplementee,
  configFormulaireDepuisStockee,
  consigneParDefautOffres,
  LONGUEUR_MIN_CONSIGNE_NOTATION,
  sqlEstSourceOffres,
  configLinkedInChangementPoste,
  configLinkedInCreateur,
  configLinkedInMotsCles,
  configLinkedInPost,
  construireConfigStocke,
  creerSource,
  importerCsv,
  lancerPassage,
  listerListesOrganisation,
  listerSourcesCampagne,
  modifierSource,
  normaliserUrlPost,
  providerIdReel,
  sirensConnus,
  TYPES_LINKEDIN_COLLECTES,
  TYPES_VEILLE,
  type ConfigAdzuna,
  type ConfigFranceTravail,
} from './sources.js';

/**
 * Contexte factice : même convention que `campagnes.test.ts`/`plafonds.test.ts` —
 * `rows` associe un motif (le tag `/* jr:nom *\/` de la requête) au résultat
 * renvoyé par `query`. `appels` conserve `[sql, values]` de chaque appel, pour
 * vérifier l'ordre des écritures et les valeurs passées (ex. le `provider_id`
 * réel écrit dans `source_providers`).
 */
function faux(rows: Record<string, unknown[]>, role: Contexte['role'] = 'operator') {
  const appels: Array<[string, unknown[] | undefined]> = [];
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    appels.push([sql, values]);
    for (const [motif, r] of Object.entries(rows)) {
      if (new RegExp(motif, 'i').test(sql)) return { rows: r, rowCount: r.length };
    }
    return { rows: [], rowCount: 0 };
  }) as unknown as Executeur['query'];
  const ctx: Contexte = { ex: { query }, organisationId: 'org-1', utilisateurId: 'user-1', role };
  return { ctx, appels };
}

const CAMPAGNE_ID = '11111111-1111-1111-1111-111111111111';
const SOURCE_ID = '33333333-3333-3333-3333-333333333333';

describe('listerSourcesCampagne', () => {
  it('refuse un rôle insuffisant', async () => {
    const { ctx } = faux({}, null);
    await expect(listerSourcesCampagne(ctx, { campagneId: CAMPAGNE_ID })).rejects.toThrow(
      ForbiddenError,
    );
  });

  it('retourne un tableau vide sans requérir de deuxième requête', async () => {
    const { ctx, appels } = faux({ 'jr:sources_lister': [] }, 'viewer');
    const r = await listerSourcesCampagne(ctx, { campagneId: CAMPAGNE_ID });
    expect(r).toEqual([]);
    expect(appels).toHaveLength(1);
  });

  it('mappe une source adzuna (source_providers rattaché) et lit le dernier passage dans source_runs', async () => {
    // Horloge figée en milieu de journée UTC (Tour de correction 1, revue de F2) : le jour à
    // Paris (fuseau par défaut de `listerSourcesCampagne` depuis I5) coïncide alors avec le jour
    // UTC, sans ambiguïté possible — `new Date().toISOString()` non figé risquait de calculer un
    // jour différent de celui que le code retient entre 23h et 1h UTC selon la saison.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-10T12:00:00.000Z'));
    try {
      const aujourdhui = '2026-09-10';
      const { ctx } = faux(
        {
          'jr:sources_lister': [
            {
              id: 'src-1',
              name: 'Adzuna · Test',
              config: {
                sourceType: 'adzuna',
                motsCles: ['directeur commercial'],
                lieux: [],
                keywords: ['directeur commercial'],
              },
              is_active: true,
              schedule: 'every 6h',
            },
          ],
          'jr:sources_dernier_passage': [
            {
              source_id: 'src-1',
              started_at: '2026-09-10T09:00:00.000Z',
              items_found: 58,
              items_new: 6,
            },
          ],
          'jr:sources_retenus_7j': [{ source_id: 'src-1', jour: aujourdhui, n: 6 }],
          'jr:sources_providers_rattaches': [{ source_id: 'src-1', provider_id: 'adzuna' }],
        },
        'viewer',
      );
      const [carte] = await listerSourcesCampagne(ctx, { campagneId: CAMPAGNE_ID });
      expect(carte).toBeDefined();
      expect(carte!.providerId).toBe('adzuna');
      expect(carte!.collecteDisponible).toBe(true);
      expect(carte!.dernierPassage).toEqual({
        quand: '2026-09-10T09:00:00.000Z',
        lus: 58,
        retenus: 6,
        ignores: 52,
      });
      expect(carte!.retenus7j).toHaveLength(7);
      expect(carte!.retenus7j[6]).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('la tendance 7 jours groupe par jour de l’organisation, pas par jour UTC du serveur (I5, revue finale)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-14T23:30:00.000Z')); // 00:30 à Paris le 15
    try {
      const { ctx, appels } = faux(
        {
          'jr:sources_lister': [
            { id: 'src-1', name: 'Adzuna · Test', config: { sourceType: 'adzuna' }, is_active: true, schedule: 'every 6h' },
          ],
          'jr:sources_retenus_7j': [{ source_id: 'src-1', jour: '2026-01-15', n: 7 }],
        },
        'viewer',
      );
      const [carte] = await listerSourcesCampagne(ctx, { campagneId: CAMPAGNE_ID });
      expect(carte!.retenus7j.at(-1)).toBe(7);
      const appelTendance = appels.find(([sql]) => /jr:sources_retenus_7j/i.test(sql));
      expect(appelTendance?.[1]).toEqual([['src-1'], 'Europe/Paris']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('une source linkedin_* sans source_providers reste identifiable par `config.sourceType`, et ses engageurs se collectent', async () => {
    const { ctx } = faux(
      {
        'jr:sources_lister': [
          {
            id: 'src-2',
            name: 'LinkedIn · Engageurs',
            config: {
              sourceType: 'linkedin_post_engagers',
              urlPost: 'https://exemple.fr/post',
              garder: ['commente'],
            },
            is_active: true,
            schedule: 'every 24h',
          },
        ],
        'jr:sources_dernier_passage': [],
        'jr:sources_retenus_7j': [],
        'jr:sources_providers_rattaches': [],
      },
      'viewer',
    );
    const [carte] = await listerSourcesCampagne(ctx, { campagneId: CAMPAGNE_ID });
    expect(carte!.providerId).toBe('linkedin_post_engagers');
    // Lot 4a : les engageurs d'un post sont collectés par le serveur, la carte affiche l'interrupteur.
    expect(carte!.collecteDisponible).toBe(true);
    expect(carte!.dernierPassage).toBeNull();
    expect(carte!.prochainPassage).toBeNull();
  });

  it('une source rattachée à plusieurs fournisseurs (thème hérité, R30) ne produit qu’UNE carte', async () => {
    // Reproduit « France Travail » de la campagne « Directeur commercial »
    // sur la base OSS (vérifié le 15/09) : un thème créé avant ce lot, rattaché
    // à la fois à `adzuna` et `francetravail`. Sans agrégation dédiée, la
    // jointure aurait produit deux lignes pour le même `id`.
    const { ctx } = faux(
      {
        'jr:sources_lister': [
          {
            id: 'src-3',
            name: 'France Travail',
            config: { keywords: ['commercial'] },
            is_active: true,
            schedule: 'daily',
          },
        ],
        'jr:sources_dernier_passage': [],
        'jr:sources_retenus_7j': [],
        'jr:sources_providers_rattaches': [
          { source_id: 'src-3', provider_id: 'adzuna' },
          { source_id: 'src-3', provider_id: 'francetravail' },
        ],
      },
      'viewer',
    );
    const cartes = await listerSourcesCampagne(ctx, { campagneId: CAMPAGNE_ID });
    expect(cartes).toHaveLength(1);
    // R44 (tour de correction 2) : le principal est celui dont le libellé
    // apparaît dans le NOM de la source (« France Travail »), pas le premier
    // alphabétique (« adzuna ») — c'est exactement le bug constaté en
    // recette : la carte « France Travail » portait la tuile Adzuna.
    expect(cartes[0]!.providerId).toBe('france_travail');
    expect(cartes[0]!.providerIds).toEqual(['france_travail', 'adzuna']);
  });

  it('résume tous les passages (pas seulement le dernier) pour la puce d’en-tête du tiroir', async () => {
    const { ctx } = faux(
      {
        'jr:sources_lister': [
          {
            id: 'src-4',
            name: 'Adzuna',
            config: { keywords: ['commercial'] },
            is_active: true,
            schedule: 'every 6h',
          },
        ],
        'jr:sources_dernier_passage': [
          { source_id: 'src-4', started_at: '2026-09-15T09:00:00.000Z', items_found: 58, items_new: 6 },
        ],
        'jr:sources_resume_passages': [
          { source_id: 'src-4', total: 312, premier: '2026-09-10T08:00:00.000Z' },
        ],
        'jr:sources_retenus_7j': [],
        'jr:sources_providers_rattaches': [{ source_id: 'src-4', provider_id: 'adzuna' }],
      },
      'viewer',
    );
    const [carte] = await listerSourcesCampagne(ctx, { campagneId: CAMPAGNE_ID });
    expect(carte!.totalLu).toBe(312);
    expect(carte!.premierPassage).toBe('2026-09-10T08:00:00.000Z');
  });

  it('sans aucun passage, totalLu est nul et premierPassage est null', async () => {
    const { ctx } = faux(
      {
        'jr:sources_lister': [
          {
            id: 'src-5',
            name: 'Adzuna',
            config: { keywords: ['commercial'] },
            is_active: true,
            schedule: 'every 6h',
          },
        ],
        'jr:sources_dernier_passage': [],
        'jr:sources_resume_passages': [],
        'jr:sources_retenus_7j': [],
        'jr:sources_providers_rattaches': [{ source_id: 'src-5', provider_id: 'adzuna' }],
      },
      'viewer',
    );
    const [carte] = await listerSourcesCampagne(ctx, { campagneId: CAMPAGNE_ID });
    expect(carte!.totalLu).toBe(0);
    expect(carte!.premierPassage).toBeNull();
  });

  it('campagneActive est vrai si au moins une campagne rattachée à la source est active (R72, même une AUTRE que celle affichée)', async () => {
    const { ctx } = faux(
      {
        'jr:sources_lister': [
          { id: 'src-6', name: 'France Travail', config: { keywords: ['commercial'] }, is_active: true, schedule: 'daily' },
        ],
        'jr:sources_dernier_passage': [],
        'jr:sources_retenus_7j': [],
        'jr:sources_providers_rattaches': [{ source_id: 'src-6', provider_id: 'francetravail' }],
        'jr:sources_campagnes_actives': [{ source_id: 'src-6' }],
      },
      'viewer',
    );
    const [carte] = await listerSourcesCampagne(ctx, { campagneId: CAMPAGNE_ID });
    expect(carte!.campagneActive).toBe(true);
  });

  it('campagneActive est faux si aucune campagne rattachée n’est active', async () => {
    const { ctx } = faux(
      {
        'jr:sources_lister': [
          { id: 'src-7', name: 'Adzuna', config: { keywords: ['commercial'] }, is_active: true, schedule: 'every 6h' },
        ],
        'jr:sources_dernier_passage': [],
        'jr:sources_retenus_7j': [],
        'jr:sources_providers_rattaches': [{ source_id: 'src-7', provider_id: 'adzuna' }],
        'jr:sources_campagnes_actives': [],
      },
      'viewer',
    );
    const [carte] = await listerSourcesCampagne(ctx, { campagneId: CAMPAGNE_ID });
    expect(carte!.campagneActive).toBe(false);
  });
});

describe('configFormulaireDepuisStockee', () => {
  const FORM_ADZUNA: ConfigAdzuna = {
    motsCles: ['directeur commercial', 'head of sales'],
    lieux: ['Île-de-France', 'Lyon'],
    contrat: 'cdi',
    taille: '10 à 250 salariés',
    exclusions: ['cabinet de recrutement', 'intérim'],
    ageMaxJours: 14,
  };
  const FORM_FRANCE_TRAVAIL: ConfigFranceTravail = {
    motsCles: ['chef des ventes'],
    lieux: [],
    typeContrat: 'tous',
    departement: '69',
    exclusions: [],
  };

  it('aller-retour exact via construireConfigStocke, pour Adzuna', () => {
    const stocke = construireConfigStocke('adzuna', FORM_ADZUNA);
    expect(configFormulaireDepuisStockee('adzuna', stocke)).toEqual(FORM_ADZUNA);
  });

  it('aller-retour exact via construireConfigStocke, pour France Travail (lieux vides → pas de `location`)', () => {
    const stocke = construireConfigStocke('france_travail', FORM_FRANCE_TRAVAIL);
    expect(stocke.location).toBeUndefined();
    expect(configFormulaireDepuisStockee('france_travail', stocke)).toEqual(FORM_FRANCE_TRAVAIL);
  });

  it('lit une config réelle migrée avant ce lot (clés du worker uniquement, R30/R43)', () => {
    // Config exacte du thème « France Travail » de la campagne « Directeur
    // commercial » sur la base OSS (constat du tour de correction 2) : aucune
    // des clés du formulaire n'existe, seulement celles du worker.
    const configReelle = {
      keywords: ['commercial', 'sales'],
      location: 'Île-de-France, Lyon',
      exclude_keywords: ['stagiaire'],
      scoring_prompt: 'Instructions détaillées…',
      match_threshold: 60,
    };
    const f = configFormulaireDepuisStockee('france_travail', configReelle) as ConfigFranceTravail;
    expect(f.motsCles).toEqual(['commercial', 'sales']);
    expect(f.lieux).toEqual(['Île-de-France', 'Lyon']);
    expect(f.exclusions).toEqual(['stagiaire']);
    // Clés inconnues du formulaire : ignorées à la lecture, jamais recopiées
    // dans `ConfigFormulaire` (mais préservées à l'écriture par `modifierSource`).
    expect((f as Record<string, unknown>).scoring_prompt).toBeUndefined();
    expect((f as Record<string, unknown>).match_threshold).toBeUndefined();
  });

  it('sans aucune donnée, retourne des valeurs par défaut plutôt que de planter', () => {
    const f = configFormulaireDepuisStockee('adzuna', {}) as ConfigAdzuna;
    expect(f.motsCles).toEqual([]);
    expect(f.lieux).toEqual([]);
    expect(f.contrat).toBe('tous');
    expect(f.exclusions).toEqual([]);
  });
});

describe('creerSource', () => {
  const entreeAdzuna = {
    campagneId: CAMPAGNE_ID,
    providerId: 'adzuna' as const,
    nom: 'Adzuna · Test',
    config: { motsCles: ['directeur commercial'], lieux: ['Lyon'] },
  };

  it('refuse un rôle insuffisant', async () => {
    const { ctx } = faux({}, 'viewer');
    await expect(creerSource(ctx, entreeAdzuna)).rejects.toThrow(ForbiddenError);
  });

  it('lève ErreurIntrouvable quand la campagne n’existe pas', async () => {
    const { ctx } = faux({ 'jr:sources_campagne': [] });
    await expect(creerSource(ctx, entreeAdzuna)).rejects.toThrow(ErreurIntrouvable);
  });

  it('refuse csv/list/directory (pas de veille persistante pour ces types)', async () => {
    const { ctx, appels } = faux({ 'jr:sources_campagne': [{ id: 'camp-1' }] });
    await expect(creerSource(ctx, { ...entreeAdzuna, providerId: 'csv' })).rejects.toThrow(
      ErreurEntree,
    );
    expect(appels).toHaveLength(0);
  });

  it('rejette une config incomplète (motsCles manquants) avant toute écriture', async () => {
    const { ctx, appels } = faux({ 'jr:sources_campagne': [{ id: 'camp-1' }] });
    await expect(creerSource(ctx, { ...entreeAdzuna, config: {} })).rejects.toThrow(ErreurEntree);
    expect(appels.filter(([sql]) => /insert into sources/i.test(sql))).toHaveLength(0);
  });

  it('écrit `sources` puis `campaign_sources` puis `source_providers` (adzuna, provider_id réel sans underscore pour France Travail)', async () => {
    const { ctx, appels } = faux({
      'jr:sources_campagne': [{ id: 'camp-1' }],
      'jr:sources_creer': [{ id: 'src-1' }],
    });
    const { id } = await creerSource(ctx, {
      ...entreeAdzuna,
      providerId: 'france_travail',
      config: { motsCles: ['chef des ventes'] },
    });
    expect(id).toBe('src-1');

    const motifs = appels.map(([sql]) => sql);
    const iSources = motifs.findIndex((s) => /insert into sources/i.test(s));
    const iCampaignSources = motifs.findIndex((s) => /insert into campaign_sources/i.test(s));
    const iProviders = motifs.findIndex((s) => /insert into source_providers/i.test(s));
    expect(iSources).toBeGreaterThanOrEqual(0);
    expect(iCampaignSources).toBeGreaterThan(iSources);
    expect(iProviders).toBeGreaterThan(iCampaignSources);

    // Le `provider_id` réellement écrit est celui que le worker route
    // (`francetravail`, apps/worker/src/handlers/discover.ts), pas le type
    // d'affichage `france_travail`.
    const [, valeursProviders] = appels[iProviders]!;
    expect(valeursProviders).toContain('francetravail');
  });

  it('ne crée aucun `source_providers` pour un type linkedin_*, même quand sa collecte est disponible', async () => {
    const { ctx, appels } = faux({
      'jr:sources_campagne': [{ id: 'camp-1' }],
      'jr:sources_creer': [{ id: 'src-1' }],
    });
    await creerSource(ctx, {
      campagneId: CAMPAGNE_ID,
      providerId: 'linkedin_post_engagers',
      nom: 'LinkedIn · Engageurs',
      config: { urlPost: 'https://exemple.fr/post', garder: ['commente'] },
    });
    expect(appels.some(([sql]) => /insert into source_providers/i.test(sql))).toBe(false);
  });
});

describe('configLinkedInPost — la source d’engageurs ne garde que ce qui sert', () => {
  const base = { urlPost: 'https://www.linkedin.com/posts/x', garder: ['commente'] };

  it('le schema refuse compteId', () => {
    expect(() => configLinkedInPost.parse({ ...base, compteId: 'c1' })).toThrow();
  });
  it('le schema refuse profilsParJour', () => {
    expect(() => configLinkedInPost.parse({ ...base, profilsParJour: 40 })).toThrow();
  });
  it('le schema refuse exclurePremierDegre', () => {
    expect(() => configLinkedInPost.parse({ ...base, exclurePremierDegre: true })).toThrow();
  });
  it('le schema accepte urlPost et garder seuls', () => {
    expect(configLinkedInPost.parse(base)).toEqual(base);
  });
});

describe('creerSource — engageurs d’un post : persona et unicité du post', () => {
  const config = { urlPost: 'https://www.linkedin.com/posts/x', garder: ['commente'] };

  it('une campagne a plusieurs personas rend personaId obligatoire', async () => {
    const { ctx, appels } = faux({
      'jr:sources_campagne': [{ id: 'camp-1', entry_rules: { personas: ['p1', 'p2'] } }],
      'jr:sources_creer': [{ id: 'src-1' }],
    });
    const entree = { campagneId: CAMPAGNE_ID, providerId: 'linkedin_post_engagers', nom: 'Engageurs', config };
    await expect(creerSource(ctx, entree)).rejects.toThrow(ErreurEntree);
    expect(appels.some(([sql]) => /insert into sources/i.test(sql))).toBe(false);
    await expect(creerSource(ctx, { ...entree, config: { ...config, personaId: 'p2' } })).resolves.toEqual({ id: 'src-1' });
  });

  it('une campagne a un seul persona ne demande aucun personaId', async () => {
    const { ctx } = faux({
      'jr:sources_campagne': [{ id: 'camp-1', entry_rules: { personas: ['p1'] } }],
      'jr:sources_creer': [{ id: 'src-1' }],
    });
    await expect(
      creerSource(ctx, { campagneId: CAMPAGNE_ID, providerId: 'linkedin_post_engagers', nom: 'E', config }),
    ).resolves.toEqual({ id: 'src-1' });
  });

  it('refuse un personaId étranger même quand la campagne n’a qu’un persona', async () => {
    const { ctx } = faux({
      'jr:sources_campagne': [{ id: 'camp-1', entry_rules: { personas: ['p1'] } }],
      'jr:sources_creer': [{ id: 'src-1' }],
    });
    await expect(
      creerSource(ctx, { campagneId: CAMPAGNE_ID, providerId: 'linkedin_post_engagers', nom: 'E', config: { ...config, personaId: 'etranger' } }),
    ).rejects.toThrow(ErreurEntree);
  });

  it('refuse un second exemplaire du même post dans la MÊME campagne (règle alignée sur modifierSource)', async () => {
    const { ctx, appels } = faux({
      'jr:sources_campagne': [{ id: 'camp-1' }],
      'jr:post_deja_pris': [{ url: config.urlPost }],
    });
    await expect(
      creerSource(ctx, { campagneId: CAMPAGNE_ID, providerId: 'linkedin_post_engagers', nom: 'E', config }),
    ).rejects.toThrow(ErreurEntree);
    const requete = appels.find(([sql]) => /jr:post_deja_pris/.test(sql));
    expect(requete![0]).not.toMatch(/campaign_id <>/);
  });

  it('rattacher une source d\'engageurs a une seconde campagne est refuse cote serveur', async () => {
    const { ctx, appels } = faux({
      'jr:sources_campagne': [{ id: 'camp-1' }],
      'jr:post_deja_pris': [{ url: 'https://WWW.linkedin.com/posts/x/?utm_source=share' }],
      'jr:sources_creer': [{ id: 'src-1' }],
    });
    await expect(
      creerSource(ctx, { campagneId: CAMPAGNE_ID, providerId: 'linkedin_post_engagers', nom: 'E', config }),
    ).rejects.toThrow(ErreurEntree);
    expect(appels.some(([sql]) => /insert into (sources|campaign_sources)/i.test(sql))).toBe(false);
  });
});

describe('normaliserUrlPost — l’identité d’un post', () => {
  it('reconnait le même post sous ses deux formes et ses sous-domaines de pays', () => {
    const id = normaliserUrlPost('https://www.linkedin.com/posts/jean_cold-email-activity-7271234567890123456-abcd?utm_source=share');
    expect(normaliserUrlPost('https://fr.linkedin.com/feed/update/urn:li:activity:7271234567890123456')).toBe(id);
    expect(normaliserUrlPost('https://www.linkedin.com/feed/update/urn%3Ali%3Aactivity%3A7271234567890123456/')).toBe(id);
  });
  it('ne confond pas deux posts distincts, ni deux chemins sans identifiant', () => {
    expect(normaliserUrlPost('https://www.linkedin.com/posts/a-activity-7271')).not.toBe(
      normaliserUrlPost('https://www.linkedin.com/posts/a-activity-7272'),
    );
    expect(normaliserUrlPost('https://exemple.fr/Post/A')).not.toBe(normaliserUrlPost('https://exemple.fr/Post/a'));
    expect(normaliserUrlPost('https://www.exemple.fr/post/a/')).toBe(normaliserUrlPost('https://exemple.fr/post/a'));
  });
});

describe('modifierSource — engageurs d’un post : le persona se revérifie', () => {
  it('refuse un personaId étranger à la campagne même quand elle n’a qu’un persona', async () => {
    const stock = { sourceType: 'linkedin_post_engagers', urlPost: 'https://www.linkedin.com/posts/x', garder: ['reagi'] };
    const { ctx } = faux({
      'jr:sources_lire_pour_modifier': [{ name: 'E', config: stock }],
      'jr:sources_modifier': [{}],
      'jr:sources_personas_campagnes': [{ personas: ['p1'] }],
    });
    await expect(
      modifierSource(ctx, { sourceId: SOURCE_ID, nom: 'E', config: { urlPost: stock.urlPost, garder: ['reagi'], personaId: 'etranger' }, schedule: 'every 6h' }),
    ).rejects.toThrow(ErreurEntree);
  });

  it('retire le personaId stocké quand le formulaire ne l’envoie plus (pas de fusion avec l’ancien)', async () => {
    const stock = { sourceType: 'linkedin_post_engagers', urlPost: 'https://www.linkedin.com/posts/x', garder: ['reagi'], personaId: 'p-ancien' };
    const { ctx, appels } = faux({
      'jr:sources_lire_pour_modifier': [{ name: 'E', config: stock }],
      'jr:sources_modifier': [{ id: 'x' }],
      'jr:sources_personas_campagnes': [{ personas: ['p1'] }],
    });
    await modifierSource(ctx, { sourceId: SOURCE_ID, nom: 'E', config: { urlPost: stock.urlPost, garder: ['reagi'] }, schedule: 'every 6h' });
    const ecriture = appels.find(([sql]) => /jr:sources_modifier/.test(sql));
    expect(JSON.parse((ecriture![1] as unknown[])[2] as string)).not.toHaveProperty('personaId');
  });

  const stockee = { sourceType: 'linkedin_post_engagers', urlPost: 'https://www.linkedin.com/posts/x', garder: ['reagi'] };
  const campagnes = { 'jr:sources_personas_campagnes': [{ personas: ['p1', 'p2'] }] };

  it('refuse une modification sans personaId quand la campagne porte plusieurs personas', async () => {
    const { ctx, appels } = faux({
      'jr:sources_lire_pour_modifier': [{ name: 'E', config: stockee }],
      'jr:sources_modifier': [{}],
      ...campagnes,
    });
    await expect(
      modifierSource(ctx, { sourceId: SOURCE_ID, nom: 'E', config: { urlPost: stockee.urlPost, garder: ['reagi'] }, schedule: 'every 6h' }),
    ).rejects.toThrow(ErreurEntree);
    expect(appels.some(([sql]) => /update sources/i.test(sql))).toBe(false);
  });

  it('accepte la modification avec un personaId de la campagne', async () => {
    const { ctx } = faux({
      'jr:sources_lire_pour_modifier': [{ name: 'E', config: stockee }],
      'jr:sources_modifier': [{}],
      ...campagnes,
    });
    await expect(
      modifierSource(ctx, { sourceId: SOURCE_ID, nom: 'E', config: { urlPost: stockee.urlPost, garder: ['reagi'], personaId: 'p2' }, schedule: 'every 6h' }),
    ).resolves.toBeUndefined();
  });
});

describe('modifierSource', () => {
  it('refuse un rôle insuffisant', async () => {
    const { ctx } = faux({}, 'viewer');
    await expect(
      modifierSource(ctx, { sourceId: SOURCE_ID, nom: 'X', config: {}, schedule: 'every 6h' }),
    ).rejects.toThrow(ForbiddenError);
  });

  it('lève ErreurIntrouvable quand la source n’existe pas', async () => {
    const { ctx } = faux({ 'jr:sources_lire_pour_modifier': [] });
    await expect(
      modifierSource(ctx, { sourceId: SOURCE_ID, nom: 'X', config: {}, schedule: 'every 6h' }),
    ).rejects.toThrow(ErreurIntrouvable);
  });

  it('valide la config contre le schéma du type déjà stocké', async () => {
    const { ctx, appels } = faux({
      'jr:sources_lire_pour_modifier': [{ config: { sourceType: 'adzuna', motsCles: ['x'] } }],
      'jr:sources_modifier': [{}],
    });
    await modifierSource(ctx, {
      sourceId: SOURCE_ID,
      nom: 'Adzuna renommé',
      config: { motsCles: ['head of sales'], lieux: [] },
      schedule: 'every 12h',
    });
    expect(
      appels.some(([sql]) => /update sources/i.test(sql) && !/source_providers/i.test(sql)),
    ).toBe(true);
  });

  it('résout le type via source_providers pour une source héritée sans config.sourceType, et préserve ses clés inconnues (R30)', async () => {
    // Reproduit « France Travail » de la campagne « Directeur commercial »
    // sur la base OSS (vérifié le 15/09) : config sans `sourceType`,
    // `scoring_prompt`/`match_threshold` posés par un autre chantier.
    const { ctx, appels } = faux({
      'jr:sources_lire_pour_modifier': [
        {
          config: {
            keywords: ['commercial'],
            scoring_prompt: 'Instructions détaillées…',
            match_threshold: 60,
          },
        },
      ],
      'jr:sources_provider_pour_modifier': [{ provider_id: 'francetravail' }],
      'jr:sources_modifier': [{}],
    });
    await modifierSource(ctx, {
      sourceId: SOURCE_ID,
      nom: 'France Travail',
      config: { motsCles: ['commercial', 'sales'], lieux: [] },
      schedule: 'daily',
    });
    const appelUpdate = appels.find(
      ([sql]) => /update sources\b/i.test(sql) && !/source_providers/i.test(sql),
    );
    expect(appelUpdate).toBeDefined();
    const configEcrite = JSON.parse(appelUpdate![1]![2] as string) as Record<string, unknown>;
    // Champs gérés par ce formulaire : mis à jour.
    expect(configEcrite.keywords).toEqual(['commercial', 'sales']);
    // Champs hérités, hors du formulaire : jamais perdus.
    expect(configEcrite.scoring_prompt).toBe('Instructions détaillées…');
    expect(configEcrite.match_threshold).toBe(60);
  });
});

describe('activerSource', () => {
  it('lève ErreurIntrouvable quand la source n’existe pas, sans toucher source_providers', async () => {
    const { ctx, appels } = faux({});
    await expect(activerSource(ctx, { sourceId: SOURCE_ID, active: false })).rejects.toThrow(
      ErreurIntrouvable,
    );
    expect(appels.some(([sql]) => /update source_providers/i.test(sql))).toBe(false);
  });

  it('répercute is_active sur `sources` ET `source_providers`', async () => {
    const { ctx, appels } = faux({ 'jr:sources_activer': [{}] });
    await activerSource(ctx, { sourceId: SOURCE_ID, active: false });
    expect(appels.some(([sql]) => /update sources\b/i.test(sql) && /is_active/.test(sql))).toBe(
      true,
    );
    expect(appels.some(([sql]) => /update source_providers/i.test(sql))).toBe(true);
  });
});

describe('lancerPassage', () => {
  it('refuse une source inactive (ou hors organisation)', async () => {
    const { ctx } = faux({});
    await expect(lancerPassage(ctx, { sourceId: SOURCE_ID })).rejects.toThrow(ErreurIntrouvable);
  });

  it('pose run_requested_at sur une source active', async () => {
    const { ctx, appels } = faux({ 'jr:sources_lancer_passage': [{}] });
    await lancerPassage(ctx, { sourceId: SOURCE_ID });
    expect(appels.some(([sql]) => /run_requested_at\s*=\s*now\(\)/i.test(sql))).toBe(true);
  });
});

describe('importerCsv', () => {
  const base = {
    campagneId: CAMPAGNE_ID,
    nom: 'Import · Test',
    fileName: 'test.csv',
    mapping: { Prenom: 'first_name', Nom: 'last_name', Email: 'email' },
  };

  it('refuse un rôle insuffisant', async () => {
    const { ctx } = faux({}, 'viewer');
    await expect(importerCsv(ctx, { ...base, parsed: { headers: [], rows: [] } })).rejects.toThrow(
      ForbiddenError,
    );
  });

  it('lève ErreurIntrouvable quand la campagne n’existe pas', async () => {
    const { ctx } = faux({ 'jr:sources_campagne': [] });
    await expect(importerCsv(ctx, { ...base, parsed: { headers: [], rows: [] } })).rejects.toThrow(
      ErreurIntrouvable,
    );
  });

  it('compte les contacts nouveaux/déjà connus/sans email valide', async () => {
    const { ctx } = faux({
      'jr:sources_campagne': [{ id: 'camp-1' }],
      'jr:sources_csv_liste': [{ id: 'list-1' }],
      'jr:sources_csv_contact_email': [{ id: 'contact-1', inserted: true }],
      'jr:sources_csv_contact_sans_email': [{ id: 'contact-2' }],
    });
    const r = await importerCsv(ctx, {
      ...base,
      parsed: {
        headers: ['Prenom', 'Nom', 'Email'],
        rows: [
          { Prenom: 'Camille', Nom: 'Marchal', Email: 'camille@exemple.fr' },
          { Prenom: 'Theo', Nom: 'Lambert', Email: '' },
        ],
      },
    });
    expect(r).toEqual({ lignesLues: 2, contactsNouveaux: 2, dejaConnus: 0, sansEmailValide: 1, demandesEnAttente: 0 });
  });
});

describe('importerCsv : statut de l’adresse importée', () => {
  const entree = {
    campagneId: CAMPAGNE_ID,
    nom: 'Import · Test',
    fileName: 'test.csv',
    mapping: { Prenom: 'first_name', Email: 'email' },
    parsed: { headers: ['Prenom', 'Email'], rows: [{ Prenom: 'Camille', Email: 'camille@exemple.fr' }] },
  };
  async function sqlEnvoye(): Promise<string> {
    const { ctx, appels } = faux({
      'jr:sources_campagne': [{ id: 'camp-1' }],
      'jr:sources_csv_liste': [{ id: 'list-1' }],
      'jr:sources_csv_contact_email': [{ id: 'contact-1', inserted: true }],
    });
    await importerCsv(ctx, entree);
    return appels.find(([sql]) => sql.includes('jr:sources_csv_contact_email'))![0];
  }

  it('insère l’adresse en valid', async () => {
    const sql = await sqlEnvoye();
    expect(sql).toMatch(/\(organization_id,[^)]*source_list_id, email_status\)/);
    expect(sql).toMatch(/values \(\$1, \$2, \$3, \$4, \$5, \$6, \$7, \$8, 'valid'\)/);
  });

  // Le pool factice n'exécute pas le SQL : on lit le texte réellement envoyé. Le comportement par statut
  // existant est prouvé par un harnais pg-verify, pas ici.
  it.each(['valid', 'risky', 'invalid'])('contact existant en %s : seule la garde unknown écrit valid', async () => {
    const sql = await sqlEnvoye();
    expect(sql).toMatch(
      /email_status = case when contacts\.email_status = 'unknown' then 'valid'::email_status else contacts\.email_status end/,
    );
  });

  it('fiche déjà connue par son adresse LinkedIn : l’adresse du fichier la passe en valid si elle était unknown', async () => {
    const { ctx, appels } = faux({
      'jr:sources_campagne': [{ id: 'camp-1' }],
      'jr:sources_csv_liste': [{ id: 'list-1' }],
      'jr:sources_csv_contact_linkedin': [{ id: 'contact-1' }],
    });
    await importerCsv(ctx, {
      ...entree,
      mapping: { Prenom: 'first_name', Email: 'email', Profil: 'linkedin_url' },
      parsed: {
        headers: ['Prenom', 'Email', 'Profil'],
        rows: [{ Prenom: 'Camille', Email: 'camille@exemple.fr', Profil: 'https://www.linkedin.com/in/camille-test' }],
      },
    });
    const sql = appels.find(([s]) => s.includes('jr:sources_csv_contact_linkedin'))![0];
    expect(sql).toMatch(
      /email_status = case when email_status = 'unknown' and \(email is null or lower\(email\) = lower\(\$8\)\)\s+then 'valid'::email_status else email_status end/,
    );
  });
});

describe('ajouterDepuisAnnuaire', () => {
  const entree = {
    campagneId: CAMPAGNE_ID,
    entreprises: [
      { siren: '111111111', name: 'Nordwave', naf: '62.01Z', city: 'Lyon', postalCode: '69000' },
      {
        siren: '222222222',
        name: 'Kairn',
        naf: '62.01Z',
        city: 'Villeurbanne',
        postalCode: '69100',
      },
    ],
  };

  it('refuse un rôle insuffisant', async () => {
    const { ctx } = faux({}, 'viewer');
    await expect(ajouterDepuisAnnuaire(ctx, entree)).rejects.toThrow(ForbiddenError);
  });

  it('compte les entreprises retenues (nouvelles) sans jamais créer de contact', async () => {
    const { ctx, appels } = faux({
      'jr:sources_campagne': [{ id: 'camp-1' }],
      'jr:sources_annuaire_upsert': [{ inserted: true }],
    });
    const r = await ajouterDepuisAnnuaire(ctx, entree);
    expect(r).toEqual({ entreprisesRetenues: 2, dejaConnues: 0 });
    expect(appels.some(([sql]) => /insert into contacts/i.test(sql))).toBe(false);
  });

  it('compte les entreprises déjà connues quand l’upsert ne fait qu’une mise à jour', async () => {
    const { ctx } = faux({
      'jr:sources_campagne': [{ id: 'camp-1' }],
      'jr:sources_annuaire_upsert': [{ inserted: false }],
    });
    const r = await ajouterDepuisAnnuaire(ctx, entree);
    expect(r).toEqual({ entreprisesRetenues: 0, dejaConnues: 2 });
  });
});

describe('sirensConnus', () => {
  it('refuse un rôle insuffisant', async () => {
    const { ctx } = faux({}, null);
    await expect(sirensConnus(ctx, { sirens: ['111111111'] })).rejects.toThrow(ForbiddenError);
  });

  it('ne requête pas la base pour une liste vide', async () => {
    const { ctx, appels } = faux({}, 'viewer');
    const r = await sirensConnus(ctx, { sirens: [] });
    expect(r).toEqual([]);
    expect(appels).toHaveLength(0);
  });

  it('retourne les SIREN déjà présents dans accounts (R42, annotation avant ajout)', async () => {
    const { ctx } = faux(
      { 'jr:sources_annuaire_connus': [{ siren: '111111111' }] },
      'viewer',
    );
    const r = await sirensConnus(ctx, { sirens: ['111111111', '222222222'] });
    expect(r).toEqual(['111111111']);
  });
});

describe('ajouterDepuisListe', () => {
  const entree = { campagneId: CAMPAGNE_ID, listId: '22222222-2222-2222-2222-222222222222' };

  it('refuse un rôle insuffisant', async () => {
    const { ctx } = faux({}, 'viewer');
    await expect(ajouterDepuisListe(ctx, entree)).rejects.toThrow(ForbiddenError);
  });

  it('lève ErreurIntrouvable quand la liste n’existe pas', async () => {
    const { ctx } = faux({
      'jr:sources_campagne': [{ id: 'camp-1' }],
      'jr:sources_liste_verifier': [],
    });
    await expect(ajouterDepuisListe(ctx, entree)).rejects.toThrow(ErreurIntrouvable);
  });

  it('inscrit les contacts candidats de la liste dans la campagne', async () => {
    const { ctx } = faux({
      'jr:sources_campagne': [{ id: 'camp-1' }],
      'jr:sources_liste_verifier': [{ id: 'list-1' }],
      'jr:sources_liste_candidats': [{ id: 'contact-1' }],
      'jr:sources_liste_inscrire': [{}],
    });
    const r = await ajouterDepuisListe(ctx, entree);
    expect(r).toEqual({ ajoutes: 1 });
  });
});

// Une personne n'a qu'UNE inscription par campagne, quel qu'en soit le statut (tâche 8 du lot « prêt pour
// Alex »). L'index partiel et son `on conflict` ne voient que les inscriptions VIVANTES : réimporter un
// fichier ou réajouter une liste réinscrivait une personne dont la séquence était terminée.
describe('une inscription par campagne, quel qu’en soit le statut', () => {
  /** La garde `not exists (select 1 from enrollments ...)` d'une insertion, extraite pour être lue. */
  function gardeDInscription(sql: string): string {
    const garde = /not exists \(\s*select 1 from enrollments\b[^)]*\)/i.exec(sql);
    expect(garde, 'une garde `not exists (... from enrollments ...)` dans l’insertion').not.toBeNull();
    return garde![0];
  }

  it('importerCsv n’inscrit pas un contact qui a déjà une inscription à la campagne, sans filtre de statut', async () => {
    const { ctx, appels } = faux({
      'jr:sources_campagne': [{ id: 'camp-1' }],
      'jr:sources_csv_liste': [{ id: 'list-1' }],
      'jr:sources_csv_contact_email': [{ id: 'contact-1', inserted: false }],
    });
    await importerCsv(ctx, {
      campagneId: CAMPAGNE_ID,
      nom: 'Liste',
      fileName: 'a.csv',
      mapping: { Email: 'email' },
      parsed: { headers: ['Email'], rows: [{ Email: 'camille@exemple.fr' }] },
    });
    const insertion = appels.find(([sql]) => /jr:sources_csv_inscrire/.test(sql));
    expect(insertion).toBeDefined();
    const garde = gardeDInscription(insertion![0]);
    expect(garde).toMatch(/contact_id = \$3/);
    expect(garde).toMatch(/campaign_id = \$2/);
    expect(garde).not.toMatch(/status/i);
  });

  it('ajouterDepuisListe n’inscrit pas un contact qui a déjà une inscription à la campagne, sans filtre de statut', async () => {
    const { ctx, appels } = faux({
      'jr:sources_campagne': [{ id: 'camp-1' }],
      'jr:sources_liste_verifier': [{ id: 'list-1' }],
      'jr:sources_liste_candidats': [{ id: 'contact-1' }],
    });
    const r = await ajouterDepuisListe(ctx, {
      campagneId: CAMPAGNE_ID,
      listId: '22222222-2222-2222-2222-222222222222',
    });
    // Rien n'est inséré : la personne n'est pas comptée comme « ajoutée ».
    expect(r).toEqual({ ajoutes: 0 });
    const insertion = appels.find(([sql]) => /jr:sources_liste_inscrire/.test(sql));
    expect(insertion).toBeDefined();
    const garde = gardeDInscription(insertion![0]);
    expect(garde).toMatch(/contact_id = \$3/);
    expect(garde).toMatch(/campaign_id = \$2/);
    expect(garde).not.toMatch(/status/i);
  });
});

describe('listerListesOrganisation', () => {
  it('refuse un rôle insuffisant', async () => {
    const { ctx } = faux({}, null);
    await expect(listerListesOrganisation(ctx, {})).rejects.toThrow(ForbiddenError);
  });

  it('retourne les listes de l’organisation avec leur nombre de contacts', async () => {
    const { ctx } = faux(
      {
        'jr:sources_listes_organisation': [
          { id: 'list-1', name: 'Participants webinaire de juin', n: 62 },
        ],
      },
      'viewer',
    );
    const r = await listerListesOrganisation(ctx, {});
    expect(r).toEqual([
      { id: 'list-1', nom: 'Participants webinaire de juin', nombreContacts: 62 },
    ]);
  });
});


// `collecteDisponible` portait deux décisions sans rapport : écrire une ligne `source_providers`
// (jamais pour LinkedIn) et afficher l'interrupteur d'une carte. Les deux sont désormais séparées.
describe('collecteImplementee / providerIdReel — deux décisions, deux fonctions', () => {
  it('les cinq types LinkedIn sont collectés par le serveur', () => {
    expect(collecteImplementee('linkedin_post_engagers')).toBe(true);
    expect(collecteImplementee('linkedin_competitor_posts')).toBe(true);
    expect(collecteImplementee('linkedin_creator_posts')).toBe(true);
    expect(collecteImplementee('linkedin_keywords')).toBe(true);
    expect(collecteImplementee('linkedin_job_change')).toBe(true);
  });

  it('les offres restent collectées', () => {
    expect(collecteImplementee('adzuna')).toBe(true);
    expect(collecteImplementee('france_travail')).toBe(true);
  });

  it('un type LinkedIn n’a JAMAIS de provider_id réel, même quand sa collecte est disponible', () => {
    expect(providerIdReel('linkedin_post_engagers')).toBeNull();
    expect(providerIdReel('linkedin_keywords')).toBeNull();
  });

  it('les offres gardent le provider_id que le worker route', () => {
    expect(providerIdReel('adzuna')).toBe('adzuna');
    expect(providerIdReel('france_travail')).toBe('francetravail');
  });
});

describe('source « posts d’un créateur »', () => {
  const valide = { profilsCreateurs: ['https://www.linkedin.com/in/une-personne/'], garder: ['reagi'] as const };

  it('le schéma exige au moins un profil et au moins un type d’engagement', () => {
    expect(configLinkedInCreateur.safeParse(valide).success).toBe(true);
    expect(configLinkedInCreateur.safeParse({ ...valide, profilsCreateurs: [] }).success).toBe(false);
    expect(configLinkedInCreateur.safeParse({ ...valide, garder: [] }).success).toBe(false);
  });

  it('le schéma est strict : les pages concurrentes ne passent pas pour des profils', () => {
    expect(configLinkedInCreateur.safeParse({ ...valide, pagesConcurrentes: ['x'] }).success).toBe(false);
    expect(configLinkedInCreateur.safeParse({ pagesConcurrentes: ['x'], garder: ['reagi'] }).success).toBe(false);
  });

  it('relit les profils et le persona depuis la config stockée', () => {
    const f = configFormulaireDepuisStockee('linkedin_creator_posts', {
      sourceType: 'linkedin_creator_posts',
      ...valide,
      personaId: 'p1',
    });
    expect(f).toEqual({ ...valide, personaId: 'p1' });
  });

  it('est enregistrée comme type de veille et collectée par le serveur', () => {
    expect(TYPES_VEILLE).toContain('linkedin_creator_posts');
    expect(TYPES_LINKEDIN_COLLECTES).toContain('linkedin_creator_posts');
  });
});

describe('source « recherche par mot-clé »', () => {
  const valide = { sujets: ['crm commercial', 'pipe de vente'] };

  it('le schéma exige au moins un mot-clé non vide', () => {
    expect(configLinkedInMotsCles.safeParse(valide).success).toBe(true);
    expect(configLinkedInMotsCles.safeParse({ sujets: [] }).success).toBe(false);
    expect(configLinkedInMotsCles.safeParse({ sujets: [''] }).success).toBe(false);
  });

  it('le schéma est strict : les champs de l’extension navigateur ne passent plus', () => {
    expect(configLinkedInMotsCles.safeParse({ ...valide, compteId: 'c1' }).success).toBe(false);
    expect(configLinkedInMotsCles.safeParse({ ...valide, profilsParJour: 40 }).success).toBe(false);
  });

  it('accepte un persona, optionnel', () => {
    expect(configLinkedInMotsCles.safeParse({ ...valide, personaId: 'p1' }).success).toBe(true);
  });

  it('relit les mots-clés et le persona depuis la config stockée, sans les champs retirés', () => {
    const f = configFormulaireDepuisStockee('linkedin_keywords', {
      sourceType: 'linkedin_keywords',
      ...valide,
      personaId: 'p1',
      compteId: 'ancien',
      profilsParJour: 40,
    });
    expect(f).toEqual({ ...valide, personaId: 'p1' });
  });

  it('est enregistrée comme type de veille et collectée par le serveur', () => {
    expect(TYPES_VEILLE).toContain('linkedin_keywords');
    expect(TYPES_LINKEDIN_COLLECTES).toContain('linkedin_keywords');
  });
});

describe('source « changement de poste »', () => {
  it('le schéma n’a aucun réglage : un objet vide passe, le persona est optionnel', () => {
    expect(configLinkedInChangementPoste.safeParse({}).success).toBe(true);
    expect(configLinkedInChangementPoste.safeParse({ personaId: 'p1' }).success).toBe(true);
    expect(configLinkedInChangementPoste.safeParse({ personaId: '' }).success).toBe(false);
  });

  it('le schéma est strict : ni compte, ni cadence, ni ancienneté ne passent plus', () => {
    expect(configLinkedInChangementPoste.safeParse({ compteId: 'c1' }).success).toBe(false);
    expect(configLinkedInChangementPoste.safeParse({ profilsParJour: 40 }).success).toBe(false);
    expect(configLinkedInChangementPoste.safeParse({ depuisJours: 90 }).success).toBe(false);
  });

  it('relit le persona depuis la config stockée, sans les champs retirés', () => {
    const f = configFormulaireDepuisStockee('linkedin_job_change', {
      sourceType: 'linkedin_job_change',
      personaId: 'p1',
      compteId: 'ancien',
      profilsParJour: 40,
      depuisJours: 90,
    });
    expect(f).toEqual({ personaId: 'p1' });
  });

  it('est enregistrée comme type de veille et collectée par le serveur', () => {
    expect(TYPES_VEILLE).toContain('linkedin_job_change');
    expect(TYPES_LINKEDIN_COLLECTES).toContain('linkedin_job_change');
  });
});

describe('consigne de notation des offres', () => {
  const longue = 'X'.repeat(250);
  const base = { motsCles: ['VRP'], lieux: [], exclusions: [] };

  it('le seuil est de 200 caractères', () => {
    expect(LONGUEUR_MIN_CONSIGNE_NOTATION).toBe(200);
  });

  it('construireConfigStocke pose scoring_prompt trimée et retire consigneNotation', () => {
    const r = construireConfigStocke('france_travail', {
      ...base,
      typeContrat: 'tous',
      consigneNotation: `  ${longue}  `,
    });
    expect(r.scoring_prompt).toBe(longue);
    expect('consigneNotation' in r).toBe(false);
  });

  it('une consigne blanche efface scoring_prompt', () => {
    const r = construireConfigStocke('adzuna', { ...base, contrat: 'tous', consigneNotation: '   ' });
    expect(r.scoring_prompt).toBeNull();
    expect('consigneNotation' in r).toBe(false);
  });

  it('sans consigneNotation, aucune clé scoring_prompt', () => {
    const r = construireConfigStocke('adzuna', { ...base, contrat: 'tous' });
    expect('scoring_prompt' in r).toBe(false);
  });

  it('configFormulaireDepuisStockee relit scoring_prompt', () => {
    const avec = configFormulaireDepuisStockee('france_travail', { keywords: ['VRP'], scoring_prompt: 'P' });
    expect(avec).toMatchObject({ consigneNotation: 'P' });
    const sans = configFormulaireDepuisStockee('france_travail', { keywords: ['VRP'] });
    expect('consigneNotation' in sans ? sans.consigneNotation : 'absent').toBeUndefined();
    const adz = configFormulaireDepuisStockee('adzuna', { keywords: ['VRP'], scoring_prompt: 'Q' });
    expect(adz).toMatchObject({ consigneNotation: 'Q' });
  });

  it('modifierSource sans consigneNotation conserve scoring_prompt ; une consigne blanche l\'efface', async () => {
    const lignes = {
      'jr:sources_lire_pour_modifier': [{ config: { sourceType: 'adzuna', scoring_prompt: longue } }],
      'jr:sources_modifier': [{}],
    };
    const lire = (appels: Array<[string, unknown[] | undefined]>) => {
      const a = appels.find(([sql]) => /update sources\b/i.test(sql) && !/source_providers/i.test(sql));
      expect(a).toBeDefined();
      const brut: unknown = JSON.parse(String(a?.[1]?.[2]));
      return brut;
    };
    const un = faux(lignes);
    await modifierSource(un.ctx, { sourceId: SOURCE_ID, nom: 'A', config: { motsCles: ['x'] }, schedule: 'daily' });
    expect(lire(un.appels)).toMatchObject({ scoring_prompt: longue });
    const deux = faux(lignes);
    await modifierSource(deux.ctx, {
      sourceId: SOURCE_ID, nom: 'A', config: { motsCles: ['x'], consigneNotation: '  ' }, schedule: 'daily',
    });
    expect(lire(deux.appels)).toMatchObject({ scoring_prompt: null });
  });

  it('consigneParDefautOffres filtre sur l\'organisation, le type d\'offres et le seuil, et rend le nom', async () => {
    const { ctx, appels } = faux(
      { 'jr:sources_consigne_defaut': [{ consigne: longue, nom: 'France Travail' }] },
      'viewer',
    );
    expect(await consigneParDefautOffres(ctx, { providerId: 'france_travail' })).toEqual({
      consigne: longue,
      sourceNom: 'France Travail',
    });
    const [sql, valeurs] = appels[0]!;
    expect(valeurs).toEqual(['org-1', LONGUEUR_MIN_CONSIGNE_NOTATION, 'france_travail', 'francetravail']);
    expect(sql).toContain('so.organization_id = $1');
    expect(sql).toContain(sqlEstSourceOffres('so'));
    expect(sql).toMatch(/length\(trim\(so\.config->>'scoring_prompt'\)\) >= \$2/);
    expect(sql).not.toMatch(/linkedin/i);
  });

  it('même type d\'abord (sourceType OU source_providers réel, donc une source v1), puis la plus récente', async () => {
    const { ctx, appels } = faux({}, 'viewer');
    await consigneParDefautOffres(ctx, { providerId: 'france_travail' });
    const sql = appels[0]![0];
    const ordre = sql.slice(sql.indexOf('order by'));
    expect(ordre).toContain("so.config->>'sourceType' = $3");
    expect(ordre).toContain('spm.provider_id = $4');
    expect(ordre.indexOf('$3')).toBeLessThan(ordre.indexOf('so.created_at desc'));
  });

  it('le rang de type est null-safe (NULL trie en premier sous desc)', async () => {
    const { ctx, appels } = faux({}, 'viewer');
    await consigneParDefautOffres(ctx, { providerId: 'france_travail' });
    const sql = appels[0]![0];
    expect(sql).toContain("coalesce(so.config->>'sourceType' = $3, false)");
    expect(sql).toMatch(/order by coalesce\(/);
    expect(sql).toMatch(/false\) desc nulls last/);
  });

  it('sans providerId : paramètres nuls, la plus récente décide', async () => {
    const { ctx, appels } = faux({}, 'viewer');
    await consigneParDefautOffres(ctx, {});
    expect(appels[0]![1]).toEqual(['org-1', LONGUEUR_MIN_CONSIGNE_NOTATION, null, null]);
    expect(appels[0]![0]).toMatch(/\$3::text is not null/);
  });

  it('rejette un providerId inconnu', async () => {
    const { ctx } = faux({}, 'viewer');
    await expect(consigneParDefautOffres(ctx, { providerId: 'linkedin_keywords' })).rejects.toThrow(
      ErreurEntree,
    );
  });

  it('consigneParDefautOffres rend null quand aucune source n\'atteint le seuil', async () => {
    const { ctx } = faux({}, 'viewer');
    expect(await consigneParDefautOffres(ctx, {})).toBeNull();
  });

  it('refuse sans rôle', async () => {
    const { ctx } = faux({}, null);
    await expect(consigneParDefautOffres(ctx, {})).rejects.toThrow(ForbiddenError);
  });

  it('sqlEstSourceOffres couvre sourceType et source_providers', () => {
    const sql = sqlEstSourceOffres('so');
    expect(sql).toContain("so.config->>'sourceType'");
    expect(sql).toContain('adzuna,france_travail');
    expect(sql).toContain('source_providers');
    expect(sql).toContain('adzuna,francetravail');
    expect(sql).not.toMatch(/linkedin/i);
  });
});

describe('importerCsv : vérification des adresses importées', () => {
  const ligne = (n: number) => ({ Prenom: `P${n}`, Email: `p${n}@exemple.fr` });
  const entree = (rows = [ligne(1)], extra: Record<string, unknown> = {}) => ({
    campagneId: CAMPAGNE_ID,
    nom: 'Import · Test',
    fileName: 'test.csv',
    mapping: { Prenom: 'first_name', Email: 'email' },
    parsed: { headers: ['Prenom', 'Email'], rows },
    ...extra,
  });
  const REPONSES = {
    'jr:sources_campagne': [{ id: 'camp-1' }],
    'jr:sources_csv_liste': [{ id: 'list-1' }],
    'jr:sources_csv_contact_email': [{ id: 'contact-1', inserted: true }],
  };
  const CLE = { 'jr:verif_adresses_cle': [{ daily_cap: null }] };
  const insertion = (appels: Array<[string, unknown[] | undefined]>) =>
    appels.find(([sql]) => sql.includes('jr:sources_csv_contact_email'))![0];

  it('sans demande ni réglage : défaut de #228, rapport sans champ de vérification', async () => {
    const { ctx, appels } = faux(REPONSES);
    const r = await importerCsv(ctx, entree());
    expect(insertion(appels)).toContain(`$8, 'valid')`);
    expect(r).not.toHaveProperty('adressesEnVerification');
    expect(r).not.toHaveProperty('delaiVerificationJours');
  });

  it('verifierAdresses false avec réglage « true » : l’adresse entre en valid', async () => {
    const { ctx, appels } = faux({ ...REPONSES, 'jr:verif_adresses_reglage': [{ value: 'true' }] });
    await importerCsv(ctx, entree([ligne(1)], { verifierAdresses: false }));
    expect(insertion(appels)).toContain(`$8, 'valid')`);
  });

  it('réglage actif et clé Reoon : l’adresse entre en unknown et le rattrapage on conflict ne la relève pas', async () => {
    const { ctx, appels } = faux({
      ...REPONSES, ...CLE, 'jr:verif_adresses_reglage': [{ value: true }],
      'jr:sources_csv_statut_adresse': [{ email: 'p1@exemple.fr', email_status: 'unknown' }],
    });
    const r = await importerCsv(ctx, entree());
    const sql = insertion(appels);
    expect(sql).toContain(`$8, 'unknown')`);
    expect(sql).toContain('email_status = contacts.email_status,');
    expect(sql).not.toContain(`'valid'`);
    expect(r.adressesEnVerification).toBe(1);
    expect(r.delaiVerificationJours).toBeNull();
  });

  /** Exécuteur qui donne un identifiant par adresse et le statut posé en base ; le reste vient de `faux`. */
  function fauxStatuts(statuts: Record<string, string>, plafond = '2') {
    const { ctx, appels } = faux({ ...REPONSES, 'jr:verif_adresses_cle': [{ daily_cap: plafond }] });
    const base = ctx.ex.query;
    const query = (async (sql: string, values?: unknown[]) => {
      if (sql.includes('jr:sources_csv_contact_email')) {
        return { rows: [{ id: `c-${String(values![3])}`, inserted: true }], rowCount: 1 };
      }
      if (sql.includes('jr:sources_csv_statut_adresse')) {
        const email = String(values![0]).slice(2);
        return { rows: [{ email, email_status: statuts[email] ?? 'unknown' }], rowCount: 1 };
      }
      return base(sql, values);
    }) as unknown as typeof base;
    return { ctx: { ...ctx, ex: { query } }, appels };
  }

  it('verifierAdresses true : compte les contacts réellement unknown et rend le délai au plafond Reoon', async () => {
    const { ctx } = fauxStatuts({});
    const r = await importerCsv(ctx, entree([ligne(1), ligne(2), ligne(3), ligne(4), ligne(5)], { verifierAdresses: true }));
    expect(r.adressesEnVerification).toBe(5);
    expect(r.delaiVerificationJours).toBe(3);
  });

  it('un contact connu risky et un doublon du même fichier ne comptent pas', async () => {
    const { ctx } = fauxStatuts({ 'p2@exemple.fr': 'risky' });
    // La même adresse deux fois dans le fichier désigne le même contact : comptée une seule fois.
    const r = await importerCsv(ctx, entree([ligne(1), ligne(2), ligne(1), ligne(3)], { verifierAdresses: true }));
    expect(r.adressesEnVerification).toBe(2);
    expect(r.delaiVerificationJours).toBeNull();
  });

  it('fiche retrouvée par son profil LinkedIn : le rattachement ne touche pas email_status', async () => {
    const { ctx, appels } = faux({ ...REPONSES, ...CLE, 'jr:sources_csv_contact_linkedin': [{ id: 'contact-1' }] });
    await importerCsv(ctx, {
      ...entree(),
      verifierAdresses: true,
      mapping: { Prenom: 'first_name', Email: 'email', Profil: 'linkedin_url' },
      parsed: { headers: ['Prenom', 'Email', 'Profil'], rows: [{ ...ligne(1), Profil: 'https://www.linkedin.com/in/camille-test' }] },
    });
    const sql = appels.find(([s]) => s.includes('jr:sources_csv_contact_linkedin'))![0];
    expect(sql).toContain('email = coalesce(email, $8)');
    expect(sql).not.toContain('email_status');
  });

  it('verifierAdresses true sans clé Reoon : refus net avant toute écriture', async () => {
    const { ctx, appels } = faux(REPONSES);
    await expect(importerCsv(ctx, entree([ligne(1)], { verifierAdresses: true }))).rejects.toBeInstanceOf(ErreurEntree);
    expect(appels.some(([sql]) => /\binsert\b/i.test(sql))).toBe(false);
  });
});
