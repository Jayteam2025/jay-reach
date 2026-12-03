// Ajout manuel de leads, tache 4 : execution REELLE, sur Postgres, de `traiterAjoutManuelLinkedIn` et
// `enqueueAjoutManuelLinkedIn`. Aucune requete de production n'est recopiee ; le pilote est factice (pages de profil
// et reponses de taille anonymisees), rien ne part vers LinkedIn.
//
// Mutations qui font rougir :
//   1. ajout-manuel-linkedin.ts : retirer `and organization_id = $2` de `jr:ajout_manuel_contact` -> 7a rougit ;
//   2. retirer le `savepoint` / `rollback to savepoint` : 6b rougit (un signal reste apres un refus) ;
//   3. remplacer `status = 'enrolled'` du signal par 'new' : 1e rougit ;
//   4. retirer `external_id` `manual:` ou l'`on conflict` du signal : 1g rougit (re-execution) ;
//   5. retirer la garde de budget (`visites + 2 > plafond - reserve`) : 4a rougit ;
//   6. remplacer le `case when btrim(...)` de la completion par une ecriture directe : 3c rougit ;
//   7. retirer `rattacherSignalAuPost` : 1b, 1c et 2a rougissent.
import { readFileSync } from 'node:fs';
import pg from 'pg';
import {
  activerSessionLinkedIn,
  enqueueAjoutManuelLinkedIn,
  envoiRetenuParUnPost,
  fichesARattraper,
  listerPostsDeCampagne,
  sourceManuelleDeCampagne,
  tickDueEnrollments,
  traiterAjoutManuelLinkedIn,
  validerPost,
} from './_ajout-manuel-linkedin-bundle.mjs';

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
const URL_POST = 'https://www.linkedin.com/feed/update/urn:li:activity:7271000000000099999/';
const ACCROCHE_URL = 'Bonjour, je vous ai vu reagir a ce post : {{post_url}}.';

/** Une page de profil dans la forme reelle (cf. profils.test.ts), pour `lireProfilCourant`. */
const pageProfil = (nom, intitule) => {
  const carte = 'com.linkedin.sdui.profile.card.refACoAAExemple';
  return (
    `<html><head><title>${nom} | LinkedIn</title></head><body>` +
    `<div class="a" id="${carte}Topcard" componentkey="${carte}Topcard"><div><h2 class="b">${nom}</h2></div>` +
    `<p class="c">· 3e<!-- --></p><p class="c">${intitule}</p><p class="c">Entreprise fictive</p></div>` +
    `<div id="${carte}Activity" componentkey="${carte}Activity"><p>Activite</p></div></body></html>`
  );
};

/** Un pilote factice. `profil` : 'ok' | '404'. Garde la liste des requetes. */
function pilote(profil = 'ok') {
  const appels = [];
  let courante = 'about:blank';
  return {
    appels,
    p: {
      aller: async (u) => { courante = u; },
      url: async () => courante,
      fermer: async () => undefined,
      requete: async (url) => {
        appels.push(url);
        if (url.includes('positionGroups')) return EMPLOYEUR;
        if (profil === '404') return { statut: 404, corps: '' };
        return { statut: 200, corps: pageProfil('Jean Test Exemple', 'Directeur commercial') };
      },
    },
  };
}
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
async function monde({ session = true } = {}) {
  seq += 1;
  const n = `${Date.now().toString(36)}${seq}`;
  const org = (await q(`insert into organizations (name, slug) values ($1, $2) returning id`, [`Org ${n}`, `org-${n}`])).rows[0].id;
  const user = (await q(`insert into auth.users (id, email) values (gen_random_uuid(), $1) returning id`, [`u${n}@test.local`])).rows[0].id;
  await q(`insert into memberships (organization_id, user_id, role) values ($1, $2, 'admin')`, [org, user]);
  const ctx = { ex: pool, organisationId: org, utilisateurId: user, role: 'admin' };
  if (session) await activerSessionLinkedIn({ ex: pool, organisationId: org, utilisateurId: null, role: null }, IP);
  await q(`insert into linkedin_settings (organization_id, send_from_hour, send_to_hour) values ($1, 0, 24)
           on conflict (organization_id) do update set send_from_hour = 0, send_to_hour = 24`, [org]);
  const persona = (await q(`insert into personas (organization_id, name, scoring_prompt) values ($1, 'P', 'x') returning id`, [org])).rows[0].id;
  const campagne = (await q(`insert into campaigns (organization_id, name, status, entry_rules) values ($1, 'C', 'active', $2::jsonb) returning id`, [org, JSON.stringify({ personas: [persona] })])).rows[0].id;
  const manuelle = await sourceManuelleDeCampagne(ctx, campagne);
  return { org, user, ctx, campagne, manuelle };
}
async function etape(m, corps) {
  const g = (await q(`insert into message_templates (organization_id, name, channel, locale, body) values ($1, 'Modele', 'linkedin_message', 'fr', $2) returning id`, [m.org, corps])).rows[0].id;
  await q(`insert into sequence_steps (campaign_id, position, channel, template_parent_id) values ($1, 0, 'linkedin_message', $2)`, [m.campagne, g]);
}
let ext = 0;
async function contact(m, o = {}) {
  ext += 1;
  return (await q(
    `insert into contacts (organization_id, first_name, last_name, linkedin_url, status) values ($1, $2, $3, $4, $5) returning id`,
    [m.org, o.prenom ?? null, o.nom ?? null, o.url ?? `https://www.linkedin.com/in/personne-fictive-${ext}`, o.status ?? 'active'],
  )).rows[0].id;
}
async function demande(m, o = {}) {
  return (await q(
    `insert into ajouts_manuels (organization_id, campaign_id, contact_id, list_id, linkedin_url, post_url, lire_profil)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [o.org ?? m.org, m.campagne, o.contactId ?? null, o.listId ?? null, o.url ?? null, o.post ?? null, o.lire ?? false],
  )).rows[0].id;
}
const dem = async (id) => (await q(`select * from ajouts_manuels where id = $1`, [id])).rows[0];
const inscriptions = async (org) => (await q(`select * from enrollments where organization_id = $1`, [org])).rows;
const job = (org) => ({ organizationId: org });

async function postAvecAccroche() {
  console.log('1. une demande avec un post : fiche, signal, inscription avec signal_id');
  const m = await monde();
  await etape(m, ACCROCHE_URL);
  const c = await contact(m, { prenom: 'Alice' });
  const id = await demande(m, { contactId: c, post: URL_POST });
  const pl = pilote();
  const b = await traiterAjoutManuelLinkedIn(deps(pl), job(m.org));
  const d = await dem(id);
  const ins = await inscriptions(m.org);
  const sig = (await q(`select * from signals where organization_id = $1`, [m.org])).rows;
  const fiche = (await q(`select * from linkedin_posts where organization_id = $1`, [m.org])).rows;
  check('1a. la demande passe inscrit, motif nul', d.status === 'inscrit' && d.motif === null && b.inscrits === 1, JSON.stringify(b));
  check('1b. une inscription, portant le signal_id', ins.length === 1 && sig.length === 1 && ins[0].signal_id === sig[0].id);
  check('1c. le signal est rattache a la fiche du post, de source manuelle', fiche.length === 1 && sig[0].linkedin_post_id === fiche[0].id && sig[0].source_id === m.manuelle.sourceId);
  check('1d. external_id = manual:<demande>, kind post_engagement', sig[0].external_id === `manual:${id}` && sig[0].kind === 'post_engagement');
  check('1e. le signal est `enrolled` : ni scoring ni purge', sig[0].status === 'enrolled', sig[0].status);
  check('1f. contacts.source_signal_id pose', (await q(`select source_signal_id from contacts where id = $1`, [c])).rows[0].source_signal_id === sig[0].id);
  check('1h. fiche vide, capture_attempts a 0 (les trois essais restent a fiche-post), aucune requete LinkedIn', fiche[0].author_name === null && fiche[0].capture_attempts === 0 && pl.appels.length === 0 && fiche[0].review_status === 'pending');
  // Re-execution de la MEME demande : ni second signal ni seconde inscription.
  await q(`delete from enrollments where organization_id = $1`, [m.org]);
  await q(`update ajouts_manuels set status = 'en_attente' where id = $1`, [id]);
  await traiterAjoutManuelLinkedIn(deps(pilote()), job(m.org));
  check('1g. re-execution : un seul signal, une seule inscription, une seule fiche',
    (await q(`select count(*)::int n from signals where organization_id = $1`, [m.org])).rows[0].n === 1 &&
    (await inscriptions(m.org)).length === 1 &&
    (await q(`select count(*)::int n from linkedin_posts where organization_id = $1`, [m.org])).rows[0].n === 1);
}

async function fichesEtTick() {
  console.log('2. la fiche manuelle est rattrapee, listee ; le tick retient l envoi jusqu a validerPost');
  const m = await monde();
  await etape(m, ACCROCHE_URL);
  const c = await contact(m, { prenom: 'Alice' });
  await demande(m, { contactId: c, post: URL_POST });
  await traiterAjoutManuelLinkedIn(deps(pilote()), job(m.org));
  const fiche = (await q(`select id from linkedin_posts where organization_id = $1`, [m.org])).rows[0].id;
  const rattrape = await fichesARattraper(pool, m.org, { aRelire: 10, aRediger: 10 });
  check('2a. fichesARattraper selectionne la fiche manuelle (a relire)', rattrape.some((f) => f.id === fiche && f.a_relire === true), JSON.stringify(rattrape));
  const listes = await listerPostsDeCampagne(m.ctx, { campagneId: m.campagne });
  check('2b. listerPostsDeCampagne la liste pour cette campagne, une personne en attente ou inscrite', listes.some((p) => p.id === fiche), JSON.stringify(listes.map((p) => p.id)));
  const autre = await monde();
  check('2c. et pas pour une autre campagne', !(await listerPostsDeCampagne(autre.ctx, { campagneId: autre.campagne })).some((p) => p.id === fiche));

  const sig = (await q(`select id from signals where organization_id = $1`, [m.org])).rows[0].id;
  check('2d. envoiRetenuParUnPost retient l envoi', (await envoiRetenuParUnPost(pool, m.org, m.campagne, sig)) === true);
  await q(`update enrollments set next_action_at = now() - interval '1 minute' where organization_id = $1`, [m.org]);
  await tickDueEnrollments(pool, new Date());
  const a = (await q(`select status, block_reason from actions where organization_id = $1 order by created_at desc limit 1`, [m.org])).rows[0];
  check('2e. le tick bloque l action : post_a_relire', a?.status === 'blocked' && a?.block_reason === 'post_a_relire', JSON.stringify(a));
  await validerPost(m.ctx, { postId: fiche, campagneId: m.campagne });
  const apres = (await q(`select status, block_reason from actions where organization_id = $1 order by created_at desc limit 1`, [m.org])).rows[0];
  check('2f. validerPost relache l action', apres?.status !== 'blocked' && apres?.block_reason === null, JSON.stringify(apres));
  check('2g. et la decision ne retient plus', (await envoiRetenuParUnPost(pool, m.org, m.campagne, sig)) === false);
}

async function lectureDeProfil() {
  console.log('3. lecture de profil : contact cree sans adresse en double, completion sans ecrasement, compte de l employeur');
  const m = await monde();
  const url = 'https://www.linkedin.com/in/Jean-Test-Fictif';
  const id = await demande(m, { url, lire: true });
  const pl = pilote();
  await traiterAjoutManuelLinkedIn(deps(pl), job(m.org));
  const d = await dem(id);
  const cs = (await q(`select * from contacts where organization_id = $1`, [m.org])).rows;
  check('3a. demande inscrite, contact cree en casse conservee', d.status === 'inscrit' && cs.length === 1 && cs[0].linkedin_url === url, JSON.stringify(d));
  check('3b. prenom Jean, nom « Test Exemple », intitule lu', cs[0].first_name === 'Jean' && cs[0].last_name === 'Test Exemple' && cs[0].job_title === 'Directeur commercial');
  const comptes = (await q(`select * from accounts where organization_id = $1`, [m.org])).rows;
  check('3d. le compte de l employeur est cree par sa page entreprise et rattache', comptes.length === 1 && comptes[0].linkedin_company_id === '7001' && cs[0].account_id === comptes[0].id && comptes[0].taille_motif === 'comptage_illisible', JSON.stringify(comptes));
  check('3e. la liste manuelle porte le membre ; inscription sur cette liste', (await q(`select 1 from list_members where list_id = $1 and contact_id = $2`, [m.manuelle.listId, cs[0].id])).rowCount === 1 && (await inscriptions(m.org))[0].list_id === m.manuelle.listId);
  check('3f. deux visites au plus tracees, une requete de taille', (await q(`select count(*)::int n from linkedin_requetes where organization_id = $1 and kind = 'resolution_profil'`, [m.org])).rows[0].n === 1);

  // Un champ deja rempli n'est jamais ecrase.
  const n = await monde();
  const c = await contact(n, { prenom: 'Alice', nom: null });
  const id2 = await demande(n, { contactId: c, lire: true });
  await traiterAjoutManuelLinkedIn(deps(pilote()), job(n.org));
  const lu = (await q(`select first_name, last_name, job_title from contacts where id = $1`, [c])).rows[0];
  check('3c. prenom deja rempli conserve, nom vide complete', lu.first_name === 'Alice' && lu.last_name === 'Test Exemple' && (await dem(id2)).status === 'inscrit', JSON.stringify(lu));
}

async function budget() {
  console.log('4. budget de visites : la demande n est pas touchee, repart ensuite');
  const m = await monde();
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'linkedin_visites_profil_par_semaine', '30'::jsonb)`, [m.org]);
  for (let i = 0; i < 9; i += 1) await q(`insert into linkedin_requetes (organization_id, kind) values ($1, 'resolution_profil')`, [m.org]);
  const c = await contact(m);
  const id = await demande(m, { contactId: c, lire: true });
  const pl = pilote();
  const b = await traiterAjoutManuelLinkedIn(deps(pl), job(m.org));
  const d = await dem(id);
  check('4a. visites 9 + 2 > 30 - 20 : aucune requete, demande en_attente intacte, sans motif', pl.appels.length === 0 && d.status === 'en_attente' && d.motif === null && b.reportees === 1, JSON.stringify(b));
  await q(`delete from linkedin_requetes where id in (select id from linkedin_requetes where organization_id = $1 limit 5)`, [m.org]);
  await traiterAjoutManuelLinkedIn(deps(pilote()), job(m.org));
  check('4b. des visites liberees : la demande repart au passage suivant', (await dem(id)).status === 'inscrit');
}

async function introuvableEtSession() {
  console.log('5. profil introuvable, session absente');
  const m = await monde();
  const url = 'https://www.linkedin.com/in/inconnu-fictif';
  const id = await demande(m, { url, lire: true });
  await traiterAjoutManuelLinkedIn(deps(pilote('404')), job(m.org));
  const d = await dem(id);
  check('5a. 404 : echec / profil_introuvable', d.status === 'echec' && d.motif === 'profil_introuvable', JSON.stringify(d));
  check('5b. personne n est inscrit a moitie : ni contact, ni inscription', (await inscriptions(m.org)).length === 0 && (await q(`select 1 from contacts where organization_id = $1`, [m.org])).rowCount === 0);

  const s = await monde({ session: false });
  const c = await contact(s);
  const id2 = await demande(s, { contactId: c, lire: true });
  const pl = pilote();
  await traiterAjoutManuelLinkedIn(deps(pl), job(s.org));
  const d2 = await dem(id2);
  check('5c. session absente : en_attente, motif session_absente, aucune requete', d2.status === 'en_attente' && d2.motif === 'session_absente' && pl.appels.length === 0, JSON.stringify(d2));
  await activerSessionLinkedIn({ ex: pool, organisationId: s.org, utilisateurId: null, role: null }, IP);
  await traiterAjoutManuelLinkedIn(deps(pilote()), job(s.org));
  const d3 = await dem(id2);
  check('5d. session retablie : la demande est traitee, le motif s efface', d3.status === 'inscrit' && d3.motif === null, JSON.stringify(d3));
}

async function refusDeLaGarde() {
  console.log('6. la garde refuse : refuse + motif, rien ne reste du signal');
  const m = await monde();
  await etape(m, ACCROCHE_URL);
  const c = await contact(m, { prenom: 'Alice', status: 'do_not_contact' });
  const id = await demande(m, { contactId: c, post: URL_POST });
  await traiterAjoutManuelLinkedIn(deps(pilote()), job(m.org));
  const d = await dem(id);
  check('6a. refuse / ne_plus_contacter', d.status === 'refuse' && d.motif === 'ne_plus_contacter', JSON.stringify(d));
  check('6b. aucun signal, aucune inscription, source_signal_id intact', (await q(`select 1 from signals where organization_id = $1`, [m.org])).rowCount === 0 && (await inscriptions(m.org)).length === 0 && (await q(`select source_signal_id from contacts where id = $1`, [c])).rows[0].source_signal_id === null);
}

async function isolation() {
  console.log('7. une demande ne sort jamais de son organisation');
  const a = await monde();
  const b = await monde();
  const cB = await contact(b, { prenom: 'Bob' });
  const id = await demande(a, { contactId: cB });
  await traiterAjoutManuelLinkedIn(deps(pilote()), job(a.org));
  const d = await dem(id);
  check('7a. contact d une autre organisation : echec contact_introuvable, rien inscrit', d.status === 'echec' && d.motif === 'contact_introuvable' && (await inscriptions(b.org)).length === 0 && (await inscriptions(a.org)).length === 0, JSON.stringify(d));
  const listeB = (await q(`select id from lists where organization_id = $1 limit 1`, [b.org])).rows[0].id;
  const cA = await contact(a);
  const id2 = await demande(a, { contactId: cA, listId: listeB });
  await traiterAjoutManuelLinkedIn(deps(pilote()), job(a.org));
  const d2 = await dem(id2);
  check('7b. liste d une autre organisation : echec liste_introuvable', d2.status === 'echec' && d2.motif === 'liste_introuvable', JSON.stringify(d2));
  const idB = await demande(b, { contactId: cB });
  await traiterAjoutManuelLinkedIn(deps(pilote()), job(a.org));
  check('7c. le passage de A ne touche pas les demandes de B', (await dem(idB)).status === 'en_attente');
}

async function enfilage() {
  console.log('8. enfilage : une organisation par demande en attente');
  const m = await monde();
  const v = await monde();
  await demande(m, { contactId: await contact(m), lire: true });
  const envoyes = [];
  await enqueueAjoutManuelLinkedIn({ send: async (f, d, o) => (envoyes.push([f, d.organizationId, o.singletonKey, o.singletonSeconds]), 'id') }, pool);
  check('8a. un job pour l organisation qui attend, aucun pour l autre', envoyes.some((e) => e[1] === m.org && e[0] === 'linkedin.ajout-manuel' && e[2] === m.org) && !envoyes.some((e) => e[1] === v.org), JSON.stringify(envoyes.filter((e) => e[1] === m.org)));
}

await jouer(postAvecAccroche, fichesEtTick, lectureDeProfil, budget, introuvableEtSession, refusDeLaGarde, isolation, enfilage);
await pool.end();
console.log(failures === 0 ? 'ALL OK' : `${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);
