// Suppression d'une étape d'une campagne lancée (#219) : exécution RÉELLE, sur Postgres, des participants
// du verrou de séquence. Aucune requête de production n'est recopiée ici : seules les fixtures sont en SQL.
//
// Structure : une section par fonction `jouer(...)`, qui isole chaque section (une exception précoce ne doit pas
// emporter les contrôles suivants). Tâche 4 y ajoute les sections A (classes), B (concurrence), C (droits).
//
// Section « verrou » (tâche 2). Une connexion tierce tient `select 1 from campaigns ... for update` (ce que prendra
// la suppression), change l'état comme le fera la suppression (supprime une étape, décale `current_step`) puis
// commite. Le participant, lancé pendant ce temps, doit être BLOQUÉ par ce verrou (prouvé par pg_blocking_pids),
// puis ne rien écrire de périmé.
//
// Mutations qui font rougir (chacune retire UNE garde ; rouge vu, puis garde remise) :
//   1. sequence.ts, ecrireSousVerrou : retirer l'appel à verrouillerSequence — V1a, V1b (non bloqué) rougissent.
//   2. sequence.ts, ecrireSousVerrou : retirer la comparaison `current_step`/étapes — V1a, V1b rougissent.
//   3. sequence.ts, mettreEnPauseSurEtape : retirer verrouillerSequence — V4a rougit.
//   4. envoi-linkedin.ts, arreterSequenceDeLaLigne : retirer verrouillerSequence — V2a, V2b rougissent.
//   5. envoi-linkedin.ts, arreterSequenceDeLaLigne : pauser même sans rang (`step_id` nul) — V2b rougit.
//   6. sequence.ts, reprendreAbsencesEchues : retirer verrouillerSequence — V3 rougit.
//   7. sequence.ts, reprendreAbsencesEchues : chercher l'étape avec candidat.current_step au lieu de `courant` — V3b rougit.
//   8. sequence.ts, reprendreAbsencesEchues : poser l'échéance avec candidat.current_step — V3 rougit.
//   9. envoi-linkedin.ts / sequence.ts : retirer le `coalesce(next_action_at, now())` des branches « pas de rang » — V2b, V2c, V4b rougissent.
//  10. sequence.ts, SQL_TICK_RELIRE : retirer `for no key update of e` — V5 rougit (la réponse n'est plus retenue, le tick la réécrase).
//
// Tâche 3 (cœur, appelé par le web), sections V6 et V7 :
//  11. packages/core/src/fonctions/sequence.ts, reprendreInscription : retirer verrouillerSequence — V6a, V6b rougissent.
//  12. sequence.ts, reprendreInscription : retirer le repli `jr:reprendre_repli_echeance` — V6c rougit.
//  13. file-du-jour.ts, relancerEnvoiLinkedin : retirer verrouillerSequence — V7a rougit.
//  (V7b n'a pas de mutation propre : le refus d'une étape supprimée vient de plusieurs gardes de rang, redondantes ; V7b fixe le comportement.)
import pg from 'pg';
import {
  tickDueEnrollments,
  reprendreAbsencesEchues,
  mettreEnPauseSurEtape,
  ecrireSousVerrou,
  arreterSequenceDeLaLigne,
  echeanceEtapeSuivante,
  reprendreInscription,
  relancerEnvoi,
  actionIdempotencyKey,
} from './_sequence-supprimer-bundle.mjs';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
const q = (sql, params) => pool.query(sql, params);

let failures = 0;
function check(label, cond, extra = '') {
  console.log(`  ${cond ? 'OK  ' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
}

// Une exception dans une section ne doit pas emporter les suivantes.
async function jouer(...sections) {
  for (const section of sections) {
    try {
      await section();
    } catch (e) {
      check(`section ${section.name} : exception, ses contrôles n'ont PAS été joués`, false, String(e?.stack ?? e));
    }
  }
}

const rire = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;

// ---------------------------------------------------------------------------------------------- fixtures

async function monde() {
  seq += 1;
  const n = `${Date.now().toString(36)}${seq}`;
  const org = (await q(`insert into organizations (name, slug) values ($1, $2) returning id`, [`Org ${n}`, `org-${n}`])).rows[0].id;
  const campagne = (await q(`insert into campaigns (organization_id, name, status, entry_rules) values ($1, 'C', 'active', '{}'::jsonb) returning id`, [org])).rows[0].id;
  const contact = (await q(`insert into contacts (organization_id, first_name, email, linkedin_url) values ($1, 'Lou', $2, $3) returning id`, [org, `lou${n}@test.local`, `https://www.linkedin.com/in/lou-${n}/`])).rows[0].id;
  return { org, campagne, contact, n };
}

/** Étapes `call` (aucun expéditeur) aux positions 0, 1, 2 ; le délai les identifie (A=24, B=48, C=72). */
async function etapes(m, canal = 'call') {
  const ids = [];
  let i = 0;
  for (const delai of [24, 48, 72]) {
    ids.push((await q(`insert into sequence_steps (campaign_id, position, channel, delay_hours) values ($1, $2, $3::channel_kind, $4) returning id`, [m.campagne, i, canal, delai])).rows[0].id);
    i += 1;
  }
  return ids;
}

async function inscrire(m, { statut = 'active', etape = 0, echeance = "now() - interval '1 hour'", resume = null } = {}) {
  return (
    await q(
      `insert into enrollments (organization_id, campaign_id, contact_id, status, current_step, next_action_at, resume_at)
       values ($1, $2, $3, $4::enrollment_status, $5, ${echeance}, ${resume ?? 'null'}) returning id`,
      [m.org, m.campagne, m.contact, statut, etape],
    )
  ).rows[0].id;
}

async function action(m, inscription, etape, statut, canal = 'call') {
  seq += 1;
  return (
    await q(
      `insert into actions (organization_id, enrollment_id, step_id, channel, status, scheduled_for, idempotency_key, dispatched_at)
       values ($1, $2, $3, $4::channel_kind, $5::action_status, now(), $6, ${['dispatched', 'delivered'].includes(statut) ? 'now()' : 'null'}) returning id`,
      [m.org, inscription, etape, canal, statut, `h-${m.n}-${seq}`],
    )
  ).rows[0].id;
}

const etat = async (inscription) => (await q(`select status::text as status, current_step, next_action_at from enrollments where id = $1`, [inscription])).rows[0];
const nbActions = async (inscription) => (await q(`select count(*)::int n from actions where enrollment_id = $1`, [inscription])).rows[0].n;

// ------------------------------------------------------------------------------------- verrou tenu à la main

/** Connexion dédiée qui tient `FOR UPDATE` sur la campagne, comme la suppression le fera. */
async function tenirVerrou(campagne) {
  const client = await pool.connect();
  await client.query('begin');
  await client.query(`select 1 from campaigns where id = $1 for update`, [campagne]);
  const pid = (await client.query('select pg_backend_pid() as pid')).rows[0].pid;
  return {
    client,
    pid,
    async liberer() {
      await client.query('commit');
      client.release();
    },
  };
}

/** Attend (10 s) qu'une requête de verrou de séquence soit réellement bloquée PAR `pid`. */
async function attendreBloque(pid) {
  for (let i = 0; i < 100; i += 1) {
    const r = await q(
      `select 1 from pg_stat_activity where query like '%jr:sequence_verrou_partage%' and $1 = any(pg_blocking_pids(pid))`,
      [pid],
    );
    if (r.rowCount > 0) return true;
    await rire(100);
  }
  return false;
}

/**
 * Lance `fn` pendant que `modifier(client)` s'exécute sous le verrou tenu : vérifie que `fn` est bloquée,
 * applique la modification, commite, laisse `fn` finir. Rend { bloque, resultat }.
 */
async function pendantLeVerrou(m, fn, modifier) {
  const v = await tenirVerrou(m.campagne);
  let termine = false;
  const promesse = fn().finally(() => {
    termine = true;
  });
  promesse.catch(() => undefined);
  const bloque = await attendreBloque(v.pid);
  const termineTropTot = termine;
  // Une garde retirée peut faire croiser le participant et la modification (interblocage) : la connexion tierce
  // est alors annulée et libérée, jamais laissée ouverte (sinon le participant resterait bloqué pour toujours).
  let erreurModification = null;
  try {
    await modifier(v.client);
    await v.liberer();
  } catch (e) {
    erreurModification = String(e?.message ?? e);
    await v.client.query('rollback').catch(() => undefined);
    v.client.release();
  }
  const resultat = await promesse.catch((e) => {
    erreurModification = erreurModification ?? String(e?.message ?? e);
    return undefined;
  });
  if (erreurModification) console.log(`  (modification ou participant en erreur : ${erreurModification})`);
  return { bloque: bloque && !termineTropTot && !erreurModification, resultat };
}

/** Ce que fera la suppression de l'étape au rang `rang` : delete + décalage des inscriptions au-delà. */
const supprimerEtapeEnSQL = (etapeId, rang, campagne) => async (client) => {
  await client.query(`delete from sequence_steps where id = $1`, [etapeId]);
  await client.query(`update enrollments set current_step = current_step - 1 where campaign_id = $1 and current_step > $2`, [campagne, rang]);
};

// ------------------------------------------------------------------------------------------------ section

async function verrouTick() {
  console.log('\n# V1. tick : bloqué par le verrou, puis aucune écriture périmée');
  // V1a : étape déjà passée supprimée, current_step décalé 1 -> 0.
  {
    const m = await monde();
    const [a, b] = await etapes(m);
    const e = await inscrire(m, { etape: 1 });
    await action(m, e, a, 'dispatched');
    const { bloque } = await pendantLeVerrou(m, () => tickDueEnrollments(pool, new Date()), supprimerEtapeEnSQL(a, 0, m.campagne));
    const s = await etat(e);
    check('V1a le tick est bloqué par le FOR UPDATE de la campagne', bloque);
    check('V1a aucune action créée pour l\'ancien rang (rien d\'écrit)', (await q(`select count(*)::int n from actions where enrollment_id = $1 and step_id = $2`, [e, b])).rows[0].n === 0);
    check('V1a current_step reste celui de la suppression (0), pas réécrit à 2', s.current_step === 0 && s.status === 'active', JSON.stringify(s));
  }
  // V1b : une étape PLUS LOIN supprimée, current_step inchangé : la liste d'étapes a changé, rien n'est écrit.
  {
    const m = await monde();
    const [a, , c] = await etapes(m);
    const e = await inscrire(m, { etape: 1 });
    await action(m, e, a, 'dispatched');
    const { bloque } = await pendantLeVerrou(m, () => tickDueEnrollments(pool, new Date()), supprimerEtapeEnSQL(c, 2, m.campagne));
    const s = await etat(e);
    check('V1b le tick est bloqué', bloque);
    check('V1b liste d\'étapes changée : aucune action, current_step inchangé', (await nbActions(e)) === 1 && s.current_step === 1, JSON.stringify(s));
  }
  // V1c : témoin. Même verrou tenu, rien ne change : le tick écrit normalement (le blocage ci-dessus ne vient pas d'un échec).
  {
    const m = await monde();
    const [a, b] = await etapes(m);
    const e = await inscrire(m, { etape: 1 });
    await action(m, e, a, 'dispatched');
    const { bloque } = await pendantLeVerrou(m, () => tickDueEnrollments(pool, new Date()), async () => undefined);
    const s = await etat(e);
    check('V1c témoin : bloqué puis libéré', bloque);
    check('V1c rien n\'a changé : l\'action de B est créée et current_step passe à 2', (await q(`select count(*)::int n from actions where enrollment_id = $1 and step_id = $2`, [e, b])).rows[0].n === 1 && s.current_step === 2, JSON.stringify(s));
  }
}

async function verrouArreterSequence() {
  console.log('\n# V2. arreterSequenceDeLaLigne : bloquée, rang relu sous le verrou, pas de pause sans étape');
  const montage = async (etapeDeLAction) => {
    const m = await monde();
    const ids = await etapes(m, 'linkedin_message');
    const e = await inscrire(m, { etape: 2, echeance: 'null' });
    const act = await action(m, e, ids[etapeDeLAction], 'scheduled', 'linkedin_message');
    const file = (await q(
      `insert into linkedin_action_queue (organization_id, action_id, kind, linkedin_url, contact_id, status, method)
       values ($1, $2, 'message', 'https://www.linkedin.com/in/x/', $3, 'failed', 'serveur') returning id`,
      [m.org, act, m.contact],
    )).rows[0].id;
    return { m, ids, e, act, file };
  };
  // V2a : l'étape A (avant la nôtre B) est supprimée : le rang de B passe de 1 à 0.
  {
    const { m, ids, e, act, file } = await montage(1);
    const { bloque, resultat } = await pendantLeVerrou(m, () => arreterSequenceDeLaLigne(pool, m.org, file, 'cannot_message', 'refus'), supprimerEtapeEnSQL(ids[0], 0, m.campagne));
    const s = await etat(e);
    check('V2a bloquée par le verrou', bloque);
    check('V2a pause au rang relu SOUS le verrou (0), pas au rang lu avant (1)', resultat === true && s.status === 'paused' && s.current_step === 0, JSON.stringify(s));
    check('V2a action failed', (await q(`select status::text s from actions where id = $1`, [act])).rows[0].s === 'failed');
  }
  // V2b : l'étape de l'action (B) est supprimée : plus de rang, action failed, SANS pause.
  {
    const { m, ids, e, act, file } = await montage(1);
    const { bloque, resultat } = await pendantLeVerrou(m, () => arreterSequenceDeLaLigne(pool, m.org, file, 'cannot_message', 'refus'), supprimerEtapeEnSQL(ids[1], 1, m.campagne));
    const s = await etat(e);
    check('V2b bloquée par le verrou', bloque);
    check('V2b étape supprimée : l\'inscription N\'EST PAS mise en pause, son current_step suit la suppression (1)', resultat === true && s.status === 'active' && s.current_step === 1, JSON.stringify(s));
    check('V2b l\'inscription active a une échéance (next_action_at non nul)', s.next_action_at !== null, JSON.stringify(s));
    check('V2b l\'action est failed', (await q(`select status::text s from actions where id = $1`, [act])).rows[0].s === 'failed');
  }
  // V2c : action à step_id nul d'emblée (étape supprimée avant l'appel) : failed, aucune pause, sans attendre de verrou externe.
  {
    const { m, ids, e, act, file } = await montage(1);
    await q(`delete from sequence_steps where id = $1`, [ids[1]]);
    const resultat = await arreterSequenceDeLaLigne(pool, m.org, file, 'cannot_message', 'refus');
    const s = await etat(e);
    check('V2c step_id nul : action failed sans pause', resultat === true && s.status === 'active' && (await q(`select status::text s, step_id from actions where id = $1`, [act])).rows[0].s === 'failed');
    check('V2c l\'inscription active a une échéance (next_action_at non nul)', s.next_action_at !== null, JSON.stringify(s));
  }
}

async function verrouAbsences() {
  console.log('\n# V3. reprendreAbsencesEchues : bloquée, étape cherchée avec le current_step relu sous le verrou');
  const m = await monde();
  const [a, b] = await etapes(m);
  const e = await inscrire(m, { statut: 'paused_absence', etape: 1, echeance: 'null', resume: "now() - interval '1 hour'" });
  await action(m, e, a, 'dispatched');
  const resume = (await q(`select resume_at from enrollments where id = $1`, [e])).rows[0].resume_at;
  const { bloque } = await pendantLeVerrou(m, () => reprendreAbsencesEchues(pool, new Date()), supprimerEtapeEnSQL(a, 0, m.campagne));
  const s = await etat(e);
  check('V3 bloquée par le verrou', bloque);
  check('V3 inscription reprise sur le current_step décalé (0)', s.status === 'active' && s.current_step === 0, JSON.stringify(s));
  // L'échéance repose sur le délai de l'étape de rang 0 (B, 48 h), pas sur celui de l'ancien rang 1 (C, 72 h).
  const attendu = echeanceEtapeSuivante(new Date(resume).getTime(), e, 48);
  check('V3 échéance posée avec le délai de B (rang 0 relu), pas celui de C', s.next_action_at !== null && attendu !== null && new Date(s.next_action_at).getTime() === attendu, `${s.next_action_at} vs ${attendu && new Date(attendu).toISOString()}`);
  void b;

  // V3b : étape EN ÉCHEC (bloquée) à rejouer. paused -> paused_absence direct : current_step pointe B (rang 1), dont
  // l'action est `blocked`. A supprimée : B passe au rang 0. La reprise doit retrouver B par le rang RELU (0) et rejouer
  // son action ; avec le rang périmé (1) elle viserait C et laisserait l'action de B bloquée.
  {
    const m2 = await monde();
    const [a2, b2] = await etapes(m2);
    const e2 = await inscrire(m2, { statut: 'paused_absence', etape: 1, echeance: 'null', resume: "now() - interval '1 hour'" });
    const bloquee = await action(m2, e2, b2, 'blocked');
    // Même clé d'idempotence que celle du tick : `enrollment:étape:0`.
    await q(`update actions set idempotency_key = $2 where id = $1`, [bloquee, `${e2}:${b2}:0`]);
    const { bloque: bloque2 } = await pendantLeVerrou(m2, () => reprendreAbsencesEchues(pool, new Date()), supprimerEtapeEnSQL(a2, 0, m2.campagne));
    const act = (await q(`select status::text s from actions where id = $1`, [bloquee])).rows[0].s;
    const s2 = await etat(e2);
    check('V3b bloquée par le verrou', bloque2);
    check('V3b l\'action bloquée de B est rejouée (étape retrouvée par le rang relu 0)', ['scheduled', 'pending_approval'].includes(act) && s2.current_step === 0, `${act} ${JSON.stringify(s2)}`);
  }
}

async function verrouPauseSurEtape() {
  console.log('\n# V4. mettreEnPauseSurEtape : bloquée, rang relu, pas de pause pour une étape supprimée');
  {
    const m = await monde();
    const [a, b] = await etapes(m, 'email');
    const e = await inscrire(m, { etape: 2, echeance: 'null' });
    const { bloque, resultat } = await pendantLeVerrou(
      m,
      () => mettreEnPauseSurEtape(pool, { organisationId: m.org, campagneId: m.campagne, inscriptionId: e, etapeId: b, motif: 'email_gate:x' }),
      supprimerEtapeEnSQL(a, 0, m.campagne),
    );
    const s = await etat(e);
    check('V4a bloquée par le verrou', bloque);
    check('V4a pause au rang relu (0)', resultat === true && s.status === 'paused' && s.current_step === 0, JSON.stringify(s));
  }
  {
    const m = await monde();
    const [, b] = await etapes(m, 'email');
    const e = await inscrire(m, { etape: 2, echeance: 'null' });
    const { bloque, resultat } = await pendantLeVerrou(
      m,
      () => mettreEnPauseSurEtape(pool, { organisationId: m.org, campagneId: m.campagne, inscriptionId: e, etapeId: b, motif: 'email_gate:x' }),
      supprimerEtapeEnSQL(b, 1, m.campagne),
    );
    const s = await etat(e);
    check('V4b bloquée par le verrou', bloque);
    check('V4b étape supprimée : false, aucune pause', resultat === false && s.status === 'active' && s.current_step === 1, JSON.stringify(s));
    check('V4b l\'inscription active a une échéance (next_action_at non nul)', s.next_action_at !== null, JSON.stringify(s));
  }
}

async function verrouInscription() {
  console.log('\n# V5. tick : la ligne d\'inscription est verrouillée entre la relecture et l\'écriture');
  const m = await monde();
  await etapes(m);
  const e = await inscrire(m, { etape: 1 });
  const row = { id: e, organization_id: m.org, campaign_id: m.campagne, current_step: 1 };
  let reponseBloquee = false;
  let reponseFinie = false;
  let reponse;
  const r = await ecrireSousVerrou(pool, row, (await q(`select id::text from sequence_steps where campaign_id = $1 order by position`, [m.campagne])).rows.map((x) => x.id), async (tx) => {
    // Entre la relecture et l'écriture du tick : une réponse tente de valider `replied` sur la même ligne.
    reponse = q(`update enrollments set status = 'replied' /* jr:harnais_reponse */ where id = $1`, [e]).finally(() => {
      reponseFinie = true;
    });
    reponse.catch(() => undefined);
    const pid = (await tx.query('select pg_backend_pid() as pid')).rows[0].pid;
    for (let i = 0; i < 30 && !reponseFinie && !reponseBloquee; i += 1) {
      reponseBloquee =
        (await q(`select 1 from pg_stat_activity where query like '%jr:harnais_reponse%' and $1 = any(pg_blocking_pids(pid))`, [pid])).rowCount > 0;
      if (!reponseBloquee) await rire(100);
    }
    await tx.query(`update enrollments set current_step = 2, status = 'active' where id = $1`, [e]);
    return true;
  });
  await reponse;
  const s = await etat(e);
  check('V5 la réponse concurrente est bloquée par le verrou du tick (pas validée entre relecture et écriture)', r.perime === false && reponseBloquee);
  check('V5 la réponse n\'est pas écrasée : statut final replied', s.status === 'replied', JSON.stringify(s));
}

// ------------------------------------------------------------------------- tâche 3 : cœur appelé par le web

const ctxOperateur = (m) => ({ ex: pool, organisationId: m.org, utilisateurId: null, role: 'operator' });
const actionDb = async (id) => (await q(`select status::text as status, step_id, scheduled_for from actions where id = $1`, [id])).rows[0];

async function verrouReprendreInscription() {
  console.log('\n# V6. reprendreInscription : bloquée, rang relu sous le verrou, échéance jamais nulle');
  // V6a : B en pause avec son action bloquée ; A (rang 0) supprimée : B passe au rang 0, l'action de B est rejouée.
  {
    const m = await monde();
    const [a, b] = await etapes(m, 'email');
    const e = await inscrire(m, { statut: 'paused', etape: 1, echeance: 'null' });
    await q(`update enrollments set stop_reason = 'email_gate:x' where id = $1`, [e]);
    const bloquee = await action(m, e, b, 'blocked', 'email');
    await q(`update actions set idempotency_key = $2 where id = $1`, [bloquee, actionIdempotencyKey(e, b)]);
    const { bloque } = await pendantLeVerrou(m, () => reprendreInscription(ctxOperateur(m), { inscriptionId: e }), supprimerEtapeEnSQL(a, 0, m.campagne));
    const s = await etat(e);
    const act = (await actionDb(bloquee)).status;
    check('V6a bloquée par le verrou', bloque);
    check('V6a inscription active au rang décalé (0), échéance laissée au départ réel du rejeu', s.status === 'active' && s.current_step === 0 && s.next_action_at === null, JSON.stringify(s));
    check('V6a l\'action de B (étape retrouvée par le rang relu) est rejouée', ['scheduled', 'pending_approval'].includes(act), act);
  }
  // V6b : l'étape en attente (rang 0, A) est supprimée. Pas d'action à rejouer pour la nouvelle étape courante : l'échéance
  // est posée (k = 0 : sans elle, l'inscription resterait active sans échéance pour toujours).
  {
    const m = await monde();
    const [a, b] = await etapes(m, 'email');
    const e = await inscrire(m, { statut: 'paused', etape: 0, echeance: 'null' });
    await q(`update enrollments set stop_reason = 'email_gate:x' where id = $1`, [e]);
    const bloquee = await action(m, e, a, 'blocked', 'email');
    await q(`update actions set idempotency_key = $2 where id = $1`, [bloquee, actionIdempotencyKey(e, a)]);
    const { bloque } = await pendantLeVerrou(m, () => reprendreInscription(ctxOperateur(m), { inscriptionId: e }), supprimerEtapeEnSQL(a, 0, m.campagne));
    const s = await etat(e);
    check('V6b bloquée par le verrou', bloque);
    check('V6b inscription active avec une échéance non nulle (k = 0 compris)', s.status === 'active' && s.current_step === 0 && s.next_action_at !== null, JSON.stringify(s));
    check('V6b aucune action réactivée pour l\'étape supprimée', (await actionDb(bloquee)).status === 'blocked');
    void b;
  }
  // V6c : repli. Le rejeu attendu ne touche aucune ligne (l'action change d'état entre la lecture et le rejeu, dans la
  // même transaction : le moteur l'a annulée) : l'échéance est posée par le repli, pas laissée nulle.
  {
    const m = await monde();
    const [, b] = await etapes(m, 'email');
    const e = await inscrire(m, { statut: 'paused', etape: 1, echeance: 'null' });
    await q(`update enrollments set stop_reason = 'email_gate:x' where id = $1`, [e]);
    const bloquee = await action(m, e, b, 'blocked', 'email');
    await q(`update actions set idempotency_key = $2 where id = $1`, [bloquee, actionIdempotencyKey(e, b)]);
    const exSabote = {
      query: (...args) => pool.query(...args),
      async connect() {
        const c = await pool.connect();
        const query = c.query.bind(c);
        c.query = async (sql, ...reste) => {
          if (typeof sql === 'string' && sql.includes('jr:reprendre_action')) await query(`update actions set status = 'cancelled' where id = $1`, [bloquee]);
          return query(sql, ...reste);
        };
        return c;
      },
    };
    await reprendreInscription({ ...ctxOperateur(m), ex: exSabote }, { inscriptionId: e });
    const s = await etat(e);
    check('V6c rejeu vide : l\'inscription active a une échéance (repli), pas nulle', s.status === 'active' && s.next_action_at !== null, JSON.stringify(s));
  }
}

async function verrouRelancerEnvoi() {
  console.log('\n# V7. relancerEnvoi (LinkedIn) : bloquée, rang relu sous le verrou, aucune réactivation pour une étape supprimée');
  const montage = async () => {
    const m = await monde();
    const ids = await etapes(m, 'linkedin_message');
    const e = await inscrire(m, { statut: 'paused', etape: 1, echeance: 'null' });
    await q(`update enrollments set stop_reason = 'linkedin_refus:profile_not_found' where id = $1`, [e]);
    const act = await action(m, e, ids[1], 'failed', 'linkedin_message');
    await q(
      `insert into linkedin_action_queue (organization_id, action_id, kind, linkedin_url, contact_id, status, error_code, method)
       values ($1, $2, 'message', 'https://www.linkedin.com/in/x/', $3, 'failed', 'profile_not_found', 'serveur')`,
      [m.org, act, m.contact],
    );
    return { m, ids, e, act };
  };
  // V7a : A (avant la nôtre) supprimée : B passe du rang 1 au rang 0 ET current_step de 1 à 0 : la garde de rang reste cohérente.
  {
    const { m, ids, e, act } = await montage();
    const { bloque } = await pendantLeVerrou(m, () => relancerEnvoi(ctxOperateur(m), { actionId: act }), supprimerEtapeEnSQL(ids[0], 0, m.campagne));
    const s = await etat(e);
    check('V7a bloquée par le verrou', bloque);
    check('V7a relance acceptée sur le rang relu : inscription active au rang 0, échéance au départ réel', s.status === 'active' && s.current_step === 0 && s.next_action_at === null, JSON.stringify(s));
    check('V7a action rejouée (scheduled)', ['scheduled', 'pending_approval'].includes((await actionDb(act)).status), JSON.stringify(await actionDb(act)));
  }
  // V7b : l'étape de l'action (B) est supprimée : refus, rien n'est réactivé.
  {
    const { m, ids, e, act } = await montage();
    let erreur = null;
    const { bloque } = await pendantLeVerrou(
      m,
      () => relancerEnvoi(ctxOperateur(m), { actionId: act }).catch((x) => {
        erreur = String(x?.message ?? x);
      }),
      supprimerEtapeEnSQL(ids[1], 1, m.campagne),
    );
    const s = await etat(e);
    check('V7b bloquée par le verrou', bloque);
    check('V7b refus « séquence arrêtée » (action sans étape), pas de réactivation', erreur === 'La séquence de ce contact est arrêtée : l’envoi ne peut pas repartir.', String(erreur));
    check('V7b action toujours failed, inscription toujours en pause', (await actionDb(act)).status === 'failed' && s.status === 'paused', JSON.stringify(s));
  }
}

await jouer(verrouTick, verrouArreterSequence, verrouAbsences, verrouPauseSurEtape, verrouInscription, verrouReprendreInscription, verrouRelancerEnvoi);

await pool.end();
console.log(failures === 0 ? '\nTOUT OK' : `\n${failures} ÉCHEC(S)`);
process.exit(failures === 0 ? 0 : 1);
