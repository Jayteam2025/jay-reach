// Lot taille d'entreprise, tache 4 : execution REELLE, sur Postgres, du handler de mesure
// (`traiterTailleLinkedIn`, `enqueueTailleLinkedIn`). Aucune requete de production n'est recopiee :
// seules les fixtures sont en SQL, et le pilote est factice (il repond avec les fixtures anonymisees
// de la tache 1). Rien ne part vers LinkedIn.
//
// Mutations qui font rougir :
//   1. taille-linkedin.ts : retirer `and so.config -> 'taille' <> '{}'::jsonb` du SQL des candidats
//      (la source au reglage vide devient candidate : 1 et 2 rougissent) ;
//   2. retirer `where linkedin_company_id is not null` du `on conflict` : l'insertion echoue (3) ;
//   3. retirer `taille_motif is null` de la fraicheur : le compte au comptage illisible est cache 90 jours (6) ;
//   4. remplacer `at time zone $3` de la notification du jour : 7 rougit.
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { activerSessionLinkedIn, enqueueTailleLinkedIn, lireCandidatsTaille, traiterTailleLinkedIn } from './_taille-linkedin-bundle.mjs';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pool.query(sql, params);
let failures = 0;
function check(label, cond, extra = '') {
  console.log(`  ${cond ? 'OK  ' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
}
async function jouer(...sections) {
  for (const section of sections) {
    try {
      await section();
    } catch (e) {
      check(`section ${section.name} : exception, ses controles n'ont PAS ete joues`, false, String(e?.stack ?? e));
    }
  }
}

const IP = '203.0.113.7';
const fixture = (nom) => readFileSync(new URL(`./src/linkedin/fixtures/taille/${nom}`, import.meta.url), 'utf8');
const EMPLOYEUR = { statut: 200, corps: fixture('positionGroups-deux-postes.json') };
const COMPTAGE = { statut: 200, corps: fixture('comptage-ventes.json') };
const COMPTAGE_MORT = JSON.parse(fixture('comptage-queryid-mort.json'));
const GARBAGE = { statut: 200, corps: 'pas du json' };

/** Un pilote factice : repond par URL, garde la liste des requetes et des navigations. */
function pilote(reponse) {
  const appels = [];
  const navigations = [];
  let courante = 'about:blank';
  return {
    appels,
    navigations,
    p: {
      aller: async (u) => {
        navigations.push(u);
        courante = /\/in\/ACoA/.test(u) ? 'https://www.linkedin.com/in/nom-public-fictif/' : u;
      },
      url: async () => courante,
      fermer: async () => undefined,
      requete: async (url) => {
        appels.push(url);
        return reponse(url);
      },
    },
  };
}
const normal = (u) => (u.includes('positionGroups') ? EMPLOYEUR : COMPTAGE);
const sansComptage = (u) => (u.includes('positionGroups') ? EMPLOYEUR : COMPTAGE_MORT);
const nbEmployeur = (pl) => pl.appels.filter((u) => u.includes('positionGroups')).length;
const nbComptage = (pl) => pl.appels.filter((u) => u.includes('graphql')).length;

function deps(pl, extra = {}) {
  return {
    pool,
    env: { JAY_REACH_LINKEDIN: '1' },
    ouvrirNavigateur: async () => pl.p,
    releverSortie: async () => ({ ip: IP, operateur: 'AS64496 Exemple Telecom', pays: 'FR' }),
    pause: async () => undefined,
    maintenant: () => new Date(),
    ...extra,
  };
}

let seq = 0;
async function monde({ heures = [0, 24] } = {}) {
  seq += 1;
  const n = `${Date.now().toString(36)}${seq}`;
  const org = (await q(`insert into organizations (name, slug) values ($1, $2) returning id`, [`Org ${n}`, `org-${n}`])).rows[0].id;
  const user = (await q(`insert into auth.users (id, email) values (gen_random_uuid(), $1) returning id`, [`u${n}@test.local`])).rows[0].id;
  await q(`insert into memberships (organization_id, user_id, role) values ($1, $2, 'admin')`, [org, user]);
  await activerSessionLinkedIn({ ex: pool, organisationId: org, utilisateurId: null, role: null }, IP);
  await q(`insert into linkedin_settings (organization_id, send_from_hour, send_to_hour) values ($1, $2, $3)
           on conflict (organization_id) do update set send_from_hour = excluded.send_from_hour, send_to_hour = excluded.send_to_hour`, [org, heures[0], heures[1]]);
  return { org, user };
}
async function source(org, config) {
  const so = (await q(`insert into sources (organization_id, provider_id, name, config) values ($1,'linkedin_post_engagers','S',$2::jsonb) returning id`, [org, JSON.stringify(config)])).rows[0].id;
  const run = (await q(`insert into source_runs (source_id, status) values ($1,'succeeded') returning id`, [so])).rows[0].id;
  return { so, run };
}
let ext = 0;
/** Un engageur qualifie, son contact. `compte` : id d'un compte existant a rattacher. */
async function personne(org, src, { status = 'qualified', kind = 'post_engagement', scoredIl = '1 hour', url = `https://www.linkedin.com/in/personne-fictive-${(ext += 1)}`, compte = null, run = src.run } = {}) {
  ext += 1;
  const s = (await q(
    `insert into signals (organization_id, source_id, source_run_id, provider_id, external_id, kind, occurred_at, status, scored_at)
     values ($1,$2,$3,'t',$4,$5::signal_kind, now(), $6::signal_status, now() - $7::interval) returning id`,
    [org, src.so, run, `e:${ext}`, kind, status, scoredIl],
  )).rows[0].id;
  const c = (await q(
    `insert into contacts (organization_id, first_name, linkedin_url, source_signal_id, account_id) values ($1,'Alice',$2,$3,$4) returning id`,
    [org, url, s, compte],
  )).rows[0].id;
  return { s, c };
}
const signal = async (id) => (await q(`select * from signals where id = $1`, [id])).rows[0];
const contact = async (id) => (await q(`select * from contacts where id = $1`, [id])).rows[0];
const comptes = async (org) => (await q(`select * from accounts where organization_id = $1 order by created_at, id`, [org])).rows;
const requetes = async (org) => (await q(`select kind, source_run_id from linkedin_requetes where organization_id = $1`, [org])).rows;
const notifs = async (org) => (await q(`select count(*)::int n from notifications where organization_id = $1 and event = 'linkedin.comptage_illisible'`, [org])).rows[0].n;
const job = (org) => ({ organizationId: org });

async function selection() {
  console.log('1. selection des candidats');
  const m = await monde();
  const A = await source(m.org, { taille: { categories: ['eti'] } });
  const B = await source(m.org, {});
  const C = await source(m.org, { taille: {} });
  const D = await source(m.org, { taille: { minCommerciaux: 5 } });
  const bon = await personne(m.org, A);
  await personne(m.org, B);
  await personne(m.org, C);
  await personne(m.org, A, { status: 'new' });
  await personne(m.org, A, { kind: 'job_posting' });
  await personne(m.org, A, { url: null });
  const dejaResolu = await personne(m.org, A);
  await q(`update signals set taille_resolue_le = now() where id = $1`, [dejaResolu.s]);
  const autreOrg = await monde();
  const sA = await source(autreOrg.org, { taille: { categories: ['eti'] } });
  await personne(autreOrg.org, sA);

  const lus = await lireCandidatsTaille(pool, m.org);
  check('1a. seule la personne qualifiee, de personne, a contact, non resolue, d une source au reglage actif est candidate', lus.length === 1 && lus[0].signalId === bon.s, `${lus.length} candidats`);
  const enq = [];
  await enqueueTailleLinkedIn({ send: async (f, d) => (enq.push([f, d.organizationId]), 'id') }, pool);
  check('1b. l enfilage ne depose que des organisations qui ont un candidat (les deux ici), sous la file linkedin.taille', enq.length >= 2 && enq.every((e) => e[0] === 'linkedin.taille'));
  // A8 : une organisation dont le seul signal qualifie n a AUCUN contact a adresse de profil n est pas enfilee
  const sansContact = await monde();
  const sSC = await source(sansContact.org, { taille: { categories: ['eti'] } });
  await personne(sansContact.org, sSC, { url: null });
  const enq2 = [];
  await enqueueTailleLinkedIn({ send: async (f, d) => (enq2.push(d.organizationId), 'id') }, pool);
  check('1c. A8 : une organisation sans contact mesurable n est PAS enfilee, celle qui en a un l est', !enq2.includes(sansContact.org) && enq2.includes(m.org));

  const pl = pilote(normal);
  const b = await traiterTailleLinkedIn(deps(pl), job(m.org));
  check('1d. un seul employeur lu, pour la seule candidate', nbEmployeur(pl) === 1, `${nbEmployeur(pl)}`);
  check('1e. la candidate est resolue', (await signal(bon.s)).taille_resolue_le !== null);
  check('1f. le bilan dit une mesure', b.mesurees === 1 && b.ecartees === 0, JSON.stringify(b));

  const m2 = await monde();
  const sB = await source(m2.org, {});
  await personne(m2.org, sB);
  const pl0 = pilote(normal);
  const d0 = deps(pl0);
  let ouvert = 0;
  d0.ouvrirNavigateur = async () => ((ouvert += 1), pl0.p);
  await traiterTailleLinkedIn(d0, job(m2.org));
  check('1g. source SANS reglage : zero appel au pilote, navigateur jamais ouvert', pl0.appels.length === 0 && ouvert === 0);
  void D;
}

async function mesureUpsertRattachement() {
  console.log('2. mesure, upsert du compte, rattachement, cache, decision par source');
  const m = await monde();
  const A = await source(m.org, { taille: { categories: ['eti'] } });
  const B = await source(m.org, { taille: { minCommerciaux: 100 } });
  const p1 = await personne(m.org, A, { scoredIl: '2 hours' });
  const p2 = await personne(m.org, B, { scoredIl: '1 hour', url: 'https://www.linkedin.com/in/autre-personne' });
  const pl = pilote(normal);
  const bilan = await traiterTailleLinkedIn(deps(pl), job(m.org));
  const cs = await comptes(m.org);
  check('2a. un seul compte cree pour l entreprise 7001', cs.length === 1 && cs[0].linkedin_company_id === '7001', `${cs.length}`);
  check('2b. tranche 201-500, 95 commerciaux, statut mesuree, motif nul, date posee', cs[0].taille_tranche_min === 201 && cs[0].taille_tranche_max === 500 && cs[0].commerciaux_linkedin === 95 && cs[0].taille_statut === 'mesuree' && cs[0].taille_motif === null && cs[0].taille_mesuree_le !== null);
  check('2c. le compte porte l adresse de la page entreprise', cs[0].linkedin_url === 'https://www.linkedin.com/company/entreprise-fictive-7001/', cs[0].linkedin_url);
  const c1 = await contact(p1.c);
  check('2d. contact rattache au compte, taille mesuree, motif nul', c1.account_id === cs[0].id && c1.taille_statut === 'mesuree' && c1.taille_motif === null);
  check('2e. signal 1 resolu (ETI, garde)', (await signal(p1.s)).taille_resolue_le !== null);
  check('2f. DEUX employeurs lus mais UN SEUL comptage (la 2e personne vient du cache)', nbEmployeur(pl) === 2 && nbComptage(pl) === 1, `${nbEmployeur(pl)} / ${nbComptage(pl)}`);
  check('2g. decision avec le reglage de SA source : 95 < 100 commerciaux, la personne 2 est ecartee, signal et contact effaces', (await signal(p2.s)) === undefined && (await contact(p2.c)) === undefined);
  check('2h. le compteur d ecarts du passage qui l avait collectee est incremente', (await q(`select ecartes from source_runs where id = $1`, [B.run])).rows[0].ecartes === 1);
  const rq = await requetes(m.org);
  check('2i. 3 requetes tracees, toutes kind taille, rattachees au passage de collecte du signal', rq.length === 3 && rq.every((r) => r.kind === 'taille') && rq.filter((r) => r.source_run_id === A.run).length === 2 && rq.filter((r) => r.source_run_id === B.run).length === 1, JSON.stringify(rq));
  check('2j. bilan : 1 mesuree, 1 depuis le cache, 1 ecartee', bilan.mesurees === 1 && bilan.depuisCache === 1 && bilan.ecartees === 1, JSON.stringify(bilan));
}

async function rattachementDesComptes() {
  console.log('3. rattachement selon le compte du contact, on conflict');
  const m = await monde();
  const A = await source(m.org, { taille: { categories: ['eti'] } });
  // (i) A1 : compte SANS adresse de page = souvent l ancien employeur. Il reste INTACT, la mesure va sur un compte
  // d entreprise distinct, le contact garde son compte, la decision est prise quand meme.
  const sansUrl = (await q(`insert into accounts (organization_id, name) values ($1,'Sans page') returning id`, [m.org])).rows[0].id;
  const pi = await personne(m.org, A, { compte: sansUrl });
  await traiterTailleLinkedIn(deps(pilote(normal)), job(m.org));
  const ai = (await q(`select * from accounts where id = $1`, [sansUrl])).rows[0];
  check('3a. A1 : le compte sans adresse reste intact (aucune colonne de taille, pas d identifiant, pas d adresse)', ai.linkedin_company_id === null && ai.linkedin_url === null && ai.taille_statut === null && ai.taille_motif === null && ai.taille_tranche_min === null && ai.commerciaux_linkedin === null && ai.taille_mesuree_le === null);
  check('3b. le contact garde son compte', (await contact(pi.c)).account_id === sansUrl);
  const ents = (await comptes(m.org)).filter((x) => x.linkedin_company_id === '7001');
  check('3c. un compte d entreprise DISTINCT porte la mesure (95 commerciaux, mesuree)', ents.length === 1 && ents[0].id !== sansUrl && ents[0].commerciaux_linkedin === 95 && ents[0].taille_statut === 'mesuree');
  check('3c2. la decision est prise : signal resolu, fiche du contact « mesuree »', (await signal(pi.s)).taille_resolue_le !== null && (await contact(pi.c)).taille_statut === 'mesuree');

  // (i bis) A1 : compte dont l adresse designe LA MEME page : il porte la mesure, le contact le garde
  const mm = await monde();
  const Amm = await source(mm.org, { taille: { categories: ['eti'] } });
  const memePage = (await q(`insert into accounts (organization_id, name, linkedin_url) values ($1,'Meme page','https://www.linkedin.com/company/entreprise-fictive-7001/') returning id`, [mm.org])).rows[0].id;
  const pmm = await personne(mm.org, Amm, { compte: memePage });
  await traiterTailleLinkedIn(deps(pilote(normal)), job(mm.org));
  const amm = (await q(`select * from accounts where id = $1`, [memePage])).rows[0];
  check('3c3. A1 : compte de la meme page : il recoit identifiant et mesure, aucun autre compte cree', amm.linkedin_company_id === '7001' && amm.commerciaux_linkedin === 95 && amm.taille_statut === 'mesuree' && (await comptes(mm.org)).length === 1);
  check('3c4. et le contact le garde', (await contact(pmm.c)).account_id === memePage);

  // (ii) compte d une AUTRE page entreprise : jamais touche, le contact ne bouge pas ; la mesure va sur le compte de l entreprise
  const m2 = await monde();
  const A2 = await source(m2.org, { taille: { categories: ['eti'] } });
  const autre = (await q(`insert into accounts (organization_id, name, linkedin_url) values ($1,'Autre','https://www.linkedin.com/company/une-autre-page/') returning id`, [m2.org])).rows[0].id;
  const pii = await personne(m2.org, A2, { compte: autre });
  await traiterTailleLinkedIn(deps(pilote(normal)), job(m2.org));
  const aa = (await q(`select * from accounts where id = $1`, [autre])).rows[0];
  check('3d. le compte d une autre page n est pas touche', aa.linkedin_company_id === null && aa.taille_statut === null);
  check('3e. le contact garde son compte (non rattache a la mesure)', (await contact(pii.c)).account_id === autre);
  const c2 = await comptes(m2.org);
  check('3f. la mesure vit sur le compte de l entreprise, cree', c2.length === 2 && c2.some((x) => x.linkedin_company_id === '7001' && x.taille_statut === 'mesuree'));
  check('3g. la fiche du contact dit « mesuree »', (await contact(pii.c)).taille_statut === 'mesuree');

  // (iii) un compte porte deja l entreprise, mesure perimee (100 jours) : on conflict, pas de doublon, remesure
  const m3 = await monde();
  const A3 = await source(m3.org, { taille: { categories: ['eti'] } });
  await q(`insert into accounts (organization_id, name, linkedin_company_id, taille_statut, taille_tranche_min, taille_tranche_max, commerciaux_linkedin, taille_mesuree_le)
           values ($1,'Ancienne','7001','mesuree',1,10,2, now() - interval '100 days')`, [m3.org]);
  const piii = await personne(m3.org, A3);
  const pl3 = pilote(normal);
  await traiterTailleLinkedIn(deps(pl3), job(m3.org));
  const c3 = await comptes(m3.org);
  check('3h. on conflict : toujours UN compte, remesure (201-500, 95), plus de 90 jours donc comptage refait', c3.length === 1 && c3[0].taille_tranche_min === 201 && c3[0].commerciaux_linkedin === 95 && nbComptage(pl3) === 1);
  check('3i. le contact sans compte est rattache a ce compte', (await contact(piii.c)).account_id === c3[0].id);

  // (iv) deux organisations, meme entreprise : deux comptes, un par organisation
  const m4 = await monde();
  const A4 = await source(m4.org, { taille: { categories: ['eti'] } });
  await personne(m4.org, A4);
  await traiterTailleLinkedIn(deps(pilote(normal)), job(m4.org));
  check('3j. une autre organisation mesure la meme entreprise : son propre compte, rien d emprunte', (await comptes(m4.org)).length === 1 && (await comptes(m.org)).filter((x) => x.linkedin_company_id === '7001').length === 1);

  // (v) URN : le nom public est resolu par une navigation tracee
  const m5 = await monde();
  const A5 = await source(m5.org, { taille: { categories: ['eti'] } });
  await personne(m5.org, A5, { url: 'https://www.linkedin.com/in/ACoAAfictif123' });
  const pl5 = pilote(normal);
  await traiterTailleLinkedIn(deps(pl5), job(m5.org));
  check('3k. une adresse a URN : une navigation de resolution, puis l employeur lu sur le nom public', pl5.navigations.some((u) => u.includes('ACoAAfictif123')) && pl5.appels[0].includes('nom-public-fictif'), pl5.appels[0]);
  { const rq5 = await requetes(m5.org); check('3l. A4 : la resolution est tracee resolution_profil (1) ; employeur et comptage restent taille (2)', rq5.filter((r) => r.kind === 'resolution_profil').length === 1 && rq5.filter((r) => r.kind === 'taille').length === 2); }
}

async function homonymesDeNom() {
  console.log('3bis. C1 : un compte du meme nom sans siren ne bloque pas la file (index nom unique)');
  const NOM = 'Entreprise fictive 7001';
  // (a) le contact est rattache a un compte homonyme sans adresse : adopte, aucun autre compte, le contact le garde
  const ma = await monde();
  const Aa = await source(ma.org, { taille: { categories: ['eti'] } });
  const homA = (await q(`insert into accounts (organization_id, name) values ($1,$2) returning id`, [ma.org, NOM])).rows[0].id;
  const pa = await personne(ma.org, Aa, { compte: homA });
  await traiterTailleLinkedIn(deps(pilote(normal)), job(ma.org));
  const ca = await comptes(ma.org);
  check('C1a. compte homonyme sans adresse du contact : adopte (identifiant, mesure), aucun autre compte', ca.length === 1 && ca[0].id === homA && ca[0].linkedin_company_id === '7001' && ca[0].commerciaux_linkedin === 95 && ca[0].taille_statut === 'mesuree');
  check('C1a2. le contact le garde, signal resolu', (await contact(pa.c)).account_id === homA && (await signal(pa.s)).taille_resolue_le !== null);
  // (b) contact sans compte, homonyme sans adresse : adopte, contact rattache
  const mb = await monde();
  const Ab = await source(mb.org, { taille: { categories: ['eti'] } });
  const homB = (await q(`insert into accounts (organization_id, name) values ($1,$2) returning id`, [mb.org, NOM.toUpperCase()])).rows[0].id;
  const pb = await personne(mb.org, Ab);
  await traiterTailleLinkedIn(deps(pilote(normal)), job(mb.org));
  const cb = await comptes(mb.org);
  check('C1b. homonyme (casse differente) adopte, aucun autre compte, contact rattache', cb.length === 1 && cb[0].id === homB && cb[0].linkedin_company_id === '7001' && (await contact(pb.c)).account_id === homB);
  // (c) homonyme portant une AUTRE page : nouveau compte au nom desambigue, homonyme intact
  const mc = await monde();
  const Ac = await source(mc.org, { taille: { categories: ['eti'] } });
  const homC = (await q(`insert into accounts (organization_id, name, linkedin_url, linkedin_company_id) values ($1,$2,'https://www.linkedin.com/company/une-autre-page/','9999') returning id`, [mc.org, NOM])).rows[0].id;
  const pc = await personne(mc.org, Ac);
  await traiterTailleLinkedIn(deps(pilote(normal)), job(mc.org));
  const cc = await comptes(mc.org);
  const hc = cc.find((x) => x.id === homC);
  const nouveau = cc.find((x) => x.linkedin_company_id === '7001');
  check('C1c. vrai homonyme intact', hc.linkedin_company_id === '9999' && hc.taille_statut === null && hc.name === NOM);
  check('C1c2. nouveau compte au nom desambigue, mesure ecrite, contact rattache', cc.length === 2 && nouveau !== undefined && nouveau.name === `${NOM} (LinkedIn 7001)` && nouveau.commerciaux_linkedin === 95 && (await contact(pc.c)).account_id === nouveau.id);
  // (d) un compte porte deja ce meme identifiant : le on conflict s applique
  const md = await monde();
  const Ad = await source(md.org, { taille: { categories: ['eti'] } });
  await q(`insert into accounts (organization_id, name, linkedin_company_id) values ($1,$2,'7001')`, [md.org, NOM]);
  await personne(md.org, Ad);
  await traiterTailleLinkedIn(deps(pilote(normal)), job(md.org));
  check('C1d. meme identifiant : un seul compte, mesure ecrite (on conflict)', (await comptes(md.org)).length === 1 && (await comptes(md.org))[0].taille_statut === 'mesuree');
}

async function erreurPropreAUnePersonne() {
  console.log('3ter. I1 : une erreur de contrainte propre a une personne ne bloque pas la file');
  const m = await monde();
  const A = await source(m.org, { taille: { categories: ['eti'] } });
  // Homonyme d une AUTRE page ET compte deja au nom desambigue : l insertion leve 23505 pour chaque personne.
  await q(`insert into accounts (organization_id, name, linkedin_company_id) values ($1,'Entreprise fictive 7001','9999')`, [m.org]);
  await q(`insert into accounts (organization_id, name) values ($1,'Entreprise fictive 7001 (LinkedIn 7001)')`, [m.org]);
  const p1 = await personne(m.org, A);
  const p2 = await personne(m.org, A);
  await traiterTailleLinkedIn(deps(pilote(normal)), job(m.org));
  const s1 = await signal(p1.s);
  const s2 = await signal(p2.s);
  check('I1a. chaque personne a consomme UNE tentative (la seconde n est pas laissee de cote par un break)', s1.taille_tentatives === 1 && s2.taille_tentatives === 1, `${s1.taille_tentatives}/${s2.taille_tentatives}`);
  check('I1b. aucune n est resolue a tort', s1.taille_resolue_le === null && s2.taille_resolue_le === null);
}

async function comptageIllisible() {
  console.log('4. comptage illisible : suspendu, jamais d ecart, une notification par jour');
  const m = await monde();
  const A = await source(m.org, { taille: { minCommerciaux: 1000 } });
  const p1 = await personne(m.org, A);
  const pl = pilote(sansComptage);
  const b = await traiterTailleLinkedIn(deps(pl), job(m.org));
  const c = (await comptes(m.org))[0];
  check('4a. compte ecrit avec commerciaux nul et motif comptage_illisible, tranche conservee', c.commerciaux_linkedin === null && c.taille_motif === 'comptage_illisible' && c.taille_tranche_min === 201 && c.taille_statut === 'mesuree');
  check('4b. personne GARDEE malgre un minimum de 1000 commerciaux, signal resolu', (await contact(p1.c)) !== undefined && (await signal(p1.s)).taille_resolue_le !== null);
  check('4c. le bilan compte le comptage illisible', b.comptagesIllisibles === 1);
  check('4d. une notification par membre', (await notifs(m.org)) === 1);
  // meme jour, nouvelle personne : le compte n est pas « frais » (motif non nul), il est recompte, echoue, et NE renotifie PAS
  const p2 = await personne(m.org, A, { url: 'https://www.linkedin.com/in/deuxieme' });
  const pl2 = pilote(sansComptage);
  await traiterTailleLinkedIn(deps(pl2), job(m.org));
  check('4e. un deuxieme passage le meme jour : le comptage est retente (mesure non cachee)', nbComptage(pl2) === 1);
  check('4f. ... et aucune seconde notification', (await notifs(m.org)) === 1);
  check('4g. la deuxieme personne est gardee aussi', (await signal(p2.s)).taille_resolue_le !== null);
  // la veille : une notification de la veille ne compte pas, on notifie a nouveau
  await q(`update notifications set sent_at = (date_trunc('day', now() at time zone 'Europe/Paris') at time zone 'Europe/Paris') - interval '1 minute' where organization_id = $1`, [m.org]);
  await personne(m.org, A, { url: 'https://www.linkedin.com/in/troisieme' });
  await traiterTailleLinkedIn(deps(pilote(sansComptage)), job(m.org));
  check('4h. une notification posee une minute avant minuit (Paris) ne compte pas pour aujourd hui : on notifie', (await notifs(m.org)) === 2);
  // une autre organisation n est pas freinee par la notification de la premiere
  const m2 = await monde();
  const A2 = await source(m2.org, { taille: { minCommerciaux: 1000 } });
  await personne(m2.org, A2);
  await traiterTailleLinkedIn(deps(pilote(sansComptage)), job(m2.org));
  check('4i. la notification du jour est PAR organisation', (await notifs(m2.org)) === 1);
  // un comptage lu apres coup remplace le compte (mesure complete) et redevient cachable
  const A3 = await source(m.org, { taille: { minCommerciaux: 1000 } });
  const p4 = await personne(m.org, A3, { url: 'https://www.linkedin.com/in/quatrieme' });
  await traiterTailleLinkedIn(deps(pilote(normal)), job(m.org));
  const c2 = (await comptes(m.org))[0];
  check('4j. quand le comptage repond a nouveau : 95 commerciaux, motif efface, et 95 < 1000 ecarte la personne', c2.commerciaux_linkedin === 95 && c2.taille_motif === null && (await signal(p4.s)) === undefined);
}

async function plafondEtFenetre() {
  console.log('5. plafond horaire, plage horaire, tentatives');
  const m = await monde();
  const A = await source(m.org, { taille: { categories: ['eti'] } });
  const p1 = await personne(m.org, A);
  await q(`insert into linkedin_requetes (organization_id, source_run_id, kind) select $1, $2, 'profil' from generate_series(1, 60)`, [m.org, A.run]);
  const pl = pilote(normal);
  const b = await traiterTailleLinkedIn(deps(pl), job(m.org));
  const s = await signal(p1.s);
  check('5a. plafond de l heure atteint : aucune requete, aucune navigation', pl.appels.length === 0 && pl.navigations.length === 0);
  check('5b. aucune tentative consommee, signal non resolu', s.taille_tentatives === 0 && s.taille_resolue_le === null);
  check('5c. reportees dit 1', b.reportees === 1, JSON.stringify(b));
  await q(`delete from linkedin_requetes where organization_id = $1`, [m.org]);
  const pl2 = pilote(normal);
  await traiterTailleLinkedIn(deps(pl2), job(m.org));
  check('5d. le plafond libere (les traces sortent de l heure), la mesure part', pl2.appels.length === 2 && (await signal(p1.s)).taille_resolue_le !== null);

  // plage horaire : fenetre qui exclut l heure courante a Paris
  const h = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Europe/Paris' }).formatToParts(new Date()).find((x) => x.type === 'hour').value);
  const fenetre = h <= 20 ? [h + 1, h + 2] : [h - 3, h - 2];
  const mh = await monde({ heures: fenetre });
  const Ah = await source(mh.org, { taille: { categories: ['eti'] } });
  const ph = await personne(mh.org, Ah);
  const plh = pilote(normal);
  await traiterTailleLinkedIn(deps(plh), job(mh.org));
  const sh = await signal(ph.s);
  check('5e. hors de la plage horaire : aucune requete, aucune tentative', plh.appels.length === 0 && sh.taille_tentatives === 0 && sh.taille_resolue_le === null);

  // tentatives : trois echecs, puis inconnue / mesure_impossible
  const mt = await monde();
  const At = await source(mt.org, { taille: { categories: ['eti'] } });
  const compteExistant = (await q(`insert into accounts (organization_id, name) values ($1,'Connu') returning id`, [mt.org])).rows[0].id;
  const pt = await personne(mt.org, At, { compte: compteExistant });
  const echec = () => pilote(() => GARBAGE);
  await traiterTailleLinkedIn(deps(echec()), job(mt.org));
  let st = await signal(pt.s);
  check('5f. premier echec : une tentative, non resolu', st.taille_tentatives === 1 && st.taille_resolue_le === null);
  await traiterTailleLinkedIn(deps(echec()), job(mt.org));
  st = await signal(pt.s);
  check('5g. deuxieme echec : deux tentatives, non resolu', st.taille_tentatives === 2 && st.taille_resolue_le === null);
  await traiterTailleLinkedIn(deps(echec()), job(mt.org));
  st = await signal(pt.s);
  const ct = await contact(pt.c);
  const at = (await q(`select * from accounts where id = $1`, [compteExistant])).rows[0];
  check('5h. troisieme echec : resolu, contact inconnue / mesure_impossible, et le compte n est JAMAIS touche (motif de personne)', st.taille_resolue_le !== null && ct.taille_statut === 'inconnue' && ct.taille_motif === 'mesure_impossible' && at.taille_statut === null && at.taille_motif === null);
  check('5i. la personne est gardee (contact present)', ct !== undefined);

  // friction : arrete le passage sans tentative
  const mf = await monde();
  const Af = await source(mf.org, { taille: { categories: ['eti'] } });
  const pf1 = await personne(mf.org, Af);
  const pf2 = await personne(mf.org, Af, { url: 'https://www.linkedin.com/in/deux' });
  const plf = pilote(() => ({ statut: 403, corps: '' }));
  await traiterTailleLinkedIn(deps(plf), job(mf.org));
  check('5j. un 403 : une seule requete, aucune tentative sur personne', plf.appels.length === 1 && (await signal(pf1.s)).taille_tentatives === 0 && (await signal(pf2.s)).taille_tentatives === 0);
  check('5k. un cookie refuse bloque la session', (await q(`select status from linkedin_server_sessions where organization_id = $1`, [mf.org])).rows[0].status === 'bloquee');

  // session absente / bloquee : rien ne part
  const pl3 = pilote(normal);
  await personne(mf.org, Af, { url: 'https://www.linkedin.com/in/trois' });
  await traiterTailleLinkedIn(deps(pl3), job(mf.org));
  check('5l. session bloquee : aucune requete', pl3.appels.length === 0);
}

async function perimeSansRequete() {
  console.log('6. notee il y a plus de 5 jours : inconnue, sans aucune requete');
  const m = await monde();
  const A = await source(m.org, { taille: { categories: ['eti'] } });
  const compte = (await q(`insert into accounts (organization_id, name) values ($1,'Connu') returning id`, [m.org])).rows[0].id;
  const mesure = (await q(`insert into accounts (organization_id, name, taille_statut, taille_mesuree_le) values ($1,'Deja mesure','mesuree', now()) returning id`, [m.org])).rows[0].id;
  const vieux = await personne(m.org, A, { scoredIl: '6 days', compte });
  await q(`update signals set taille_tentatives = 1 where id = $1`, [vieux.s]); // une mesure a ete tentee : « mesure impossible » est exact
  const vieux2 = await personne(m.org, A, { scoredIl: '6 days', url: 'https://www.linkedin.com/in/v2', compte: mesure });
  const recent = await personne(m.org, A, { scoredIl: '4 days', url: 'https://www.linkedin.com/in/recent' });
  const pl = pilote(normal);
  const d = deps(pl);
  const b = await traiterTailleLinkedIn(d, job(m.org));
  const c = await contact(vieux.c);
  check('6a. la personne perimee est resolue, contact inconnue / mesure_impossible', (await signal(vieux.s)).taille_resolue_le !== null && c.taille_statut === 'inconnue' && c.taille_motif === 'mesure_impossible');
  check('6b. A1 : aucun compte n est touche par un motif de personne (le compte sans mesure reste nul, le mesure reste mesure)', (await q(`select taille_statut from accounts where id = $1`, [compte])).rows[0].taille_statut === null && (await q(`select taille_statut from accounts where id = $1`, [mesure])).rows[0].taille_statut === 'mesuree');
  check('6c. la personne perimee n a coute AUCUNE requete (seule la recente est mesuree : 2 requetes)', pl.appels.length === 2 && (await signal(vieux2.s)).taille_resolue_le !== null && (await signal(recent.s)).taille_resolue_le !== null, `${pl.appels.length}`);
  const c2 = await contact(vieux2.c);
  check('6c2. A3 : la personne perimee SANS aucune tentative est liberee, sans rien ecrire sur sa fiche', c2.taille_statut === null && c2.taille_motif === null);
  check('6d. bilan : 1 inconnue (celle qui avait une tentative), 1 mesuree', b.inconnues === 1 && b.mesurees === 1, JSON.stringify(b));
  // meme sans session ni plage : l expiration est du SQL pur, elle ne depend de rien de LinkedIn
  const m2 = await monde({ heures: [0, 1] });
  await q(`update linkedin_server_sessions set status = 'bloquee', blocked_reason = 'defi', blocked_at = now() where organization_id = $1`, [m2.org]);
  const A2 = await source(m2.org, { taille: { categories: ['eti'] } });
  const v = await personne(m2.org, A2, { scoredIl: '9 days' });
  await traiterTailleLinkedIn(deps(pilote(normal), { maintenant: () => new Date() }), job(m2.org));
  check('6e. session bloquee : une personne perimee est quand meme liberee', (await signal(v.s)).taille_resolue_le !== null);
  // borne par passage
  const m3 = await monde();
  const A3 = await source(m3.org, { taille: { categories: ['eti'] } });
  for (let i = 0; i < 12; i += 1) await personne(m3.org, A3, { url: `https://www.linkedin.com/in/lot-${i}` });
  const pl3 = pilote(normal);
  await traiterTailleLinkedIn(deps(pl3), job(m3.org));
  const restants = (await q(`select count(*)::int n from signals where organization_id = $1 and taille_resolue_le is null`, [m3.org])).rows[0].n;
  check('6f. au plus 10 personnes par passage : 2 restent pour le suivant', restants === 2, `${restants}`);
}

async function reglagePoseApresCoup() {
  console.log('7. A3 : poser un reglage ne rattrape pas l historique');
  const m = await monde();
  const A = await source(m.org, { taille: { categories: ['eti'] } });
  const inscrit = await personne(m.org, A, { scoredIl: '2 hours', url: 'https://www.linkedin.com/in/inscrit-fictif' });
  const camp = (await q(`insert into campaigns (organization_id, name) values ($1,'C') returning id`, [m.org])).rows[0].id;
  await q(`insert into enrollments (organization_id, campaign_id, contact_id, signal_id) values ($1,$2,$3,$4)`, [m.org, camp, inscrit.c, inscrit.s]);
  const vieux = await personne(m.org, A, { scoredIl: '10 days', url: 'https://www.linkedin.com/in/vieux-fictif' });
  const pl = pilote(normal);
  let ouvert = 0;
  const d = deps(pl);
  d.ouvrirNavigateur = async () => ((ouvert += 1), pl.p);
  const b = await traiterTailleLinkedIn(d, job(m.org));
  check('7a. zero requete, navigateur jamais ouvert', pl.appels.length === 0 && ouvert === 0, `${pl.appels.length}`);
  check('7b. les deux signaux sont resolus', (await signal(inscrit.s)).taille_resolue_le !== null && (await signal(vieux.s)).taille_resolue_le !== null);
  check('7c. aucun contact marque (ni l inscrit, ni le qualifie de 10 jours sans tentative)', (await contact(inscrit.c)).taille_statut === null && (await contact(vieux.c)).taille_statut === null);
  check('7d. aucun compte cree, bilan a zero', (await comptes(m.org)).length === 0 && b.inconnues === 0 && b.mesurees === 0, JSON.stringify(b));
}

async function visitesDeLaSemaine() {
  console.log('8. A4 : la resolution d URN respecte le plafond hebdomadaire de visites');
  const m = await monde();
  const A = await source(m.org, { taille: { categories: ['eti'] } });
  const urn = await personne(m.org, A, { url: 'https://www.linkedin.com/in/ACoAAfictif123' });
  // Plafond par defaut : 100 visites de profil par semaine glissante.
  await q(`insert into linkedin_requetes (organization_id, kind, requested_at) select $1, 'resolution_profil', now() - interval '2 days' from generate_series(1, 100)`, [m.org]);
  const pl = pilote(normal);
  const b = await traiterTailleLinkedIn(deps(pl), job(m.org));
  check('8a. plafond de la semaine atteint : aucune navigation, aucune requete, personne reportee', pl.navigations.length === 0 && pl.appels.length === 0 && b.reportees === 1, JSON.stringify(b));
  check('8b. aucune tentative consommee, signal non resolu', (await signal(urn.s)).taille_tentatives === 0 && (await signal(urn.s)).taille_resolue_le === null);
  await q(`delete from linkedin_requetes where organization_id = $1`, [m.org]);
  const pl2 = pilote(normal);
  await traiterTailleLinkedIn(deps(pl2), job(m.org));
  const rq = await q(`select kind, source_run_id from linkedin_requetes where organization_id = $1`, [m.org]);
  check('8c. sous le plafond : la resolution est tracee resolution_profil SANS passage, employeur et comptage tracees taille', rq.rows.filter((r) => r.kind === 'resolution_profil' && r.source_run_id === null).length === 1 && rq.rows.filter((r) => r.kind === 'taille').length === 2, JSON.stringify(rq.rows));
}

async function changementDePosteDejaProspecte() {
  console.log('9. un contact deja inscrit sous un AUTRE signal (changement de poste) est mesure');
  const m = await monde();
  const A = await source(m.org, { taille: { categories: ['eti'] } });
  // L ancien signal : la personne a ete prospectee, l inscription porte CE signal
  const ancien = await personne(m.org, A, { scoredIl: '30 days', url: 'https://www.linkedin.com/in/change-de-poste-fictif' });
  await q(`update signals set taille_resolue_le = now() - interval '29 days' where id = $1`, [ancien.s]);
  const camp = (await q(`insert into campaigns (organization_id, name) values ($1,'Ancienne') returning id`, [m.org])).rows[0].id;
  await q(`insert into enrollments (organization_id, campaign_id, contact_id, signal_id, status) values ($1,$2,$3,$4,'completed')`, [m.org, camp, ancien.c, ancien.s]);
  // Le changement de poste reaffecte le signal du contact (post-engagement.ts), comme en production
  const nouveau = await personne(m.org, A, { kind: 'job_change', scoredIl: '1 hour', url: null });
  await q(`delete from contacts where id = $1`, [nouveau.c]);
  await q(`update contacts set source_signal_id = $2 where id = $1`, [ancien.c, nouveau.s]);
  const pl = pilote(normal);
  const b = await traiterTailleLinkedIn(deps(pl), job(m.org));
  check('9a. le nouveau signal est MESURE (requetes envoyees), pas resolu comme de l historique', pl.appels.length === 2 && b.mesurees === 1 && (await signal(nouveau.s)).taille_resolue_le !== null, `${pl.appels.length} ${JSON.stringify(b)}`);
  check('9b. la fiche du contact porte la mesure', (await contact(ancien.c)).taille_statut === 'mesuree');
}

async function main() {
  await jouer(selection, mesureUpsertRattachement, rattachementDesComptes, homonymesDeNom, erreurPropreAUnePersonne, comptageIllisible, plafondEtFenetre, perimeSansRequete, reglagePoseApresCoup, visitesDeLaSemaine, changementDePosteDejaProspecte);
  await pool.end();
  console.log(failures === 0 ? 'TOUS LES CONTROLES PASSENT' : `${failures} CONTROLE(S) EN ECHEC`);
  process.exit(failures === 0 ? 0 : 1);
}
main();
