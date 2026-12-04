// Accroche IA, tâche 9 : exécution RÉELLE du passage à blanc sur Postgres. Les fonctions de production tournent
// telles quelles (sélection des leads, contexte virtuel, crédit, écriture du worker) ; seuls le modèle de langage
// et les fixtures sont factices.
//
// Mutations qui font rougir (chacune jouée, voir le rapport de la tâche) :
//   1. accroche-essai.ts : retirer l'écrasement `ecrire` (laisser celui de `...base`) : a1b et a5 rougissent.
//   2. accroche-essai.ts : retirer l'écrasement `relacher` : a3 et a5 rougissent (l'action bloquée repart).
//   3. accroche-essai.ts : retirer l'écrasement `terminerSansTexte` : c4 rougit.
//   4. accroche-essai.ts : retirer l'écrasement `compterTentative` : a5 rougit (le journal des requêtes voit l'update).
//   5. accroches.ts lireInscriptionsPourEssai : retirer `and ${sqlEcrivable('acc')}` : b1, b2 rougissent.
//   6. accroches.ts lireInscriptionsPourEssai : retirer `where e.organization_id = $1` : b1 rougit.
//   (La même mutation sur `e0.organization_id` de SOURCE_ESSAI est ÉQUIVALENTE : `acc.organization_id = $1` du where la double.)
import pg from 'pg';
import {
  dependancesAccrocheReelles,
  prendreCreditAnthropic,
  executerCommande,
  lireContexteEssai,
  lireInscriptionsPourEssai,
  lirePremiereEtapeAMessage,
} from './_accroche-essai-bundle.mjs';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pool.query(sql, params);
let failures = 0;
function check(label, cond, extra = '') {
  console.log(`  ${cond ? 'OK  ' : 'FAIL'} ${label}${extra ? ` — ${String(extra).slice(0, 200)}` : ''}`);
  if (!cond) failures += 1;
}
async function jouer(...sections) {
  for (const section of sections) {
    try {
      await section();
    } catch (e) {
      check(`section ${section.name} : exception, ses contrôles n'ont PAS été joués`, false, String(e?.stack ?? e));
    }
  }
}

let seq = 0;
const nouvelleOrg = async () => {
  seq += 1;
  const n = `${Date.now().toString(36)}${seq}`;
  return (await q(`insert into organizations (name, slug) values ($1, $2) returning id`, [`Org ${n}`, `org-${n}`])).rows[0].id;
};
/** Une campagne à une étape email dont le corps est `corps`. */
async function campagne(org, corps, status = 'active') {
  const c = (await q(`insert into campaigns (organization_id, name, status) values ($1, 'C', $2) returning id`, [org, status])).rows[0].id;
  const t = (await q(`insert into message_templates (organization_id, name, channel, locale, body) values ($1, 'M', 'email', 'fr', $2) returning id`, [org, corps])).rows[0].id;
  const etape = (await q(`insert into sequence_steps (campaign_id, position, channel, template_parent_id) values ($1, 0, 'email', $2) returning id`, [c, t])).rows[0].id;
  return { id: c, etape };
}
/** Un contact et son inscription, créée il y a `minutes` minutes. */
async function inscrire(org, camp, { status = 'active', minutes = 0 } = {}) {
  seq += 1;
  const contact = (
    await q(`insert into contacts (organization_id, first_name, job_title, locale, email) values ($1, 'Camille', 'Responsable logistique', 'fr', $2) returning id`, [org, `c${seq}@exemple.invalid`])
  ).rows[0].id;
  const enrollment = (
    await q(
      `insert into enrollments (organization_id, campaign_id, contact_id, status, started_at) values ($1, $2, $3, $4, now() - make_interval(mins => $5)) returning id`,
      [org, camp.id, contact, status, minutes],
    )
  ).rows[0].id;
  return { enrollment, contact, etape: camp.etape };
}
const bloquer = (org, m) =>
  q(
    `insert into actions (organization_id, enrollment_id, step_id, channel, status, block_reason, idempotency_key) values ($1,$2,$3,'email','blocked','accroche_en_attente',$4)`,
    [org, m.enrollment, m.etape, `${m.enrollment}:${m.etape}:0`],
  );

/** Instantané de tout ce que l'essai ne doit pas toucher : empreinte du contenu de chaque table, pour l'organisation. */
async function instantane(org) {
  const empreinte = async (table) =>
    (await q(`select count(*)::int as n, md5(coalesce(string_agg(to_jsonb(t)::text, '|' order by t.id), '')) as h from ${table} t where t.organization_id = $1`, [org])).rows[0];
  return { accroches: await empreinte('accroches'), actions: await empreinte('actions'), enrollments: await empreinte('enrollments'), contacts: await empreinte('contacts') };
}

const SORTIE = JSON.stringify({
  angle: 'titre',
  phrase: 'Comment organisez-vous la logistique au quotidien ?',
  faits: [{ champ: 'titre', valeur: 'Responsable logistique' }],
});
/**
 * Un pool espion : chaque requête de l'essai passe par lui avant d'atteindre la base. Un contrôle d'instantané ne voit
 * pas une écriture qui ne trouve aucune ligne à toucher (l'identifiant du job est une inscription, pas une accroche) ;
 * le journal des requêtes, lui, voit toute tentative d'écrire.
 */
const journal = [];
// Les lectures passent par un pool OUVERT EN LECTURE SEULE (comme le CLI) : une écriture oubliée échoue au lieu de passer.
const poolLecture = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2, options: '-c default_transaction_read_only=on' });
const poolEspion = { query: (sql, params) => (journal.push(String(sql)), poolLecture.query(sql, params)) };
const creditsPris = [];
// Seul le crédit Anthropic utilise le pool normal.
const poolCredit = { query: (sql, params) => (creditsPris.push(String(sql)), pool.query(sql, params)) };
const ecritures = () => journal.filter((sql) => /^\s*(insert|update|delete|with)\b/i.test(sql) || /\bfor\s+update\b/i.test(sql));

/** Les VRAIES dépendances (lectures, écritures du worker comprises) ; seul le modèle est factice. */
function depsEssai(sorties, { texte = SORTIE } = {}) {
  const base = {
    ...dependancesAccrocheReelles(poolEspion, undefined),
    prendreCredit: (org) => prendreCreditAnthropic(poolCredit, org),
    modelePour: async () => ({ modele: 'modele-test', complete: async () => ({ text: texte, usage: { input_tokens: 1, output_tokens: 1 } }) }),
    alea: () => 0.9,
  };
  return {
    ecrire: (l) => sorties.push(l),
    lireInscriptions: (org, n, campagneId) => lireInscriptionsPourEssai(poolEspion, org, n, campagneId),
    lirePremiereEtape: (org, campagneId, locale) => lirePremiereEtapeAMessage(poolEspion, org, campagneId, locale),
    lireContexteEssai: (org, id) => lireContexteEssai(poolEspion, org, id),
    base,
  };
}

async function monde() {
  const org = await nouvelleOrg();
  const avec = await campagne(org, '{{accroche_ia}} Bonjour {{prenom}}');
  const sans = await campagne(org, 'Bonjour {{prenom}}');
  const pause = await campagne(org, '{{accroche_ia}} Bonjour', 'paused');
  const recent = await inscrire(org, avec, { minutes: 1 });
  const milieu = await inscrire(org, avec, { minutes: 30 });
  const ancien = await inscrire(org, avec, { minutes: 90 });
  const exclus = {
    sansVariable: await inscrire(org, sans, { minutes: 2 }),
    arretee: await inscrire(org, avec, { status: 'stopped', minutes: 3 }),
    enPause: await inscrire(org, pause, { minutes: 4 }),
    supprime: await inscrire(org, avec, { minutes: 5 }),
  };
  await q(`insert into suppressions (organization_id, scope, value, reason) values ($1, 'email', (select email from contacts where id = $2), 'manual')`, [org, exclus.supprime.contact]);
  // Une action bloquée en attente d'une accroche, et une ligne `accroches` déjà épuisée (2 tentatives) pour `ancien`.
  await bloquer(org, recent);
  await q(`insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status, attempts) values ($1,$2,$3,$4,'pending',2)`, [org, ancien.enrollment, ancien.contact, avec.id]);
  return { org, recent, milieu, ancien, exclus };
}

async function selection() {
  console.log('\n# (b) quels leads, dans quel ordre');
  const m = await monde();
  const choisis = await lireInscriptionsPourEssai(pool, m.org, 20);
  check('b1. les trois leads écrivables, les plus récents d\'abord', JSON.stringify(choisis.map((c) => c.enrollmentId)) === JSON.stringify([m.recent.enrollment, m.milieu.enrollment, m.ancien.enrollment]), JSON.stringify(choisis));
  const exclusIds = Object.values(m.exclus).map((x) => x.enrollment);
  check('b2. ni campagne sans variable, ni inscription arrêtée, ni campagne en pause, ni contact supprimé', choisis.every((c) => !exclusIds.includes(c.enrollmentId)));
  check('b3. le nombre borne la liste', (await lireInscriptionsPourEssai(pool, m.org, 2)).length === 2);
  check('b4. chaque ligne porte le contact de son inscription', choisis[0].contactId === m.recent.contact);
}

async function ecriture() {
  console.log('\n# (a) l\'essai n\'écrit rien');
  const m = await monde();
  const avant = await instantane(m.org);
  journal.length = 0;
  const sorties = [];
  const code = await executerCommande(['essai', '--organisation', m.org, '--nombre', '20'], depsEssai(sorties));
  const apres = await instantane(m.org);
  const lignes = sorties.map((s) => JSON.parse(s));
  check('a1. code 0, trois lignes de lead puis la synthèse', code === 0 && lignes.length === 4, sorties.join(' | '));
  check('a1b. chaque ligne dit contact, angle, phrase, explored, verdict', lignes.slice(0, 3).every((l) => l.angle === 'titre' && l.phrase?.startsWith('Comment organisez') && l.explored === false && l.verdict === 'written' && typeof l.contact_id === 'string'));
  check('a1c. synthèse : 3 écrites, taux de garde 0', lignes[3].total === 3 && lignes[3].written === 3 && lignes[3].taux_guard_failed === 0, JSON.stringify(lignes[3]));
  check('a2. aucune ligne accroches créée, celle qui existait est intacte', apres.accroches.n === 1 && apres.accroches.h === avant.accroches.h, JSON.stringify({ avant: avant.accroches, apres: apres.accroches }));
  check('a2b. la ligne épuisée (attempts = 2) n\'a pas bougé et n\'a pas empêché l\'essai de son lead', (await q(`select attempts, status from accroches where organization_id = $1`, [m.org])).rows[0].attempts === 2 && lignes.some((l) => l.contact_id === m.ancien.contact && l.verdict === 'written'));
  check('a3. l\'action bloquée reste bloquée', (await q(`select status, block_reason from actions where organization_id = $1`, [m.org])).rows[0].block_reason === 'accroche_en_attente' && apres.actions.h === avant.actions.h);
  check('a4. aucune inscription ni aucun contact modifié', apres.enrollments.h === avant.enrollments.h && apres.contacts.h === avant.contacts.h);
  check('a5. aucune requête d\'écriture n\'a été émise (le crédit passe par le pool normal, à part)', ecritures().length === 0 && creditsPris.some((sql) => sql.includes('consume_provider_credit')), JSON.stringify(ecritures()));
}

async function sansTexte() {
  console.log('\n# (c) les issues sans texte n\'écrivent rien non plus');
  const m = await monde();
  const avant = await instantane(m.org);
  journal.length = 0;
  const sorties = [];
  await executerCommande(['essai', '--organisation', m.org, '--nombre', '1'], depsEssai(sorties, { texte: '{"refus":"rien de citable"}' }));
  const lignes = sorties.map((s) => JSON.parse(s));
  check('c1. refus : verdict refused, pas de phrase, synthèse comptée', lignes[0].verdict === 'refused:rien de citable' && lignes[0].phrase === null && lignes[1].refused === 1, sorties.join(' | '));
  const apres = await instantane(m.org);
  check('c2. aucune ligne, aucune action, aucune inscription touchée', apres.accroches.h === avant.accroches.h && apres.actions.h === avant.actions.h && apres.enrollments.h === avant.enrollments.h);
  const faux = JSON.stringify({ angle: 'titre', phrase: 'Vous dirigez la logistique chez Imaginaire ?', faits: [{ champ: 'titre', valeur: 'Responsable logistique' }] });
  const s2 = [];
  await executerCommande(['essai', '--organisation', m.org, '--nombre', '1'], depsEssai(s2, { texte: faux }));
  const l2 = s2.map((s) => JSON.parse(s));
  check('c3. garde KO : verdict avec motif, phrase refusée visible, taux 1', l2[0].verdict === 'guard_failed:nom_propre' && l2[0].phrase?.includes('Imaginaire') && l2[1].taux_guard_failed === 1, s2.join(' | '));
  check('c4. toujours rien en base, et aucune requête d\'écriture émise', (await instantane(m.org)).accroches.h === avant.accroches.h && ecritures().length === 0, JSON.stringify(ecritures()));
}

async function isolation() {
  console.log('\n# (d) isolation par organisation');
  const a = await monde();
  const b = await monde();
  check('d1. le contexte d\'une inscription lu avec une autre organisation est vide', (await lireContexteEssai(pool, b.org, a.recent.enrollment)) === null && (await lireContexteEssai(pool, a.org, a.recent.enrollment)) !== null);
  const choisis = await lireInscriptionsPourEssai(pool, a.org, 50);
  const aIds = [a.recent, a.milieu, a.ancien].map((x) => x.enrollment).sort();
  check('d2. la sélection ne rend que les inscriptions de l\'organisation demandée', JSON.stringify(choisis.map((c) => c.enrollmentId).sort()) === JSON.stringify(aIds));
  const ctx = await lireContexteEssai(pool, a.org, a.ancien.enrollment);
  check('d3. contexte virtuel : pending, 0 tentative, écrivable', ctx?.statut === 'pending' && ctx.tentatives === 0 && ctx.ecrivable === true, JSON.stringify(ctx));
}

async function campagneDesignee() {
  console.log('\n# (f) --campagne : brouillon ou pause, sans la variable dans aucun modèle');
  const org = await nouvelleOrg();
  const brouillon = await campagne(org, 'Bonjour {{prenom}}, une question sur votre logistique.', 'draft');
  const pause = await campagne(org, 'Bonjour {{prenom}}', 'paused');
  const inscrits = [await inscrire(org, brouillon, { minutes: 1 }), await inscrire(org, brouillon, { minutes: 2 })];
  await inscrire(org, pause, { minutes: 3 });
  const archivee = await campagne(org, 'Bonjour', 'archived');
  await inscrire(org, archivee, { minutes: 4 });
  const sans = [];
  await executerCommande(['essai', '--organisation', org], depsEssai(sans));
  check('f1. sans --campagne : ni brouillon ni pause (comportement inchangé)', JSON.parse(sans[0]).total === 0, sans.join(' | '));
  const avant = await instantane(org);
  journal.length = 0;
  const sorties = [];
  const code = await executerCommande(['essai', '--organisation', org, '--campagne', brouillon.id], depsEssai(sorties));
  const lignes = sorties.map((s) => JSON.parse(s));
  check('f2. brouillon, variable dans aucun modèle : les deux leads sont écrits', code === 0 && lignes.length === 3 && lignes.slice(0, 2).every((l) => l.verdict === 'written') && lignes[2].total === 2, sorties.join(' | '));
  check('f3. seuls les inscrits de cette campagne sont joués', JSON.stringify(lignes.slice(0, 2).map((l) => l.contact_id).sort()) === JSON.stringify(inscrits.map((i) => i.contact).sort()));
  const apres = await instantane(org);
  check('f4. aucune écriture hors crédit (instantané et journal)', apres.accroches.h === avant.accroches.h && apres.actions.h === avant.actions.h && ecritures().length === 0, JSON.stringify(ecritures()));
  const sp = [];
  await executerCommande(['essai', '--organisation', org, '--campagne', pause.id, '--nombre', '1'], depsEssai(sp));
  check('f5. campagne en pause : jouée aussi', JSON.parse(sp[0]).verdict === 'written', sp.join(' | '));
  const sa = [];
  await executerCommande(['essai', '--organisation', org, '--campagne', archivee.id], depsEssai(sa));
  check('f6. campagne archivée : rien', JSON.parse(sa[0]).total === 0, sa.join(' | '));
  const autre = await nouvelleOrg();
  const sx = [];
  await executerCommande(['essai', '--organisation', autre, '--campagne', brouillon.id], depsEssai(sx));
  check('f7. la campagne d\'une autre organisation ne rend rien', JSON.parse(sx[0]).total === 0, sx.join(' | '));
  const etape = await lirePremiereEtapeAMessage(pool, org, brouillon.id, 'fr');
  check('f8. première étape à message : corps lu, hors corps pour le plafond', etape?.canal === 'email' && etape.corps.startsWith('Bonjour') && etape.dansLeCorps === false, JSON.stringify(etape));
}

async function lectureSeule() {
  console.log('\n# (e) le pool de lecture refuse toute écriture');
  const m = await monde();
  let message = '';
  try {
    await poolLecture.query(`update enrollments set status = 'stopped' where id = $1`, [m.recent.enrollment]);
  } catch (e) {
    message = String(e?.message ?? e);
  }
  check('e1. une écriture par le pool de lecture échoue (read-only transaction)', /read-only transaction/.test(message), message);
  check('e2. l\'inscription est inchangée', (await q(`select status from enrollments where id = $1`, [m.recent.enrollment])).rows[0].status === 'active');
}

await jouer(selection, ecriture, sansTexte, isolation, campagneDesignee, lectureSeule);
await poolLecture.end();
await pool.end();
process.exit(failures === 0 ? 0 : 1);
