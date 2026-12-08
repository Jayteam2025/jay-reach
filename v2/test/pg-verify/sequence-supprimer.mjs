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
//
// Tâche 4 (suppression elle-même), sections A (classes, résultat calculé AVANT), B (concurrence), C (droits).
// Mutations de packages/core/src/fonctions/sequence.ts (supprimerEtape) qui font rougir (rouge vu, garde remise) :
//  14. retirer le décalage (`current_step - 1`) — A1 (c > k, completed, stopped...) rougit.
//  15. `>=` au lieu de `>` dans le décalage — A1 (c = k...) rougit.
//  16. retirer la passe 1 de la file — B3d rougit.   17. retirer la passe 2 — B3e rougit.
//  18. retirer `a.body_frozen_at is null` de la branche LinkedIn — B3a, B3b rougissent.
//  19. retirer la branche « réclamée puis refusée » — B3c, B3d rougissent.
//  20. retirer la garde de file (processing/sent/indéterminé) de l'étape 6 — B3c, A6 rougissent.
//  21. retirer l'exclusion `test:%` du réveil — A1 (c12) ; de la requête « en vol » — A1 (c13).
//  22. retirer le réveil — A1 (c3, c4, c5) ; `now()` au lieu de `scheduled_for` — A1 (c3, c4, c5).
//  23. retirer l'étape 12 (échéance des envois en vol) — A1 (c6), A6, B11.
//  24. retirer la règle (b) — A5.   25. retirer le pré-verrou des inscriptions (étape 4) — B1, B5, B8 (40P01), B10.
//  26. retirer l'étape 4 bis (verrou des actions de l'étape) — B11 (X annulée : rouge sémantique, pas un délai d'attente).
//  28. retirer le `not exists` de l'étape 10 (en vol) — C1 (§8) : échéance posée à tort, l'inscription n'avance plus.
//  27. FOR SHARE au lieu de FOR UPDATE sur la campagne — B1, B5 ne sont plus bloqués.
// Entrelacements forcés par pg_blocking_pids ; les 40P01 (B7, B10) par des pools à `deadlock_timeout` imposé (la
// victime est celle dont le délai expire en premier). `applyToEnrollment` (privée) est rejouée à la main en B8.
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
  supprimer,
  SQL_GELER_CORPS_EMAIL,
  SQL_ENFILER_ACTION_LINKEDIN,
  SQL_RECLAMER_ACTION,
  enregistrerResultat,
  cloreDepartReel,
  reprendreInscriptionsSansCoordonnee,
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

// ======================================================================================= tâche 4
// Sections A (classes), B (concurrence), C (droits) de la suppression d'une étape. Chaque résultat attendu est
// calculé AVANT la suppression (jamais relu après l'avoir écrit).

const ctxAdmin = (m, ex = pool) => ({ ex, organisationId: m.org, utilisateurId: null, role: 'admin' });
const supprimerEtape = (m, etapeId, ex = pool) => supprimer.supprimerEtape(ctxAdmin(m, ex), { campagneId: m.campagne, etapeId });
const nomErreur = (e) => String(e?.constructor?.name ?? e);

let petit = 100;
/** Un id plus petit que tout uuid aléatoire : la suppression le verrouille en premier (order by id). */
const idPetit = () => uuidFixe((petit += 1));
const uuidFixe = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

async function contactNeuf(m) {
  seq += 1;
  return (await q(`insert into contacts (organization_id, first_name, email, linkedin_url) values ($1, 'Lou', $2, $3) returning id`,
    [m.org, `c${m.n}-${seq}@test.local`, `https://www.linkedin.com/in/c-${m.n}-${seq}/`])).rows[0].id;
}

/** Étapes aux positions et canaux donnés : defs = [[position, canal, délai en heures]]. */
async function etapesPos(m, defs) {
  const ids = [];
  for (const [pos, canal, delai] of defs) {
    ids.push((await q(`insert into sequence_steps (campaign_id, position, channel, delay_hours) values ($1, $2, $3::channel_kind, $4) returning id`, [m.campagne, pos, canal, delai])).rows[0].id);
  }
  return ids;
}

/** Inscription avec son propre contact (un seul vivant par contact). `echeance` est une expression SQL. */
async function insc(m, { statut = 'active', etape = 0, echeance = 'null', id = null, raison = null, resume = 'null' } = {}) {
  const contact = await contactNeuf(m);
  return (await q(
    `insert into enrollments (id, organization_id, campaign_id, contact_id, status, current_step, next_action_at, stop_reason, resume_at, ended_at)
     values (coalesce($6::uuid, gen_random_uuid()), $1, $2, $3, $4::enrollment_status, $5, ${echeance}, $7, ${resume},
             case when $4::text in ('completed', 'stopped', 'replied', 'bounced') then now() else null end) returning id`,
    [m.org, m.campagne, contact, statut, etape, id, raison])).rows[0].id;
}

/** Action d'une étape. `prevue` : expression SQL pour scheduled_for ; `cle` : clé d'idempotence (défaut unique). */
async function act(m, e, etape, statut, { canal = 'call', prevue = "now() + interval '1 day'", gelee = false, depart = null, cle = null } = {}) {
  seq += 1;
  return (await q(
    `insert into actions (organization_id, enrollment_id, step_id, channel, status, scheduled_for, idempotency_key, dispatched_at, body_frozen_at)
     values ($1, $2, $3, $4::channel_kind, $5::action_status, ${prevue}, $6, ${depart ?? 'null'}, ${gelee ? 'now()' : 'null'}) returning id`,
    [m.org, e, etape, canal, statut, cle ?? `h-${m.n}-${seq}`])).rows[0].id;
}

const ligneEtat = async (e) => (await q(`select status::text as status, current_step as c, next_action_at, next_action_at::text as na from enrollments where id = $1`, [e])).rows[0];
const statutAction = async (id) => (await q(`select status::text as s, step_id, error from actions where id = $1`, [id])).rows[0];
const etapesDe = async (campagne) => (await q(`select id from sequence_steps where campaign_id = $1 order by position`, [campagne])).rows.map((r) => r.id);
const etapeAuRang = async (campagne, rang) => (await q(`select id from sequence_steps where campaign_id = $1 order by position offset $2 limit 1`, [campagne, rang])).rows[0]?.id ?? null;
const memeInstant = async (e, texte) => (await q(`select next_action_at = $2::timestamptz as ok from enrollments where id = $1`, [e, texte])).rows[0].ok === true;
const planifie = async (action) => (await q(`select scheduled_for::text as t from actions where id = $1`, [action])).rows[0].t;

/** Prochaine étape qu'une inscription DEVRAIT viser après la suppression du rang k, calculée sur la liste d'AVANT. */
const prochaineAttendue = (liste, c, k) => (c < k ? liste[c] : c === k ? liste[k + 1] : liste[c]) ?? null;

// ------------------------------------------------------------------------------------------------ A

async function classesA() {
  console.log('\n# A1. classes : positions à trous (0, 2, 3, 5, 7), étape du milieu (rang 2, position 3) supprimée');
  const m = await monde();
  const S = await etapesPos(m, [[0, 'call', 24], [2, 'call', 48], [3, 'call', 72], [5, 'call', 96], [7, 'call', 120]]);
  const K = 2;
  const futur = "now() + interval '3 days'";
  const passe = "now() - interval '2 days'";
  const cas = {};
  const prec = (e) => act(m, e, S[1], 'dispatched', { depart: "now() - interval '5 days'" });

  cas.c1 = await insc(m, { etape: 0, echeance: passe });
  cas.c2 = await insc(m, { etape: 2, echeance: passe });
  await prec(cas.c2);
  cas.c3 = await insc(m, { etape: 2 });
  await prec(cas.c3);
  const a3 = await act(m, cas.c3, S[2], 'pending_approval', { prevue: futur });
  cas.c4 = await insc(m, { etape: 2 });
  await prec(cas.c4);
  const a4 = await act(m, cas.c4, S[2], 'blocked', { prevue: passe });
  cas.c5 = await insc(m, { etape: 3 });
  await prec(cas.c5);
  const a5 = await act(m, cas.c5, S[2], 'scheduled', { prevue: futur });
  cas.c6 = await insc(m, { etape: 3 });
  const depart6 = "date_trunc('milliseconds', now() - interval '1 hour')";
  const a6 = await act(m, cas.c6, S[2], 'dispatched', { depart: depart6 });
  cas.c7 = await insc(m, { etape: 4, echeance: "now() + interval '2 days'" });
  cas.c8 = await insc(m, { statut: 'completed', etape: 5 });
  cas.c9a = await insc(m, { statut: 'stopped', etape: 4, raison: 'x' });
  cas.c9b = await insc(m, { statut: 'replied', etape: 3 });
  cas.c9c = await insc(m, { statut: 'bounced', etape: 4 });
  cas.c10 = await insc(m, { statut: 'stopped', etape: 2, raison: 'not_sendable' });
  cas.c11 = await insc(m, { statut: 'paused', etape: 2 });
  const a11 = await act(m, cas.c11, S[2], 'blocked');
  cas.c11b = await insc(m, { statut: 'paused_absence', etape: 3, echeance: "now() + interval '4 days'", resume: "now() + interval '4 days'" });
  cas.c12 = await insc(m, { etape: 3 });
  const a12 = await act(m, cas.c12, S[2], 'scheduled', { cle: `test:${m.n}` });
  // Envoi de test dont l'action de k est PARTIE : jamais échéancé non plus (exclusion `test:%` de la requête « en vol »).
  cas.c13 = await insc(m, { etape: 3 });
  const a13 = await act(m, cas.c13, S[2], 'dispatched', { cle: `test:${m.n}-parti`, depart: "now() - interval '1 hour'" });

  // Autre organisation : même forme, doit rester intacte.
  const m2 = await monde();
  const S2 = await etapesPos(m2, [[0, 'call', 24], [2, 'call', 48], [3, 'call', 72], [5, 'call', 96], [7, 'call', 120]]);
  const autre = await insc(m2, { etape: 3 });
  const aAutre = await act(m2, autre, S2[2], 'scheduled');
  const avantAutre = JSON.stringify([await ligneEtat(autre), await statutAction(aAutre)]);

  // ORACLE : calculé avant, depuis la base.
  const liste = await etapesDe(m.campagne);
  const pre = {};
  for (const [nom, e] of Object.entries(cas)) pre[nom] = await ligneEtat(e);
  const p3 = await planifie(a3), p4 = await planifie(a4), p5 = await planifie(a5);
  const D6 = new Date((await q(`select dispatched_at from actions where id = $1`, [a6])).rows[0].dispatched_at).getTime();
  const attendu6 = echeanceEtapeSuivante(D6, cas.c6, 96);

  await supprimerEtape(m, S[K]);

  const post = {};
  for (const [nom, e] of Object.entries(cas)) post[nom] = await ligneEtat(e);
  const suivante = async (nom) => etapeAuRang(m.campagne, post[nom].c);
  check('A1 l\'étape est supprimée, 4 restent', (await etapesDe(m.campagne)).length === 4);
  const vise = async (nom) => (await suivante(nom)) === prochaineAttendue(liste, pre[nom].c, K);

  check('A1 c < k : rien ne bouge (c, échéance, prochaine étape)', post.c1.c === 0 && post.c1.na === pre.c1.na && (await vise('c1')));
  check('A1 c = k sans action : c inchangé, la suivante garde le créneau, vise la suivante', post.c2.c === 2 && post.c2.na === pre.c2.na && (await vise('c2')));
  check('A1 c = k, action pending_approval : annulée, réveil EXACTEMENT à son scheduled_for (futur)', (await statutAction(a3)).s === 'cancelled' && post.c3.c === 2 && (await memeInstant(cas.c3, p3)) && (await vise('c3')), JSON.stringify(post.c3));
  check('A1 c = k, action bloquée : annulée, réveil EXACTEMENT à son scheduled_for (passé)', (await statutAction(a4)).s === 'cancelled' && post.c4.c === 2 && (await memeInstant(cas.c4, p4)) && (await vise('c4')), JSON.stringify(post.c4));
  check('A1 c = k+1, action scheduled non partie : annulée, c = k, réveil à son scheduled_for', (await statutAction(a5)).s === 'cancelled' && post.c5.c === 2 && (await memeInstant(cas.c5, p5)) && (await vise('c5')), JSON.stringify(post.c5));
  check('A1 action de k en vol (dispatched) : NON annulée, c = k, échéance posée = départ + délai de la suivante (96 h)', (await statutAction(a6)).s === 'dispatched' && post.c6.c === 2 && post.c6.next_action_at !== null && new Date(post.c6.next_action_at).getTime() === attendu6 && (await vise('c6')), `${post.c6.na} vs ${attendu6 && new Date(attendu6).toISOString()}`);
  check('A1 c > k : c - 1, échéance gardée, vise la même étape', post.c7.c === 3 && post.c7.na === pre.c7.na && (await vise('c7')));
  check('A1 terminée (completed c = N) : c - 1, reste completed', post.c8.c === 4 && post.c8.status === 'completed');
  check('A1 stopped / replied / bounced : c - 1', post.c9a.c === 3 && post.c9b.c === 2 && post.c9c.c === 3 && post.c9a.status === 'stopped' && post.c9b.status === 'replied' && post.c9c.status === 'bounced');
  check('A1 stopped/not_sendable à c = k : c inchangé', post.c10.c === 2 && post.c10.status === 'stopped');
  check('A1 paused : action bloquée de k annulée, c inchangé, pas de réveil', (await statutAction(a11)).s === 'cancelled' && post.c11.c === 2 && post.c11.status === 'paused' && post.c11.na === null);
  check('A1 paused_absence : c - 1, échéance gardée', post.c11b.c === 2 && post.c11b.status === 'paused_absence' && post.c11b.na === pre.c11b.na);
  check('A1 envoi de test : action annulée, jamais réveillé ni échéancé', (await statutAction(a12)).s === 'cancelled' && post.c12.c === 2 && post.c12.na === null && post.c12.status === 'active', JSON.stringify(post.c12));
  check('A1 envoi de test dont l\'action de k est partie : action intacte, c = k, JAMAIS échéancé', (await statutAction(a13)).s === 'dispatched' && post.c13.c === 2 && post.c13.na === null, JSON.stringify(post.c13));
  check('A1 une autre organisation reste intacte', JSON.stringify([await ligneEtat(autre), await statutAction(aAutre)]) === avantAutre);

  // Un tick joué après la suppression crée l'action de la bonne étape, et aucune pour la supprimée.
  await q(`update enrollments set next_action_at = now() - interval '1 hour' where id = any($1::uuid[])`, [[cas.c1, cas.c2, cas.c3, cas.c4, cas.c5]]);
  await tickDueEnrollments(pool, new Date());
  for (const nom of ['c1', 'c2', 'c3', 'c4', 'c5']) {
    const voulue = prochaineAttendue(liste, pre[nom].c, K);
    const cree = (await q(`select count(*)::int n from actions where idempotency_key = $1`, [actionIdempotencyKey(cas[nom], voulue)])).rows[0].n;
    const pourSupprimee = (await q(`select count(*)::int n from actions where idempotency_key = $1`, [actionIdempotencyKey(cas[nom], S[K])])).rows[0].n;
    check(`A1 tick ${nom} : action créée pour la bonne étape, aucune pour la supprimée`, cree === 1 && pourSupprimee === 0, `${cree}/${pourSupprimee}`);
  }
}

async function classesAZero() {
  console.log('\n# A2. k = 0 : première étape supprimée');
  const m = await monde();
  const S = await etapesPos(m, [[0, 'call', 24], [1, 'call', 48], [2, 'call', 72]]);
  const z1 = await insc(m, { etape: 0, echeance: "now() - interval '1 hour'" });
  const z2 = await insc(m, { etape: 0 });
  const a2 = await act(m, z2, S[0], 'pending_approval', { prevue: "now() + interval '2 days'" });
  const z3 = await insc(m, { etape: 1 });
  const a3 = await act(m, z3, S[0], 'scheduled', { prevue: "now() - interval '3 hours'" });
  const z4 = await insc(m, { etape: 2, echeance: "now() + interval '1 day'" });
  const liste = await etapesDe(m.campagne);
  const cs = { z1: 0, z2: 0, z3: 1, z4: 2 };
  const p2 = await planifie(a2), p3 = await planifie(a3);
  await supprimerEtape(m, S[0]);
  const ids = { z1, z2, z3, z4 };
  const post = {};
  for (const [n, e] of Object.entries(ids)) post[n] = await ligneEtat(e);
  const vise = async (n) => (await etapeAuRang(m.campagne, post[n].c)) === prochaineAttendue(liste, cs[n], 0);
  check('A2 k = 0 : z1 (c = 0, sans action) vise la nouvelle première', post.z1.c === 0 && (await vise('z1')));
  check('A2 k = 0 : z2 action annulée, réveil à son scheduled_for, vise la nouvelle première', (await statutAction(a2)).s === 'cancelled' && (await memeInstant(z2, p2)) && post.z2.c === 0 && (await vise('z2')));
  check('A2 k = 0 : z3 (c = 1) action annulée, c = 0, réveil à son scheduled_for (passé)', (await statutAction(a3)).s === 'cancelled' && post.z3.c === 0 && (await memeInstant(z3, p3)) && (await vise('z3')));
  check('A2 k = 0 : z4 (c = 2) passe à 1, même étape visée', post.z4.c === 1 && (await vise('z4')));
  await q(`update enrollments set next_action_at = now() - interval '1 hour' where id = any($1::uuid[])`, [[z1, z2, z3]]);
  await tickDueEnrollments(pool, new Date());
  for (const [n, e] of Object.entries({ z1, z2, z3 })) {
    const voulue = prochaineAttendue(liste, cs[n], 0);
    const cree = (await q(`select count(*)::int n from actions where idempotency_key = $1`, [actionIdempotencyKey(e, voulue)])).rows[0].n;
    check(`A2 tick ${n} : action créée pour la bonne étape`, cree === 1);
  }
}

async function classesADerniere() {
  console.log('\n# A3. dernière étape supprimée : les inscriptions finissent « completed » au tick normal');
  const m = await monde();
  const S = await etapesPos(m, [[0, 'call', 24], [1, 'call', 48], [2, 'call', 72]]);
  const l1 = await insc(m, { statut: 'completed', etape: 3 });
  await act(m, l1, S[2], 'dispatched', { depart: "now() - interval '1 day'" });
  const l2 = await insc(m, { statut: 'completed', etape: 3 });
  const a2 = await act(m, l2, S[2], 'scheduled');
  const l3 = await insc(m, { etape: 2, echeance: "now() - interval '1 hour'" });
  await act(m, l3, S[1], 'dispatched', { depart: "now() - interval '2 days'" });
  const l4 = await insc(m, { etape: 2 });
  await act(m, l4, S[1], 'dispatched', { depart: "now() - interval '2 days'" });
  const a4 = await act(m, l4, S[2], 'pending_approval', { prevue: "now() - interval '1 hour'" });
  const p4 = await planifie(a4);
  await supprimerEtape(m, S[2]);
  const e1 = await ligneEtat(l1), e2 = await ligneEtat(l2), e3 = await ligneEtat(l3), e4 = await ligneEtat(l4);
  check('A3 completed c = N : c - 1, toujours completed', e1.c === 2 && e1.status === 'completed');
  check('A3 completed avec action scheduled de la dernière : annulée, c = N - 1, reste completed', (await statutAction(a2)).s === 'cancelled' && e2.c === 2 && e2.status === 'completed');
  check('A3 active à c = k sans action : inchangée (c = 2 = N\')', e3.c === 2 && e3.status === 'active');
  check('A3 active à c = k avec action pending_approval : annulée, réveillée à son scheduled_for', (await statutAction(a4)).s === 'cancelled' && (await memeInstant(l4, p4)) && e4.c === 2);
  await tickDueEnrollments(pool, new Date());
  const f3 = await q(`select status::text s, ended_at from enrollments where id = $1`, [l3]);
  const f4 = await q(`select status::text s, ended_at from enrollments where id = $1`, [l4]);
  check('A3 le tick passe l3 et l4 « completed » avec ended_at', f3.rows[0].s === 'completed' && f3.rows[0].ended_at !== null && f4.rows[0].s === 'completed' && f4.rows[0].ended_at !== null, JSON.stringify([f3.rows[0], f4.rows[0]]));
}

async function classesAPasCoordonnee() {
  console.log('\n# A4. stopped/not_sendable à c = k : reprise sur la nouvelle étape k');
  const m = await monde();
  const S = await etapesPos(m, [[0, 'linkedin_message', 24], [1, 'linkedin_message', 48], [2, 'linkedin_message', 72]]);
  const e = await insc(m, { statut: 'stopped', etape: 1, raison: 'not_sendable' });
  const liste = await etapesDe(m.campagne);
  await supprimerEtape(m, S[1]);
  const apresSup = await ligneEtat(e);
  check('A4 stopped/not_sendable : c inchangé après suppression', apresSup.c === 1 && apresSup.status === 'stopped');
  await reprendreInscriptionsSansCoordonnee(pool);
  const apres = await ligneEtat(e);
  check('A4 reprise : active, sur la nouvelle étape k (la suivante)', apres.status === 'active' && (await etapeAuRang(m.campagne, apres.c)) === prochaineAttendue(liste, 1, 1), JSON.stringify(apres));
}

async function refusInvitation() {
  console.log('\n# A5. règle (b) : invitation suivie d\'un message, campagne figée / brouillon');
  const monter = async (statut) => {
    const m = await monde();
    if (statut !== 'active') await q(`update campaigns set status = $2::campaign_status where id = $1`, [m.campagne, statut]);
    const S = await etapesPos(m, [[0, 'linkedin_invite', 0], [1, 'linkedin_message', 24]]);
    return { m, S };
  };
  // Figée par une action réelle (hors test).
  {
    const { m, S } = await monter('draft');
    const e = await insc(m, { etape: 1 });
    await act(m, e, S[0], 'dispatched', { canal: 'linkedin_invite', depart: "now() - interval '1 day'" });
    const avant = JSON.stringify([await ligneEtat(e), await etapesDe(m.campagne)]);
    const err = await supprimerEtape(m, S[0]).then(() => null, (x) => x);
    check('A5 figée : refus ErreurConflit', nomErreur(err) === 'ErreurConflit', String(err));
    check('A5 figée : rien n\'a bougé', JSON.stringify([await ligneEtat(e), await etapesDe(m.campagne)]) === avant);
    // Le message d'abord, puis l'invitation : permis.
    await supprimerEtape(m, S[1]);
    await supprimerEtape(m, S[0]);
    check('A5 figée : supprimer le message puis l\'invitation est permis', (await etapesDe(m.campagne)).length === 0);
  }
  // Campagne active (sans action réelle) : figée par son statut.
  {
    const { m, S } = await monter('active');
    const err = await supprimerEtape(m, S[0]).then(() => null, (x) => x);
    check('A5 active : refus ErreurConflit', nomErreur(err) === 'ErreurConflit', String(err));
  }
  // Brouillon jamais lancé : permis.
  {
    const { m, S } = await monter('draft');
    await supprimerEtape(m, S[0]);
    check('A5 brouillon (jamais lancé, aucune action réelle) : permis', (await etapesDe(m.campagne)).length === 1);
  }
}

async function echecApresSuppression() {
  console.log('\n# A6. une action de k en vol échoue APRÈS la suppression : l\'inscription reste active avec une échéance');
  // LinkedIn : file `processing` (envoi en cours), refus ensuite.
  {
    const m = await monde();
    const S = await etapesPos(m, [[0, 'linkedin_message', 24], [1, 'linkedin_message', 48], [2, 'linkedin_message', 72]]);
    const e = await insc(m, { etape: 2 });
    const x = await act(m, e, S[1], 'scheduled', { canal: 'linkedin_message', gelee: true });
    const contact = (await q(`select contact_id from enrollments where id = $1`, [e])).rows[0].contact_id;
    const file = (await q(
      `insert into linkedin_action_queue (organization_id, action_id, kind, linkedin_url, contact_id, status, method, attempts)
       values ($1, $2, 'message', 'https://www.linkedin.com/in/x/', $3, 'processing', 'serveur', 1) returning id`, [m.org, x, contact])).rows[0].id;
    await supprimerEtape(m, S[1]);
    const apresSup = await ligneEtat(e);
    check('A6 LinkedIn : l\'action en vol n\'est pas annulée, c = k, échéance posée', (await statutAction(x)).s === 'scheduled' && apresSup.c === 1 && apresSup.na !== null, JSON.stringify(apresSup));
    await q(`update linkedin_action_queue set status = 'failed', error_code = 'resultat_indetermine' where id = $1`, [file]);
    const r = await arreterSequenceDeLaLigne(pool, m.org, file, 'cannot_message', 'refus');
    const apres = await ligneEtat(e);
    check('A6 LinkedIn : l\'envoi échoue après coup : action failed, inscription ACTIVE avec échéance non nulle', r === true && (await statutAction(x)).s === 'failed' && apres.status === 'active' && apres.na !== null, JSON.stringify(apres));
  }
  // Email : gel du corps = parti ; l'échec (pause sur l'étape supprimée) ne pause plus.
  {
    const m = await monde();
    const S = await etapesPos(m, [[0, 'email', 24], [1, 'email', 48], [2, 'email', 72]]);
    const e = await insc(m, { etape: 2 });
    const x = await act(m, e, S[1], 'scheduled', { canal: 'email', gelee: true });
    await supprimerEtape(m, S[1]);
    const apresSup = await ligneEtat(e);
    check('A6 email : action gelée non annulée, c = k, échéance posée', (await statutAction(x)).s === 'scheduled' && apresSup.c === 1 && apresSup.na !== null, JSON.stringify(apresSup));
    const pause = await mettreEnPauseSurEtape(pool, { organisationId: m.org, campagneId: m.campagne, inscriptionId: e, etapeId: S[1], motif: 'echec_definitif' });
    const apres = await ligneEtat(e);
    check('A6 email : l\'échec définitif ne met pas en pause (étape supprimée) : active, échéance non nulle', pause === false && apres.status === 'active' && apres.na !== null, JSON.stringify(apres));
  }
}

// ------------------------------------------------------------------------------------------------ B

/** Une connexion qui ouvre une transaction et joue `sql`, puis tient ses verrous jusqu'à `liberer()` (commit) ou `annuler()`. */
async function tenir(sql = null, params = []) {
  const client = await pool.connect();
  await client.query('begin');
  if (sql) await client.query(sql, params);
  const pid = (await client.query('select pg_backend_pid() as pid')).rows[0].pid;
  return {
    client,
    pid,
    query: (...a) => client.query(...a),
    async liberer() {
      await client.query('commit');
      client.release();
    },
    async annuler() {
      await client.query('rollback').catch(() => undefined);
      client.release();
    },
  };
}

/** Attend (10 s) qu'une requête portant `tag` soit bloquée (par `pid` si donné). Rend le pid de la requête bloquée, sinon null. */
async function attendreBloquee(tag, pid = null) {
  for (let i = 0; i < 100; i += 1) {
    const r = await q(
      `select pid from pg_stat_activity
        where query like $1 and pid <> pg_backend_pid() and cardinality(pg_blocking_pids(pid)) > 0
          and ($2::int is null or $2 = any(pg_blocking_pids(pid))) limit 1`,
      [`%${tag}%`, pid],
    );
    if (r.rowCount > 0) return r.rows[0].pid;
    await rire(100);
  }
  return null;
}

/** Lance `fn()` et rend { promesse, fini() } ; l'erreur est capturée dans `resultat()` plutôt que levée. */
function lancer(fn) {
  let fini = false;
  const promesse = fn().then(
    (v) => ({ ok: true, v }),
    (e) => ({ ok: false, e }),
  ).finally(() => {
    fini = true;
  });
  return { promesse, fini: () => fini };
}

/**
 * Suppression ARRÊTÉE à l'étape 4 (verrou des inscriptions) : une connexion tierce tient `for update` sur l'inscription
 * `idTenue` (id le plus petit : la suppression l'atteint d'abord). La campagne est déjà verrouillée par elle.
 */
async function suppressionArretee(m, etapeId, idTenue) {
  const h = await tenir(`select 1 from enrollments where id = $1 for update`, [idTenue]);
  const s = lancer(() => supprimerEtape(m, etapeId));
  const pidSupp = await attendreBloquee('jr:supprimer_etape_verrou_inscriptions', h.pid);
  return { h, s, pidSupp, async terminer() { await h.liberer(); return s.promesse; } };
}

async function tickBloquePuisLibere() {
  console.log('\n# B1. tick lancé pendant la suppression arrêtée : bloqué, puis aucune écriture périmée');
  const m = await monde();
  const S = await etapesPos(m, [[0, 'call', 24], [1, 'call', 48], [2, 'call', 72]]);
  const tenue = await insc(m, { id: idPetit(), etape: 2, echeance: "now() + interval '9 days'" });
  const e2 = await insc(m, { etape: 1, echeance: "now() - interval '1 hour'" });
  await act(m, e2, S[0], 'dispatched', { depart: "now() - interval '2 days'" });
  const arret = await suppressionArretee(m, S[0], tenue);
  check('B1 la suppression est arrêtée à l\'étape 4 par la connexion tierce', arret.pidSupp !== null);
  const tick = lancer(() => tickDueEnrollments(pool, new Date()));
  const bloque = await attendreBloquee('jr:sequence_verrou_partage', arret.pidSupp);
  check('B1 le tick est bloqué PAR la suppression (pg_blocking_pids)', bloque !== null);
  const r = await arret.terminer();
  await tick.promesse;
  const s2 = await ligneEtat(e2);
  check('B1 la suppression a abouti', r.ok);
  check('B1 aucune écriture périmée : pas d\'action créée pour e2, current_step = 0 (rang décalé)', (await nbActions(e2)) === 1 && s2.c === 0 && s2.status === 'active', JSON.stringify(s2));
  check('B1 le rang de l\'inscription tenue est juste (2 -> 1)', (await ligneEtat(tenue)).c === 1);
}

async function gelEtAnnulation() {
  console.log('\n# B2. gel du corps email et annulation : les deux ordres');
  const monter = async () => {
    const m = await monde();
    const S = await etapesPos(m, [[0, 'email', 24]]);
    const e = await insc(m, { etape: 1 });
    const x = await act(m, e, S[0], 'scheduled', { canal: 'email' });
    return { m, S, x };
  };
  // Annulation d'abord (non commitée) : le gel attend, puis 0 ligne.
  {
    const { m, S, x } = await monter();
    const h = await tenir(supprimer.SQL_SUPPRIMER_ANNULER_ACTIONS, [S[0], m.org]);
    const gel = lancer(() => q(SQL_GELER_CORPS_EMAIL, [x, m.org]));
    const bloque = await attendreBloquee('jr:geler_corps_email', h.pid);
    await h.liberer();
    const r = await gel.promesse;
    const a = (await q(`select status::text s, body_frozen_at from actions where id = $1`, [x])).rows[0];
    check('B2 annulation d\'abord : le gel est bloqué puis 0 ligne, rien ne part', bloque !== null && r.ok && r.v.rowCount === 0 && a.s === 'cancelled' && a.body_frozen_at === null, JSON.stringify(a));
  }
  // Gel d'abord (non commité) : l'annulation attend, puis 0 ligne (l'action est partie).
  {
    const { m, S, x } = await monter();
    const h = await tenir(SQL_GELER_CORPS_EMAIL, [x, m.org]);
    const ann = lancer(() => q(supprimer.SQL_SUPPRIMER_ANNULER_ACTIONS, [S[0], m.org]));
    const bloque = await attendreBloquee('jr:supprimer_etape_actions', h.pid);
    await h.liberer();
    const r = await ann.promesse;
    const a = (await q(`select status::text s, body_frozen_at from actions where id = $1`, [x])).rows[0];
    check('B2 gel d\'abord : l\'annulation est bloquée puis 0 ligne, l\'action reste scheduled et gelée', bloque !== null && r.ok && r.v.rowCount === 0 && a.s === 'scheduled' && a.body_frozen_at !== null, JSON.stringify(a));
  }
}

async function reclamationEtAnnulation() {
  console.log('\n# B3. réclamation LinkedIn et annulation');
  const monter = async ({ statutFile = 'pending', gelee = false, codeErreur = null } = {}) => {
    const m = await monde();
    const S = await etapesPos(m, [[0, 'linkedin_message', 24]]);
    const e = await insc(m, { etape: 1 });
    const x = await act(m, e, S[0], 'scheduled', { canal: 'linkedin_message', gelee });
    const contact = (await q(`select contact_id from enrollments where id = $1`, [e])).rows[0].contact_id;
    const file = (await q(
      `insert into linkedin_action_queue (organization_id, action_id, kind, linkedin_url, contact_id, status, method, error_code, scheduled_for)
       values ($1, $2, 'message', 'https://www.linkedin.com/in/x/', $3, $4, 'serveur', $5, now() - interval '1 minute') returning id`,
      [m.org, x, contact, statutFile, codeErreur])).rows[0].id;
    return { m, S, e, x, file };
  };
  // B3a : C1 réclame (non commité) ; l'annulation attend puis 0 ligne.
  {
    const { m, S, x, file } = await monter();
    const h = await tenir(SQL_RECLAMER_ACTION, [file, new Date().toISOString(), m.org]);
    const ann = lancer(() => q(supprimer.SQL_SUPPRIMER_ANNULER_ACTIONS, [S[0], m.org]));
    const bloque = await attendreBloquee('jr:supprimer_etape_actions', h.pid);
    await h.liberer();
    const r = await ann.promesse;
    check('B3a réclamation non commitée : l\'annulation est bloquée par elle puis annule 0 ligne', bloque !== null && r.ok && r.v.rowCount === 0 && (await statutAction(x)).s === 'scheduled');
  }
  // B3b : ligne enfilée ENTRE la passe 1 et l'annulation : l'action jamais réclamée est annulée, la passe 2 annule la ligne.
  {
    const { m, S, x, file } = await monter();
    await q(`update linkedin_action_queue set status = 'cancelled' where id = $1`, [file]);
    await q(supprimer.SQL_SUPPRIMER_FILE, [S[0], m.org]);
    await q(`update linkedin_action_queue set status = 'pending' where id = $1`, [file]);
    const r = await q(supprimer.SQL_SUPPRIMER_ANNULER_ACTIONS, [S[0], m.org]);
    await q(supprimer.SQL_SUPPRIMER_FILE, [S[0], m.org]);
    const f = (await q(`select status, error_code from linkedin_action_queue where id = $1`, [file])).rows[0];
    check('B3b ligne enfilée entre 5 et 6 : action jamais réclamée annulée (1 ligne), passe 2 annule la ligne', r.rowCount === 1 && (await statutAction(x)).s === 'cancelled' && f.status === 'cancelled' && f.error_code === 'etape_supprimee', JSON.stringify(f));
  }
  // B3c : gardes de file de l'étape 6.
  for (const [statutFile, code, gelee, annulee, nom] of [
    ['processing', null, true, false, 'file processing (envoi en cours)'],
    ['sent', null, true, false, 'file sent'],
    ['failed', 'resultat_indetermine', true, false, 'file failed résultat indéterminé'],
    ['failed', 'cannot_message', true, true, 'réclamée puis refusée (gelée, file failed non indéterminée)'],
  ]) {
    const { m, S, x } = await monter({ statutFile, gelee, codeErreur: code });
    const r = await q(supprimer.SQL_SUPPRIMER_ANNULER_ACTIONS, [S[0], m.org]);
    check(`B3c ${nom} : ${annulee ? 'annulée' : 'NON annulée'}`, (r.rowCount === 1) === annulee && ((await statutAction(x)).s === 'cancelled') === annulee);
  }
  // B3d : action gelée avec une ligne `pending` : sans la passe 1, la branche « réclamée puis refusée » la laisserait scheduled.
  {
    const { m, S, e, x, file } = await monter({ gelee: true });
    const r = await supprimerEtape(m, S[0]).then(() => null, (z) => z);
    const f = (await q(`select status from linkedin_action_queue where id = $1`, [file])).rows[0].status;
    check('B3d action gelée + ligne pending : la passe 1 libère, action ET ligne annulées', r === null && (await statutAction(x)).s === 'cancelled' && f === 'cancelled', `${r} ${f}`);
    void e;
  }
}

async function passe2Reelle() {
  console.log('\n# B3e. ligne enfilée entre la passe 1 et la passe 2, par la suppression RÉELLE : la passe 2 l\'annule');
  const m = await monde();
  const S = await etapesPos(m, [[0, 'linkedin_message', 24]]);
  const e = await insc(m, { etape: 1 });
  const x = await act(m, e, S[0], 'scheduled', { canal: 'linkedin_message' });
  const contact = (await q(`select contact_id from enrollments where id = $1`, [e])).rows[0].contact_id;
  let passes = 0;
  let file = null;
  const hook = async (sql) => {
    if (!sql.includes('jr:supprimer_etape_file')) return;
    passes += 1;
    if (passes !== 2) return;
    file = (await q(
      `insert into linkedin_action_queue (organization_id, action_id, kind, linkedin_url, contact_id, status, method)
       values ($1, $2, 'message', 'https://www.linkedin.com/in/x/', $3, 'pending', 'serveur') returning id`, [m.org, x, contact])).rows[0].id;
  };
  await supprimerEtape(m, S[0], exAvant(pool, hook));
  const f = file ? (await q(`select status, error_code from linkedin_action_queue where id = $1`, [file])).rows[0] : null;
  check('B3e la ligne enfilée entre les deux passes est annulée par la passe 2 (aucun envoi ne reste en file)', f !== null && f.status === 'cancelled' && f.error_code === 'etape_supprimee' && (await statutAction(x)).s === 'cancelled', JSON.stringify(f));
}

async function enfilageEtAnnulation() {
  console.log('\n# B4. enfilage pendant une annulation non commitée : bloqué, aucune ligne insérée');
  const m = await monde();
  const S = await etapesPos(m, [[0, 'linkedin_message', 24]]);
  const e = await insc(m, { etape: 1 });
  const x = await act(m, e, S[0], 'scheduled', { canal: 'linkedin_message' });
  const contact = (await q(`select contact_id from enrollments where id = $1`, [e])).rows[0].contact_id;
  const h = await tenir(supprimer.SQL_SUPPRIMER_ANNULER_ACTIONS, [S[0], m.org]);
  const enf = lancer(() => q(SQL_ENFILER_ACTION_LINKEDIN, [m.org, contact, null, 'https://www.linkedin.com/in/x/', 'message', 'bonjour', 'serveur', x]));
  const bloque = await attendreBloquee('jr:enfiler_action_linkedin', h.pid);
  await h.liberer();
  const r = await enf.promesse;
  const n = (await q(`select count(*)::int n from linkedin_action_queue where action_id = $1`, [x])).rows[0].n;
  check('B4 l\'enfilage est bloqué par l\'annulation puis n\'insère rien', bloque !== null && r.ok && r.v.rowCount === 0 && n === 0, `${r.ok && r.v.rowCount} ${n}`);
}

async function arretPendantSuppression() {
  console.log('\n# B5. arreterSequenceDeLaLigne pendant la suppression arrêtée');
  const monter = async (nbEtapes) => {
    const m = await monde();
    const S = await etapesPos(m, Array.from({ length: nbEtapes }, (_, i) => [i, 'linkedin_message', 24]));
    const tenue = await insc(m, { id: idPetit(), etape: 0, echeance: "now() + interval '9 days'" });
    return { m, S, tenue };
  };
  const ligneIndeterminee = async (m, e, etape) => {
    const x = await act(m, e, etape, 'scheduled', { canal: 'linkedin_message', gelee: true });
    const contact = (await q(`select contact_id from enrollments where id = $1`, [e])).rows[0].contact_id;
    const file = (await q(
      `insert into linkedin_action_queue (organization_id, action_id, kind, linkedin_url, contact_id, status, error_code, method)
       values ($1, $2, 'message', 'https://www.linkedin.com/in/x/', $3, 'failed', 'resultat_indetermine', 'serveur') returning id`, [m.org, x, contact])).rows[0].id;
    return { x, file };
  };
  // (a) l'étape de l'action est supprimée.
  {
    const { m, S, tenue } = await monter(3);
    const e = await insc(m, { etape: 2 });
    const { x, file } = await ligneIndeterminee(m, e, S[1]);
    const arret = await suppressionArretee(m, S[1], tenue);
    const a = lancer(() => arreterSequenceDeLaLigne(pool, m.org, file, 'cannot_message', 'refus'));
    const bloque = await attendreBloquee('jr:sequence_verrou_partage', arret.pidSupp);
    await arret.terminer();
    const r = await a.promesse;
    const s = await ligneEtat(e);
    check('B5a l\'arrêt est bloqué par la suppression, puis : action failed, AUCUNE pause, inscription active avec échéance', bloque !== null && r.ok && (await statutAction(x)).s === 'failed' && s.status === 'active' && s.na !== null, JSON.stringify(s));
  }
  // (b) une AUTRE étape (avant) est supprimée : pause au rang juste.
  {
    const { m, S, tenue } = await monter(4);
    const e = await insc(m, { etape: 3 });
    const { x, file } = await ligneIndeterminee(m, e, S[2]);
    const arret = await suppressionArretee(m, S[0], tenue);
    const a = lancer(() => arreterSequenceDeLaLigne(pool, m.org, file, 'cannot_message', 'refus'));
    const bloque = await attendreBloquee('jr:sequence_verrou_partage', arret.pidSupp);
    await arret.terminer();
    const r = await a.promesse;
    const s = await ligneEtat(e);
    check('B5b autre étape supprimée : arrêt bloqué puis pause au rang juste (1), action failed', bloque !== null && r.ok && s.status === 'paused' && s.c === 1 && (await statutAction(x)).s === 'failed', JSON.stringify(s));
  }
}

async function reprisesPendantSuppression() {
  console.log('\n# B6. reprises (inscription, absences, relance LinkedIn) pendant la suppression arrêtée (k = 0)');
  const monter = async () => {
    const m = await monde();
    const S = await etapesPos(m, [[0, 'email', 24], [1, 'email', 48]]);
    const tenue = await insc(m, { id: idPetit(), etape: 1, echeance: "now() + interval '9 days'" });
    return { m, S, tenue };
  };
  // reprendreInscription : paused à c = 0 avec l'action bloquée de l'étape supprimée.
  {
    const { m, S, tenue } = await monter();
    const e = await insc(m, { statut: 'paused', etape: 0, raison: 'email_gate:x' });
    const bloquee = await act(m, e, S[0], 'blocked', { canal: 'email', cle: actionIdempotencyKey(e, S[0]) });
    const arret = await suppressionArretee(m, S[0], tenue);
    const p = lancer(() => reprendreInscription(ctxOperateur(m), { inscriptionId: e }));
    const bloque = await attendreBloquee('jr:sequence_verrou_partage', arret.pidSupp);
    await arret.terminer();
    const r = await p.promesse;
    const s = await ligneEtat(e);
    check('B6a reprendreInscription : bloquée par la suppression, puis active avec échéance non nulle (k = 0)', bloque !== null && r.ok && s.status === 'active' && s.c === 0 && s.na !== null, JSON.stringify(s));
    check('B6a aucune action réactivée pour l\'étape supprimée', (await statutAction(bloquee)).s === 'cancelled');
  }
  // reprendreAbsencesEchues.
  {
    const { m, S, tenue } = await monter();
    const e = await insc(m, { statut: 'paused_absence', etape: 0, resume: "now() - interval '1 hour'" });
    const arret = await suppressionArretee(m, S[0], tenue);
    const p = lancer(() => reprendreAbsencesEchues(pool, new Date()));
    const bloque = await attendreBloquee('jr:sequence_verrou_partage', arret.pidSupp);
    await arret.terminer();
    const r = await p.promesse;
    const s = await ligneEtat(e);
    check('B6b reprendreAbsencesEchues : bloquée, puis active avec échéance non nulle', bloque !== null && r.ok && s.status === 'active' && s.na !== null, JSON.stringify(s));
  }
  // relancerEnvoi LinkedIn.
  {
    const m = await monde();
    const S = await etapesPos(m, [[0, 'linkedin_message', 24], [1, 'linkedin_message', 48]]);
    const tenue = await insc(m, { id: idPetit(), etape: 1, echeance: "now() + interval '9 days'" });
    const e = await insc(m, { statut: 'paused', etape: 0, raison: 'linkedin_refus:profile_not_found' });
    const x = await act(m, e, S[0], 'failed', { canal: 'linkedin_message' });
    const contact = (await q(`select contact_id from enrollments where id = $1`, [e])).rows[0].contact_id;
    await q(`insert into linkedin_action_queue (organization_id, action_id, kind, linkedin_url, contact_id, status, error_code, method)
             values ($1, $2, 'message', 'https://www.linkedin.com/in/x/', $3, 'failed', 'profile_not_found', 'serveur')`, [m.org, x, contact]);
    const arret = await suppressionArretee(m, S[0], tenue);
    const p = lancer(() => relancerEnvoi(ctxOperateur(m), { actionId: x }));
    const bloque = await attendreBloquee('jr:sequence_verrou_partage', arret.pidSupp);
    await arret.terminer();
    const r = await p.promesse;
    const a = await statutAction(x);
    check('B6c relancerEnvoi : bloquée par la suppression, puis refusée, aucune action réactivée pour l\'étape supprimée', bloque !== null && !r.ok && !['scheduled', 'approved', 'pending_approval'].includes(a.s), `${r.ok ? 'ok' : r.e?.message} ${a.s}`);
  }
}

// -------- entrelacements 40P01 : pools à deadlock_timeout imposé (la victime est celle dont le délai expire en premier)
const poolDT = (ms) => new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4, options: `-c deadlock_timeout=${ms}ms` });

/** Exécuteur qui rend un hook asynchrone appelé AVANT chaque requête d'un client loué (transaction). */
const exAvant = (base, hook) => ({
  query: (...a) => base.query(...a),
  async connect() {
    const c = await base.connect();
    const query = c.query.bind(c);
    c.query = async (sql, ...reste) => {
      if (typeof sql === 'string') await hook(sql);
      return query(sql, ...reste);
    };
    return c;
  },
});

async function interblocageReclamation() {
  console.log('\n# B7. 40P01 : suppression (passe 2) contre une réclamation LinkedIn, les deux victimes');
  for (const victime of ['suppression', 'reclamation']) {
    const m = await monde();
    const S = await etapesPos(m, [[0, 'linkedin_message', 24]]);
    const e = await insc(m, { etape: 1 });
    const x = await act(m, e, S[0], 'scheduled', { canal: 'linkedin_message' });
    const contact = (await q(`select contact_id from enrollments where id = $1`, [e])).rows[0].contact_id;
    const poolSupp = poolDT(victime === 'suppression' ? 100 : 10000);
    const poolClaim = poolDT(victime === 'suppression' ? 10000 : 1000);
    let passes = 0;
    let claim = null;
    let file = null;
    const hook = async (sql) => {
      if (!sql.includes('jr:supprimer_etape_file')) return;
      passes += 1;
      if (passes !== 2) return;
      // Entre l'annulation et la passe 2 : une ligne `pending` est committée, puis réclamée (attend l'action, tenue par la suppression).
      file = (await q(
        `insert into linkedin_action_queue (organization_id, action_id, kind, linkedin_url, contact_id, status, method, scheduled_for)
         values ($1, $2, 'message', 'https://www.linkedin.com/in/x/', $3, 'pending', 'serveur', now() - interval '1 minute') returning id`,
        [m.org, x, contact])).rows[0].id;
      claim = lancer(() => poolClaim.query(SQL_RECLAMER_ACTION, [file, new Date().toISOString(), m.org]));
      await attendreBloquee('with reclamee as', null);
    };
    const supp = await lancer(() => supprimerEtape(m, S[0], exAvant(poolSupp, hook))).promesse;
    const rc = await claim.promesse;
    const f = (await q(`select status, error_code, attempts from linkedin_action_queue where id = $1`, [file])).rows[0];
    const a = (await statutAction(x)).s;
    if (victime === 'suppression') {
      check('B7 suppression victime : erreur 40P01 propagée telle quelle', !supp.ok && supp.e?.code === '40P01', String(supp.e?.code));
      check('B7 suppression victime : rien n\'est modifié (étape présente, action scheduled, c inchangé), la réclamation aboutit', (await etapesDe(m.campagne)).length === 1 && a === 'scheduled' && (await ligneEtat(e)).c === 1 && rc.ok && f.status === 'processing', `${a} ${JSON.stringify(f)}`);
    } else {
      check('B7 réclamation victime : 40P01 côté réclamation, suppression aboutie', supp.ok && !rc.ok && rc.e?.code === '40P01', `${supp.ok} ${rc.ok} ${rc.e?.code}`);
      check('B7 réclamation victime : ligne cancelled après commit, attempts inchangé, action annulée', f.status === 'cancelled' && f.error_code === 'etape_supprimee' && f.attempts === 0 && a === 'cancelled', JSON.stringify(f));
    }
    await poolSupp.end();
    await poolClaim.end();
  }
}

async function interblocageEnregistrement() {
  console.log('\n# B10. 40P01 : suppression contre l\'enregistrement d\'un résultat LinkedIn (file -> action -> inscription)');
  for (const victime of ['suppression', 'enregistrement']) {
    const m = await monde();
    const S = await etapesPos(m, [[0, 'linkedin_message', 24], [1, 'linkedin_message', 48]]);
    const e = await insc(m, { etape: 1 });
    const x = await act(m, e, S[0], 'scheduled', { canal: 'linkedin_message', gelee: true });
    const contact = (await q(`select contact_id from enrollments where id = $1`, [e])).rows[0].contact_id;
    const file = (await q(
      `insert into linkedin_action_queue (organization_id, action_id, kind, linkedin_url, contact_id, status, method, attempts)
       values ($1, $2, 'message', 'https://www.linkedin.com/in/x/', $3, 'processing', 'serveur', 1) returning id`, [m.org, x, contact])).rows[0].id;
    const poolSupp = poolDT(victime === 'suppression' ? 100 : 10000);
    const poolRec = poolDT(victime === 'suppression' ? 10000 : 100);
    let supp = null;
    let demarre = false;
    const hook = async (sql) => {
      // Juste avant que l'enregistrement ne touche l'inscription (il tient déjà la file et l'action) : la suppression démarre.
      if (demarre || !/update enrollments/i.test(sql)) return;
      demarre = true;
      supp = lancer(() => supprimerEtape(m, S[0], poolSupp));
      await attendreBloquee('jr:supprimer_etape_', null);
    };
    const rec = await lancer(() => enregistrerResultat(exAvant(poolRec, hook), { organizationId: m.org, queueId: file, status: 'sent' })).promesse;
    const rs = await supp.promesse;
    const avant = { etapes: (await etapesDe(m.campagne)).length, c: (await ligneEtat(e)).c };
    if (victime === 'suppression') {
      check('B10 suppression victime : 40P01 propagé, rien modifié (étape présente, c inchangé), enregistrement abouti', !rs.ok && rs.e?.code === '40P01' && rec.ok && rec.v === true && avant.etapes === 2 && avant.c === 1, `${rs.e?.code} ${JSON.stringify(avant)}`);
    } else {
      check('B10 enregistrement victime : 40P01 côté enregistrement (réessayé par l\'appelant), suppression aboutie', rs.ok && !rec.ok && rec.e?.code === '40P01', `${rs.ok} ${rec.ok} ${rec.e?.code}`);
      const f = (await q(`select status from linkedin_action_queue where id = $1`, [file])).rows[0].status;
      check('B10 la file est restée processing (rien d\'écrit par l\'enregistrement annulé)', f === 'processing');
      const reessai = await enregistrerResultat(pool, { organizationId: m.org, queueId: file, status: 'sent' }).then(() => null, (z) => z);
      const f2 = (await q(`select status from linkedin_action_queue where id = $1`, [file])).rows[0].status;
      check('B10 le réessai de l\'enregistrement aboutit (étape supprimée entre-temps)', reessai === null && f2 === 'sent', String(reessai));
    }
    await poolSupp.end();
    await poolRec.end();
  }
}

async function replyPendantSuppression() {
  console.log('\n# B8. réponse (applyToEnrollment : inscription puis action) pendant la suppression : simple attente, pas de 40P01');
  const m = await monde();
  const S = await etapesPos(m, [[0, 'call', 24], [1, 'call', 48]]);
  // X (id le plus petit) appartient à l'inscription qui répond ; Y (tenue) est après X : la suppression a déjà pris X quand elle attend Y.
  const eR = await insc(m, { etape: 1 });
  const eY = await insc(m, { etape: 1 });
  const idX = uuidFixe(10);
  const idY = uuidFixe(11);
  await q(`insert into actions (id, organization_id, enrollment_id, step_id, channel, status, scheduled_for, idempotency_key)
           values ($1, $2, $3, $4, 'call', 'scheduled', now() + interval '1 day', $5), ($6, $2, $7, $4, 'call', 'scheduled', now() + interval '1 day', $8)`,
    [idX, m.org, eR, S[0], `h-${m.n}-x`, idY, eY, `h-${m.n}-y`]);
  const contact = (await q(`select contact_id from enrollments where id = $1`, [eR])).rows[0].contact_id;
  const h = await tenir(`select 1 from actions where id = $1 for update`, [idY]);
  const s = lancer(() => supprimerEtape(m, S[0]));
  const pidSupp = await attendreBloquee('jr:supprimer_etape_', h.pid);
  // La réponse : mêmes deux instructions et même ordre que `applyToEnrollment` (record-reply.ts, privée), dans une transaction.
  const rep = lancer(async () => {
    const c = await pool.connect();
    try {
      await c.query('begin');
      await c.query(`update enrollments set status = 'replied', ended_at = now() /* jr:harnais_reponse */
        where organization_id = $1 and contact_id = $2 and status in ('active','paused','paused_absence','completed')`, [m.org, contact]);
      await c.query(`update actions set status = 'skipped', error = 'enrollment_inactive'
        where organization_id = $1 and status in ('scheduled', 'approved')
          and enrollment_id in (select id from enrollments where organization_id = $1 and contact_id = $2 and status = 'replied')`, [m.org, contact]);
      await c.query('commit');
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  });
  const bloque = await attendreBloquee('jr:harnais_reponse', pidSupp);
  await h.liberer();
  const rs = await s.promesse;
  const rr = await rep.promesse;
  check('B8 la réponse attend la suppression (bloquée par elle, pas par une autre)', pidSupp !== null && bloque !== null);
  check('B8 aucune erreur, pas de 40P01, côté suppression comme côté réponse', rs.ok && rr.ok, `${rs.e?.code} ${rr.e?.code}`);
  check('B8 l\'action annulée reste annulée (la réponse ne la saute pas), l\'inscription est replied', (await statutAction(idX)).s === 'cancelled' && (await ligneEtat(eR)).status === 'replied');
}

async function deuxSuppressions() {
  console.log('\n# B9. deux suppressions simultanées');
  {
    const m = await monde();
    const S = await etapesPos(m, [[0, 'call', 24], [1, 'call', 48], [2, 'call', 72]]);
    const e = await insc(m, { etape: 2, echeance: "now() + interval '1 day'" });
    const [a, b] = await Promise.all([lancer(() => supprimerEtape(m, S[1])).promesse, lancer(() => supprimerEtape(m, S[1])).promesse]);
    check('B9 même étape : une réussit, l\'autre lève Introuvable', [a, b].filter((r) => r.ok).length === 1 && [a, b].some((r) => !r.ok && nomErreur(r.e) === 'ErreurIntrouvable'), JSON.stringify([a.ok, b.ok, nomErreur(a.e), nomErreur(b.e)]));
    check('B9 même étape : décalée une seule fois (c = 1)', (await ligneEtat(e)).c === 1);
  }
  {
    const m = await monde();
    const S = await etapesPos(m, [[0, 'call', 24], [1, 'call', 48], [2, 'call', 72], [3, 'call', 96]]);
    const e = await insc(m, { etape: 3, echeance: "now() + interval '1 day'" });
    const [a, b] = await Promise.all([lancer(() => supprimerEtape(m, S[0])).promesse, lancer(() => supprimerEtape(m, S[1])).promesse]);
    check('B9 deux étapes différentes : les deux réussissent, c = 1, reste 2 étapes', a.ok && b.ok && (await ligneEtat(e)).c === 1 && (await etapesDe(m.campagne)).length === 2, JSON.stringify([a.ok, b.ok]));
  }
}

/**
 * C1 (§8). Inscription à l'ancien c = k+1, next_action_at nul, en attente d'une approbation sur l'étape k+1, dont l'action
 * de l'étape supprimée k est partie depuis longtemps. Après le décalage elle est à c = k : elle ne doit PAS être prise pour
 * un envoi en vol (sinon échéance passée, et le départ réel n'avance plus jamais l'inscription).
 */
async function enVolDejaPasseLaSuivante() {
  console.log('\n# C1 (§8). en attente d\'approbation sur k+1, action de k partie depuis longtemps : pas d\'échéance posée');
  const m = await monde();
  const S = await etapesPos(m, [[0, 'call', 24], [1, 'call', 48], [2, 'call', 72]]);
  const e = await insc(m, { etape: 2 });
  await act(m, e, S[1], 'dispatched', { depart: "now() - interval '10 days'" });
  const attente = await act(m, e, S[2], 'pending_approval');
  await supprimerEtape(m, S[1]);
  const apres = await ligneEtat(e);
  check('C1 après la suppression : c = k (1), next_action_at toujours nul', apres.c === 1 && apres.na === null, JSON.stringify(apres));
  // Approbation puis départ réel par le code de production du moteur (transports : cloreDepartReel, rang de l'étape partie).
  await q(`update actions set status = 'dispatched', dispatched_at = now() where id = $1`, [attente]);
  const rang = (await q(`select count(*)::int n from sequence_steps where campaign_id = $1 and position < (select position from sequence_steps where id = $2)`, [m.campagne, S[2]])).rows[0].n;
  await cloreDepartReel(pool, { enrollmentId: e, campaignId: m.campagne, currentStep: apres.c, rangEtapePartie: rang }, new Date());
  const fin = await ligneEtat(e);
  check('C1 après le départ réel (cloreDepartReel) : l\'inscription avance (c = 2, terminée : dernière étape)', fin.c === 2 && fin.status === 'completed', JSON.stringify(fin));
}

async function blocageDesActions() {
  console.log('\n# B11 (§7.A). enfilage puis réclamation d\'une action pendant l\'attente de la suppression sur une autre action');
  const m = await monde();
  const S = await etapesPos(m, [[0, 'linkedin_message', 24], [1, 'linkedin_message', 48]]);
  const eX = await insc(m, { etape: 1 });
  const eY = await insc(m, { etape: 1 });
  const idY = uuidFixe(20); // tenue par C3 : id le plus petit
  const idX = uuidFixe(21);
  await q(`insert into actions (id, organization_id, enrollment_id, step_id, channel, status, scheduled_for, idempotency_key)
           values ($1, $2, $3, $4, 'linkedin_message', 'scheduled', now() + interval '1 day', $5), ($6, $2, $7, $4, 'linkedin_message', 'scheduled', now() - interval '1 hour', $8)`,
    [idY, m.org, eY, S[0], `h-${m.n}-y`, idX, eX, `h-${m.n}-x`]);
  const contact = (await q(`select contact_id from enrollments where id = $1`, [eX])).rows[0].contact_id;
  const c3 = await tenir(`select 1 from actions where id = $1 for update`, [idY]);
  const supp = lancer(() => supprimerEtape(m, S[0]));
  const bloque = await attendreBloquee('jr:supprimer_etape_', c3.pid);
  check('B11 la suppression attend Y (une instruction de suppression), bloquée par C3', bloque !== null);
  // C1 : enfile puis réclame X pendant ce temps.
  const enf = await q(SQL_ENFILER_ACTION_LINKEDIN, [m.org, contact, null, 'https://www.linkedin.com/in/x/', 'message', 'bonjour', 'serveur', idX]);
  const fileX = enf.rows[0]?.id;
  const recl = fileX ? await q(SQL_RECLAMER_ACTION, [fileX, new Date().toISOString(), m.org]) : { rowCount: 0 };
  await c3.liberer();
  const rs = await supp.promesse;
  const a = await statutAction(idX);
  const s = await ligneEtat(eX);
  check('B11 C1 a bien enfilé puis réclamé X', enf.rowCount === 1 && recl.rowCount === 1);
  // X est en vol (réclamée) : la suppression pose l'échéance départ + délai de la suivante (48 h), jamais le réveil immédiat
  // (scheduled_for de X est passé) que subirait une action annulée.
  check('B11 la suppression aboutit, X n\'est PAS annulée, le suivant n\'est PAS réveillé (échéance à ~48 h, pas à scheduled_for)', rs.ok && a.s === 'scheduled' && s.na !== null && new Date(s.na).getTime() > Date.now() + 86_400_000, `${rs.ok} ${a.s} ${s.na}`);
}

// ------------------------------------------------------------------------------------------------ C

async function droits() {
  console.log('\n# C. droits : l\'écriture directe de sequence_steps est fermée à anon et authenticated');
  const m = await monde();
  const S = await etapesPos(m, [[0, 'email', 24]]);
  for (const role of ['authenticated', 'anon']) {
    const c = await pool.connect();
    try {
      await c.query(`set role ${role}`);
      for (const [nom, sql, params] of [
        ['DELETE', `delete from sequence_steps where id = $1`, [S[0]]],
        ['UPDATE', `update sequence_steps set delay_hours = 1 where id = $1`, [S[0]]],
        ['INSERT', `insert into sequence_steps (campaign_id, position, channel, delay_hours) values ($1, 9, 'email', 1)`, [m.campagne]],
      ]) {
        let code = null;
        try {
          await c.query(sql, params);
        } catch (e) {
          code = e.code;
        }
        check(`C ${role} : ${nom} sur sequence_steps refusé (42501)`, code === '42501', String(code));
      }
    } finally {
      await c.query('reset role').catch(() => undefined);
      c.release();
    }
  }
  const lecture = await pool.connect();
  let lectureOk = true;
  try {
    await lecture.query('set role authenticated');
    await lecture.query('select count(*) from sequence_steps');
  } catch {
    lectureOk = false;
  } finally {
    await lecture.query('reset role').catch(() => undefined);
    lecture.release();
  }
  check('C authenticated : SELECT toujours permis', lectureOk);
  check('C l\'étape est intacte (rien n\'a pu l\'écrire)', (await etapesDe(m.campagne)).length === 1);
  const ouverts = await q(`select count(*)::int n from unnest(array['anon','authenticated']) ro, unnest(array['INSERT','UPDATE','DELETE']) p where has_table_privilege(ro, 'public.sequence_steps', p)`);
  check('C aucun droit d\'écriture direct restant (has_table_privilege)', ouverts.rows[0].n === 0);
}

await jouer(verrouTick, verrouArreterSequence, verrouAbsences, verrouPauseSurEtape, verrouInscription, verrouReprendreInscription, verrouRelancerEnvoi,
  classesA, classesAZero, classesADerniere, classesAPasCoordonnee, refusInvitation, echecApresSuppression, enVolDejaPasseLaSuivante,
  tickBloquePuisLibere, gelEtAnnulation, reclamationEtAnnulation, passe2Reelle, enfilageEtAnnulation, arretPendantSuppression,
  reprisesPendantSuppression, interblocageReclamation, interblocageEnregistrement, replyPendantSuppression, deuxSuppressions, blocageDesActions,
  droits);

// Une garde retirée peut laisser une connexion tierce ouverte : ne jamais attendre la fermeture indéfiniment.
const fermeture = await Promise.race([pool.end().then(() => 'ok'), rire(5000).then(() => 'delai')]);
if (fermeture !== 'ok') check('fermeture du pool : une connexion est restée ouverte (client non rendu)', false, 'pool.end() > 5 s');
console.log(failures === 0 ? '\nTOUT OK' : `\n${failures} ÉCHEC(S)`);
process.exit(failures === 0 ? 0 : 1);
