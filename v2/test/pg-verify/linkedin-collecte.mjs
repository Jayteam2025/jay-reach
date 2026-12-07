// Lot 4a, tâche 7 : exécution RÉELLE, sur Postgres, du collecteur d'engageurs.
// Aucune requête de production n'est recopiée ici : seules les fixtures sont en
// SQL, et chacune nomme le chemin de production qui produit le même état.
// Le seul élément simulé est le NAVIGATEUR : un pilote factice rend des réponses
// Voyager écrites ci-dessous. Tout ce qui touche la base est du code de production.
//
// Mutations qui font rougir (voir le rapport de la tâche 7) :
//   1. producer.ts : retirer `and coalesce(s.config->>'sourceType','') not like 'linkedin%'`
//      de enqueueDiscoverForActiveSources — le contrôle 30 rougit.
//   2. producer.ts : retirer la branche `type.startsWith('linkedin')` de
//      enqueueRequestedRuns — les contrôles 31 à 33 rougissent.
//   3. collecte-linkedin.ts : retirer `sourceRunId` de `contexteEngageur` —
//      le contrôle 6 rougit (TypeScript le refuse aussi : la propriété est requise).
//   4. engageurs.ts : ne plus poser `urlProfil` depuis `publicIdentifier` —
//      le contrôle 7 rougit (adresse déduite de l'URN au lieu du nom public).
//   5. collecte-linkedin.ts : remplacer `Date.now() - UNE_HEURE_MS` par le début
//      de l'heure en cours — le contrôle 15 rougit.
//   6. collecte-linkedin.ts : retirer le `+ 1` de `postsRestants` — le contrôle 17 rougit.
//   7. collecte-linkedin.ts : appeler `enregistrerEngageur` sans `safeParse` —
//      le contrôle 9 rougit (le passage entier tombe sur un profil sans nom).
//   8. collecte-linkedin.ts : supprimer l'appel à `verifierDisjoncteur` — 26 rougit.
//   9. collecte-linkedin.ts : relire la session APRÈS avoir ouvert le navigateur —
//      le contrôle 21 rougit.
//  10. collecte-linkedin.ts, `lireContactsARelire` : retirer `sqlAdresseResolvable` — le
//      contrôle 95 rougit (l'adresse déduite, en tête de rotation, est relue).
//  11. collecte-linkedin.ts, `lireContactsARelire` : ordonner par `c.id` seul — 94b rougit.
//  12. collecte-linkedin.ts : ne plus appeler `marquerContactVerifie` pour un profil illisible —
//      94b ou 96 rougit (la rotation reste collée sur le profil fermé).
//  13. recherche.ts, `ouSansReponse` : ne plus convertir ProtocolError/TimeoutError (rendre l'erreur
//      brute) — les contrôles 120 à 123 rougissent (verdict vrai, message « Collecte interrompue »,
//      et trois passages d'affilée bloquent la session).
//  14. collecte-linkedin.ts : retirer l'appel à `mettreLaSourceEnPause` — le contrôle 120 rougit
//      (la source reste active).
//  15. collecte-linkedin.ts : poser `engageLeCompte` à vrai dans `ouSansReponse` — 122 et 123 rougissent.
import pg from 'pg';
import {
  DUREE_VERROU_COLLECTE_MS,
  SOURCE_RUN_TIMEOUT_MIN,
  activerSessionLinkedIn,
  closeStaleSourceRuns,
  compterRequetesLinkedIn, compterPostsLinkedInDuJour,
  confirmerIpAttendue,
  creerSource,
  enqueueDiscoverForActiveSources,
  enqueueRequestedRuns,
  extraireEngageurs,
  fusionner,
  MSG,
  lireSessionLinkedIn,
  listerSourcesCampagne,
  nePlusContacter,
  prendreVerrouLinkedIn,
  QUEUES,
  startSourceRun,
  traiterCollecteLinkedIn,
  trouverPostsDePage,
  lirePostsTraites,
  marquerPostTraite,
  manquesPourLancer,
  enqueueLinkedInTours,
  ecrireCollecteAutoLinkedIn,
  lireCollecteAutoLinkedIn,
} from './_linkedin-collecte-bundle.mjs';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pool.query(sql, params);

let failures = 0;
function check(label, cond, extra = '') {
  console.log(`  ${cond ? 'OK  ' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
}

// Chaque section tourne dans son propre `try` : une exception dans l'une ne doit
// pas emporter les suivantes. Un harnais qui saute une preuve en silence est
// pire qu'un harnais rouge.
async function jouer(...sections) {
  for (const section of sections) {
    try {
      await section();
    } catch (e) {
      check(`section ${section.name} : exception, ses contrôles n'ont PAS été joués`, false, String(e?.message ?? e));
    }
  }
}

// --------------------------------------------------------------------- fixtures

let seq = 0;
const POST = 'https://www.linkedin.com/feed/update/urn:li:activity:7271000000000000001/';
const IP = '203.0.113.7';

async function userNeuf() {
  return (
    await q(`insert into auth.users (id, email) values (gen_random_uuid(), $1) returning id`, [
      `u${Date.now()}${(seq += 1)}@test.local`,
    ])
  ).rows[0].id;
}

/**
 * Une organisation prête à collecter. La SOURCE passe par `creerSource`, la
 * fonction de production que l'écran Sources appelle : c'est elle qui écrit le
 * marqueur `config.sourceType` et la ligne `campaign_sources` que le collecteur
 * relit. L'organisation, le persona et la campagne sont posés en SQL direct —
 * `creerCampagne` et l'inscription d'un membre sont les chemins de production
 * équivalents, ils n'apportent rien à ce qui est prouvé ici.
 */
async function monde({ personaDansSource = true, campagneActive = true, session = 'active', garder = ['reagi'] } = {}) {
  seq += 1;
  const n = `${Date.now().toString(36)}${seq}`;
  const org = (await q(`insert into organizations (name, slug) values ($1, $2) returning id`, [`Org ${n}`, `org-${n}`])).rows[0].id;
  const admin = await userNeuf();
  await q(`insert into memberships (organization_id, user_id, role) values ($1, $2, 'admin')`, [org, admin]);
  const persona = (
    await q(`insert into personas (organization_id, name, scoring_prompt) values ($1, 'Directeur commercial', 'x') returning id`, [org])
  ).rows[0].id;
  const campagne = (
    await q(`insert into campaigns (organization_id, name, status, entry_rules) values ($1, 'C', $3, $2::jsonb) returning id`, [
      org,
      JSON.stringify({ personas: [persona] }),
      campagneActive ? 'active' : 'draft',
    ])
  ).rows[0].id;

  const ctx = { ex: pool, organisationId: org, utilisateurId: admin, role: 'admin' };
  const { id: source } = await creerSource(ctx, {
    campagneId: campagne,
    providerId: 'linkedin_post_engagers',
    nom: 'Engageurs du post',
    config: { urlPost: POST, garder, ...(personaDansSource ? { personaId: persona } : {}) },
  });

  if (session !== 'absente') {
    // Chemin de production : `jay-reach linkedin connecter`.
    await activerSessionLinkedIn(ctx, IP);
    if (session !== 'active') {
      await q(`update linkedin_server_sessions set status = 'bloquee', blocked_reason = 'defi', blocked_at = now() where organization_id = $1`, [org]);
    }
  }
  return { org, admin, persona, campagne, source, ctx };
}

/** Une source de post de plus sur la même campagne, par la fonction de production. */
async function sourceDePost(m, urlPost) {
  const { id } = await creerSource(m.ctx, {
    campagneId: m.campagne,
    providerId: 'linkedin_post_engagers',
    nom: `Engageurs ${urlPost.slice(-3)}`,
    config: { urlPost, garder: ['reagi'], personaId: m.persona },
  });
  return id;
}

const run = async (m) => startSourceRun(pool, m.source);
const job = (m, runId) => ({ organizationId: m.org, sourceId: m.source, sourceRunId: runId });

// ------------------------------------------------------------- pilote factice

/** Réponse Voyager normalisée : profils dans `included`, total dans `data.paging`. */
function voyager(profils, total = profils.length) {
  return JSON.stringify({
    data: {
      paging: { start: 0, count: 50, total },
      elements: profils.map((p) => ({ reactionType: 'LIKE', actorUrn: `urn:li:fsd_profile:${p.id}` })),
    },
    included: profils.map((p) => ({
      $type: 'com.linkedin.voyager.dash.identity.profile.Profile',
      entityUrn: `urn:li:fsd_profile:${p.id}`,
      ...(p.prenom === undefined ? {} : { firstName: p.prenom }),
      ...(p.nom === undefined ? {} : { lastName: p.nom }),
      headline: p.titre ?? '',
      ...(p.public ? { publicIdentifier: p.public } : {}),
    })),
  });
}

function pilote({ url = POST, reponse } = {}) {
  const requetes = [];
  const p = {
    aller: async () => undefined,
    url: async () => url,
    saisir: async () => undefined,
    cliquer: async () => undefined,
    attendre: async () => false,
    requete: async (u) => {
      requetes.push(u);
      return reponse(u, requetes.length);
    },
    fermer: async () => undefined,
  };
  return { p, requetes };
}

/**
 * Le vrai pool, qui lève sur UNE requête reconnue à son marqueur. Tout le reste du
 * SQL est réellement exécuté : c'est l'inverse d'un pool factice, qui ne prouverait
 * que la forme des requêtes.
 */
function poolQuiLache(marqueur, fabriquer = () => new Error('panne de base')) {
  return {
    query: async (sql, params) => {
      if (String(sql).includes(marqueur)) throw fabriquer();
      return pool.query(sql, params);
    },
    connect: () => pool.connect(),
  };
}

function deps(p, extra = {}) {
  return {
    pool,
    env: { JAY_REACH_LINKEDIN: '1' },
    ouvrirNavigateur: async () => p.p,
    releverSortie: async () => ({ ip: IP, operateur: 'AS64496 Exemple Telecom', pays: 'FR' }),
    pause: async () => undefined,
    ...extra,
  };
}

const ADA = { id: 'ACoAAada', prenom: 'Ada', nom: 'Lovelace', titre: 'Directrice commerciale chez Acme', public: 'ada-lovelace' };
const BOB = { id: 'ACoAAbob', prenom: 'Bob', nom: 'Durand', titre: 'Directeur commercial' };
const SANS_NOM = { id: 'ACoAAnul', titre: 'LinkedIn Member' };

/**
 * Le cas du second lot : l'élément de liste porte `objectUrn` et une décoration
 * d'affichage, SANS `publicIdentifier`, et il est rencontré AVANT le vrai profil de
 * `included` (la descente visite `data` en premier). Si le premier vu rafle l'URN,
 * `urlProfil` est perdue et l'adresse retombe sur la déduction par l'URN.
 */
function voyagerDecoreAvantComplet(p) {
  return JSON.stringify({
    data: {
      paging: { start: 0, count: 50, total: 1 },
      // La vignette porte ce que LinkedIn affiche d'un HORS-RÉSEAU : nom abrégé et
      // intitulé court. Lui donner le nom complet poserait comme acquis ce que le
      // contrôle doit vérifier.
      elements: [
        { objectUrn: `urn:li:fsd_profile:${p.id}`, headline: 'Directrice commerciale', name: `${p.prenom} ${p.nom[0]}.` },
      ],
    },
    included: [
      {
        $type: 'com.linkedin.voyager.dash.identity.profile.Profile',
        entityUrn: `urn:li:fsd_profile:${p.id}`,
        firstName: p.prenom,
        lastName: p.nom,
        headline: p.titre,
        publicIdentifier: p.public,
      },
    ],
  });
}

/** Un profil enfoui sous `n` niveaux de décoration, comme la forme commentaires sait en empiler. */
function voyagerProfond(p, n) {
  let noeud = {
    $type: 'com.linkedin.voyager.identity.shared.MiniProfile',
    entityUrn: `urn:li:fsd_profile:${p.id}`,
    firstName: p.prenom,
    lastName: p.nom,
    occupation: p.titre,
    publicIdentifier: p.public,
  };
  for (let i = 0; i < n; i += 1) noeud = { [`niveau${i}`]: noeud };
  return JSON.stringify({ data: { paging: { start: 0, count: 50, total: 1 }, commentaires: noeud } });
}

const lirePassage = async (runId) =>
  (
    await q(
      `select status, error, items_found, items_new, requetes, vus, nouveaux, doublons, deja_en_campagne,
              ip_sortie, operateur_sortie, verdict_linkedin, finished_at
         from source_runs where id = $1`,
      [runId],
    )
  ).rows[0];

// ----------------------------------------------------------------- 1. nominal

async function nominal() {
  console.log('\n1. un passage nominal : signaux, contacts, compteurs, trace par requête');
  const m = await monde();
  const r = await run(m);
  const pil = pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA, BOB]) }) });
  await traiterCollecteLinkedIn(deps(pil), job(m, r));

  const passage = await lirePassage(r);
  check('1. le passage est un succès', passage.status === 'success', `${passage.status} / ${passage.error}`);
  // Deux requêtes : le CHARGEMENT DE LA PAGE du post, puis l'appel Voyager. Le
  // chargement est du trafic LinkedIn comme le reste, et il se paie.
  check('2. les compteurs du passage disent ce qui s’est produit', passage.vus === 2 && passage.nouveaux === 2 && passage.requetes === 2, JSON.stringify(passage));
  check('3. items_found/items_new restent alimentés pour la carte « dernier passage »', passage.items_found === 2 && passage.items_new === 2);
  check('4. la sortie observée est consignée sur le passage', passage.ip_sortie === IP && passage.operateur_sortie?.includes('Exemple') === true, `${passage.ip_sortie}`);

  const sig = (await q(`select external_id, source_run_id, kind, url from signals where organization_id = $1 order by external_id`, [m.org])).rows;
  check('5. un signal post_engagement par personne', sig.length === 2 && sig.every((s) => s.kind === 'post_engagement'), String(sig.length));
  check('6. chaque signal porte le passage qui l’a collecté', sig.every((s) => s.source_run_id === r));

  const ct = (await q(`select first_name, linkedin_url, linkedin_provider_id, persona_id, enrichment from contacts where organization_id = $1 order by first_name`, [m.org])).rows;
  check('7. l’adresse de profil vient du publicIdentifier, pas de l’URN', ct[0]?.linkedin_url === 'https://www.linkedin.com/in/ada-lovelace', ct[0]?.linkedin_url);
  check('7b. sans publicIdentifier, l’adresse est déduite de l’URN', ct[1]?.linkedin_url === 'https://www.linkedin.com/in/ACoAAbob', ct[1]?.linkedin_url);
  check('8. l’entreprise lue dans l’intitulé est conservée en texte libre', ct[0]?.enrichment?.entreprise === 'Acme', JSON.stringify(ct[0]?.enrichment));
  check('8b. le contact porte le persona de la source', ct.every((c) => c.persona_id === m.persona));

  const traces = (await q(`select count(*)::int n from linkedin_requetes where organization_id = $1 and source_run_id = $2`, [m.org, r])).rows[0].n;
  check('10. une trace par requête émise, chargement de la page du post COMPRIS', traces === 2 && pil.requetes.length === 1,
    `${traces} tracées / ${pil.requetes.length} appel(s) Voyager`);
  check('10b. ce passage porte un verdict : il remet le disjoncteur à zéro', passage.verdict_linkedin === true);

  const s = await lireSessionLinkedIn(m.ctx);
  check('11. la dernière collecte est horodatée sur la session', s.derniereCollecte !== null);
  check('11b. la session reste active', s.etat === 'active', s.etat);
  const verrou = (await q(`select lock_until < now() as libre, lock_owner from linkedin_server_sessions where organization_id = $1`, [m.org])).rows[0];
  check('12. le verrou est rendu en fin de passage', verrou.libre === true, JSON.stringify(verrou));
  check('13. la durée du verrou reste sous le délai de péremption d’un passage', DUREE_VERROU_COLLECTE_MS < SOURCE_RUN_TIMEOUT_MIN * 60_000, `${DUREE_VERROU_COLLECTE_MS} vs ${SOURCE_RUN_TIMEOUT_MIN * 60_000}`);
  check('14. la file de collecte ne rejoue jamais', QUEUES.find((x) => x.name === 'linkedin.collecte')?.retry.retryLimit === 0);
}

async function profilIncomplet() {
  console.log('\n2. un profil que LinkedIn n’a pas nommé');
  const m = await monde();
  const r = await run(m);
  const pil = pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA, SANS_NOM]) }) });
  await traiterCollecteLinkedIn(deps(pil), job(m, r));
  const passage = await lirePassage(r);
  const n = (await q(`select count(*)::int n from contacts where organization_id = $1`, [m.org])).rows[0].n;
  check('9. le profil sans nom n’emporte pas le passage, les autres sont enregistrés', passage.status === 'success' && n === 1, `${passage.status} / ${passage.error} / ${n}`);
  check('9b. il est compté dans les personnes vues, pas dans les nouvelles', passage.vus === 2 && passage.nouveaux === 1, JSON.stringify(passage));
  check('9c. l’extraction le rend bien (sinon le garde-fou ne serait jamais exercé)', extraireEngageurs(JSON.parse(voyager([SANS_NOM]))).personnes.length === 1);
}

// ------------------------------------------------------------- 3. les plafonds

async function plafondHoraire() {
  console.log('\n3. le plafond horaire, en fenêtre glissante');
  const m = await monde();
  // Chemin de production : écran Réglages > Plafonds (`ecrireReglage`), qui écrit
  // la même ligne. Le collecteur la relit par `lirePlafondLinkedIn`.
  // Trois : le chargement de la page en consomme une, il reste deux appels Voyager.
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'linkedin_requetes_par_heure', '3')`, [m.org]);

  // Une requête d'il y a deux heures : hors fenêtre, elle ne doit rien consommer.
  const vieuxRun = await run(m);
  await q(`insert into linkedin_requetes (organization_id, source_run_id, requested_at) values ($1, $2, now() - interval '2 hours')`, [m.org, vieuxRun]);

  const r = await run(m);
  const pil = pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA], 500) }) });
  await traiterCollecteLinkedIn(deps(pil), job(m, r));
  const passage = await lirePassage(r);
  check('15. une requête vieille de deux heures ne consomme pas le plafond de l’heure', pil.requetes.length === 2, `${pil.requetes.length} appel(s) Voyager`);
  check('16. le plafond atteint en cours de pagination termine le passage proprement', passage.status === 'success' && passage.requetes === 3, `${passage.status} / ${passage.requetes}`);
  check('16b. ce qui a été vu avant le plafond est enregistré', passage.nouveaux === 1, JSON.stringify(passage));
  const compte = await compterRequetesLinkedIn(m.ctx, new Date(Date.now() - 3_600_000));
  check('16c. la trace de l’heure compte exactement les requêtes émises', compte === 3, String(compte));
}

async function plafondPosts() {
  console.log('\n4. le plafond de posts du jour');
  const m = await monde();
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'linkedin_posts_par_jour', '1')`, [m.org]);

  const r1 = await run(m);
  const p1 = pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) });
  await traiterCollecteLinkedIn(deps(p1), job(m, r1));
  check('17. le premier passage du jour n’est pas compté contre lui-même', (await lirePassage(r1)).requetes === 2, JSON.stringify(await lirePassage(r1)));

  const r2 = await run(m);
  const p2 = pilote({ reponse: () => ({ statut: 200, corps: voyager([BOB]) }) });
  await traiterCollecteLinkedIn(deps(p2), job(m, r2));
  const passage = await lirePassage(r2);
  check('18. le second passage du même jour est refusé avant toute requête', p2.requetes.length === 0, `${p2.requetes.length}`);
  check('18b. il se termine en succès (le rejouer redépasserait le même plafond)', passage.status === 'success', `${passage.status} / ${passage.error}`);

  // Ce plafond protège le COMPTE LinkedIn, pas un type de source. Tant qu'il ne comptait que
  // `linkedin_post_engagers`, brancher un second type l'aurait fait échapper au plafond —
  // c'est-à-dire sur la source la plus volumineuse.
  const m2 = await monde();
  const { id: srcConcurrent } = await creerSource(m2.ctx, {
    campagneId: m2.campagne,
    providerId: 'linkedin_competitor_posts',
    nom: 'Posts d un concurrent',
    config: { pagesConcurrentes: ['https://www.linkedin.com/company/acme/'], garder: ['reagi'], personaId: m2.persona },
  });
  const runConcurrent = await startSourceRun(pool, srcConcurrent);
  await q(`insert into linkedin_requetes (organization_id, source_run_id) values ($1, $2)`, [m2.org, runConcurrent]);
  const jour = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Paris' });
  const comptes = await compterPostsLinkedInDuJour(m2.ctx, jour, 'Europe/Paris');
  check('18c. un passage d un AUTRE type de source LinkedIn compte dans le même plafond', comptes === 1, String(comptes));
  const srcCreateur = await sourceCreateur(m2, ['https://www.linkedin.com/in/une-personne/']);
  const runCreateur = await startSourceRun(pool, srcCreateur);
  await q(`insert into linkedin_requetes (organization_id, source_run_id) values ($1, $2)`, [m2.org, runCreateur]);
  const comptesAvecCreateur = await compterPostsLinkedInDuJour(m2.ctx, jour, 'Europe/Paris');
  check('18d. un passage de source « posts d un créateur » compte aussi dans le même plafond', comptesAvecCreateur === 2, String(comptesAvecCreateur));

  // Et une source qui n'est pas LinkedIn n'a rien à y faire : son passage ne doit rien consommer.
  // Elle vit sur une campagne BROUILLON : posée sur la campagne active, le tour périodique
  // l'enfilerait et polluerait la liste de jobs que lisent les contrôles 32 à 35.
  const campagneBrouillon = (
    await q(`insert into campaigns (organization_id, name, status) values ($1, 'Brouillon', 'draft') returning id`, [m2.org])
  ).rows[0].id;
  const { id: srcAdzuna } = await creerSource(m2.ctx, {
    campagneId: campagneBrouillon,
    providerId: 'adzuna',
    nom: 'Offres',
    config: { motsCles: ['commercial'], lieux: ['Paris'] },
  });
  const runAdzuna = await startSourceRun(pool, srcAdzuna);
  await q(`insert into linkedin_requetes (organization_id, source_run_id) values ($1, $2)`, [m2.org, runAdzuna]);
  const apres = await compterPostsLinkedInDuJour(m2.ctx, jour, 'Europe/Paris');
  // Invariant, pas une valeur absolue : le compte ne doit pas BOUGER. Écrit `=== 1`, ce
  // contrôle rougissait pour la mauvaise raison quand le filtre était trop étroit.
  // Reference = la mesure qui PRECEDE immediatement, pas celle d'avant le controle 18d : un
  // controle insere entre la mesure et sa comparaison rendrait ce controle rouge sans qu'aucun
  // code de production ait change (arrive le 09/10, a l'ajout de la source createur).
  check('18e. un passage d une source NON LinkedIn ne change pas le compte', apres === comptesAvecCreateur, `${comptesAvecCreateur} -> ${apres}`);
}

// ---------------------------------------------------------------- 5. frictions

async function frictions() {
  console.log('\n5. les frictions');

  const m999 = await monde();
  const r999 = await run(m999);
  const p999 = pilote({ reponse: () => ({ statut: 999, corps: '' }) });
  await traiterCollecteLinkedIn(deps(p999), job(m999, r999));
  const s999 = await lireSessionLinkedIn(m999.ctx);
  check('19. un statut 999 bloque la session sur un défi', s999.etat === 'bloquee' && s999.motif === 'defi', `${s999.etat}/${s999.motif}`);
  check('19b. le passage est en erreur', (await lirePassage(r999)).status === 'error');
  const notif999 = (await q(`select count(*)::int n from notifications where organization_id = $1 and event = 'linkedin.session_blocked'`, [m999.org])).rows[0].n;
  check('19c. les membres sont prévenus du blocage', notif999 === 1, String(notif999));

  const m404 = await monde();
  const r404 = await run(m404);
  const p404 = pilote({ reponse: () => ({ statut: 404, corps: '' }) });
  await traiterCollecteLinkedIn(deps(p404), job(m404, r404));
  const s404 = await lireSessionLinkedIn(m404.ctx);
  check('20. un post introuvable arrête le passage SANS bloquer la session', s404.etat === 'active' && (await lirePassage(r404)).status === 'error', `${s404.etat}`);
  const notif404 = (await q(`select count(*)::int n from notifications where organization_id = $1 and event = 'linkedin.collecte_arretee'`, [m404.org])).rows[0].n;
  check('20b. l’opérateur est prévenu que sa collecte s’est arrêtée', notif404 === 1, String(notif404));

  const mVide = await monde();
  const rVide = await run(mVide);
  const pVide = pilote({ reponse: () => ({ statut: 200, corps: voyager([], 42) }) });
  await traiterCollecteLinkedIn(deps(pVide), job(mVide, rVide));
  const sVide = await lireSessionLinkedIn(mVide.ctx);
  check('21. une liste vide sur un post qui annonce 42 réactions arrête le passage sans bloquer la session', sVide.etat === 'active' && (await lirePassage(rVide)).status === 'error', `${sVide.etat}`);

  const mDefi = await monde();
  const rDefi = await run(mDefi);
  const pDefi = pilote({ url: 'https://www.linkedin.com/checkpoint/challenge/', reponse: () => ({ statut: 200, corps: voyager([ADA]) }) });
  await traiterCollecteLinkedIn(deps(pDefi), job(mDefi, rDefi));
  const sDefi = await lireSessionLinkedIn(mDefi.ctx);
  check('22. une arrivée sur un checkpoint bloque la session, et aucune requête ne part', pDefi.requetes.length === 0 && sDefi.motif === 'defi', `${pDefi.requetes.length}/${sDefi.motif}`);
}

// ------------------------------------------------------- 6. gardes préalables

async function gardes() {
  console.log('\n6. ce que le handler refuse de faire');

  const mBloquee = await monde({ session: 'bloquee' });
  const rBloquee = await run(mBloquee);
  let ouvert = 0;
  const pB = pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) });
  await traiterCollecteLinkedIn(
    deps(pB, {
      ouvrirNavigateur: async () => {
        ouvert += 1;
        return pB.p;
      },
    }),
    job(mBloquee, rBloquee),
  );
  check('23. session bloquée : le navigateur n’est même pas ouvert', ouvert === 0 && pB.requetes.length === 0);
  check('23b. le passage est refermé en erreur, pas laissé ouvert', (await lirePassage(rBloquee)).status === 'error');

  const mFlag = await monde();
  const rFlag = await run(mFlag);
  const pF = pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) });
  await traiterCollecteLinkedIn(deps(pF, { env: {} }), job(mFlag, rFlag));
  check('24. sans JAY_REACH_LINKEDIN, rien ne part', pF.requetes.length === 0 && (await lirePassage(rFlag)).status === 'error');

  const mDraft = await monde({ campagneActive: false });
  const rDraft = await run(mDraft);
  const pD = pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) });
  await traiterCollecteLinkedIn(deps(pD), job(mDraft, rDraft));
  check('25. une campagne en brouillon ne collecte pas', pD.requetes.length === 0 && (await lirePassage(rDraft)).status === 'error');

  const mSortie = await monde();
  const rSortie = await run(mSortie);
  const pS = pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) });
  await traiterCollecteLinkedIn(deps(pS, { releverSortie: async () => ({ ip: '198.51.100.9' }) }), job(mSortie, rSortie));
  const sSortie = await lireSessionLinkedIn(mSortie.ctx);
  check('26. une sortie inattendue bloque la session avant toute requête', pS.requetes.length === 0 && sSortie.motif === 'sortie_inattendue', `${pS.requetes.length}/${sSortie.motif}`);
  check('26b. l’IP vue est consignée pour que l’écran la montre', sSortie.ipVue === '198.51.100.9', sSortie.ipVue);

  const mVerrou = await monde();
  const rVerrou = await run(mVerrou);
  await prendreVerrouLinkedIn(mVerrou.ctx, 'cli-1234', 60_000);
  const pV = pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) });
  await traiterCollecteLinkedIn(deps(pV), job(mVerrou, rVerrou));
  check('27. un verrou tenu par un autre processus arrête le passage', pV.requetes.length === 0 && (await lirePassage(rVerrou)).status === 'error');

  // Reprise après redémarrage : le verrou porte déjà le nom de CE passage.
  const mReprise = await monde();
  const rReprise = await run(mReprise);
  await prendreVerrouLinkedIn(mReprise.ctx, `collecte-${rReprise}`, 600_000);
  const pR = pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) });
  await traiterCollecteLinkedIn(deps(pR), job(mReprise, rReprise));
  check('28. le même passage reprend son propre verrou après un redémarrage', (await lirePassage(rReprise)).status === 'success', (await lirePassage(rReprise)).error);
}

// ------------------------------------------------------------ 7. disjoncteur

async function disjoncteur() {
  console.log('\n7. le disjoncteur');
  const m = await monde();
  const panne = pilote({
    reponse: () => {
      throw new Error('réseau');
    },
  });
  for (let i = 0; i < 2; i += 1) {
    const r = await run(m);
    await traiterCollecteLinkedIn(deps(panne), job(m, r)).catch(() => undefined);
    const s = await lireSessionLinkedIn(m.ctx);
    check(`29.${i + 1} après ${i + 1} échec(s), la session reste active`, s.etat === 'active', s.etat);
  }
  const r3 = await run(m);
  await traiterCollecteLinkedIn(deps(panne), job(m, r3)).catch(() => undefined);
  const s = await lireSessionLinkedIn(m.ctx);
  check('30. trois échecs consécutifs bloquent la session avec le motif disjoncteur', s.etat === 'bloquee' && s.motif === 'disjoncteur', `${s.etat}/${s.motif}`);
  const passage = await lirePassage(r3);
  check('30b. le message du passage ne porte que le type de l’erreur', /^Collecte interrompue \(/.test(passage.error ?? ''), passage.error);

  // Un passage laissé ouvert par un worker tué est refermé par le chemin de
  // production `closeStaleSourceRuns` — mais il n'entre PAS dans la fenêtre du
  // disjoncteur : cette fonction n'écrit pas `verdict_linkedin`, et un worker tué
  // est un incident d'hébergement qu'une reconnexion LinkedIn ne corrigerait pas.
  const m2 = await monde();
  const abandonne = await run(m2);
  await q(`update source_runs set started_at = now() - interval '45 minutes' where id = $1`, [abandonne]);
  const refermes = await closeStaleSourceRuns(pool);
  const refere = await lirePassage(abandonne);
  check('31. un passage abandonné est refermé en erreur par le producteur', refermes >= 1 && refere.status === 'error', String(refermes));
  check('31b. et il ne porte aucun verdict, donc il reste hors du disjoncteur', refere.verdict_linkedin === false, String(refere.verdict_linkedin));
}

/**
 * La borne de session. Sans elle : l'opérateur reconnecte son compte après un
 * blocage, le passage suivant rate UNE fois, et les deux anciens échecs le
 * rebloquent aussitôt avec un « Trop d'échecs d'affilée » qui est faux.
 */
async function disjoncteurBorneParLaReconnexion() {
  console.log('\n17. reconnecter, puis rater une fois');
  const m = await monde();
  // Cinq passages dans la journée : le plafond de posts ne doit pas court-circuiter
  // le scénario avant la fin.
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'linkedin_posts_par_jour', '10')`, [m.org]);
  const panne = () =>
    pilote({
      reponse: () => {
        throw new Error('réseau');
      },
    });
  for (let i = 0; i < 3; i += 1) {
    const r = await run(m);
    await traiterCollecteLinkedIn(deps(panne()), job(m, r)).catch(() => undefined);
  }
  check('51. trois échecs bloquent la session', (await lireSessionLinkedIn(m.ctx)).motif === 'disjoncteur');

  // Chemin de production : `jay-reach linkedin connecter`.
  await activerSessionLinkedIn(m.ctx, IP);
  check('51b. la reconnexion rend la session active', (await lireSessionLinkedIn(m.ctx)).etat === 'active');

  const r4 = await run(m);
  await traiterCollecteLinkedIn(deps(panne()), job(m, r4)).catch(() => undefined);
  const apres = await lireSessionLinkedIn(m.ctx);
  check('52. un seul échec après la reconnexion ne rebloque PAS la session', apres.etat === 'active', `${apres.etat}/${apres.motif}`);

  // Mais le compteur repart : trois échecs APRÈS la reconnexion bloquent toujours.
  for (let i = 0; i < 2; i += 1) {
    const r = await run(m);
    await traiterCollecteLinkedIn(deps(panne()), job(m, r)).catch(() => undefined);
  }
  const fin = await lireSessionLinkedIn(m.ctx);
  check('52b. et trois échecs APRÈS la reconnexion bloquent de nouveau', fin.etat === 'bloquee' && fin.motif === 'disjoncteur', `${fin.etat}/${fin.motif}`);
}

/**
 * Une panne de base survient APRÈS la dernière requête LinkedIn : la boucle
 * d'enregistrement ne fait que du Postgres. Le pool injecté lève sur la seule
 * requête `jr:linkedin_collecte_marquer`, tout le reste est réel.
 */
async function panneDeBaseApresLeTrafic() {
  console.log('\n18. une panne de base après tout le trafic LinkedIn');
  const m = await monde();
  const r = await run(m);
  const d = { ...deps(pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) })), pool: poolQuiLache('jr:linkedin_collecte_marquer') };
  await traiterCollecteLinkedIn(d, job(m, r)).catch(() => undefined);
  const passage = await lirePassage(r);
  check('53. le passage échoue', passage.status === 'error', `${passage.status} / ${passage.error}`);
  check('53b. une panne de base survenue après le trafic ne porte AUCUN verdict sur le compte',
    passage.verdict_linkedin === false, String(passage.verdict_linkedin));
  check('53c. et les personnes vues avant la panne sont enregistrées',
    (await q(`select count(*)::int n from contacts where organization_id = $1`, [m.org])).rows[0].n === 1);

  // DANS la boucle d'enregistrement : `enregistrerEngageur` tape le pool
  // directement, plusieurs requêtes par personne. C'est ce scénario-là que le
  // ruling décrivait, et le contrôle 53 ne l'atteignait pas — son point
  // d'injection est postérieur à la boucle.
  const m2 = await monde();
  const r2 = await run(m2);
  const d2 = {
    ...deps(pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) })),
    pool: poolQuiLache('from linkedin_engageurs_ecartes'),
  };
  await traiterCollecteLinkedIn(d2, job(m2, r2)).catch(() => undefined);
  const p2 = await lirePassage(r2);
  check('54. une panne PENDANT la boucle d’enregistrement ne porte aucun verdict non plus',
    p2.status === 'error' && p2.verdict_linkedin === false, `${p2.status} / ${p2.verdict_linkedin}`);

  // AVANT la fin du trafic : `tracerRequeteLinkedIn` part à chaque requête. Ici le
  // drapeau ne peut pas aider — c'est la reconnaissance de l'erreur Postgres qui
  // décide. Vraie `DatabaseError` de `pg`, dont le `name` vaut « error ».
  const m3 = await monde();
  const r3 = await run(m3);
  const d3 = {
    ...deps(pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) })),
    pool: poolQuiLache('jr:linkedin_requete_tracer', () => new pg.DatabaseError('canceling statement due to statement timeout', 100, 'error')),
  };
  await traiterCollecteLinkedIn(d3, job(m3, r3)).catch(() => undefined);
  const p3 = await lirePassage(r3);
  check('55. une erreur Postgres levée AVANT la fin du trafic ne porte pas de verdict non plus',
    p3.status === 'error' && p3.verdict_linkedin === false, `${p3.status} / ${p3.verdict_linkedin}`);
  check('55b. et son nom réel, « error », arrive tel quel à l’écran', p3.error === 'Collecte interrompue (error).', p3.error);
}

/**
 * Une sortie inattendue bloque DÉJÀ la session elle-même. Si elle portait en plus
 * un verdict, `confirmerIpAttendue` lèverait le blocage sans toucher
 * `connected_at` : l'échec resterait dans la fenêtre, et trois changements d'IP
 * résolus par l'opérateur rebloqueraient la session pour un problème réglé.
 */
async function sortieInattendueNeDisjonctePas() {
  console.log('\n19. trois changements d’IP de proxy, chacun confirmé');
  const m = await monde();
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'linkedin_posts_par_jour', '10')`, [m.org]);
  for (let i = 0; i < 3; i += 1) {
    const r = await run(m);
    const d = deps(pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) }), {
      releverSortie: async () => ({ ip: `198.51.100.${9 + i}` }),
    });
    await traiterCollecteLinkedIn(d, job(m, r));
    check(`56.${i + 1} la sortie inattendue bloque la session sans porter de verdict`,
      (await lireSessionLinkedIn(m.ctx)).motif === 'sortie_inattendue' && (await lirePassage(r)).verdict_linkedin === false);
    // Chemin de production : « jay-reach linkedin ip --confirmer ».
    await confirmerIpAttendue(m.ctx, `198.51.100.${9 + i}`);
  }
  check('56b. après confirmation, la session est active', (await lireSessionLinkedIn(m.ctx)).etat === 'active');

  // C'est le passage suivant, qui lève, qui fait lire la fenêtre.
  const r4 = await run(m);
  await traiterCollecteLinkedIn(
    deps(
      pilote({
        reponse: () => {
          throw new Error('réseau');
        },
      }),
      // La sortie est désormais CELLE QUI A ÉTÉ CONFIRMÉE : ce passage échoue sur
      // le réseau, pas sur un nouvel écart d'IP.
      { releverSortie: async () => ({ ip: '198.51.100.11' }) },
    ),
    job(m, r4),
  ).catch(() => undefined);
  const fin = await lireSessionLinkedIn(m.ctx);
  check('57. trois changements d’IP confirmés puis un incident ne bloquent PAS la session', fin.etat === 'active', `${fin.etat}/${fin.motif}`);
}

// -------------------------------------------------------------- 8. producteur

async function producteur() {
  console.log('\n8. le producteur, des deux côtés');
  const m = await monde();
  const envoyes = [];
  const boss = { send: async (name, data) => envoyes.push({ name, data }), insert: async (jobs) => envoyes.push(...jobs) };

  // État DÉLIBÉRÉMENT ARTIFICIEL, et il faut le dire : aucune fonction de
  // production n'écrit de ligne `source_providers` ni de `keywords` pour un type
  // linkedin_* (`creerSource` ne crée le rattachement que pour les autres types,
  // et `construireConfigStocke` ne met `keywords` en miroir que pour adzuna et
  // france_travail). On pose les deux ici parce que ce sont EXACTEMENT les deux
  // conditions qui écartent aujourd'hui ces sources du tour périodique : sans
  // elles, le contrôle resterait vert avec ou sans la clause d'exclusion, donc
  // ne prouverait rien. Il mesure donc une défense en profondeur, pas le
  // comportement courant.
  await q(`insert into source_providers (source_id, provider_id, is_active) values ($1, 'adzuna', true)`, [m.source]);
  await q(`update sources set config = config || '{"keywords":["directeur commercial"]}'::jsonb where id = $1`, [m.source]);
  const planifies = await enqueueDiscoverForActiveSources(boss, pool, { bucket: 'test' });
  check('32. le tour périodique n’enfile aucune source LinkedIn', planifies === 0 && envoyes.length === 0, `${planifies} / ${JSON.stringify(envoyes)}`);
  // La config est remise dans son état de production pour la suite de la section.
  await q(`update sources set config = config - 'keywords' where id = $1`, [m.source]);

  // Chemin de production : bouton « Lancer la collecte » de l'écran Sources.
  await q(`update sources set run_requested_at = now() where id = $1`, [m.source]);
  const demandes = await enqueueRequestedRuns(boss, pool);
  check('33. une collecte demandée à la main enfile un job linkedin.collecte', demandes === 1 && envoyes[0]?.name === 'linkedin.collecte', JSON.stringify(envoyes));
  const charge = envoyes[0]?.data ?? {};
  check('34. la charge utile porte l’organisation, la source et le passage', charge.organizationId === m.org && charge.sourceId === m.source && typeof charge.sourceRunId === 'string', JSON.stringify(charge));
  const ouvert = (await q(`select status from source_runs where id = $1`, [charge.sourceRunId])).rows[0];
  check('35. le passage est réellement ouvert en base avant le job', ouvert?.status === 'running', JSON.stringify(ouvert));
  const demande = (await q(`select run_requested_at from sources where id = $1`, [m.source])).rows[0];
  check('36. la demande est consommée', demande.run_requested_at === null);

  // Une demande sur un type LinkedIn que le worker ne sait pas collecter. `lancerCampagne` en
  // produit à CHAQUE lancement, sur toutes les sources actives : tant que le refus ne vivait
  // que dans les journaux du conteneur, l'opérateur voyait sa campagne partir et n'obtenait
  // jamais ni contact ni explication. Les cinq types connus sont collectés depuis le changement
  // de poste : le cas se joue avec un type pas encore branché, posé en SQL (aucune fonction de
  // production ne crée un type qui n'existe pas).
  const srcNonCollectee = (
    await q(
      `insert into sources (organization_id, name, config, schedule, is_active) values ($1, 'Type pas encore branché', $2::jsonb, 'every 24h', true) returning id`,
      [m.org, JSON.stringify({ sourceType: 'linkedin_pas_encore_branche' })],
    )
  ).rows[0].id;
  await q(`insert into campaign_sources (campaign_id, source_id) values ($1, $2)`, [m.campagne, srcNonCollectee]);
  envoyes.length = 0;
  await q(`update sources set run_requested_at = now() where id = $1`, [srcNonCollectee]);
  const refusees = await enqueueRequestedRuns(boss, pool);
  check('36b. un type non collecté n’enfile aucun job', refusees === 0 && envoyes.length === 0, `${refusees} / ${JSON.stringify(envoyes)}`);
  const passageRefuse = (
    await q(`select status, error from source_runs where source_id = $1 order by started_at desc limit 1`, [srcNonCollectee])
  ).rows[0];
  check(
    '36c. mais le refus s’écrit là où l’écran regarde : un passage en erreur, avec sa cause',
    passageRefuse?.status === 'error' && typeof passageRefuse.error === 'string' && passageRefuse.error.length > 0,
    JSON.stringify(passageRefuse),
  );
  const demandeRefusee = (await q(`select run_requested_at from sources where id = $1`, [srcNonCollectee])).rows[0];
  check('36d. et la demande est consommée : elle ne repart pas en boucle', demandeRefusee.run_requested_at === null);
}

// ------------------------------------- 9. plusieurs passages dans le meme tour

/**
 * Le cas que le round 2 a trouvé : `lancerCampagne` demande une collecte sur TOUTES
 * les sources de la campagne à chaque activation, et le producteur ouvre leurs
 * passages dans la même boucle. Si le plafond compte les lignes de passage, les
 * quatre lisent « quatre posts aujourd'hui » et se clôturent tous à vide.
 */
async function memeTour() {
  console.log('\n9. quatre posts demandés dans le même tour, plafond de trois');
  const m = await monde();
  for (let i = 2; i <= 4; i += 1) {
    await sourceDePost(m, `https://www.linkedin.com/feed/update/urn:li:activity:727100000000000000${i}/`);
  }
  // Chemin de production : `lancerCampagne` pose `run_requested_at` sur toutes les
  // sources de la campagne (`lancerTache({tache:'sources'})` fait de même).
  await q(`update sources set run_requested_at = now() where organization_id = $1`, [m.org]);
  const envoyes = [];
  const boss = { send: async (name, data) => envoyes.push({ name, data }), insert: async () => undefined };
  // Plafond ÉCRIT, pas hérité du défaut de `CLES_REGLAGES` : le contrôle ne doit
  // pas changer de sens le jour où ce défaut change.
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'linkedin_posts_par_jour', '3')`, [m.org]);
  const enfiles = await enqueueRequestedRuns(boss, pool);
  check('37. les quatre collectes sont enfilées dans le même tour', enfiles === 4 && envoyes.length === 4, String(enfiles));

  // Exécution séquentielle : c'est ce que fait pg-boss, `work()` sans options ne
  // prend qu'un job à la fois par file — et le verrou de session le garantirait sinon.
  let collectes = 0;
  const refuses = [];
  for (const e of envoyes) {
    const pil = pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) });
    await traiterCollecteLinkedIn(deps(pil), e.data);
    const passage = await lirePassage(e.data.sourceRunId);
    if (passage.requetes > 0) collectes += 1;
    else refuses.push(passage);
  }
  check('38. trois posts collectent vraiment, le quatrième seul est refusé', collectes === 3 && refuses.length === 1,
    `${collectes} collectés / ${refuses.length} refusés`);
  // Refusé par LE PLAFOND DE POSTS, pas par le verrou, la session ou le plafond
  // horaire — qui donneraient tous le même « zéro requête ».
  check('38b. et refusé par le plafond de posts, pas par autre chose',
    refuses[0]?.status === 'success' && refuses[0]?.error === MSG.plafond_posts, JSON.stringify(refuses[0]));
}

// --------------------------------- 10. ce que le disjoncteur ne doit PAS compter

async function disjoncteurRefusLocaux() {
  console.log('\n10. un refus local ne nourrit pas le disjoncteur');
  const m = await monde({ campagneActive: false });
  // Deux clics sur « Lancer la collecte » avec une campagne encore en brouillon.
  for (let i = 0; i < 2; i += 1) {
    const r = await run(m);
    await traiterCollecteLinkedIn(deps(pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) })), job(m, r));
  }
  // Chemin de production : `lancerCampagne` passe la campagne en `active`.
  await q(`update campaigns set status = 'active' where organization_id = $1`, [m.org]);
  const r3 = await run(m);
  const panne = pilote({
    reponse: () => {
      throw new Error('réseau');
    },
  });
  await traiterCollecteLinkedIn(deps(panne), job(m, r3)).catch(() => undefined);
  const s = await lireSessionLinkedIn(m.ctx);
  check('39. deux refus locaux puis un vrai échec : la session reste active', s.etat === 'active', `${s.etat}/${s.motif}`);
}

async function disjoncteurReleveSortie() {
  console.log('\n11. trois relèves de sortie en échec font disjoncter (proxy mort)');
  const m = await monde();
  let dernier;
  for (let i = 0; i < 3; i += 1) {
    const r = await run(m);
    dernier = r;
    const d = deps(pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) }), {
      releverSortie: async () => {
        throw new Error('écho injoignable');
      },
    });
    await traiterCollecteLinkedIn(d, job(m, r)).catch(() => undefined);
  }
  // Ce que l'opérateur LIT, et pas seulement ce que le disjoncteur en conclut : le
  // verdict restait juste alors que le message était générique, et c'est ce qui a
  // laissé le défaut passer quatre relectures.
  const passage = await lirePassage(dernier);
  check('40c. l’écran dit que le proxy ne répond pas, il ne dit pas « Collecte interrompue (Error) »',
    passage.error === MSG.releve, passage.error);
  const s = await lireSessionLinkedIn(m.ctx);
  check('40. un échec de relève compte parmi les erreurs consécutives, sans aucune requête émise', s.etat === 'bloquee' && s.motif === 'disjoncteur', `${s.etat}/${s.motif}`);
  const traces = (await q(`select count(*)::int n from linkedin_requetes where organization_id = $1`, [m.org])).rows[0].n;
  check('40b. et rien n’a été émis vers LinkedIn', traces === 0, String(traces));
}

// --------------------------- 12. deux objets pour la meme personne, et la profondeur

async function fusionDesObjets() {
  console.log('\n12. le profil décoré arrive AVANT le profil complet');
  const m = await monde();
  const r = await run(m);
  const pil = pilote({ reponse: () => ({ statut: 200, corps: voyagerDecoreAvantComplet(ADA) }) });
  await traiterCollecteLinkedIn(deps(pil), job(m, r));
  const ct = (await q(`select linkedin_url, job_title from contacts where organization_id = $1`, [m.org])).rows;
  check('41. le second objet, plus complet, n’est pas perdu : l’adresse vient du publicIdentifier',
    ct.length === 1 && ct[0]?.linkedin_url === 'https://www.linkedin.com/in/ada-lovelace', JSON.stringify(ct));
  check('41b. et une seule personne est créée pour cet URN', ct.length === 1, String(ct.length));
  // Le défaut du round 3 : la vignette arrive en premier avec « Ada L. », et c'est
  // sur ce nom tronqué que la tâche 8 achèterait une adresse.
  const fiche = (await q(`select first_name, last_name, job_title, enrichment from contacts where organization_id = $1`, [m.org])).rows[0];
  check('41d. le nom retenu est le nom structuré du profil, pas la vignette abrégée',
    fiche?.first_name === 'Ada' && fiche?.last_name === 'Lovelace', JSON.stringify(fiche));
  check('41e. l’intitulé retenu est celui de l’entité profil, et l’entreprise le suit',
    fiche?.job_title === 'Directrice commerciale chez Acme' && fiche?.enrichment?.entreprise === 'Acme', JSON.stringify(fiche));

  const direct = extraireEngageurs(JSON.parse(voyagerDecoreAvantComplet(ADA)));
  check('41c. l’extraction rend UNE personne, fusionnée', direct.personnes.length === 1 && direct.personnes[0]?.urlProfil !== undefined,
    JSON.stringify(direct.personnes));

  // La règle champ par champ, directement sur `fusionner`. Une entité mince ne doit
  // RIEN effacer : on échangerait une troncature contre une disparition.
  const vu = (e, rangNom, rangIntitule) => ({ ...e, provenance: { rangNom, rangIntitule } });
  const avecNom = vu({ urn: 'urn:li:fsd_profile:X', nom: 'Ada Lovelace', intitule: '' }, 3, 0);
  const avecTitre = vu({ urn: 'urn:li:fsd_profile:X', nom: '', intitule: 'Directrice commerciale chez Acme', entreprise: 'Acme' }, 0, 1);
  const f1 = fusionner(avecNom, avecTitre);
  check('45. un intitulé arrivé en second comble un intitulé vide, et son entreprise vient avec',
    f1.nom === 'Ada Lovelace' && f1.intitule === 'Directrice commerciale chez Acme' && f1.entreprise === 'Acme', JSON.stringify(f1));
  const f2 = fusionner(avecTitre, avecNom);
  check('46. l’entreprise SUIT l’intitulé retenu : un intitulé sans entreprise n’en invente pas une',
    f2.intitule === 'Directrice commerciale chez Acme' && f2.entreprise === 'Acme', JSON.stringify(f2));
  const sansEntreprise = vu({ urn: 'urn:li:fsd_profile:X', nom: '', intitule: 'Directrice commerciale' }, 0, 2);
  const f3 = fusionner(avecTitre, sansEntreprise);
  check('46b. et quand l’intitulé de meilleure source n’en porte pas, l’entreprise tombe avec lui',
    f3.intitule === 'Directrice commerciale' && f3.entreprise === undefined, JSON.stringify(f3));
  const mince = vu({ urn: 'urn:li:fsd_profile:X', nom: '', intitule: '', urlProfil: 'https://www.linkedin.com/in/ada-lovelace' }, 0, 0);
  const f4 = fusionner(fusionner(avecNom, avecTitre), mince);
  check('47. une entité mince ne fait qu’apporter l’adresse, elle n’efface rien',
    f4.nom === 'Ada Lovelace' && f4.intitule === 'Directrice commerciale chez Acme' && f4.urlProfil !== undefined, JSON.stringify(f4));
}

/**
 * Quelqu'un qui réagit ET commente apparaît dans les deux listes. Les réactions
 * sont demandées en premier, et rien ne dit qu'elles sont les mieux décorées.
 */
async function fusionEntreReponses() {
  console.log('\n14. la même personne dans la liste des réactions ET dans celle des commentaires');
  const m = await monde({ garder: ['reagi', 'commente'] });
  const r = await run(m);
  const pil = pilote({
    reponse: (url) =>
      url.includes('Reactions')
        ? { statut: 200, corps: voyager([{ id: ADA.id, prenom: 'Ada', nom: 'L.', titre: 'Directrice commerciale' }]) }
        : { statut: 200, corps: voyager([ADA]) },
  });
  await traiterCollecteLinkedIn(deps(pil), job(m, r));
  const ct = (await q(`select first_name, last_name, linkedin_url, job_title from contacts where organization_id = $1`, [m.org])).rows;
  check('48. une seule personne, et la meilleure vue des deux réponses l’emporte',
    ct.length === 1 && ct[0]?.linkedin_url === 'https://www.linkedin.com/in/ada-lovelace' && ct[0]?.last_name === 'Lovelace',
    JSON.stringify(ct));
  check('48b. l’intitulé complet de la seconde réponse est retenu',
    ct[0]?.job_title === 'Directrice commerciale chez Acme', ct[0]?.job_title);
}

async function profondeur() {
  console.log('\n13. la profondeur de descente');
  // Mesuré : la forme commentaires met le profil à 7. Douze niveaux sont au-delà de
  // l’ancienne limite de 8 et bien en deçà de la nouvelle.
  const douze = extraireEngageurs(JSON.parse(voyagerProfond(ADA, 12)));
  check('42. un profil à douze niveaux est lu, et rien n’est tronqué',
    douze.personnes.length === 1 && douze.tronques === 0, JSON.stringify({ n: douze.personnes.length, t: douze.tronques }));

  const vingtCinq = extraireEngageurs(JSON.parse(voyagerProfond(ADA, 25)));
  check('43. au-delà, la troncature est COMPTÉE, elle n’est pas muette',
    vingtCinq.personnes.length === 0 && vingtCinq.tronques > 0, JSON.stringify({ n: vingtCinq.personnes.length, t: vingtCinq.tronques }));

  // Et le passage ne doit pas accuser LinkedIn de retenir la donnée.
  const m = await monde();
  const r = await run(m);
  const pil = pilote({ reponse: () => ({ statut: 200, corps: voyagerProfond(ADA, 25) }) });
  await traiterCollecteLinkedIn(deps(pil), job(m, r)).catch(() => undefined);
  const passage = await lirePassage(r);
  const s = await lireSessionLinkedIn(m.ctx);
  const notifs = (await q(`select count(*)::int n from notifications where organization_id = $1 and event = 'linkedin.collecte_arretee'`, [m.org])).rows[0].n;
  check('44. une liste vide PARCE QUE tronquée n’est pas annoncée comme une rétention de LinkedIn',
    passage.status === 'error' && notifs === 0, `${passage.status} / ${passage.error} / ${notifs} notif`);
  check('44b. l’échec de NOTRE parseur ne porte aucun verdict sur le compte',
    (await q(`select verdict_linkedin from source_runs where id = $1`, [r])).rows[0]?.verdict_linkedin === false);
  check('44c. le message qui atteint l’opérateur EXPLIQUE la panne, au lieu de nommer une classe',
    (passage.error ?? '').includes('imbriqués plus profond que 16 niveaux')
      && !(passage.error ?? '').startsWith('Collecte interrompue'), passage.error);
  check('44d. la session reste active', s.etat === 'active', s.etat);

  // Trois fois de suite : une décoration que LinkedIn change ne doit pas exiger
  // une reconnexion, qui ne corrigerait rien.
  for (let i = 0; i < 2; i += 1) {
    const r2 = await run(m);
    await traiterCollecteLinkedIn(deps(pilote({ reponse: () => ({ statut: 200, corps: voyagerProfond(ADA, 25) }) })), job(m, r2)).catch(() => undefined);
  }
  const apres = await lireSessionLinkedIn(m.ctx);
  check('44e. trois échecs de parseur d’affilée ne bloquent PAS la session', apres.etat === 'active', `${apres.etat}/${apres.motif}`);
}

async function navigateurInjoignable() {
  console.log('\n15. le navigateur ne répond pas');
  const m = await monde();
  const r = await run(m);
  const d = deps(pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) }), {
    ouvrirNavigateur: async () => {
      throw new Error('connect ECONNREFUSED 10.0.0.3:9223');
    },
  });
  await traiterCollecteLinkedIn(d, job(m, r));
  const passage = await lirePassage(r);
  check('49. le passage est refermé TOUT DE SUITE, pas laissé running trente minutes',
    passage.status === 'error' && passage.finished_at !== null, `${passage.status}`);
  check('49b. le message dit que le navigateur est injoignable, et ne reprend pas l’adresse',
    (passage.error ?? '').startsWith(MSG.navigateur) && !/10\.0\.0\.3|9223/.test(passage.error ?? ''), passage.error);
  check('49c. un conteneur injoignable ne porte aucun verdict sur le compte LinkedIn',
    passage.verdict_linkedin === false, String(passage.verdict_linkedin));
}

async function postIntrouvableNeDisjonctePas() {
  console.log('\n16. trois adresses de post mal collées, puis un vrai incident');
  const m = await monde();
  // Quatre passages dans la journée : sans ce plafond relevé, le quatrième serait
  // refusé au plafond de posts et ne lèverait jamais — le contrôle 50b serait vide.
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'linkedin_posts_par_jour', '10')`, [m.org]);
  for (let i = 0; i < 3; i += 1) {
    const r = await run(m);
    await traiterCollecteLinkedIn(deps(pilote({ reponse: () => ({ statut: 404, corps: '' }) })), job(m, r));
  }
  const verdicts = (await q(
    `select count(*)::int n from source_runs sr join sources so on so.id = sr.source_id
      where so.organization_id = $1 and sr.verdict_linkedin`,
    [m.org],
  )).rows[0].n;
  check('50. un post introuvable ne porte aucun verdict : LinkedIn a répondu normalement', verdicts === 0, String(verdicts));

  // C'est le passage SUIVANT, qui lève, qui fait lire la fenêtre du disjoncteur.
  // Sans le filtre, les trois 404 la remplissaient et la session sautait ici.
  const r4 = await run(m);
  const panne = pilote({
    reponse: () => {
      throw new Error('réseau');
    },
  });
  await traiterCollecteLinkedIn(deps(panne), job(m, r4)).catch(() => undefined);
  const s = await lireSessionLinkedIn(m.ctx);
  check('50b. trois adresses mal collées puis un incident ne bloquent PAS la session', s.etat === 'active', `${s.etat}/${s.motif}`);
}

/**
 * Les trois autres `ErreurCollecte` partent de `lireEngageurs`, que le handler
 * appelle directement : rien ne s'interpose. On le PROUVE au lieu de le relire —
 * c'est exactement le défaut qui venait d'échapper à quatre relectures.
 */
async function messagesDesPannesDeLecture() {
  console.log('\n20. ce que l’opérateur lit quand la lecture échoue');
  const m = await monde();

  const r1 = await run(m);
  await traiterCollecteLinkedIn(deps(pilote({ reponse: () => ({ statut: 500, corps: '' }) })), job(m, r1)).catch(() => undefined);
  const p1 = await lirePassage(r1);
  check('58. un statut anormal arrive à l’écran avec son code', p1.error === 'LinkedIn a répondu un statut inattendu (500).', p1.error);
  check('58b. et il porte un verdict : c’est LinkedIn qui nous répond de travers', p1.verdict_linkedin === true);

  const r2 = await run(m);
  await traiterCollecteLinkedIn(
    deps(pilote({ reponse: () => ({ statut: 200, corps: '<html>une page, pas du JSON</html>' }) })),
    job(m, r2),
  ).catch(() => undefined);
  const p2 = await lirePassage(r2);
  check('59. une réponse illisible le dit, au lieu de nommer une classe', p2.error === 'Réponse LinkedIn illisible : ce n’est pas du JSON.', p2.error);
  check('59b. et elle ne porte aucun verdict : la requête a abouti, c’est notre lecture qui a échoué', p2.verdict_linkedin === false);
}

// ------------------------- 21. ce que l'écran Sources lit d'un passage (revue finale)

/** La carte de la source, lue par la fonction de production de l'écran Sources. */
async function carteDe(m, sourceId = m.source) {
  const cartes = await listerSourcesCampagne(m.ctx, { campagneId: m.campagne });
  return cartes.find((c) => c.id === sourceId);
}

/** Les lignes que le worker écrit sur la sortie d'avertissement pendant `fn`. */
async function ecouterAvertissements(fn) {
  const lignes = [];
  const origine = console.warn;
  console.warn = (...a) => lignes.push(a.join(' '));
  try {
    await fn();
  } finally {
    console.warn = origine;
  }
  return lignes;
}

async function ecranEtBilan() {
  console.log('\n21. ce que l’écran Sources lit d’un passage');

  // Un refus muet : la session n'est pas active. Avant la revue, ni écran, ni notification, ni journal.
  const refus = await monde({ session: 'bloquee' });
  const r0 = await run(refus);
  const lignes = await ecouterAvertissements(() =>
    traiterCollecteLinkedIn(deps(pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) })), job(refus, r0)),
  );
  const c0 = (await carteDe(refus))?.derniereCollecte;
  check('60. un refus avant toute requête arrive à la carte de la source, avec sa cause', c0?.statut === 'error' && c0?.erreur === MSG.session, JSON.stringify(c0));
  check('60b. et une ligne du journal du worker le dit', lignes.length === 1 && lignes[0].includes(MSG.session), JSON.stringify(lignes));

  // Plafond de personnes ÉCRIT dans organization_settings, comme le fait l'écran.
  const m = await monde();
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'linkedin_personnes_par_passage', '3')`, [m.org]);
  const cinq = ['ACoAAp1', 'ACoAAp2', 'ACoAAp3', 'ACoAAp4', 'ACoAAp5'].map((id, i) => ({ id, prenom: 'P', nom: `N${i}`, titre: 'Directeur commercial' }));
  const r1 = await run(m);
  await traiterCollecteLinkedIn(deps(pilote({ reponse: () => ({ statut: 200, corps: voyager(cinq) }) })), job(m, r1));
  const c1 = (await carteDe(m))?.derniereCollecte;
  check('61. cinq personnes lues, plafond de trois : trois nouvelles, le passage le dit', c1?.vus === 5 && c1?.nouveaux === 3 && c1?.plafondPersonnesAtteint === true, JSON.stringify(c1));
  check('61b. et le passage reste un succès, avec son message', c1?.statut === 'success' && c1?.erreur === MSG.plafond_personnes, JSON.stringify(c1));
  const ecrits = (await q(`select count(*)::int n from contacts where organization_id = $1`, [m.org])).rows[0].n;
  check('61c. les deux autres ne sont JAMAIS écrites en base', ecrits === 3, String(ecrits));

  // Un second passage va plus loin : il compte les NOUVELLES, pas les lues.
  const r2 = await run(m);
  await traiterCollecteLinkedIn(deps(pilote({ reponse: () => ({ statut: 200, corps: voyager(cinq) }) })), job(m, r2));
  const c2 = (await carteDe(m))?.derniereCollecte;
  const ecrits2 = (await q(`select count(*)::int n from contacts where organization_id = $1`, [m.org])).rows[0].n;
  check('61d. le passage suivant dépasse les trois déjà connues et enregistre les deux restantes', c2?.nouveaux === 2 && c2?.doublons === 3 && ecrits2 === 5 && c2?.plafondPersonnesAtteint === false, JSON.stringify(c2));

  // Adresses déduites : ADA a un nom public, BOB non.
  const m2 = await monde();
  const r3 = await run(m2);
  await traiterCollecteLinkedIn(deps(pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA, BOB]) }) })), job(m2, r3));
  const c3 = (await carteDe(m2))?.derniereCollecte;
  check('62. une personne sur deux est enregistrée sous une adresse déduite : le bilan le compte', c3?.nouveaux === 2 && c3?.adressesDeduites === 1, JSON.stringify(c3));

  // Une personne opposée : comptée, jamais écrite.
  const m3 = await monde();
  await q(`insert into suppressions (organization_id, scope, value, reason, origin) values ($1, 'linkedin', $2, 'operator_do_not_contact', 'manual')`,
    [m3.org, 'https://www.linkedin.com/in/ACoAAbob']);
  const r4 = await run(m3);
  await traiterCollecteLinkedIn(deps(pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA, BOB]) }) })), job(m3, r4));
  const c4 = (await carteDe(m3))?.derniereCollecte;
  const ecrits4 = (await q(`select count(*)::int n from contacts where organization_id = $1`, [m3.org])).rows[0].n;
  check('63. une personne opposée est comptée à part, et n’est pas écrite', c4?.opposes === 1 && c4?.ignores === 0 && c4?.nouveaux === 1 && ecrits4 === 1, JSON.stringify(c4));
}

// ------------- 22. l'opposition tient sur les DEUX graphies d'adresse (revue finale, 2.9)

async function oppositionDeuxGraphies() {
  console.log('\n22. l’opposition tient sous les deux graphies d’adresse');
  const m = await monde();
  // Premier passage : ADA est lue AVEC son nom public, le contact porte `/in/ada-lovelace`.
  const r1 = await run(m);
  await traiterCollecteLinkedIn(deps(pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA]) }) })), job(m, r1));
  const contact = (await q(`select id, linkedin_url, linkedin_provider_id from contacts where organization_id = $1`, [m.org])).rows[0];
  check('64. le contact est créé sous son nom public', contact?.linkedin_url === 'https://www.linkedin.com/in/ada-lovelace' && contact?.linkedin_provider_id === 'ACoAAada', JSON.stringify(contact));

  // Chemin de production : le bouton « Ne plus contacter » de la fiche.
  await nePlusContacter(m.ctx, { contactId: contact.id });
  const posees = (await q(`select value from suppressions where organization_id = $1 and scope = 'linkedin' order by value`, [m.org])).rows.map((r) => r.value);
  check('65. l’opposition est posée sur les deux graphies', posees.length === 2 && posees.includes('https://www.linkedin.com/in/ada-lovelace') && posees.includes('https://www.linkedin.com/in/ACoAAada'), JSON.stringify(posees));

  // Autre signal, autre post : la réponse Voyager ne livre plus le nom public, donc seule l'adresse déduite arrive.
  await q(`delete from signals where organization_id = $1`, [m.org]);
  const r2 = await run(m);
  const ADA_SANS_NOM_PUBLIC = { ...ADA, public: undefined };
  await traiterCollecteLinkedIn(deps(pilote({ reponse: () => ({ statut: 200, corps: voyager([ADA_SANS_NOM_PUBLIC]) }) })), job(m, r2));
  const c = (await carteDe(m))?.derniereCollecte;
  const signaux = (await q(`select count(*)::int n from signals where organization_id = $1`, [m.org])).rows[0].n;
  check('66. recollectée sans son nom public, la personne opposée n’est PAS recréée', c?.opposes === 1 && c?.nouveaux === 0 && signaux === 0, JSON.stringify(c));
}

// --------- 23. la politique de reprise voyage avec le job de collecte (revue finale, 2.11)

async function repriseDuJob() {
  console.log('\n23. la file de collecte ne rejoue jamais, même née avec cinq reprises');
  const m = await monde();
  const envoyes = [];
  const boss = { send: async (name, data, options) => envoyes.push({ name, data, options }), insert: async () => undefined };
  await q(`update sources set run_requested_at = now() where id = $1`, [m.source]);
  await enqueueRequestedRuns(boss, pool);
  const options = envoyes[0]?.options;
  check('67. le job porte retryLimit 0 et pas de backoff, indépendamment de l’état de la file', options?.retryLimit === 0 && options?.retryBackoff === false, JSON.stringify(options));
}

/**
 * Lot 4b, étape 2 : la mémoire des posts déjà collectés, prouvée sur la vraie table.
 *
 * Le SQL est celui de production (`posts-traites.ts`), exécuté sur le vrai Postgres. Un test à
 * pool factice ne prouverait rien ici : il ne jouerait jamais la requête.
 */
async function memoireDesPosts() {
  const m = await monde();
  const autre = await sourceDePost(m, 'https://www.linkedin.com/feed/update/urn:li:activity:7271000000000000099/');
  const A = 'urn:li:activity:7271000000000000001';
  const B = 'urn:li:activity:7271000000000000002';

  check('68. une source neuve n’a aucune mémoire', (await lirePostsTraites(pool, m.org, m.source)).size === 0);

  await marquerPostTraite(pool, m.org, m.source, A);
  const apres = await lirePostsTraites(pool, m.org, m.source);
  check('68b. un post marqué est relu dans la mémoire de sa source', apres.size === 1 && apres.has(A));

  // Un post relu au passage suivant est marqué de nouveau : l'écriture doit être idempotente,
  // sinon le passage entier échoue sur une violation de clé.
  let leve = null;
  try {
    await marquerPostTraite(pool, m.org, m.source, A);
  } catch (e) {
    leve = String(e?.message ?? e);
  }
  const compte = (await q(`select count(*)::int n from linkedin_posts_traites where organization_id = $1 and source_id = $2`, [m.org, m.source])).rows[0].n;
  check('69. remarquer le même post ne lève pas et ne duplique pas', leve === null && compte === 1, leve ?? `n=${compte}`);

  // Deux sources peuvent viser le même post (une page concurrente et un mot-clé) : chacune tient
  // sa propre avance. Les écarter globalement ferait taire la seconde.
  await marquerPostTraite(pool, m.org, autre, B);
  const vueSource = await lirePostsTraites(pool, m.org, m.source);
  const vueAutre = await lirePostsTraites(pool, m.org, autre);
  check('70. la mémoire d’une source n’est pas celle de sa voisine',
    vueSource.has(A) && !vueSource.has(B) && vueAutre.has(B) && !vueAutre.has(A));

  // Bout en bout : ce qui est EN BASE retire bien des posts rendus par le trouveur.
  const pageHtml = `<html><code>{&quot;entityUrn&quot;:&quot;urn:li:fsd_company:777&quot;,&quot;universalName&quot;:&quot;ma-cible&quot;}</code></html>`;
  const lot = JSON.stringify({
    data: { data: { flux: { paging: { count: 10, start: 0, total: 2 }, '*elements': [A, B].map((u) => `urn:li:fsd_update:(${u},COMPANY_FEED_RELEVANCE)`) } } },
  });
  const reponses = [{ statut: 200, corps: pageHtml }, { statut: 200, corps: lot }];
  // Le trouveur navigue AVANT d appeler Voyager (sinon le fetch same-origin leve depuis
  // about:blank) : le pilote doit donc savoir aller quelque part et dire ou il est.
  const pilote = {
    aller: async () => undefined,
    url: async () => 'https://www.linkedin.com/company/ma-cible/',
    requete: async () => reponses.shift() ?? { statut: 500, corps: '' },
  };
  const trouves = await trouverPostsDePage(pilote, 'https://www.linkedin.com/company/ma-cible/', {
    dejaTraites: await lirePostsTraites(pool, m.org, m.source),
    budget: { requetesRestantes: 10, postsRestants: 10 },
    surRequete: async () => undefined,
    pause: async () => undefined,
  });
  check('71. le trouveur ne rend pas le post que la base dit déjà traité',
    trouves.urns.length === 1 && trouves.urns[0] === B, JSON.stringify(trouves.urns));

  // La RLS doit tenir. Le superuser la contourne : il faut vraiment prendre le rôle
  // `authenticated`, et l'éprouver DEUX fois — un membre de l'organisation voit sa ligne, un
  // utilisateur étranger n'en voit aucune. Sans le premier cas, une table verrouillée par erreur
  // pour tout le monde passerait pour sûre.
  const etranger = await userNeuf();
  const lirePar = async (userId) => {
    const c = await pool.connect();
    try {
      await c.query('begin');
      await c.query('set local role authenticated');
      await c.query(`select set_config('test.user_id', $1, true)`, [userId]);
      return (await c.query(`select count(*)::int n from linkedin_posts_traites`)).rows[0].n;
    } catch (e) {
      return `erreur: ${String(e?.message ?? e)}`;
    } finally {
      await c.query('rollback').catch(() => {});
      c.release();
    }
  };
  const vuMembre = await lirePar(m.admin);
  const vuEtranger = await lirePar(etranger);
  check('72. un membre de l’organisation lit la mémoire de ses sources', vuMembre === 2, String(vuMembre));
  check('72b. un utilisateur étranger n’en lit aucune ligne', vuEtranger === 0, String(vuEtranger));
}

// --------------------------------------------- lot 4b, étape 2 : la source « concurrent »

/** Le HTML d'une page entreprise, tel que LinkedIn l'embarque : guillemets échappés. */
const htmlPage = (nom, id) =>
  `<html><code>{&quot;entityUrn&quot;:&quot;urn:li:fsd_company:${id}&quot;,&quot;universalName&quot;:&quot;${nom}&quot;}</code></html>`;

/** Une page de posts, à la forme relevée en réel le 09/10. */
const lotDePosts = (urns, total = urns.length, debut = 0) =>
  JSON.stringify({
    data: {
      data: {
        feedDashOrganizationalPageUpdatesByOrganizationalPageRelevanceFeed: {
          paging: { count: 10, start: debut, total },
          '*elements': urns.map((u) => `urn:li:fsd_update:(${u},COMPANY_FEED_RELEVANCE)`),
        },
      },
    },
  });

/** Une source de posts de concurrent sur la campagne active de `m`. */
async function sourceConcurrente(m, pages) {
  const { id } = await creerSource(m.ctx, {
    campagneId: m.campagne,
    providerId: 'linkedin_competitor_posts',
    nom: 'Concurrent',
    config: { pagesConcurrentes: pages, garder: ['reagi'], personaId: m.persona },
  });
  return id;
}

/** Une source de posts de créateur sur la campagne active de `m` (profils de personnes inventées). */
async function sourceCreateur(m, profils) {
  const { id } = await creerSource(m.ctx, {
    campagneId: m.campagne,
    providerId: 'linkedin_creator_posts',
    nom: 'Créateur',
    config: { profilsCreateurs: profils, garder: ['reagi'], personaId: m.persona },
  });
  return id;
}

/**
 * Lot 4b, étape 2 : une source « posts d'un concurrent » collecte réellement.
 *
 * Le pilote répond selon ce qu'on lui demande : le HTML de la page, puis la liste de ses posts,
 * puis les engageurs de chaque post. Le handler de production est exécuté tel quel.
 */
async function sourceConcurrent() {
  console.log('\n24. la source « posts d’un concurrent »');
  const m = await monde();
  const src = await sourceConcurrente(m, ['https://www.linkedin.com/company/acme/']);
  const P1 = 'urn:li:activity:7271000000000000011';
  const P2 = 'urn:li:activity:7271000000000000012';

  const repondre = (urns, profilsParPost) => (u) => {
    if (u.includes('/company/')) return { statut: 200, corps: htmlPage('acme', '777') };
    if (u.includes('organizationalPageUrn')) return { statut: 200, corps: lotDePosts(urns) };
    const post = urns.find((x) => u.includes(x.split(':').pop()));
    return { statut: 200, corps: voyager(profilsParPost[post] ?? []) };
  };

  const r1 = await startSourceRun(pool, src);
  const p1 = pilote({ reponse: repondre([P1, P2], { [P1]: [ADA], [P2]: [BOB] }) });
  await traiterCollecteLinkedIn(deps(p1), { organizationId: m.org, sourceId: src, sourceRunId: r1 });
  const passage1 = await lirePassage(r1);
  check('73. la source concurrent collecte les engageurs des posts trouvés',
    passage1.status === 'success' && passage1.vus === 2 && passage1.nouveaux === 2, JSON.stringify(passage1));

  const contacts = (await q(`select count(*)::int n from contacts where organization_id = $1`, [m.org])).rows[0].n;
  check('74. les personnes des deux posts sont enregistrées', contacts === 2, String(contacts));

  const traites = (await q(`select post_urn from linkedin_posts_traites where organization_id = $1 and source_id = $2 order by 1`, [m.org, src])).rows.map((l) => l.post_urn);
  check('75. les deux posts lus sont mémorisés', traites.length === 2 && traites[0] === P1 && traites[1] === P2, JSON.stringify(traites));

  // Le passage suivant : LinkedIn sert les mêmes posts en tête de page. Sans la mémoire, il les
  // relirait et paierait deux requêtes de plus pour zéro personne.
  const r2 = await startSourceRun(pool, src);
  const p2 = pilote({ reponse: repondre([P1, P2], { [P1]: [ADA], [P2]: [BOB] }) });
  await traiterCollecteLinkedIn(deps(p2), { organizationId: m.org, sourceId: src, sourceRunId: r2 });
  const passage2 = await lirePassage(r2);
  check('76. le passage suivant ne relit pas les mêmes posts et le dit', passage2.status === 'success' && passage2.vus === 0, JSON.stringify(passage2));
  check('76b. il n’a lu que la page et sa liste de posts, pas les posts eux-mêmes', p2.requetes.length === 2, JSON.stringify(p2.requetes.map((u) => u.slice(0, 60))));

  // Le plafond de posts du jour borne le NOMBRE DE POSTS lus, pas le nombre de passages.
  //
  // Le plafond vaut 2, PAS 1 : avec 1, un compteur qui compterait les passages au lieu des posts
  // donnerait le meme resultat qu'un compteur juste (la serie N(N+1)/2 vaut N pour N=1). C'est
  // exactement le defaut qui avait traverse la premiere ecriture de ce controle — un controle
  // pose sur la seule valeur ou la formule degenere ne prouve rien.
  const m3 = await monde();
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'linkedin_posts_par_jour', '2')`, [m3.org]);
  const src3 = await sourceConcurrente(m3, ['https://www.linkedin.com/company/acme/']);
  const P3 = 'urn:li:activity:7271000000000000013';
  const P4 = 'urn:li:activity:7271000000000000014';
  const profils = { [P1]: [ADA], [P2]: [BOB], [P3]: [ADA], [P4]: [BOB] };
  // Trois passages de suite. Si le compteur comptait les passages : 2 posts, puis 1, puis 0 = 3.
  // En comptant les posts : 2 au premier, 0 ensuite.
  for (let i = 0; i < 3; i += 1) {
    const r = await startSourceRun(pool, src3);
    const p = pilote({ reponse: repondre([P1, P2, P3, P4], profils) });
    await traiterCollecteLinkedIn(deps(p), { organizationId: m3.org, sourceId: src3, sourceRunId: r });
  }
  const traites3 = (await q(`select count(*)::int n from linkedin_posts_traites where organization_id = $1`, [m3.org])).rows[0].n;
  check('77. le plafond du jour borne les POSTS, pas les passages', traites3 === 2, `${traites3} posts ouverts pour un plafond de 2`);
  const comptePosts = (await q(`select coalesce(sum(coalesce(sr.posts, 1)), 0)::int n from source_runs sr join sources so on so.id = sr.source_id where so.organization_id = $1 and exists (select 1 from linkedin_requetes lr where lr.source_run_id = sr.id)`, [m3.org])).rows[0].n;
  check('77b. et le compteur du jour dit le meme nombre que la memoire', comptePosts === traites3, `${comptePosts} comptes / ${traites3} memorises`);

  // La forme que sert un post de PAGE ENTREPRISE : aucun objet Profile, mais chaque reaction
  // embarque la vignette de son auteur. Relevee en reel le 09/10 sur la premiere source creee,
  // avec des identifiants inventes ici. Sans ce lecteur, le post annonce huit reactions et le
  // collecteur n'en livre aucune personne.
  const voyagerPostDePage = (gens) =>
    JSON.stringify({
      data: {
        paging: { count: 50, start: 0, total: gens.length },
        '*elements': gens.map((g) => `urn:li:fsd_reaction:(urn:li:fsd_profile:${g.id},urn:li:activity:1,0)`),
      },
      included: gens.map((g) => ({
        actorUrn: `urn:li:fsd_profile:${g.id}`,
        reactionType: 'LIKE',
        entityUrn: `urn:li:fsd_reaction:(urn:li:fsd_profile:${g.id},urn:li:activity:1,0)`,
        actorUnion: { profileUrn: `urn:li:fsd_profile:${g.id}` },
        reactorLockup: {
          navigationUrl: `https://www.linkedin.com/in/${g.id}`,
          title: { text: g.nom, $type: 'com.linkedin.voyager.dash.common.text.TextViewModel' },
          subtitle: { text: g.titre, $type: 'com.linkedin.voyager.dash.common.text.TextViewModel' },
          $type: 'com.linkedin.voyager.dash.common.ux.EntityLockupViewModel',
        },
        $type: 'com.linkedin.voyager.dash.social.Reaction',
      })),
    });

  const mP = await monde();
  const srcP = await sourceConcurrente(mP, ['https://www.linkedin.com/company/acme/']);
  const rP = await startSourceRun(pool, srcP);
  const gens = [
    { id: 'ACoAAAzz1', nom: 'Camille Martin', titre: 'Directrice commerciale chez Societe Un' },
    { id: 'ACoAAAzz2', nom: 'Rene Dupont', titre: 'Directeur commercial chez Societe Deux' },
  ];
  const pP = pilote({
    reponse: (u) => {
      if (u.includes('/company/')) return { statut: 200, corps: htmlPage('acme', '777') };
      if (u.includes('organizationalPageUrn')) return { statut: 200, corps: lotDePosts([P1]) };
      return { statut: 200, corps: voyagerPostDePage(gens) };
    },
  });
  await traiterCollecteLinkedIn(deps(pP), { organizationId: mP.org, sourceId: srcP, sourceRunId: rP });
  const passageP = await lirePassage(rP);
  check('77h. un post de page livre ses reacteurs par leur vignette, pas par un profil',
    passageP.vus === 2 && passageP.nouveaux === 2, JSON.stringify({ vus: passageP.vus, nouveaux: passageP.nouveaux, err: passageP.error }));
  const nomsP = (await q(`select first_name, last_name, job_title from contacts where organization_id = $1 order by first_name`, [mP.org])).rows;
  check('77i. le nom ET l intitule de la vignette sont enregistres',
    nomsP.length === 2 && nomsP[0].first_name === 'Camille' && nomsP[0].last_name === 'Martin' && /Directrice commerciale/.test(nomsP[0].job_title ?? ''), JSON.stringify(nomsP));
  const deduitesP = (await q(`select adresses_deduites, posts from source_runs where id = $1`, [rP])).rows[0];
  check('77j. ces personnes sont comptees comme a adresse deduite (pas de nom public)',
    deduitesP.adresses_deduites === 2 && deduitesP.posts === 1, JSON.stringify(deduitesP));

  // Sur un post de page entreprise, l'API des COMMENTAIRES repond 404 alors que celle des
  // reactions vient de livrer des personnes. Clore sur « post supprime ou prive » enverrait
  // l'operateur verifier une adresse valide, et jetterait tout le passage.
  const mC = await monde();
  const srcC = await sourceConcurrente(mC, ['https://www.linkedin.com/company/acme/']);
  const rC = await startSourceRun(pool, srcC);
  const pC = pilote({
    reponse: (u) => {
      if (u.includes('/company/')) return { statut: 200, corps: htmlPage('acme', '777') };
      if (u.includes('organizationalPageUrn')) return { statut: 200, corps: lotDePosts([P1]) };
      if (u.includes('/comments')) return { statut: 404, corps: '<html>Error</html>' };
      return { statut: 200, corps: voyagerPostDePage(gens) };
    },
  });
  await traiterCollecteLinkedIn(deps(pC), { organizationId: mC.org, sourceId: srcC, sourceRunId: rC });
  const passageC = await lirePassage(rC);
  check('77k. une liste de commentaires absente ne fait pas passer le post pour supprime',
    passageC.status === 'success' && passageC.nouveaux === 2, JSON.stringify({ s: passageC.status, n: passageC.nouveaux, e: passageC.error }));

  // Mais un post REELLEMENT introuvable, lui, doit toujours le dire : la premiere liste echoue.
  const mX = await monde();
  const srcX = await sourceConcurrente(mX, ['https://www.linkedin.com/company/acme/']);
  const rX = await startSourceRun(pool, srcX);
  const pX = pilote({
    reponse: (u) => {
      if (u.includes('/company/')) return { statut: 200, corps: htmlPage('acme', '777') };
      if (u.includes('organizationalPageUrn')) return { statut: 200, corps: lotDePosts([P1]) };
      return { statut: 404, corps: '' };
    },
  });
  await traiterCollecteLinkedIn(deps(pX), { organizationId: mX.org, sourceId: srcX, sourceRunId: rX });
  const passageX = await lirePassage(rX);
  check('77l. un post vraiment introuvable le dit toujours', /introuvable/i.test(passageX.error ?? ''), JSON.stringify(passageX.error));

  // Une page fautive ne doit pas emporter les posts deja trouves sur les autres pages. Avant,
  // une seule adresse mal collee faisait perdre tout le passage, tous les jours.
  const m6 = await monde();
  const src6 = await sourceConcurrente(m6, ['https://www.linkedin.com/company/acme/', 'Upsell']);
  const r6 = await startSourceRun(pool, src6);
  const p6 = pilote({ reponse: repondre([P1], { [P1]: [ADA] }) });
  await traiterCollecteLinkedIn(deps(p6), { organizationId: m6.org, sourceId: src6, sourceRunId: r6 });
  const passage6 = await lirePassage(r6);
  check('77c. une page illisible ne fait pas perdre les posts des autres pages',
    passage6.nouveaux === 1, JSON.stringify({ statut: passage6.status, nouveaux: passage6.nouveaux, erreur: passage6.error }));
  check('77d. et l’ecran dit quand meme qu’une page n’a pas pu etre lue', /illisible|Adresse/i.test(passage6.error ?? ''), JSON.stringify(passage6.error));

  // Le disjoncteur doit voir les sources « concurrent » comme les autres. Tant qu'il ne regardait
  // qu'un seul type, une organisation dont la source est une page concurrente pouvait enchainer
  // trente passages en erreur sans que la session soit jamais suspendue — avec la collecte
  // automatique, le serveur serait reparti vers LinkedIn tous les jours.
  const mD = await monde();
  const srcD = await sourceConcurrente(mD, ['https://www.linkedin.com/company/acme/']);
  await q(`delete from campaign_sources where source_id = $1`, [mD.source]);
  for (let i = 0; i < 3; i += 1) {
    const r = await startSourceRun(pool, srcD);
    // Un echec qui ENGAGE le compte : proxy injoignable au moment de relever la sortie.
    await traiterCollecteLinkedIn(
      { ...deps(pilote({ reponse: () => ({ statut: 200, corps: '' }) })), releverSortie: async () => { throw new Error('proxy mort'); } },
      { organizationId: mD.org, sourceId: srcD, sourceRunId: r },
    ).catch(() => undefined);
  }
  const sessD = (await q(`select status, blocked_reason from linkedin_server_sessions where organization_id = $1`, [mD.org])).rows[0];
  check('77g. trois echecs sur une source concurrent suspendent la session', sessD?.status === 'bloquee', JSON.stringify(sessD));

  // Un defi rencontre en CHERCHANT les posts est un verdict sur le compte, pas sur la page.
  const m7 = await monde();
  const src7 = await sourceConcurrente(m7, ['https://www.linkedin.com/company/acme/']);
  const r7 = await startSourceRun(pool, src7);
  const p7 = pilote({ reponse: () => ({ statut: 999, corps: '' }) });
  await traiterCollecteLinkedIn(deps(p7), { organizationId: m7.org, sourceId: src7, sourceRunId: r7 }).catch(() => undefined);
  const passage7 = await lirePassage(r7);
  const sess7 = (await q(`select status, blocked_reason from linkedin_server_sessions where organization_id = $1`, [m7.org])).rows[0];
  check('77e. un 999 pendant la recherche suspend la session', sess7?.status === 'bloquee' && sess7?.blocked_reason === 'defi', JSON.stringify(sess7));
  check('77f. et l’ecran parle de verification, pas d’une page qui ne repond pas',
    /v[ée]rification/i.test(passage7.error ?? ''), JSON.stringify(passage7.error));

  // Le plafond de personnes atteint alors qu'il RESTE des posts : l'écran doit le dire, sinon
  // l'opérateur croit la page épuisée. Inversement, atteint pile sur le dernier post, il n'a rien
  // laissé de côté — et l'annoncer serait faux (c'est le défaut corrigé en écrivant la boucle).
  const m5 = await monde();
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'linkedin_personnes_par_passage', '1')`, [m5.org]);
  const src5 = await sourceConcurrente(m5, ['https://www.linkedin.com/company/acme/']);
  const r5 = await startSourceRun(pool, src5);
  const p5 = pilote({ reponse: repondre([P1, P2], { [P1]: [ADA], [P2]: [BOB] }) });
  await traiterCollecteLinkedIn(deps(p5), { organizationId: m5.org, sourceId: src5, sourceRunId: r5 });
  const passage5 = await lirePassage(r5);
  check('79. le plafond de personnes atteint avec des posts en attente est annoncé',
    /personnes par passage/i.test(passage5.error ?? '') && passage5.nouveaux === 1, JSON.stringify(passage5.error));
  const traites5 = (await q(`select count(*)::int n from linkedin_posts_traites where organization_id = $1`, [m5.org])).rows[0].n;
  check('79b. le post non lu n’est pas marqué traité : le passage suivant le lira', traites5 === 1, String(traites5));

  // Une source dont la page ne livre pas son identifiant doit le DIRE, pas finir en « (Error) ».
  const m4 = await monde();
  const src4 = await sourceConcurrente(m4, ['https://www.linkedin.com/company/fantome/']);
  const r4 = await startSourceRun(pool, src4);
  const p4 = pilote({ reponse: () => ({ statut: 200, corps: '<html>{&quot;universalName&quot;:&quot;autre&quot;,&quot;entityUrn&quot;:&quot;urn:li:fsd_company:9&quot;}</html>' }) });
  await traiterCollecteLinkedIn(deps(p4), { organizationId: m4.org, sourceId: src4, sourceRunId: r4 }).catch(() => undefined);
  const passage4 = await lirePassage(r4);
  check('78. une page illisible donne un message lisible à l’écran, pas un nom de classe',
    passage4.status === 'error' && /fantome/.test(passage4.error ?? ''), JSON.stringify(passage4.error));

  // Et elle ne doit PAS faire croire à un problème de compte LinkedIn.
  const sess = (await q(`select status from linkedin_server_sessions where organization_id = $1`, [m4.org])).rows[0];
  check('78b. elle ne bloque pas la session LinkedIn', sess?.status === 'active', JSON.stringify(sess));
}

/**
 * Lot 4b, étape 2 : une campagne dont AUCUNE source n'est collectée doit le dire AVANT d'être
 * lancée. Sans ça elle s'active, s'affiche en marche, et n'ajoute jamais personne.
 */
async function lancementSansCollecteur() {
  console.log('\n25. le lancement d’une campagne sans source collectable');
  // Une étape d'appel : elle n'exige ni message, ni expéditeur, ni clé. Les autres manques ne
  // viennent donc pas brouiller ce qui est mesuré ici.
  const etapeAppel = (campagne) =>
    q(`insert into sequence_steps (campaign_id, position, channel) values ($1, 0, 'call')`, [campagne]);

  // 1. Une source dont le type n'a pas de collecteur : le manque doit être signalé, et NOMMER
  // le type, sinon l'opérateur ne sait pas quoi corriger. Le changement de poste ayant son
  // collecteur, ce cas ne se construit plus avec un type connu : la fonction de production ne
  // crée que les types de veille, et tous sont collectés. Le contrôle joue donc l'autre moitié
  // de la règle, qui reste vraie : une campagne dont la seule source est un changement de poste
  // se lance, elle n'est plus dite « sans collecteur ».
  const m = await monde();
  await etapeAppel(m.campagne);
  await q(`delete from campaign_sources where source_id = $1`, [m.source]);
  await creerSource(m.ctx, {
    campagneId: m.campagne,
    providerId: 'linkedin_job_change',
    nom: 'Changement de poste',
    config: {},
  });
  const manques = await manquesPourLancer(m.ctx, { campagneId: m.campagne });
  const leManque = manques.find((x) => x.includes('n’est collectée aujourd’hui'));
  check('80. une campagne dont la seule source est un changement de poste n’est plus dite « sans collecteur »', leManque === undefined, JSON.stringify(manques));
  check('80b. et rien dans les manques ne parle de changement de poste', !manques.some((x) => x.includes('changement de poste')), JSON.stringify(manques));

  // 2. La même campagne, avec en plus une source d'engageurs de concurrent : le manque tombe.
  await sourceConcurrente(m, ['https://www.linkedin.com/company/acme/']);
  const manques2 = await manquesPourLancer(m.ctx, { campagneId: m.campagne });
  check('81. ajouter une source d’engageurs ne fait pas apparaître le manque',
    !manques2.some((x) => x.includes('n’est collectée aujourd’hui')), JSON.stringify(manques2));

  // 3. Une campagne SANS aucune source reste légitime : ses contacts peuvent être importés ou
  // ajoutés à la main. En faire un manque bloquerait un usage qui marche.
  const m3 = await monde();
  await etapeAppel(m3.campagne);
  await q(`delete from campaign_sources where campaign_id = $1`, [m3.campagne]);
  const manques3 = await manquesPourLancer(m3.ctx, { campagneId: m3.campagne });
  check('82. une campagne sans aucune source n’est pas bloquée pour autant',
    !manques3.some((x) => x.includes('n’est collectée aujourd’hui')), JSON.stringify(manques3));
}

/**
 * Lot 4b, étape 2 : le tour automatique des sources LinkedIn.
 *
 * Sans lui, une veille de concurrent attend un clic : le tour périodique exclut délibérément
 * les sources LinkedIn (96 passages par jour pour un plafond de 3). Ce tour-ci a sa cadence, et
 * surtout il REFUSE d'enfiler plutôt que de laisser le handler refuser — un passage refusé
 * laisse une ligne à l'écran.
 */
async function tourLinkedInAutomatique() {
  console.log('\n26. le tour automatique des sources LinkedIn');
  // Toujours dans la fenêtre : les jours et heures du réglage sont posés autour de MAINTENANT,
  // sinon le harnais passerait ou échouerait selon l'heure à laquelle on le joue.
  const ouvrirLaFenetre = async (org, auto = true) => {
    const { rows } = await q(`select extract(isodow from now() at time zone 'UTC')::int as j, extract(hour from now() at time zone 'UTC')::int as h`);
    await q(
      `insert into linkedin_settings (organization_id, collect_auto, send_days, send_from_hour, send_to_hour, timezone)
       values ($1, $2, array[$3::int], 0, 24, 'UTC')
       on conflict (organization_id) do update
         set collect_auto = excluded.collect_auto, send_days = excluded.send_days,
             send_from_hour = excluded.send_from_hour, send_to_hour = excluded.send_to_hour,
             timezone = excluded.timezone`,
      [org, auto, rows[0].j],
    );
    return rows[0].h;
  };
  const bossFactice = () => {
    const envoyes = [];
    return { boss: { send: async (name, data, options) => envoyes.push({ name, data, options }), insert: async () => undefined }, envoyes };
  };

  // 1. Reglage a faux : rien ne part. C'est le defaut, et il fait sortir du trafic vers
  // LinkedIn tous les jours — il ne doit jamais s'activer tout seul.
  const m = await monde();
  await sourceConcurrente(m, ['https://www.linkedin.com/company/acme/']);
  await ouvrirLaFenetre(m.org, false);
  const b0 = bossFactice();
  check('83. collecte automatique desactivee : aucun passage n’est enfile', (await enqueueLinkedInTours(b0.boss, pool)) === 0 && b0.envoyes.length === 0);

  // 2. Reglage a vrai, dans la fenetre : un passage part.
  await ouvrirLaFenetre(m.org, true);
  const b1 = bossFactice();
  const n1 = await enqueueLinkedInTours(b1.boss, pool);
  check('84. collecte automatique activee : un passage part tout seul', n1 === 1 && b1.envoyes[0]?.name === 'linkedin.collecte', `${n1} / ${JSON.stringify(b1.envoyes.map((e) => e.name))}`);

  // 3 bis. Un refus TRANSITOIRE ne consomme pas le tour du jour : l'opérateur clique « Collecter
  // maintenant » a 10h02, le passage prend le verrou, le tour tombe a 10h05 et se fait refuser —
  // cette ligne-la ne doit pas priver la source de sa journee pour six minutes d'attente.
  const mT = await monde();
  const srcT = await sourceConcurrente(mT, ['https://www.linkedin.com/company/acme/']);
  await q(`delete from campaign_sources where source_id = $1`, [mT.source]);
  await ouvrirLaFenetre(mT.org, true);
  const refuse = await startSourceRun(pool, srcT);
  await q(`update source_runs set status = 'error', finished_at = now(), error = 'verrou' where id = $1`, [refuse]);
  // Le tour sert TOUTES les organisations : on regarde ce qui part pour CETTE source, pas le
  // total, sinon une organisation voisine du harnais fausse la mesure.
  const bT = bossFactice();
  await enqueueLinkedInTours(bT.boss, pool);
  const pourSrcT = (b) => b.envoyes.filter((e) => e.data?.sourceId === srcT).length;
  check('84b. un refus sans la moindre requete ne consomme pas le tour du jour', pourSrcT(bT) === 1, JSON.stringify(bT.envoyes.map((e) => e.data?.sourceId)));
  // Et le passage qui vient d'etre ouvert, lui, le consomme : sinon deux passages se
  // disputeraient le verrou du navigateur.
  const bT2 = bossFactice();
  await enqueueLinkedInTours(bT2.boss, pool);
  check('84c. mais un passage EN COURS le consomme', pourSrcT(bT2) === 0, JSON.stringify(bT2.envoyes.map((e) => e.data?.sourceId)));

  // 3. UNE source par tour, et UN passage par source et par jour. L'organisation en a deux (le
  // post de `monde()` et la page concurrente) : elles partent l'une apres l'autre, la moins
  // recemment passee d'abord, puis plus rien du tout ce jour-la. Sans cette borne, un tour
  // toutes les demi-heures enfilerait quarante-huit passages qui se feraient tous refuser.
  // L'invariant qui compte, mesure sur la BASE et pas sur le nombre de tours : quand plus rien
  // ne part, chaque source de l'organisation a EXACTEMENT un passage du jour. Compter les tours
  // serait faux — un tour sert aussi les autres organisations du harnais.
  for (let i = 0; i < 10; i += 1) {
    const b = bossFactice();
    if ((await enqueueLinkedInTours(b.boss, pool)) === 0) break;
  }
  const parSource = (
    await q(
      `select so.id, count(sr.id)::int n from sources so
         left join source_runs sr on sr.source_id = so.id
        where so.organization_id = $1 and so.config->>'sourceType' like 'linkedin%'
        group by so.id`,
      [m.org],
    )
  ).rows;
  check('85. chaque source a eu son passage du jour, et pas un de plus',
    parSource.length > 1 && parSource.every((l) => l.n === 1), JSON.stringify(parSource.map((l) => l.n)));

  // 4. Hors fenetre : rien. Un compte qui n'ecrit a personne la nuit et lit deux cents profils
  // a quatre heures du matin se repere.
  const m3 = await monde();
  await sourceConcurrente(m3, ['https://www.linkedin.com/company/acme/']);
  await q(
    `insert into linkedin_settings (organization_id, collect_auto, send_days, send_from_hour, send_to_hour, timezone)
     values ($1, true, array[1,2,3,4,5,6,7], 0, 1, 'UTC')
     on conflict (organization_id) do update set collect_auto = true, send_days = excluded.send_days,
       send_from_hour = 0, send_to_hour = 1, timezone = 'UTC'`,
    [m3.org],
  );
  const heure = (await q(`select extract(hour from now() at time zone 'UTC')::int as h`)).rows[0].h;
  const b3 = bossFactice();
  const n3 = await enqueueLinkedInTours(b3.boss, pool);
  check('86. hors de la fenetre d’envoi, rien ne part', heure === 0 ? n3 === 1 : n3 === 0, `heure UTC ${heure}, enfiles ${n3}`);

  // 5. Session bloquee : rien. Sinon chaque passage serait refuse « session », une ligne par
  // jour et par source, sans que rien ne soit lu.
  const m4 = await monde({ session: 'bloquee' });
  await sourceConcurrente(m4, ['https://www.linkedin.com/company/acme/']);
  await ouvrirLaFenetre(m4.org, true);
  const b4 = bossFactice();
  check('87. session LinkedIn bloquee : aucun passage n’est enfile', (await enqueueLinkedInTours(b4.boss, pool)) === 0);

  // 6. Plafond de posts du jour atteint : rien, et surtout aucun passage ouvert pour le faire
  // refuser. C'est la difference entre un tour discret et un journal illisible.
  const m5 = await monde();
  const src5 = await sourceConcurrente(m5, ['https://www.linkedin.com/company/acme/']);
  await ouvrirLaFenetre(m5.org, true);
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'linkedin_posts_par_jour', '1')`, [m5.org]);
  // Un post reellement lu aujourd'hui par une AUTRE source : le plafond est par organisation.
  const autreSrc = await sourceConcurrente(m5, ['https://www.linkedin.com/company/autre/']);
  const runPasse = await startSourceRun(pool, autreSrc);
  await q(`insert into linkedin_requetes (organization_id, source_run_id) values ($1, $2)`, [m5.org, runPasse]);
  const avant = (await q(`select count(*)::int n from source_runs where source_id = $1`, [src5])).rows[0].n;
  const b5 = bossFactice();
  const n5 = await enqueueLinkedInTours(b5.boss, pool);
  const apres = (await q(`select count(*)::int n from source_runs where source_id = $1`, [src5])).rows[0].n;
  check('88. plafond du jour atteint : rien n’est enfile', n5 === 0, String(n5));
  check('88b. et aucun passage n’est ouvert pour etre refuse', apres === avant, `${avant} -> ${apres}`);
}

/**
 * Lot 4b, étape 2 : l'interrupteur de l'écran écrit vraiment, y compris pour une organisation
 * qui n'a jamais ouvert ses réglages.
 */
async function interrupteurCollecteAuto() {
  console.log('\n27. l’interrupteur de la collecte automatique');
  const m = await monde();
  const admin = { ...m.ctx, role: 'admin' };

  check('89. une organisation sans ligne de réglages lit « désactivée »', (await lireCollecteAutoLinkedIn(admin)) === false);

  // Le piège : un `update` n'aurait rien écrit ici, et l'écran aurait répondu « enregistré » à
  // un opérateur dont le réglage n'aurait jamais pris.
  const lignesAvant = (await q(`select count(*)::int n from linkedin_settings where organization_id = $1`, [m.org])).rows[0].n;
  await ecrireCollecteAutoLinkedIn(admin, true);
  const lignesApres = (await q(`select count(*)::int n from linkedin_settings where organization_id = $1`, [m.org])).rows[0].n;
  check('90. activer crée la ligne de réglages quand elle n’existe pas', lignesAvant === 0 && lignesApres === 1, `${lignesAvant} -> ${lignesApres}`);
  check('90b. et la relecture le confirme', (await lireCollecteAutoLinkedIn(admin)) === true);

  await ecrireCollecteAutoLinkedIn(admin, false);
  check('91. désactiver revient en arrière', (await lireCollecteAutoLinkedIn(admin)) === false);

  // Les réglages déjà posés ne doivent pas être écrasés par l'interrupteur.
  await q(`update linkedin_settings set send_from_hour = 7, timezone = 'Europe/Lisbon' where organization_id = $1`, [m.org]);
  await ecrireCollecteAutoLinkedIn(admin, true);
  const r = (await q(`select send_from_hour, timezone, collect_auto from linkedin_settings where organization_id = $1`, [m.org])).rows[0];
  check('92. il ne touche à aucun autre réglage', r.send_from_hour === 7 && r.timezone === 'Europe/Lisbon' && r.collect_auto === true, JSON.stringify(r));

  // Et il demande le droit d'administrer : un simple opérateur ne règle pas le trafic sortant.
  let refuse = false;
  try {
    await ecrireCollecteAutoLinkedIn({ ...m.ctx, role: 'operator' }, false);
  } catch {
    refuse = true;
  }
  check('93. un rôle non administrateur est refusé', refuse);
}

// ------------------------------------------------ 28. la source « changement de poste »

/**
 * La page d'un profil dans sa forme RÉELLE : le nom en `<h2>` et l'intitulé DANS la carte
 * d'en-tête, après le degré de relation et avant la ligne entreprise.
 *
 * Cette fixture était restée à l'ancienne forme (un `<p><span>` nu) après le correctif d'ancre
 * du 12/10 : `lireProfilCourant` y rendait `null`, les trois profils servis plus bas passaient
 * pour illisibles, et les contrôles 97, 97b, 97d et 98b tombaient. Un harnais qui ne suit pas
 * le format qu'il est censé prouver ne prouve plus rien.
 */
const pageProfil = (nom, intitule) => {
  const carte = 'com.linkedin.sdui.profile.card.refACoAAExemple';
  return {
    statut: 200,
    corps:
      `<html><head><title>${nom} | LinkedIn</title></head><body>` +
      `<div id="${carte}Topcard" componentkey="${carte}Topcard">` +
      `<h2>${nom}</h2><p>\u00b7 3e</p>${intitule === '' ? '' : `<p>${intitule}</p>`}<p>Acme</p></div>` +
      `<div id="${carte}Activity"></div></body></html>`,
  };
};

/** Un contact déjà connu, comme l'enrichissement ou une collecte précédente l'aurait laissé. */
async function contactConnu(m, { slug, titre, urn = null, dejaLu = true }) {
  // `dejaLu` pose `linkedin_verifie_le`. Sans lui, la fiche n'a JAMAIS été lue sur LinkedIn :
  // son intitulé vient d'ailleurs (enrichissement, import) et ne se compare pas à ce que la page
  // affiche — le passage pose alors la lecture comme référence sans rien déclarer. Mesuré le
  // 12/10 : quatre fiches sur cinq différaient par la seule formulation, sans un seul changement
  // de poste réel.
  return (
    await q(
      `insert into contacts (organization_id, persona_id, first_name, job_title, linkedin_url, linkedin_provider_id, linkedin_verifie_le)
       values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [m.org, m.persona, slug, titre, `https://www.linkedin.com/in/${slug}`, urn,
       dejaLu ? new Date(Date.now() - 86_400_000) : null],
    )
  ).rows[0].id;
}

/**
 * Lot 4b, dernière source : elle ne découvre personne, elle relit des contacts DÉJÀ connus. Ce que
 * le pool factice du test unitaire ne peut pas prouver, et que ce harnais prouve sur Postgres :
 * l'ordre de la rotation, l'exclusion des adresses déduites et des personnes opposées, et le
 * changement réellement écrit (signal, fiche, `linkedin_verifie_le`).
 */
async function changementDePoste() {
  console.log('\n28. la source « changement de poste » : relecture en rotation');
  const m = await monde();
  const { id: src } = await creerSource(m.ctx, {
    campagneId: m.campagne,
    providerId: 'linkedin_job_change',
    nom: 'Changement de poste',
    config: {},
  });
  // Deux profils relus par passage : quatre contacts lisibles font donc deux passages pleins.
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'linkedin_personnes_par_passage', '2')`, [m.org]);

  const A = await contactConnu(m, { slug: 'ada-exemple', titre: 'Directrice commerciale' });
  const B = await contactConnu(m, { slug: 'bob-exemple', titre: 'Directeur commercial' });
  const C = await contactConnu(m, { slug: 'carla-exemple', titre: 'Responsable ventes' });
  const D = await contactConnu(m, { slug: 'denis-exemple', titre: null });
  // Une adresse FABRIQUÉE depuis un URN : aucune page lisible derrière. Elle arrive en tête de la
  // rotation (jamais relue), donc c'est elle qui prendrait la place d'un vrai contact si rien ne
  // l'écartait.
  const E = await contactConnu(m, { slug: 'ACoAAdeduit', titre: 'Directeur commercial', urn: 'ACoAAdeduit', dejaLu: false });
  // Une personne qui a demandé à ne plus être contactée.
  const F = await contactConnu(m, { slug: 'fanny-exemple', titre: 'Directrice commerciale', dejaLu: false });
  await q(`insert into suppressions (organization_id, scope, value, reason, origin) values ($1, 'linkedin', $2, 'operator_do_not_contact', 'manual')`,
    [m.org, 'https://www.linkedin.com/in/fanny-exemple']);

  const pages = (u) => {
    const slug = /\/in\/([^/]+)\//.exec(u)?.[1];
    if (slug === 'ada-exemple') return pageProfil('Ada Exemple', 'Directrice générale');
    if (slug === 'bob-exemple') return pageProfil('Bob Exemple', 'Directeur commercial');
    if (slug === 'denis-exemple') return pageProfil('Denis Exemple', 'Responsable ventes');
    return { statut: 404, corps: '' }; // carla : profil fermé
  };
  const passer = async () => {
    const r = await startSourceRun(pool, src);
    const pil = pilote({ reponse: pages });
    await traiterCollecteLinkedIn(deps(pil), { organizationId: m.org, sourceId: src, sourceRunId: r });
    return { r, lus: pil.requetes.map((u) => /\/in\/([^/]+)\//.exec(u)?.[1]) };
  };

  const p1 = await passer();
  const p2 = await passer();
  const p3 = await passer();

  check('94. un passage relit deux contacts, pas plus : le plafond de personnes borne la sélection', p1.lus.length === 2 && p2.lus.length === 2 && p3.lus.length === 2, JSON.stringify([p1.lus, p2.lus, p3.lus]));
  check('94b. le second passage relit les DEUX AUTRES : la rotation avance', p1.lus.every((x) => !p2.lus.includes(x)), JSON.stringify([p1.lus, p2.lus]));
  check('94c. le troisième repart du moins récemment relu : la rotation boucle', [...p3.lus].sort().join() === [...p1.lus].sort().join(), JSON.stringify([p1.lus, p3.lus]));
  const tous = [...p1.lus, ...p2.lus, ...p3.lus];
  check('95. une adresse déduite d’un URN n’est jamais relue, même en tête de rotation', !tous.includes('ACoAAdeduit'), JSON.stringify(tous));
  check('95b. une personne sur la liste de suppression n’est jamais relue', !tous.includes('fanny-exemple'), JSON.stringify(tous));

  const lignes = (await q(`select id, job_title, linkedin_verifie_le is not null as verifie, source_signal_id from contacts where organization_id = $1`, [m.org])).rows;
  const de = (id) => lignes.find((l) => l.id === id);
  check('96. linkedin_verifie_le est posé pour les quatre lus : changé, inchangé, profil fermé, sans intitulé connu',
    [A, B, C, D].every((id) => de(id).verifie === true), JSON.stringify(lignes.map((l) => [l.job_title, l.verifie])));
  check('96b. et jamais pour l’adresse déduite ni la personne opposée', de(E).verifie === false && de(F).verifie === false);

  const signaux = (await q(`select id, kind, external_id, title, source_run_id from signals where organization_id = $1`, [m.org])).rows;
  check('97. un seul signal « job_change » : celui du contact dont l’intitulé a bougé', signaux.length === 1 && signaux[0].kind === 'job_change', JSON.stringify(signaux));
  check('97b. la fiche annonce le nouveau poste et pointe le nouveau signal', de(A).job_title === 'Directrice générale' && de(A).source_signal_id === signaux[0]?.id, JSON.stringify(de(A)));
  check('97c. l’intitulé inchangé ne crée rien, et le profil fermé garde son intitulé', de(B).job_title === 'Directeur commercial' && de(C).job_title === 'Responsable ventes' && de(B).source_signal_id === null);
  check('97d. un contact sans intitulé reçoit l’intitulé lu pour référence, sans signal', de(D).job_title === 'Responsable ventes' && de(D).source_signal_id === null, JSON.stringify(de(D)));
  check('97e. relu au troisième passage, le même changement ne crée pas un second signal', signaux.length === 1);

  const bilan = (await q(
    `select status, error, vus, nouveaux, doublons, ignores, posts from source_runs where id = any($1::uuid[]) order by started_at`,
    [[p1.r, p2.r, p3.r]],
  )).rows;
  check('98. chaque passage est un succès et n’ouvre aucun post', bilan.every((b) => b.status === 'success' && b.posts === 0), JSON.stringify(bilan));
  check('98b. vus = relus, nouveaux = changements trouvés, le reste en doublons ou ignorés',
    bilan.reduce((n, b) => n + b.nouveaux, 0) === 1 && bilan.every((b) => b.vus === b.nouveaux + b.doublons + b.ignores), JSON.stringify(bilan));

  // Rien de lisible à relire : un passage à vide qui le dit, sans ouvrir LinkedIn.
  const vide = await monde();
  const { id: srcVide } = await creerSource(vide.ctx, { campagneId: vide.campagne, providerId: 'linkedin_job_change', nom: 'Changement de poste', config: {} });
  await contactConnu(vide, { slug: 'ACoAAseul', titre: 'Directeur commercial', urn: 'ACoAAseul' });
  const rVide = await startSourceRun(pool, srcVide);
  const pilVide = pilote({ reponse: pages });
  await traiterCollecteLinkedIn(deps(pilVide), { organizationId: vide.org, sourceId: srcVide, sourceRunId: rVide });
  const passageVide = await lirePassage(rVide);
  check('99. sans contact lisible, le passage est à vide, le dit, et ne lit rien', passageVide.status === 'success' && passageVide.error === MSG.aucun_a_relire && pilVide.requetes.length === 0, JSON.stringify(passageVide));
}

/**
 * Une recherche par mots-clés restée sans réponse (ProtocolError de Puppeteer après son délai) met
 * la SOURCE en pause : elle ne compte pas pour le disjoncteur, qui bloquerait la session du compte.
 */
async function rechercheSansReponse() {
  console.log('\n17. une recherche mots-clés sans réponse met la source en pause');
  const m = await monde();
  const { id: src } = await creerSource(m.ctx, {
    campagneId: m.campagne,
    providerId: 'linkedin_keywords',
    nom: 'Mots-clés',
    config: { sujets: ['crm', 'erp'], personaId: m.persona },
  });
  const autre = await sourceDePost(m, POST.replace('0001/', '0002/'));
  const erreurNommee = (nom) => Object.assign(new Error('Runtime.callFunctionOn timed out'), { name: nom });
  const passages = [];
  for (let i = 0; i < 3; i += 1) {
    const r = await startSourceRun(pool, src);
    const { p, requetes } = pilote({
      reponse: () => {
        throw erreurNommee('ProtocolError');
      },
    });
    await traiterCollecteLinkedIn(deps({ p }), { organizationId: m.org, sourceId: src, sourceRunId: r }).catch(() => undefined);
    passages.push({ passage: await lirePassage(r), requetes: requetes.length });
  }
  const actif = (id) => q(`select is_active from sources where id = $1`, [id]).then((x) => x.rows[0].is_active);
  const [{ passage: un, requetes: n1 }] = passages;
  check('120. la source est désactivée', (await actif(src)) === false);
  check('120b. et une autre source de l’organisation reste active', (await actif(autre)) === true);
  check('121. le passage est clos en erreur avec le message de pause',
    un.status === 'error' && un.error === 'La recherche LinkedIn n’a pas répondu : la source est mise en pause par précaution. Réactivez-la depuis l’écran Sources.', `${un.status} ${un.error}`);
  check('122. il ne porte aucun verdict sur le compte', passages.every((x) => x.passage.verdict_linkedin === false), JSON.stringify(passages.map((x) => x.passage.verdict_linkedin)));
  check('122b. un seul essai par passage : le second sujet n’est pas tenté', n1 === 1, String(n1));
  const s = await lireSessionLinkedIn(m.ctx);
  check('123. trois passages sans réponse d’affilée ne bloquent PAS la session', s.etat === 'active', `${s.etat}/${s.motif}`);

  // Une erreur quelconque garde son comportement : elle porte un verdict.
  const r4 = await startSourceRun(pool, src);
  const g = pilote({
    reponse: () => {
      throw new Error('réseau');
    },
  });
  await traiterCollecteLinkedIn(deps({ p: g.p }), { organizationId: m.org, sourceId: src, sourceRunId: r4 }).catch(() => undefined);
  const p4 = await lirePassage(r4);
  check('124. une erreur quelconque porte toujours un verdict', p4.verdict_linkedin === true && /Collecte interrompue/.test(p4.error ?? ''), `${p4.verdict_linkedin} ${p4.error}`);
}

async function main() {
  await jouer(nominal, profilIncomplet, plafondHoraire, plafondPosts, frictions, gardes, disjoncteur, producteur,
    memeTour, disjoncteurRefusLocaux, disjoncteurReleveSortie, fusionDesObjets, profondeur,
    fusionEntreReponses, navigateurInjoignable, postIntrouvableNeDisjonctePas,
    disjoncteurBorneParLaReconnexion, panneDeBaseApresLeTrafic, sortieInattendueNeDisjonctePas,
    messagesDesPannesDeLecture, ecranEtBilan, oppositionDeuxGraphies, repriseDuJob, memoireDesPosts, sourceConcurrent, lancementSansCollecteur, tourLinkedInAutomatique, interrupteurCollecteAuto,
    changementDePoste, rechercheSansReponse);
  console.log(`\n[linkedin-collecte] ${failures === 0 ? 'TOUT VERT' : `${failures} ÉCHEC(S)`}`);
  await pool.end();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('[linkedin-collecte] ERREUR', e);
  process.exit(2);
});
