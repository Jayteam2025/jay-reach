// Accroche IA, tâche 7 : exécution RÉELLE du balayage et de l'écriture sur Postgres.
// Les fonctions de production tournent telles quelles ; seuls le modèle de langage et les fixtures sont factices.
//
// Mutations qui font rougir (chacune jouée, voir le rapport de la tâche) :
//   1. accroches.ts : retirer `camp.status = 'active'` de creerAccrochesManquantes — (a3) rougit.
//   2. accroches.ts : retirer le motif `accroche_ia` du `exists` de creerAccrochesManquantes — (a2) rougit.
//   3. accroches.ts : retirer le `not exists (suppressions)` de creerAccrochesManquantes — (a5) rougit.
//   4. accroches.ts : `make_interval(hours => $1)` -> `hours => 0` ou retirer la condition de date — (b1)/(b2) rougissent.
//   5. accroche.ts : ne pas relâcher après expirerAccrochesEnAttente — (b3) rougit.
//   6. accroches.ts : retirer `next_attempt_at is null or next_attempt_at <= now()` — (c2) rougit.
//   7. accroches.ts : retirer `acc.organization_id = $1` de lireContexteEcriture — (f1) rougit.
//   8. accroches.ts : remplacer le calcul du lendemain par `now() + interval '1 day'` — (e1) rougit.
//   9. accroche.ts : ne pas relâcher à l'issue `written` — (d2) rougit.
import pg from 'pg';
import PgBoss from 'pg-boss';
import {
  balayerAccroches,
  dependancesAccrocheReelles,
  traiterEcritureAccroche,
  registerQueues,
  lireContexteEcriture,
  ecrireAccroche,
  repousserAccrocheAuLendemain,
} from './_accroche-balayage-bundle.mjs';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pool.query(sql, params);
let failures = 0;
function check(label, cond, extra = '') {
  console.log(`  ${cond ? 'OK  ' : 'FAIL'} ${label}${extra ? ` — ${String(extra).slice(0, 160)}` : ''}`);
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

const boss = new PgBoss({ connectionString: process.env.DATABASE_URL, schema: 'pgboss' });
boss.on('error', () => undefined);
await boss.start();
await registerQueues(boss);

let seq = 0;
/** Une organisation, une campagne (statut au choix) à UNE étape email dont le corps est `corps`, une inscription active. */
async function monde(corps, { campagneStatus = 'active', enrollmentStatus = 'active', locale = 'fr' } = {}) {
  seq += 1;
  const n = `${Date.now().toString(36)}${seq}`;
  const org = (await q(`insert into organizations (name, slug) values ($1, $2) returning id`, [`Org ${n}`, `org-${n}`])).rows[0].id;
  const campagne = (await q(`insert into campaigns (organization_id, name, status) values ($1, 'C', $2) returning id`, [org, campagneStatus])).rows[0].id;
  const gabarit = (
    await q(`insert into message_templates (organization_id, name, channel, locale, body) values ($1, 'Modele', 'email', $3, $2) returning id`, [org, corps, locale])
  ).rows[0].id;
  const etape = (
    await q(`insert into sequence_steps (campaign_id, position, channel, template_parent_id) values ($1, 0, 'email', $2) returning id`, [campagne, gabarit])
  ).rows[0].id;
  const contact = (
    await q(`insert into contacts (organization_id, first_name, job_title, locale, linkedin_url) values ($1, 'Camille', 'Responsable logistique', $3, $2) returning id`, [
      org,
      `https://www.linkedin.com/in/test-${n}/`,
      locale,
    ])
  ).rows[0].id;
  const enrollment = (
    await q(`insert into enrollments (organization_id, campaign_id, contact_id, status) values ($1, $2, $3, $4) returning id`, [org, campagne, contact, enrollmentStatus])
  ).rows[0].id;
  return { org, campagne, gabarit, etape, contact, enrollment };
}
const accroche = async (m) => (await q(`select * from accroches where enrollment_id = $1`, [m.enrollment])).rows[0];
const lignes = async (m) => (await q(`select count(*)::int as n from accroches where organization_id = $1`, [m.org])).rows[0].n;
const actionBloquee = (m) =>
  q(
    `insert into actions (organization_id, enrollment_id, step_id, channel, status, block_reason, idempotency_key)
     values ($1,$2,$3,'email','blocked','accroche_en_attente',$4)`,
    [m.org, m.enrollment, m.etape, `${m.enrollment}:${m.etape}:0`],
  );
const action = async (m) => (await q(`select * from actions where enrollment_id = $1`, [m.enrollment])).rows[0];
const pendingDepuis = (m, heures) =>
  q(
    `insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status, created_at) values ($1,$2,$3,$4,'pending', now() - make_interval(hours => $5))`,
    [m.org, m.enrollment, m.contact, m.campagne, heures],
  );
const jobsAccroche = async (m) =>
  (await q(`select data from pgboss.job where name = 'accroche.ecrire' and data->>'organisationId' = $1`, [m.org])).rows.map((r) => r.data);

async function creation() {
  console.log('\n# (a) le balayage crée les lignes manquantes, et seulement elles');
  const m = await monde('{{accroche_ia}} Bonjour {{prenom}}');
  await balayerAccroches(pool, boss);
  const acc = await accroche(m);
  check('a1. une ligne pending, rattachée à l\'organisation, au contact et à la campagne', acc?.status === 'pending' && acc.organization_id === m.org && acc.contact_id === m.contact && acc.campaign_id === m.campagne, JSON.stringify(acc));
  await balayerAccroches(pool, boss);
  check('a1b. un second balayage ne duplique rien', (await lignes(m)) === 1);

  const sans = await monde('Bonjour {{prenom}}, sans accroche');
  await balayerAccroches(pool, boss);
  check('a2. aucune ligne pour une campagne sans la variable', (await lignes(sans)) === 0);

  const pause = await monde('{{accroche_ia}}', { campagneStatus: 'paused' });
  await balayerAccroches(pool, boss);
  check('a3. aucune ligne pour une campagne qui n\'est pas active', (await lignes(pause)) === 0);

  const arretee = await monde('{{accroche_ia}}', { enrollmentStatus: 'stopped' });
  await balayerAccroches(pool, boss);
  check('a4. aucune ligne pour une inscription qui n\'est pas active', (await lignes(arretee)) === 0);

  const supprime = await monde('{{accroche_ia}}');
  const lk = (await q(`select linkedin_url from contacts where id = $1`, [supprime.contact])).rows[0].linkedin_url;
  await q(`insert into suppressions (organization_id, scope, value, reason) values ($1, 'linkedin', $2, 'unsubscribe')`, [supprime.org, lk]);
  await balayerAccroches(pool, boss);
  check('a5. aucune ligne pour un contact sous suppression active', (await lignes(supprime)) === 0);

  const espaces = await monde('{{ accroche_ia | à défaut }} Bonjour');
  await balayerAccroches(pool, boss);
  check('a6. la variable est reconnue avec espaces et repli', (await lignes(espaces)) === 1);
}

async function delai() {
  console.log('\n# (b) garde de temps : plus de 36 h en pending => failed delai_depasse, et relâche');
  const vieille = await monde('{{accroche_ia}} Bonjour');
  await pendingDepuis(vieille, 37);
  await actionBloquee(vieille);
  const recente = await monde('{{accroche_ia}} Bonjour');
  await pendingDepuis(recente, 35);
  await actionBloquee(recente);
  await balayerAccroches(pool, boss);
  const v = await accroche(vieille);
  const r = await accroche(recente);
  check('b1. 37 h : failed, delai_depasse', v.status === 'failed' && v.error === 'delai_depasse', JSON.stringify({ s: v.status, e: v.error }));
  check('b2. 35 h : toujours pending', r.status === 'pending', r.status);
  const av = await action(vieille);
  const ar = await action(recente);
  check('b3. l\'action de la vieille est relâchée', av.status === 'scheduled' && av.block_reason === null, JSON.stringify({ s: av.status, b: av.block_reason }));
  check('b4. l\'action de la récente reste bloquée', ar.status === 'blocked' && ar.block_reason === 'accroche_en_attente', JSON.stringify({ s: ar.status, b: ar.block_reason }));
  check('b5. la vieille n\'est pas enfilée', (await jobsAccroche(vieille)).length === 0);
}

async function enfilage() {
  console.log('\n# (c) enfilage : les pending dont l\'heure d\'essai est passée ou nulle, une fois chacune');
  const prete = await monde('{{accroche_ia}}');
  await pendingDepuis(prete, 1);
  const demain = await monde('{{accroche_ia}}');
  await pendingDepuis(demain, 1);
  await q(`update accroches set next_attempt_at = now() + interval '6 hours' where enrollment_id = $1`, [demain.enrollment]);
  const echue = await monde('{{accroche_ia}}');
  await pendingDepuis(echue, 1);
  await q(`update accroches set next_attempt_at = now() - interval '1 minute' where enrollment_id = $1`, [echue.enrollment]);
  await balayerAccroches(pool, boss);
  await balayerAccroches(pool, boss);
  const accPrete = await accroche(prete);
  const jobs = await jobsAccroche(prete);
  check('c1. une accroche pending prête est enfilée, une seule fois malgré deux balayages', jobs.length === 1 && jobs[0].accrocheId === accPrete.id && jobs[0].organisationId === prete.org, JSON.stringify(jobs));
  check('c2. une accroche repoussée à demain n\'est pas enfilée', (await jobsAccroche(demain)).length === 0);
  check('c3. une accroche dont l\'heure d\'essai est échue est enfilée', (await jobsAccroche(echue)).length === 1);
}

/** Un modèle factice : le seul élément qui n'est pas de production. */
const SORTIE = JSON.stringify({
  angle: 'titre',
  phrase: 'Comment organisez-vous la logistique au quotidien ?',
  faits: [{ champ: 'titre', valeur: 'Responsable logistique' }],
});
function depsAvecModele({ credit = true, texte = SORTIE } = {}) {
  const reelles = dependancesAccrocheReelles(pool, undefined);
  return {
    ...reelles,
    modelePour: async () => ({ modele: 'modele-test', complete: async () => ({ text: texte, usage: { input_tokens: 1, output_tokens: 1 } }) }),
    prendreCredit: async () => credit,
    alea: () => 0.9,
  };
}

async function ecriture() {
  console.log('\n# (d) écriture de bout en bout (SQL de production, modèle factice)');
  const m = await monde('{{accroche_ia}} Bonjour {{prenom}}');
  await balayerAccroches(pool, boss);
  await actionBloquee(m);
  const acc = await accroche(m);
  const issue = await traiterEcritureAccroche(depsAvecModele(), { organisationId: m.org, accrocheId: acc.id });
  const apres = await accroche(m);
  check('d1. l\'accroche est written, avec texte, angle, famille, sources, modèle, date', issue.statut === 'written' && apres.status === 'written' && apres.text?.startsWith('Comment organisez') && apres.angle === 'titre' && apres.famille === 'autre' && apres.model === 'modele-test' && apres.written_at !== null && apres.sources?.[0]?.champ === 'titre' && apres.attempts === 1, JSON.stringify(apres));
  const a = await action(m);
  check('d2. l\'action bloquée est relâchée', a.status === 'scheduled' && a.block_reason === null, JSON.stringify({ s: a.status, b: a.block_reason }));

  console.log('\n# (d bis) issues sans texte : la ligne se ferme et l\'action est relâchée');
  const g = await monde('{{accroche_ia}} Bonjour');
  await balayerAccroches(pool, boss);
  await actionBloquee(g);
  const accG = await accroche(g);
  const faux = JSON.stringify({ angle: 'titre', phrase: 'Vous dirigez la logistique chez Imaginaire ?', faits: [{ champ: 'titre', valeur: 'Responsable logistique' }] });
  const iG = await traiterEcritureAccroche(depsAvecModele({ texte: faux }), { organisationId: g.org, accrocheId: accG.id });
  const apresG = await accroche(g);
  check('d3. garde KO : guard_failed avec le motif, sans texte', iG.statut === 'guard_failed' && apresG.status === 'guard_failed' && apresG.error === 'nom_propre' && apresG.text === null, JSON.stringify(apresG));
  check('d4. garde KO : l\'action est relâchée', (await action(g)).block_reason === null);

  const sansCle = await monde('{{accroche_ia}} Bonjour');
  await balayerAccroches(pool, boss);
  await actionBloquee(sansCle);
  const accC = await accroche(sansCle);
  const sansModele = { ...depsAvecModele(), modelePour: async () => null };
  await traiterEcritureAccroche(sansModele, { organisationId: sansCle.org, accrocheId: accC.id });
  const apresC = await accroche(sansCle);
  check('d5. sans clé : failed sans_cle, relâchée', apresC.status === 'failed' && apresC.error === 'sans_cle' && (await action(sansCle)).block_reason === null, JSON.stringify(apresC));

  console.log('\n# (d ter) un second passage sur une ligne déjà écrite ne réécrit rien');
  const rejoue = await traiterEcritureAccroche(depsAvecModele({ texte: '{"refus":"x"}' }), { organisationId: m.org, accrocheId: acc.id });
  check('d6. rien n\'est refait', rejoue.etat === 'rien' && (await accroche(m)).status === 'written');
}

async function lendemain() {
  console.log('\n# (e) crédit refusé : report au début du lendemain dans le fuseau de l\'organisation');
  const m = await monde('{{accroche_ia}} Bonjour');
  // La ligne est posée à la main : un balayage préalable l'aurait enfilée, et e3 ne prouverait rien.
  await pendingDepuis(m, 1);
  const acc = await accroche(m);
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'fuseau', '"Pacific/Auckland"'::jsonb)`, [m.org]);
  const issue = await traiterEcritureAccroche(depsAvecModele({ credit: false }), { organisationId: m.org, accrocheId: acc.id });
  const apres = await accroche(m);
  const attendu = (
    await q(`select (date_trunc('day', now() at time zone 'Pacific/Auckland') + interval '1 day') at time zone 'Pacific/Auckland' as t`)
  ).rows[0].t;
  check('e1. next_attempt_at = minuit local du lendemain', issue.etat === 'reportee' && apres.next_attempt_at !== null && apres.next_attempt_at.getTime() === attendu.getTime(), `${apres.next_attempt_at?.toISOString()} / ${attendu.toISOString()}`);
  check('e2. ni tentative ni échec : toujours pending, attempts = 0, sans erreur', apres.status === 'pending' && apres.attempts === 0 && apres.error === null, JSON.stringify({ s: apres.status, a: apres.attempts, e: apres.error }));
  await balayerAccroches(pool, boss);
  check('e3. le balayage ne l\'enfile pas avant l\'heure', (await jobsAccroche(m)).length === 0);
}

async function isolation() {
  console.log('\n# (f) isolation par organisation');
  const a = await monde('{{accroche_ia}}');
  const b = await monde('{{accroche_ia}}');
  await balayerAccroches(pool, boss);
  const accA = await accroche(a);
  check('f1. lire l\'accroche d\'une autre organisation : rien', (await lireContexteEcriture(pool, b.org, accA.id)) === null);
  const ecrit = await ecrireAccroche(pool, b.org, accA.id, { angle: 'titre', famille: 'autre', texte: 'x', sources: [], exploration: false, modele: 'm' });
  check('f2. écrire dans l\'accroche d\'une autre organisation : aucune ligne touchée', ecrit === false && (await accroche(a)).status === 'pending');
  await repousserAccrocheAuLendemain(pool, b.org, accA.id);
  check('f3. repousser l\'accroche d\'une autre organisation : sans effet', (await accroche(a)).next_attempt_at === null);
}

await jouer(creation, delai, enfilage, ecriture, lendemain, isolation);
await boss.stop({ graceful: false, timeout: 2000 }).catch(() => undefined);
await pool.end();
process.exit(failures === 0 ? 0 : 1);
