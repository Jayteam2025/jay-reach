// Accroche IA, tâche 6 : exécution RÉELLE du tick, du rejeu LinkedIn et des relâches sur Postgres.
// Aucune requête de production n'est recopiée : seules les fixtures sont en SQL.
//
// Mutations qui font rougir :
//   1. sequence.ts : ne pas passer `accrocheEnAttente` à composeTick — (a) rougit (missing_variable).
//   2. tick.ts : retirer le filtre de `accroche_ia` des variables non résolues — (a) rougit.
//   3. accroches.ts : `acc.status <> 'pending'` -> vrai — (f2) rougit (une accroche pending relâchée).
//   4. accroches.ts : retirer `a.block_reason = 'accroche_en_attente'` des relâches — (f3) rougit.
//   5. message-values.ts : retirer la jointure `acc` — (b) rougit (corps rendu sans accroche), et (b2).
//   6. traitements.ts : retirer la branche `accroche_en_attente` du rejeu — (e) rougit (action restée scheduled).
//   7. message-values.ts : ne pas retirer accroche_ia de variablesManquantes — (e) rougit (missing_variable).
//   8. accroches.ts : retirer `on conflict do nothing` — (a2) rougit au deuxième tick (violation d'unicité).
import pg from 'pg';
import PgBoss from 'pg-boss';
import {
  tickDueEnrollments,
  rejouerActionsLinkedInEnAttente,
  chargerLigneInscription,
  buildMessageValues,
  registerQueues,
  lireValeursContact,
  renderTemplate,
  etatAccrochePour,
  rendreCorpsDeLEtape,
  relacherActionsEnAttenteDAccroche,
  relacherAttentesResolues,
} from './_accroche-tick-bundle.mjs';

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

const TEXTE = 'Votre post sur le recrutement m\'a fait penser à notre échange.';
let seq = 0;

/** Une organisation, une campagne active à UNE étape LinkedIn dont le corps est `corps`, une inscription due. */
async function monde(corps, { campagneStatus = 'active' } = {}) {
  seq += 1;
  const n = `${Date.now().toString(36)}${seq}`;
  const org = (await q(`insert into organizations (name, slug) values ($1, $2) returning id`, [`Org ${n}`, `org-${n}`])).rows[0].id;
  const campagne = (await q(`insert into campaigns (organization_id, name, status) values ($1, 'C', $2) returning id`, [org, campagneStatus])).rows[0].id;
  const gabarit = (
    await q(
      `insert into message_templates (organization_id, name, channel, locale, body) values ($1, 'Modele', 'linkedin_message', 'fr', $2) returning id`,
      [org, corps],
    )
  ).rows[0].id;
  const etape = (
    await q(`insert into sequence_steps (campaign_id, position, channel, template_parent_id) values ($1, 0, 'linkedin_message', $2) returning id`, [campagne, gabarit])
  ).rows[0].id;
  const contact = (
    await q(`insert into contacts (organization_id, first_name, linkedin_url) values ($1, 'Test', $2) returning id`, [org, `https://www.linkedin.com/in/test-${n}/`])
  ).rows[0].id;
  const enrollment = (
    await q(
      `insert into enrollments (organization_id, campaign_id, contact_id, status, next_action_at) values ($1, $2, $3, 'active', now() - interval '1 minute') returning id`,
      [org, campagne, contact],
    )
  ).rows[0].id;
  return { org, campagne, gabarit, etape, contact, enrollment };
}
const action = async (m) => (await q(`select * from actions where enrollment_id = $1`, [m.enrollment])).rows[0];
const accroche = async (m) => (await q(`select * from accroches where enrollment_id = $1`, [m.enrollment])).rows[0];
const lignes = async (m) => (await q(`select count(*)::int as n from accroches where organization_id = $1`, [m.org])).rows[0].n;
const etatAccroche = (m, statut, texte = null) =>
  q(`update accroches set status = $2, text = $3, updated_at = now() where enrollment_id = $1`, [m.enrollment, statut, texte]);
/** Rend l'action assez vieille pour le rejeu, comme le temps le ferait. */
const vieillir = (m) => q(`update actions set created_at = now() - interval '10 minutes' where enrollment_id = $1`, [m.enrollment]);
const jobsDispatch = async (m) =>
  (await q(`select data from pgboss.job where name = 'actions.dispatch' and data->>'organizationId' = $1`, [m.org])).rows.map((r) => r.data);

async function blocageEtRelache() {
  console.log('\n# (a) le tick bloque une étape dont l\'accroche n\'est pas écrite');
  const m = await monde('{{accroche_ia}} Bonjour {{prenom}}');
  await tickDueEnrollments(pool, new Date());
  const acc = await accroche(m);
  const a = await action(m);
  const e = (await q(`select current_step, status, next_action_at from enrollments where id = $1`, [m.enrollment])).rows[0];
  check('a. ligne accroche créée pending', acc?.status === 'pending' && acc.contact_id === m.contact && acc.campaign_id === m.campagne, JSON.stringify(acc));
  check('a. action bloquée accroche_en_attente (et non missing_variable)', a?.status === 'blocked' && a?.block_reason === 'accroche_en_attente', JSON.stringify(a));
  check('a. l\'inscription n\'avance pas', e.current_step === 0 && e.status === 'active' && e.next_action_at === null, JSON.stringify(e));
  check('a. le drapeau requiresApproval est écrit (pour la relâche)', a?.payload?.requiresApproval === false, JSON.stringify(a?.payload));
  await q(`update enrollments set next_action_at = now() - interval '1 minute' where id = $1`, [m.enrollment]);
  await tickDueEnrollments(pool, new Date());
  check('a2. un second tick ne duplique ni la ligne ni l\'action', (await lignes(m)) === 1 && (await q(`select 1 from actions where enrollment_id = $1`, [m.enrollment])).rowCount === 1);

  console.log('\n# (b) accroche écrite + relâche : l\'action repart avec l\'accroche dans le corps');
  await etatAccroche(m, 'written', TEXTE);
  const relachees = await relacherActionsEnAttenteDAccroche(pool, m.org, m.enrollment);
  const b = await action(m);
  check('b. une action relâchée', relachees === 1 && b.status === 'scheduled' && b.block_reason === null && b.body_frozen_at === null, JSON.stringify({ relachees, b }));
  // L'action du tick vient d'être créée : le rejeu ne reprend que les actions de plus de deux minutes.
  await vieillir(m);
  const rejouees = await rejouerActionsLinkedInEnAttente({ pool, boss });
  const jobs = await jobsDispatch(m);
  const corps = jobs[0]?.linkedin?.messageBody ?? '';
  check('b. le rejeu enfile l\'action', rejouees >= 1 && jobs.length === 1, `${rejouees} / ${jobs.length} job(s)`);
  check('b. le corps RE-RENDU au départ contient l\'accroche', corps === `${TEXTE} Bonjour Test`, corps);
  const ligne = await chargerLigneInscription(pool, m.enrollment);
  const valeursWorker = buildMessageValues(ligne);
  const valeursCoeur = (await lireValeursContact(pool, m.org, m.contact, m.campagne)).valeurs;
  check('b2. le worker et lireValeursContact résolvent la même accroche',
    valeursWorker.accroche_ia === TEXTE && valeursCoeur.accroche_ia === TEXTE, `${valeursWorker.accroche_ia} / ${valeursCoeur.accroche_ia}`);
  check('b2. le rendu de l\'aperçu et celui du worker sont identiques',
    renderTemplate('{{accroche_ia}} Bonjour {{prenom}}', valeursWorker).text === renderTemplate('{{accroche_ia}} Bonjour {{prenom}}', valeursCoeur).text);
}

async function accrocheEnEchec() {
  console.log('\n# (c) accroche failed + relâche : l\'action finit missing_variable, accroche_ia nommée');
  for (const statut of ['failed', 'refused', 'guard_failed']) {
    const m = await monde('{{accroche_ia}} Bonjour');
    await tickDueEnrollments(pool, new Date());
    await etatAccroche(m, statut);
    await relacherActionsEnAttenteDAccroche(pool, m.org, m.enrollment);
    await vieillir(m);
    await rejouerActionsLinkedInEnAttente({ pool, boss });
    const a = await action(m);
    check(`c. ${statut} : missing_variable avec accroche_ia nommée`,
      a?.status === 'blocked' && a?.block_reason === 'missing_variable' && JSON.stringify(a.payload?.missingVariables) === '["accroche_ia"]', JSON.stringify(a));
    check(`c. ${statut} : rien n'est enfilé`, (await jobsDispatch(m)).length === 0);
  }
}

async function campagneSansLaVariable() {
  console.log('\n# (d) une campagne sans {{accroche_ia}} ne change pas');
  const m = await monde('Bonjour {{prenom}}');
  await tickDueEnrollments(pool, new Date());
  const a = await action(m);
  check('d. aucune ligne accroche créée', (await lignes(m)) === 0);
  check('d. l\'action part normalement (scheduled, sans motif)', a?.status === 'scheduled' && a?.block_reason === null, JSON.stringify(a));
  const ligne = await chargerLigneInscription(pool, m.enrollment);
  const rendu = await rendreCorpsDeLEtape(pool, ligne, m.gabarit);
  check('d. le rendu d\'un corps sans la variable ne lit ni n\'écrit rien', rendu.accrocheEnAttente === false && rendu.texte === 'Bonjour Test' && (await lignes(m)) === 0, JSON.stringify(rendu));
  const etat = await etatAccrochePour(pool, m.org, m.enrollment);
  check('d. etatAccrochePour crée la ligne pending, une seule fois', etat?.statut === 'pending' && etat.texte === null && (await etatAccrochePour(pool, m.org, m.enrollment))?.statut === 'pending' && (await lignes(m)) === 1, JSON.stringify(etat));
  const autreOrg = await monde('x');
  check('d. etatAccrochePour filtre l\'organisation (inscription d\'une autre org : null, rien créé)', (await etatAccrochePour(pool, autreOrg.org, m.enrollment)) === null);
}

async function relachePostPuisAccroche() {
  console.log('\n# (e) post relu : la relâche de post_a_relire alors que l\'accroche est pending → accroche_en_attente au départ');
  const m = await monde('{{accroche_ia}} Bonjour');
  await q(`insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status) values ($1,$2,$3,$4,'pending')`, [m.org, m.enrollment, m.contact, m.campagne]);
  await q(
    `insert into actions (organization_id, enrollment_id, step_id, channel, status, block_reason, idempotency_key, created_at)
     values ($1,$2,$3,'linkedin_message','blocked','post_a_relire',$4, now() - interval '10 minutes')`,
    [m.org, m.enrollment, m.etape, `${m.enrollment}:${m.etape}:0`],
  );
  // Ce que `relacherLesRetenuesDuPost` écrit : l'action redevient scheduled, motif effacé.
  await q(`update actions set status = 'scheduled', block_reason = null where enrollment_id = $1`, [m.enrollment]);
  await rejouerActionsLinkedInEnAttente({ pool, boss });
  const a = await action(m);
  check('e. le départ rebloque accroche_en_attente, jamais missing_variable',
    a?.status === 'blocked' && a?.block_reason === 'accroche_en_attente', JSON.stringify(a));
  check('e. rien n\'est enfilé', (await jobsDispatch(m)).length === 0);
}

async function ligneChargeePerimee() {
  console.log('\n# (g) ligne chargée avec accroche pending, passée written avant le rendu : part avec le texte frais');
  const m = await monde('{{accroche_ia}} Bonjour {{prenom}}');
  await tickDueEnrollments(pool, new Date());
  const perimee = await chargerLigneInscription(pool, m.enrollment);
  check('g. la ligne chargée ne porte pas l\'accroche (pending)', perimee.accroche_text === null);
  await etatAccroche(m, 'written', TEXTE);
  const rendu = await rendreCorpsDeLEtape(pool, perimee, m.gabarit);
  check('g. le rendu lit l\'état frais : texte injecté, rien de manquant, pas d\'attente',
    rendu.texte === `${TEXTE} Bonjour Test` && rendu.variablesManquantes.length === 0 && rendu.accrocheEnAttente === false, JSON.stringify(rendu));
  // Le même scénario de bout en bout : l'action retenue est relâchée puis rejouée, elle part avec le texte.
  await relacherActionsEnAttenteDAccroche(pool, m.org, m.enrollment);
  await vieillir(m);
  await rejouerActionsLinkedInEnAttente({ pool, boss });
  const jobs = await jobsDispatch(m);
  check('g. l\'action est enfilée avec l\'accroche, jamais missing_variable',
    jobs.length === 1 && jobs[0]?.linkedin?.messageBody === `${TEXTE} Bonjour Test` && (await action(m)).block_reason === null, JSON.stringify(jobs));
  // Et l'inverse : accroche écrite puis passée failed avant le rendu, sur une ligne chargée écrite : missing_variable nommée.
  const n = await monde('{{accroche_ia}} Bonjour');
  await q(`insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status, text) values ($1,$2,$3,$4,'written',$5)`, [n.org, n.enrollment, n.contact, n.campagne, TEXTE]);
  const lue = await chargerLigneInscription(pool, n.enrollment);
  await etatAccroche(n, 'failed', null);
  const r2 = await rendreCorpsDeLEtape(pool, lue, n.gabarit);
  check('g2. écrite au chargement puis failed : le rendu ne réutilise pas le texte périmé', r2.variablesManquantes.includes('accroche_ia') && r2.accrocheEnAttente === false, JSON.stringify(r2));
}

async function balayageDesAttentesResolues() {
  console.log('\n# (f) relacherAttentesResolues : la course tick / écriture');
  const bloquee = async (m) => {
    await q(
      `insert into actions (organization_id, enrollment_id, step_id, channel, status, block_reason, idempotency_key)
       values ($1,$2,$3,'linkedin_message','blocked','accroche_en_attente',$4)`,
      [m.org, m.enrollment, m.etape, `${m.enrollment}:${m.etape}:0`],
    );
  };
  const f1 = await monde('{{accroche_ia}} Bonjour');
  await q(`insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status, text) values ($1,$2,$3,$4,'written',$5)`, [f1.org, f1.enrollment, f1.contact, f1.campagne, TEXTE]);
  await bloquee(f1);
  const f2 = await monde('{{accroche_ia}} Bonjour');
  await q(`insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status) values ($1,$2,$3,$4,'pending')`, [f2.org, f2.enrollment, f2.contact, f2.campagne]);
  await bloquee(f2);
  // f3 : bloquée pour un AUTRE motif, accroche écrite : ne doit pas être relâchée.
  const f3 = await monde('{{accroche_ia}} Bonjour');
  await q(`insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status, text) values ($1,$2,$3,$4,'written',$5)`, [f3.org, f3.enrollment, f3.contact, f3.campagne, TEXTE]);
  await bloquee(f3);
  await q(`update actions set block_reason = 'missing_variable' where enrollment_id = $1`, [f3.enrollment]);
  // f4 : inscription arrêtée : pas relâchée.
  const f4 = await monde('{{accroche_ia}} Bonjour');
  await q(`insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status, text) values ($1,$2,$3,$4,'written',$5)`, [f4.org, f4.enrollment, f4.contact, f4.campagne, TEXTE]);
  await bloquee(f4);
  await q(`update enrollments set status = 'stopped' where id = $1`, [f4.enrollment]);
  // f5 : politique d'approbation « tout » : relâchée en pending_approval, jamais scheduled.
  const f5 = await monde('{{accroche_ia}} Bonjour');
  await q(`update campaigns set approval_policy = '{"mode":"all"}'::jsonb where id = $1`, [f5.campagne]);
  await q(`insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status, text) values ($1,$2,$3,$4,'written',$5)`, [f5.org, f5.enrollment, f5.contact, f5.campagne, TEXTE]);
  await bloquee(f5);

  const n = await relacherAttentesResolues(pool);
  check('f. une action bloquée dont l\'accroche est déjà written est relâchée',
    (await action(f1)).status === 'scheduled' && (await action(f1)).block_reason === null);
  check('f2. une accroche encore pending ne relâche rien', (await action(f2)).status === 'blocked' && (await action(f2)).block_reason === 'accroche_en_attente');
  check('f3. un autre motif de blocage n\'est pas touché', (await action(f3)).status === 'blocked' && (await action(f3)).block_reason === 'missing_variable');
  check('f4. une inscription arrêtée n\'est pas relâchée', (await action(f4)).status === 'blocked');
  check('f5. la politique d\'approbation est restituée (pending_approval)', (await action(f5)).status === 'pending_approval', (await action(f5)).status);
  check('f. le compte rendu dit ce qui a été relâché', n >= 2, String(n));

  // L'isolation par organisation : la relâche par inscription ne touche pas l'inscription d'une autre organisation.
  const g = await monde('{{accroche_ia}} Bonjour');
  await bloquee(g);
  const autre = await monde('x');
  const touches = await relacherActionsEnAttenteDAccroche(pool, autre.org, g.enrollment);
  check('f6. la relâche par inscription filtre l\'organisation', touches === 0 && (await action(g)).status === 'blocked', String(touches));
}

await jouer(blocageEtRelache, accrocheEnEchec, campagneSansLaVariable, relachePostPuisAccroche, ligneChargeePerimee, balayageDesAttentesResolues);
await boss.stop({ graceful: false, timeout: 2000 }).catch(() => undefined);
await pool.end();
process.exit(failures === 0 ? 0 : 1);
