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
//  10. accroche.ts dependancesAccrocheReelles : remettre `prendreCreditAnthropic` à la place de `prendreCreditAccroche` — cr1 rougit.
//  11. accroche.ts prendreCreditAccroche : lire `scoring_par_jour` au lieu de `accroches_par_jour` — cr5 rougit.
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
  validerPost,
  rejeterPost,
  compterPostsAValiderDeCampagne,
  envoiRetenuParUnPost,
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
async function monde(corps, { campagneStatus = 'active', enrollmentStatus = 'active', locale = 'fr', objet = null } = {}) {
  seq += 1;
  const n = `${Date.now().toString(36)}${seq}`;
  const org = (await q(`insert into organizations (name, slug) values ($1, $2) returning id`, [`Org ${n}`, `org-${n}`])).rows[0].id;
  const campagne = (await q(`insert into campaigns (organization_id, name, status) values ($1, 'C', $2) returning id`, [org, campagneStatus])).rows[0].id;
  const gabarit = (
    await q(`insert into message_templates (organization_id, name, channel, locale, body, subject) values ($1, 'Modele', 'email', $3, $2, $4) returning id`, [org, corps, locale, objet])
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
/** Une ligne pending créée il y a `heures` h ; `ecrivable` : l'horloge de 36 h tourne depuis ce même instant. */
const pendingDepuis = (m, heures, { ecrivable = true } = {}) =>
  q(
    `insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status, created_at, ecrivable_depuis)
     values ($1,$2,$3,$4,'pending', now() - make_interval(hours => $5), case when $6 then now() - make_interval(hours => $5) end)`,
    [m.org, m.enrollment, m.contact, m.campagne, heures, ecrivable],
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

/** Ajoute une étape email (modèle `corps`) à la campagne du monde, à la position donnée. */
async function ajouterEtape(m, position, corps) {
  const g = (await q(`insert into message_templates (organization_id, name, channel, locale, body) values ($1, 'M2', 'email', 'fr', $2) returning id`, [m.org, corps])).rows[0].id;
  await q(`insert into sequence_steps (campaign_id, position, channel, template_parent_id) values ($1, $2, 'email', $3)`, [m.campagne, position, g]);
}

async function etapesAVenir() {
  console.log('\n# (j) la ligne n\'est créée que si une étape de rang >= current_step utilise la variable');
  const passee = await monde('{{accroche_ia}} étape 1');
  await ajouterEtape(passee, 1, 'étape 2 sans accroche');
  await q(`update enrollments set current_step = 1 where id = $1`, [passee.enrollment]);
  await balayerAccroches(pool, boss);
  check('j1. variable seulement à l\'étape 1, inscription à l\'étape 2 : aucune ligne', (await lignes(passee)) === 0);
  await q(`update enrollments set current_step = 0 where id = $1`, [passee.enrollment]);
  await balayerAccroches(pool, boss);
  check('j2. même campagne, inscription à l\'étape 1 : une ligne', (await lignes(passee)) === 1);

  // `position` n'est pas un rang : positions 5 et 9, current_step = 1 désigne l'étape de position 9.
  const trous = await monde('{{accroche_ia}} étape 1');
  await q(`update sequence_steps set position = 5 where id = $1`, [trous.etape]);
  await ajouterEtape(trous, 9, 'étape 2 sans accroche');
  await q(`update enrollments set current_step = 1 where id = $1`, [trous.enrollment]);
  await balayerAccroches(pool, boss);
  check('j3. positions 5 et 9, current_step 1 : l\'étape à accroche est passée, aucune ligne', (await lignes(trous)) === 0);

  const avenir = await monde('Bonjour sans accroche');
  await ajouterEtape(avenir, 7, '{{accroche_ia}} étape 2');
  await q(`update enrollments set current_step = 1 where id = $1`, [avenir.enrollment]);
  await balayerAccroches(pool, boss);
  check('j4. variable à l\'étape à venir : une ligne', (await lignes(avenir)) === 1);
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

/** Les dépendances de production COMPLÈTES, crédit compris ; seul le modèle est factice, et compte ses appels. */
function depsCreditReel() {
  const appels = { n: 0 };
  const reelles = dependancesAccrocheReelles(pool, undefined);
  return {
    appels,
    deps: {
      ...reelles,
      modelePour: async () => ({
        modele: 'modele-test',
        complete: async () => {
          appels.n += 1;
          return { text: SORTIE, usage: { input_tokens: 1, output_tokens: 1 } };
        },
      }),
      alea: () => 0.9,
    },
  };
}

async function creditDedie() {
  console.log('\n# (cr) crédit quotidien propre aux accroches (provider anthropic_accroche), exécuté pour de vrai');
  const jourUtc = `(now() at time zone 'UTC')::date`;
  const pret = async () => {
    const m = await monde('{{accroche_ia}} Bonjour');
    await pendingDepuis(m, 1);
    await actionBloquee(m);
    await q(`insert into organization_settings (organization_id, key, value) values ($1, 'fuseau', '"UTC"'::jsonb)`, [m.org]);
    return m;
  };
  const usage = async (m, provider) =>
    (await q(`select used from provider_daily_usage where organization_id = $1 and provider_id = $2 and usage_date = ${jourUtc}`, [m.org, provider])).rows[0]?.used ?? 0;

  // (a) la notation a épuisé `anthropic` : l'accroche s'écrit quand même, sur son propre crédit.
  const a = await pret();
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'scoring_par_jour', '100'::jsonb)`, [a.org]);
  await q(`insert into provider_daily_usage (organization_id, provider_id, usage_date, used, daily_cap) values ($1, 'anthropic', ${jourUtc}, 100, 100)`, [a.org]);
  const accA = await accroche(a);
  const ra = depsCreditReel();
  const issueA = await traiterEcritureAccroche(ra.deps, { organisationId: a.org, accrocheId: accA.id });
  check('cr1. `anthropic` à 100/100 : l\'accroche est écrite', issueA.statut === 'written' && (await accroche(a)).status === 'written' && ra.appels.n === 1, JSON.stringify(issueA));
  check('cr2. le crédit pris est `anthropic_accroche` (1), celui de la notation n\'a pas bougé (100)', (await usage(a, 'anthropic_accroche')) === 1 && (await usage(a, 'anthropic')) === 100);

  // (b) le crédit des accroches est épuisé : report au lendemain, aucun appel au modèle, aucune tentative.
  const b = await pret();
  await q(`update organization_settings set value = '"Pacific/Auckland"'::jsonb where organization_id = $1 and key = 'fuseau'`, [b.org]);
  await q(`insert into provider_daily_usage (organization_id, provider_id, usage_date, used, daily_cap) values ($1, 'anthropic_accroche', (now() at time zone 'Pacific/Auckland')::date, 50, 50)`, [b.org]);
  const accB = await accroche(b);
  const rb = depsCreditReel();
  const issueB = await traiterEcritureAccroche(rb.deps, { organisationId: b.org, accrocheId: accB.id });
  const apresB = await accroche(b);
  const attendu = (await q(`select (date_trunc('day', now() at time zone 'Pacific/Auckland') + interval '1 day') at time zone 'Pacific/Auckland' as t`)).rows[0].t;
  check('cr3. crédit accroches épuisé (50/50, défaut) : reportée, aucun appel au modèle', issueB.etat === 'reportee' && rb.appels.n === 0, JSON.stringify(issueB));
  check('cr4. attempts inchangé, toujours pending, next_attempt_at = minuit local du lendemain', apresB.status === 'pending' && apresB.attempts === 0 && apresB.next_attempt_at?.getTime() === attendu.getTime(), JSON.stringify({ s: apresB.status, a: apresB.attempts, n: apresB.next_attempt_at }));

  // (c) un réglage d'organisation remplace le défaut de 50 : plafond posé à 2, 2 déjà pris, le défaut en aurait permis 48 de plus.
  const c = await pret();
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'accroches_par_jour', '2'::jsonb)`, [c.org]);
  await q(`insert into provider_daily_usage (organization_id, provider_id, usage_date, used, daily_cap) values ($1, 'anthropic_accroche', ${jourUtc}, 2, 2)`, [c.org]);
  const rc = depsCreditReel();
  const c1 = await traiterEcritureAccroche(rc.deps, { organisationId: c.org, accrocheId: (await accroche(c)).id });
  check('cr5. plafond d\'organisation à 2, atteint : reportée sans appel au modèle (le défaut de 50 est remplacé)', c1.etat === 'reportee' && rc.appels.n === 0, JSON.stringify(c1));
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

async function ecrivabilite() {
  console.log('\n# (g) l\'horloge de 36 h ne tourne que pendant que l\'accroche est écrivable');
  const pause = await monde('{{accroche_ia}} Bonjour', { campagneStatus: 'paused' });
  await pendingDepuis(pause, 40, { ecrivable: false });
  await actionBloquee(pause);
  await balayerAccroches(pool, boss);
  let a = await accroche(pause);
  check('g1. campagne en pause depuis plus de 36 h : la ligne reste pending, horloge arrêtée', a.status === 'pending' && a.ecrivable_depuis === null, JSON.stringify({ s: a.status, e: a.ecrivable_depuis }));
  check('g2. une ligne non écrivable n\'est jamais enfilée', (await jobsAccroche(pause)).length === 0);
  check('g2b. l\'action reste bloquée pendant la pause', (await action(pause)).block_reason === 'accroche_en_attente');
  await q(`update campaigns set status = 'active' where id = $1`, [pause.campagne]);
  await balayerAccroches(pool, boss);
  a = await accroche(pause);
  check('g3. à la reprise : horloge posée, pas d\'expiration immédiate', a.status === 'pending' && a.ecrivable_depuis !== null && Date.now() - a.ecrivable_depuis.getTime() < 120000, JSON.stringify({ s: a.status, e: a.ecrivable_depuis }));
  check('g3b. à la reprise : enfilée', (await jobsAccroche(pause)).length === 1);
  await q(`update campaigns set status = 'paused' where id = $1`, [pause.campagne]);
  await balayerAccroches(pool, boss);
  check('g4. repassée en pause : l\'horloge est remise à zéro', (await accroche(pause)).ecrivable_depuis === null);

  const vieille = await monde('{{accroche_ia}}');
  await pendingDepuis(vieille, 37);
  await balayerAccroches(pool, boss);
  const v = await accroche(vieille);
  check('g5. écrivable depuis plus de 36 h : failed delai_depasse', v.status === 'failed' && v.error === 'delai_depasse', JSON.stringify({ s: v.status, e: v.error }));

  console.log('\n# (h) jamais enfilée tant que non écrivable (inscription, suppression, post à relire)');
  const arretee = await monde('{{accroche_ia}}', { enrollmentStatus: 'stopped' });
  await pendingDepuis(arretee, 1, { ecrivable: false });
  const supprime = await monde('{{accroche_ia}}');
  await pendingDepuis(supprime, 1, { ecrivable: false });
  const lk = (await q(`select linkedin_url from contacts where id = $1`, [supprime.contact])).rows[0].linkedin_url;
  await q(`insert into suppressions (organization_id, scope, value, reason) values ($1, 'linkedin', $2, 'unsubscribe')`, [supprime.org, lk]);
  const post = await monde('{{accroche_ia}}');
  await pendingDepuis(post, 1, { ecrivable: false });
  const source = (await q(`insert into sources (organization_id, name, provider_id) values ($1, 'S', 'test') returning id`, [post.org])).rows[0].id;
  const lp = (await q(`insert into linkedin_posts (organization_id, post_key, url, subject, review_status, expires_at) values ($1, 'k1', 'https://exemple.invalid/p/1', 'Un sujet', 'pending', now() + interval '10 days') returning id`, [post.org])).rows[0].id;
  const sig = (await q(`insert into signals (organization_id, source_id, external_id, kind, occurred_at, linkedin_post_id) values ($1, $2, 'e1', 'job_posting', now(), $3) returning id`, [post.org, source, lp])).rows[0].id;
  await q(`update enrollments set signal_id = $2 where id = $1`, [post.enrollment, sig]);
  await balayerAccroches(pool, boss);
  check('h1. inscription arrêtée : pas enfilée', (await jobsAccroche(arretee)).length === 0 && (await accroche(arretee)).ecrivable_depuis === null);
  check('h2. contact supprimé : pas enfilée', (await jobsAccroche(supprime)).length === 0);
  // L'accroche IA fait de la campagne une campagne qui NOMME le post : sa fiche est demandée à la relecture
  // (badge > 0) et SON approbation, par la fonction de l'écran, rend l'accroche écrivable. Aucun SQL à la main.
  await q(`insert into campaign_sources (campaign_id, source_id) values ($1, $2)`, [post.campagne, source]);
  const ctxPost = { ex: pool, organisationId: post.org, utilisateurId: null, role: 'operator' };
  check('h3. post à relire : pas enfilée, horloge arrêtée', (await jobsAccroche(post)).length === 0 && (await accroche(post)).ecrivable_depuis === null);
  check('h3b. la fiche est demandée à la relecture : badge Posts > 0', (await compterPostsAValiderDeCampagne(ctxPost, { campagneId: post.campagne })) === 1);
  check('h3c. l\'envoi est retenu pour relecture (post_a_relire)', (await envoiRetenuParUnPost(pool, post.org, post.campagne, sig)) === true);
  await validerPost(ctxPost, { postId: lp, campagneId: post.campagne });
  await balayerAccroches(pool, boss);
  check('h4. post relu par la fonction de l\'écran : enfilée, horloge posée', (await jobsAccroche(post)).length === 1 && (await accroche(post)).ecrivable_depuis !== null);
  await actionBloquee(post);
  const accPost = await accroche(post);
  const issuePost = await traiterEcritureAccroche(depsAvecModele(), { organisationId: post.org, accrocheId: accPost.id });
  check('h4b. l\'accroche est écrite puis l\'action relâchée', issuePost.statut === 'written' && (await action(post)).block_reason === null, JSON.stringify(issuePost));
  check('h4c. plus de retenue une fois la fiche relue', (await envoiRetenuParUnPost(pool, post.org, post.campagne, sig)) === false);

  // Fiche rejetée : même comportement qu'une campagne qui nomme le post (retenue visible, rien d'écrit, rien de dépensé).
  const rej = await monde('{{accroche_ia}}');
  await pendingDepuis(rej, 1, { ecrivable: false });
  const lpR = (await q(`insert into linkedin_posts (organization_id, post_key, url, subject, review_status, expires_at) values ($1, 'k2', 'https://exemple.invalid/p/2', 'Autre', 'pending', now() + interval '10 days') returning id`, [rej.org])).rows[0].id;
  const sourceR = (await q(`insert into sources (organization_id, name, provider_id) values ($1, 'S', 'test') returning id`, [rej.org])).rows[0].id;
  const sigR = (await q(`insert into signals (organization_id, source_id, external_id, kind, occurred_at, linkedin_post_id) values ($1, $2, 'e2', 'job_posting', now(), $3) returning id`, [rej.org, sourceR, lpR])).rows[0].id;
  await q(`update enrollments set signal_id = $2 where id = $1`, [rej.enrollment, sigR]);
  await q(`insert into campaign_sources (campaign_id, source_id) values ($1, $2)`, [rej.campagne, sourceR]);
  await rejeterPost({ ex: pool, organisationId: rej.org, utilisateurId: null, role: 'operator' }, { postId: lpR });
  await balayerAccroches(pool, boss);
  check('h5. fiche rejetée : pas enfilée, et l\'envoi reste retenu en post_a_relire (pas un blocage muet)', (await jobsAccroche(rej)).length === 0 && (await envoiRetenuParUnPost(pool, rej.org, rej.campagne, sigR)) === true);

  console.log('\n# (i) une campagne dont seul l\'objet utilise la variable crée sa ligne');
  const objet = await monde('Bonjour {{prenom}}', { objet: '{{accroche_ia}} : une question' });
  await balayerAccroches(pool, boss);
  check('i1. variable dans l\'objet seul : ligne créée', (await lignes(objet)) === 1);
}

await jouer(creation, etapesAVenir, delai, enfilage, ecriture, lendemain, creditDedie, isolation, ecrivabilite);
await boss.stop({ graceful: false, timeout: 2000 }).catch(() => undefined);
await pool.end();
process.exit(failures === 0 ? 0 : 1);
