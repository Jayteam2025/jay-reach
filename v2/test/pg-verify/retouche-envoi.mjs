// Retouche d'un envoi : exécution RÉELLE, sur Postgres, des courses entre l'opérateur (retoucherEnvoi) et le
// moteur (réclamation LinkedIn, envoi email). Note de conception :
// docs/superpowers/specs/2026-12-02-retouche-envoi-concurrence.md, section « Tests de preuve ».
// Aucun pool factice : le SQL exporté par la production est exécuté tel quel. Les états sont atteints par le
// code réel (réclamation, règlement d'attente, remise en file, envoi email échoué, rejeu) ; seules les
// préconditions (l'action planifiée, la ligne de file) sont posées en SQL, comme le fait le tick.
//
// Mutations qui font rougir (chacune contre SON correctif) :
//   1. file.ts, `SQL_RECLAMER_ACTION` : retirer le CTE `figee` — 1, 2, 3 et 7 rougissent.
//   2. email-salesblink.ts : retirer le gel (`SQL_GELER_CORPS_EMAIL`), ou composer le corps AVANT lui — 5 rougit.
//   3. file.ts, `reglerMessagePasEncoreRelation` : retirer le dégel — 4a ; `remettreActionEnAttente` : retirer le CTE
//      `degelee` — 4b ; file-du-jour.ts, `relancerEnvoi` : retirer `body_frozen_at = null` — 4c ;
//      sequence.ts, `reprendreInscription` : retirer `body_frozen_at = null` — 4d.
//   4. retouche-envoi.ts : `body_override_version` non incrémentée (ou version tirée d'un horodatage) — 5 bis rougit.
//   5. migration 20261202120000 : retirer `actions_body_override_check` — 6 rougit.
//   6. traitements.ts, rejeu des attentes : enfiler `corps.texte` au lieu du corps nul — 9b rougit.
// Bugs d'envoi #196 / #197 (note 2026-12-03-bugs-envoi-conception.md), sections 10 à 14 :
//   7. R1, file-du-jour.ts `reporterEnvoi` : retirer le décalage de la file (`SQL_REPORTER_FILE`) — 10 (a, b, c) rougit ;
//      retirer `SQL_REPORTER_FILE_PRISE` (le « Trop tard ») — 11 et 12a rougissent.
//   8. R2, file.ts `SQL_RECLAMER_ACTION` : retirer `and scheduled_for <= $2` — 12b rougit.
//   9. R3, db.ts `SQL_ENFILER_ACTION_LINKEDIN` : lire `now()` au lieu de l'heure de l'action — 13 rougit.
//  10. R4, `relancerEnvoiLinkedin` : retirer la garde de rang (`i.current_step === i.rang`) — 14d rougit ;
//      retirer la marque `reprise_le` (`SQL_RELANCER_MARQUE_FILE`) — 14a, 14b et 14c rougissent.
//  11. R4.5, traitements.ts `rejouerActionsLinkedInReprises` : `e.status = 'active'` au lieu de `in ('active', 'completed')` — 14b rougit.
//  12. R3, db.ts `SQL_ENFILER_ACTION_LINKEDIN` : retirer le `for share` de la lecture de l'action — 12c (3 contrôles : pas
//      d'attente de verrou, le report refusé « réessayez », la ligne née à l'ancienne heure) et 12d (l'update du report
//      n'attend plus l'enfilage, le report réussit alors qu'une ligne pending à l'ancienne heure va être committée) rougissent.
//  13. R1, file-du-jour.ts `reporterEnvoi` : retirer la garde de fenêtre (`SQL_REPORTER_FENETRE_ENFILAGE`) — 12d rougit
//      (le report est committé malgré la ligne pending née à l'ancienne heure) ; 12c reste vert : avec `for share`
//      l'enfilage lancé APRÈS l'écriture de l'action attend et lit la nouvelle heure.
//  14. R4, `relancerEnvoiLinkedin` : retirer l'écriture `enrollment_resumed` — 14a rougit.
//  15. R4, messages de refus distincts (annulé / en pause / arrêtée) — 14d, 14e et 14g vérifient le texte exact.
//  16. email-salesblink.ts, rendu de l'unité de crédit (#198), chacune de ses sorties retirée seule :
//      gel à 0 ligne — 15a ; variable manquante après gel — 15b ; `ErreurSalesBlink` `limite` — 15c ;
//      `client` — 15d ; exception avant l'appel réseau — 15f. Rendre AUSSI sur `serveur` : 15e (unité gardée) rougit ;
//      rendre aussi sur une exception d'après l'appel réseau (retirer `!envoiLance`) — 15g rougit.
import pg from 'pg';
import {
  retoucherEnvoi, SQL_RETOUCHER_ENVOI, SQL_RETOUCHER_ACCROCHE_ABSENTE, apercuEnvoi, relancerEnvoi, ErreurConflit, listerFileDuJour, reprendreInscription, actionIdempotencyKey,
  reclamerProchaineAction, remettreActionEnAttente, reglerMessagePasEncoreRelation, SQL_RECLAMER_ACTION,
  runLinkedInDispatch, SQL_ENFILER_ACTION_LINKEDIN, rejouerActionsLinkedInEnAttente, envoyerEmailSalesBlink, ErreurSalesBlink, SQL_RENDRE_CREDIT_EMAIL,
  reporterEnvoi, approuverEnvoi, enregistrerResultat, arreterSequenceDeLaLigne,
  rejouerActionsLinkedInReprises, mettreEnPauseActionsLinkedInOrphelines,
} from './_retouche-envoi-bundle.mjs';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pool.query(sql, params);

let failures = 0;
const verdicts = new Map();
let sectionCourante = '';
function check(label, cond, extra = '') {
  console.log(`  ${cond ? 'OK  ' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) { failures += 1; verdicts.set(sectionCourante, false); }
}
/** Une section qui lève ne doit pas en emporter huit : elle compte un échec et on continue. */
async function jouer(...sections) {
  for (const [nom, section] of sections) {
    sectionCourante = nom;
    verdicts.set(nom, true);
    console.log(`\n${nom}`);
    try {
      await section();
    } catch (e) {
      failures += 1;
      verdicts.set(nom, false);
      console.log(`  FAIL section « ${nom} » a levé : ${e?.stack ?? e}`);
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dans = (ms) => new Date(Date.now() + ms);
const MODELE = 'Texte du modèle';

/** Exécute `fn` et rend l'erreur levée (ou null). */
async function erreurDe(fn) {
  try { await fn(); return null; } catch (e) { return e; }
}
const tropTard = (e) => e instanceof ErreurConflit && e.message === 'trop_tard';
const plusModifiable = (e) => e instanceof ErreurConflit && e.message === 'plus_modifiable';
const versionPerimee = (e) => e instanceof ErreurConflit && e.message === 'version_perimee';
/** Code de violation d'une contrainte, ou null si la base a accepté. */
async function refus(fn) {
  try { await fn(); return null; } catch (e) { return e.constraint ? `${e.code}:${e.constraint}` : (e.code ?? String(e.message)); }
}

let seq = 0;
const unique = () => { seq += 1; return `${Date.now().toString(36)}${seq}`; };

async function organisation() {
  const n = unique();
  const org = (await q(`insert into organizations (name, slug) values ($1, $2) returning id`, [`Org fictive ${n}`, `org-retouche-${n}`])).rows[0].id;
  const user = (await q(`insert into auth.users (email) values ($1) returning id`, [`operateur-${n}@exemple.invalid`])).rows[0].id;
  return { org, user, n };
}
const ctxOp = (m, ex = pool) => ({ ex, organisationId: m.org, utilisateurId: m.user, role: 'operator' });
const retoucher = (m, actionId, texte, version, opts = {}, ex = pool) =>
  retoucherEnvoi(ctxOp(m, ex), { actionId, texte, version, ...opts });
const actionDb = async (id) =>
  (await q(`select status::text, body_override, body_override_version, body_frozen_at, body_override_by, payload from actions where id = $1`, [id])).rows[0];

/**
 * Un message LinkedIn de séquence, prêt à partir à toute heure : session active, fenêtre ouverte 24 h sur 24,
 * campagne active, inscription active, action planifiée. `enfiler` l'enfile par le code réel du worker
 * (`runLinkedInDispatch`, comme le tick) avec le texte du modèle.
 */
async function mondeLinkedin({ enfiler = true, statut = 'scheduled' } = {}) {
  const m = await organisation();
  await q(`insert into linkedin_server_sessions (organization_id, status) values ($1, 'active')`, [m.org]);
  await q(`insert into linkedin_settings (organization_id, send_days, send_from_hour, send_to_hour, timezone) values ($1, '{1,2,3,4,5,6,7}', 0, 24, 'Europe/Paris')`, [m.org]);
  const url = `https://www.linkedin.com/in/fictif-${m.n}`;
  m.url = url;
  m.contact = (await q(`insert into contacts (organization_id, first_name, last_name, linkedin_url) values ($1, 'Camille', 'Fictive', $2) returning id`, [m.org, url])).rows[0].id;
  m.camp = (await q(`insert into campaigns (organization_id, name, status) values ($1, 'C', 'active') returning id`, [m.org])).rows[0].id;
  m.etape = (await q(`insert into sequence_steps (campaign_id, position, channel) values ($1, 0, 'linkedin_message') returning id`, [m.camp])).rows[0].id;
  m.insc = (await q(`insert into enrollments (organization_id, campaign_id, contact_id, current_step, next_action_at) values ($1, $2, $3, 1, null) returning id`, [m.org, m.camp, m.contact])).rows[0].id;
  m.act = (await q(
    `insert into actions (organization_id, enrollment_id, step_id, channel, status, idempotency_key, payload, created_at)
     values ($1, $2, $3, 'linkedin_message', $4::action_status, $5, $6::jsonb, now() - interval '10 minutes') returning id`,
    [m.org, m.insc, m.etape, statut, actionIdempotencyKey(m.insc, m.etape), JSON.stringify({ messageBody: MODELE })],
  )).rows[0].id;
  if (enfiler) {
    m.queue = await runLinkedInDispatch(pool, {
      organizationId: m.org, channel: 'linkedin_message', actionId: m.act,
      linkedin: { linkedinUrl: url, contactId: m.contact, signalId: null, messageBody: MODELE, actionId: m.act },
    });
  }
  return m;
}
const reclamer = (m, decalageMs = 120_000) => reclamerProchaineAction(pool, m.org, dans(decalageMs));
const ligneFile = async (id) => (await q(`select status, message_body, scheduled_for from linkedin_action_queue where id = $1`, [id])).rows[0];

/** Attend que la connexion `pid` soit réellement bloquée sur un verrou ; faux si le délai passe. */
async function attendreVerrou(pid, delaiMs = 6000) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs) {
    const r = await q(`select wait_event_type from pg_stat_activity where pid = $1`, [pid]);
    if (r.rows[0]?.wait_event_type === 'Lock') return true;
    await sleep(50);
  }
  return false;
}
async function connexion() {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const pid = (await c.query('select pg_backend_pid() as pid')).rows[0].pid;
  return { c, pid };
}
/** Suit l'état d'une promesse sans l'attendre : permet d'affirmer qu'elle ATTEND encore. */
function suivre(p) {
  const etat = { fini: false, valeur: undefined, erreur: undefined };
  etat.promesse = p.then((v) => { etat.fini = true; etat.valeur = v; }, (e) => { etat.fini = true; etat.erreur = e; });
  return etat;
}

// ------------------------------------------------------------------ 1
async function section1() {
  const m = await mondeLinkedin();
  const r = await retoucher(m, m.act, 'Retouche un', 0);
  check('1a. la retouche rend la version suivante (1)', r.version === 1, JSON.stringify(r));
  const rec = await reclamer(m);
  check('1b. la réclamation rend la RETOUCHE, pas le texte du modèle', rec.action?.messageBody === 'Retouche un', JSON.stringify(rec));
  const a = await actionDb(m.act);
  check('1c. body_frozen_at est posé sur l\'action, la retouche est intacte', a.body_frozen_at !== null && a.body_override === 'Retouche un', JSON.stringify(a));
  const f = await ligneFile(m.queue);
  check('1d. la file ne reçoit jamais la retouche (source unique : actions) et la ligne est processing', f.status === 'processing' && f.message_body === MODELE, JSON.stringify(f));
  check('1e. une retouche APRÈS la réclamation est refusée (trop_tard), la base garde la précédente',
    tropTard(await erreurDe(() => retoucher(m, m.act, 'Trop tard', 1))) && (await actionDb(m.act)).body_override === 'Retouche un');
}

// ------------------------------------------------------------------ 2
async function section2() {
  const m = await mondeLinkedin();
  const A = await connexion();
  const B = await connexion();
  try {
    await A.c.query('begin');
    const ecr = await A.c.query(SQL_RETOUCHER_ENVOI, [m.act, m.org, 'Retouche A', m.user, 0]);
    check('2a. A a écrit la retouche (sans commit), une ligne', ecr.rowCount === 1);
    const claim = suivre(reclamerProchaineAction(B.c, m.org, dans(120_000)));
    const bloque = await attendreVerrou(B.pid);
    check('2b. B est réellement en attente d\'un verrou (Lock dans pg_stat_activity)', bloque);
    check('2c. la réclamation de B n\'a pas rendu : elle attend A', !claim.fini);
    await A.c.query('commit');
    await claim.promesse;
    check('2d. après le commit de A, B rend la NOUVELLE retouche', claim.erreur === undefined && claim.valeur?.action?.messageBody === 'Retouche A', JSON.stringify(claim.valeur ?? String(claim.erreur)));
    const a = await actionDb(m.act);
    check('2e. relu en base : gelé, retouche de A conservée', a.body_frozen_at !== null && a.body_override === 'Retouche A', JSON.stringify(a));
  } finally {
    await A.c.query('rollback').catch(() => undefined);
    await A.c.end(); await B.c.end();
  }
}

// ------------------------------------------------------------------ 3
async function courseMoteurDAbord({ retouche, texte, versionVue, libelle }) {
  const m = await mondeLinkedin();
  if (retouche) await retoucher(m, m.act, retouche, 0);
  const A = await connexion();
  const B = await connexion();
  try {
    await B.c.query('begin');
    // `$2` doit dépasser `scheduled_for` (R2) : l'horloge du conteneur n'est pas celle de Node, d'où la marge.
    const claimed = await B.c.query(SQL_RECLAMER_ACTION, [m.queue, dans(120_000).toISOString(), m.org]);
    check(`${libelle}a. B a réclamé (sans commit) et lu ${retouche ? 'la retouche' : 'le texte du modèle'}`,
      claimed.rows[0]?.messageBody === (retouche ?? MODELE), JSON.stringify(claimed.rows[0]));
    const ecr = suivre(retoucher(m, m.act, texte, versionVue, {}, A.c));
    const bloque = await attendreVerrou(A.pid);
    check(`${libelle}b. A est réellement en attente d'un verrou (Lock)`, bloque);
    check(`${libelle}c. retoucherEnvoi n'a pas rendu : elle attend B`, !ecr.fini);
    await B.c.query('commit');
    await ecr.promesse;
    check(`${libelle}d. une fois B committé, A obtient trop_tard`, tropTard(ecr.erreur), String(ecr.erreur?.message ?? 'aucune erreur'));
    const a = await actionDb(m.act);
    check(`${libelle}e. body_override inchangé en base (${retouche ?? 'null'}), version inchangée, texte gelé`,
      a.body_override === (retouche ?? null) && a.body_override_version === (retouche ? 1 : 0) && a.body_frozen_at !== null, JSON.stringify(a));
  } finally {
    await B.c.query('rollback').catch(() => undefined);
    await A.c.end(); await B.c.end();
  }
}
async function section3() {
  await courseMoteurDAbord({ retouche: null, texte: 'Trop tard', versionVue: 0, libelle: '3' });
  await courseMoteurDAbord({ retouche: 'Retouche posée avant', texte: null, versionVue: 1, libelle: '3 bis (revenir au modèle) ' });
}

// ------------------------------------------------------------------ 4
async function section4() {
  // 4a : reglerMessagePasEncoreRelation, issue en_attente.
  const a = await mondeLinkedin();
  const rec = await reclamer(a);
  check('4a. précondition : réclamé, donc gelé et retouche refusée',
    rec.action?.id === a.queue && tropTard(await erreurDe(() => retoucher(a, a.act, 'Pendant le vol', 0))));
  const issue = await reglerMessagePasEncoreRelation(pool, {
    organizationId: a.org, queueId: a.queue, maintenant: new Date(), prochaineVerification: dans(60_000),
  });
  check('4a. l\'issue est en_attente (rien n\'est parti)', issue.issue === 'en_attente', JSON.stringify(issue));
  check('4a. le gel est levé', (await actionDb(a.act)).body_frozen_at === null);
  const ok = await erreurDe(() => retoucher(a, a.act, 'Retouche pendant l\'attente', 0));
  check('4a. la retouche est acceptée', ok === null, String(ok?.message));
  // Une ligne qui attend l'acceptation n'est relue qu'un autre jour (une vérification par jour) : horloge injectée à +2 jours.
  const rec2 = await reclamer(a, 48 * 3_600_000);
  check('4a. la réclamation suivante rend la retouche et regèle', rec2.action?.messageBody === 'Retouche pendant l\'attente' && (await actionDb(a.act)).body_frozen_at !== null, JSON.stringify(rec2));

  // 4b : remettreActionEnAttente (rien_parti).
  const b = await mondeLinkedin();
  const recB = await reclamer(b);
  check('4b. précondition : réclamé et gelé', recB.action?.id === b.queue && (await actionDb(b.act)).body_frozen_at !== null);
  const remis = await remettreActionEnAttente(pool, b.org, b.queue, { comptee: false });
  check('4b. la ligne est remise pending', remis === 'pending', String(remis));
  check('4b. le gel est levé', (await actionDb(b.act)).body_frozen_at === null);
  const okB = await erreurDe(() => retoucher(b, b.act, 'Retouche après remise', 0));
  check('4b. la retouche est acceptée', okB === null, String(okB?.message));
  const recB2 = await reclamer(b, 10 * 60_000);
  check('4b. la réclamation suivante rend la retouche', recB2.action?.messageBody === 'Retouche après remise', JSON.stringify(recB2));
}

// ------------------------------------------------------------------ email : monde et envoi
/** Un email planifié, prêt à partir : expéditeur lié, gabarit, adresse valide, campagne active. */
async function mondeEmail({ politique, corpsModele = MODELE, statut = 'scheduled', objet = 'Objet', prenom = 'Camille' } = {}) {
  const m = await organisation();
  m.camp = (await q(`insert into campaigns (organization_id, name, status, approval_policy) values ($1, 'C', 'active', $2::jsonb) returning id`, [m.org, JSON.stringify(politique ?? {})])).rows[0].id;
  m.famille = (await q(`insert into message_templates (organization_id, name, channel, locale, subject, body) values ($1, 'G', 'email', 'fr', $3, $2) returning id`, [m.org, corpsModele, objet])).rows[0].id;
  m.etape = (await q(`insert into sequence_steps (campaign_id, position, channel, template_parent_id) values ($1, 0, 'email', $2) returning id`, [m.camp, m.famille])).rows[0].id;
  m.sender = (await q(
    `insert into senders (organization_id, kind, provider_id, identity, provider_ref, provider_state, is_active)
     values ($1, 'email', 'salesblink', $2, 'sb-1', '{"sending_enabled": true}'::jsonb, true) returning id`, [m.org, `exp-${m.n}@exemple.invalid`])).rows[0].id;
  m.contact = (await q(`insert into contacts (organization_id, email, email_status, first_name, last_name, locale) values ($1, $2, 'valid', $3, 'Fictive', 'fr') returning id`, [m.org, `camille-${m.n}@exemple.invalid`, prenom])).rows[0].id;
  m.insc = (await q(`insert into enrollments (organization_id, campaign_id, contact_id, current_step, next_action_at) values ($1, $2, $3, 1, null) returning id`, [m.org, m.camp, m.contact])).rows[0].id;
  m.act = (await q(
    `insert into actions (organization_id, enrollment_id, step_id, channel, status, idempotency_key, sender_id, created_at)
     values ($1, $2, $3, 'email', $6::action_status, $4, $5, now() - interval '10 minutes') returning id`,
    [m.org, m.insc, m.etape, actionIdempotencyKey(m.insc, m.etape), m.sender, statut])).rows[0].id;
  return m;
}
const jobEmail = (m) => ({
  organizationId: m.org, channel: 'email', actionId: m.act,
  email: { enrollmentId: m.insc, contactId: m.contact, stepId: m.etape, campaignId: m.camp, templateParentId: m.famille, senderId: m.sender, locale: 'fr' },
});
function clientFactice({ surPousser, echec, surCreerListe } = {}) {
  const leads = [];
  return {
    leads,
    creerGabaritNeutre: async () => 'g', creerListe: async () => { if (surCreerListe) await surCreerListe(); return 'l'; }, creerSequenceEtape: async () => 's',
    activerEtPlanifier: async () => undefined, repondreDansLeFil: async () => ({ idTache: 't' }),
    pousserLeads: async (_liste, ls) => {
      leads.push(...ls);
      if (surPousser) await surPousser();
      if (echec) throw echec;
    },
  };
}
/** Le pool du worker, enveloppé : la requête de gel (balise `jr:geler_corps_email`) déclenche `avantGel` puis passe. */
function poolIntercepte(avantGel, balise = 'jr:geler_corps_email') {
  const etat = { appels: 0 };
  const proxy = new Proxy(pool, {
    get(cible, prop) {
      if (prop === 'query') {
        return async (texte, params) => {
          const sql = typeof texte === 'string' ? texte : texte?.text;
          if (typeof sql === 'string' && sql.includes(balise)) { etat.appels += 1; await avantGel(); }
          return cible.query(texte, params);
        };
      }
      const v = cible[prop];
      return typeof v === 'function' ? v.bind(cible) : v;
    },
  });
  return { proxy, etat };
}

// ------------------------------------------------------------------ 4 bis
async function section4bis() {
  process.env.SALESBLINK_API_KEY = 'cle-de-test';
  const refusDefinitif = () => clientFactice({ echec: new ErreurSalesBlink('client', 400, 'refus') });

  // (a) relancerEnvoi.
  const a = await mondeEmail();
  await envoyerEmailSalesBlink({ pool }, jobEmail(a), refusDefinitif());
  const apres = await actionDb(a.act);
  check('4c. précondition : l\'email est passé failed, GELÉ (SalesBlink a peut-être reçu le corps)', apres.status === 'failed' && apres.body_frozen_at !== null, JSON.stringify(apres));
  check('4c. précondition : une retouche est refusée (plus_modifiable : un envoi failed n\'est plus dans la liste, jamais trop_tard)', plusModifiable(await erreurDe(() => retoucher(a, a.act, 'Pendant l\'échec', 0))));
  await relancerEnvoi(ctxOp(a), { actionId: a.act });
  const relance = await actionDb(a.act);
  check('4c. relancerEnvoi : scheduled et dégelé', relance.status === 'scheduled' && relance.body_frozen_at === null, JSON.stringify(relance));
  const ok = await erreurDe(() => retoucher(a, a.act, 'Retouche après relance', 0));
  check('4c. la retouche est acceptée et relue en base', ok === null && (await actionDb(a.act)).body_override === 'Retouche après relance', String(ok?.message));

  // (b) action rendue pending_approval par sqlEtatApresDeblocage (reprise de l'inscription).
  const b = await mondeEmail({ politique: { mode: 'all' } });
  await envoyerEmailSalesBlink({ pool }, jobEmail(b), refusDefinitif());
  const avantB = await actionDb(b.act);
  const inscB = (await q(`select status::text, current_step from enrollments where id = $1`, [b.insc])).rows[0];
  check('4d. précondition : failed, gelé, inscription en pause', avantB.status === 'failed' && avantB.body_frozen_at !== null && inscB.status === 'paused', JSON.stringify({ avantB, inscB }));
  await reprendreInscription(ctxOp(b), { inscriptionId: b.insc });
  const reprise = await actionDb(b.act);
  check('4d. reprise : l\'action est rendue pending_approval (politique « tout ») et dégelée',
    reprise.status === 'pending_approval' && reprise.body_frozen_at === null, JSON.stringify(reprise));
  const okB = await erreurDe(() => retoucher(b, b.act, 'Retouche avant accord', 0));
  const finB = await actionDb(b.act);
  check('4d. la retouche est acceptée, l\'action attend toujours l\'accord', okB === null && finB.body_override === 'Retouche avant accord' && finB.status === 'pending_approval', String(okB?.message));
}

// ------------------------------------------------------------------ 5
async function section5() {
  process.env.SALESBLINK_API_KEY = 'cle-de-test';
  const m = await mondeEmail();
  let retoucheAvantGel = null;
  let retoucheDansPousser = null;
  const { proxy, etat } = poolIntercepte(async () => {
    retoucheAvantGel = await erreurDe(() => retoucher(m, m.act, 'Retouche entre rendu et gel', 0));
  });
  const client = clientFactice({
    surPousser: async () => { retoucheDansPousser = await erreurDe(() => retoucher(m, m.act, 'Retouche dans pousserLeads', 1)); },
  });
  await envoyerEmailSalesBlink({ pool: proxy }, jobEmail(m), client);
  check('5a. la requête de gel a bien été interceptée (une fois)', etat.appels === 1, String(etat.appels));
  check('5b. la retouche posée ENTRE le rendu et le gel a été acceptée', retoucheAvantGel === null, String(retoucheAvantGel?.message));
  check('5c. un seul lead poussé, et jr_body PORTE la retouche (pas le texte du modèle)',
    client.leads.length === 1 && client.leads[0].jr_body.includes('Retouche entre rendu et gel') && !client.leads[0].jr_body.includes(MODELE), JSON.stringify(client.leads.map((l) => l.jr_body)));
  check('5d. une retouche lancée DEPUIS pousserLeads est refusée : trop_tard', tropTard(retoucheDansPousser), String(retoucheDansPousser?.message ?? 'acceptée'));
  const a = await actionDb(m.act);
  check('5e. relu en base : dispatched, gelé, retouche inchangée, corps conservé dans le payload',
    a.status === 'dispatched' && a.body_frozen_at !== null && a.body_override === 'Retouche entre rendu et gel' && String(a.payload?.body).includes('Retouche entre rendu et gel'), JSON.stringify(a));

  // Gel à 0 ligne : l'action change d'état entre le rendu et le gel -> aucun appel SalesBlink.
  const n = await mondeEmail();
  const interceptee = poolIntercepte(async () => { await q(`update actions set status = 'skipped' where id = $1`, [n.act]); });
  const clientN = clientFactice();
  await envoyerEmailSalesBlink({ pool: interceptee.proxy }, jobEmail(n), clientN);
  const an = await actionDb(n.act);
  check('5f. gel refusé (0 ligne) : aucun appel à SalesBlink, action laissée skipped et non gelée', interceptee.etat.appels === 1 && clientN.leads.length === 0 && an.status === 'skipped' && an.body_frozen_at === null, JSON.stringify({ leads: clientN.leads.length, an }));

  // 5g. Mention d'origine : premier email d'un contact NÉ d'un engageur LinkedIn (signal post_engagement, fiche créée
  // après lui, aucun email déjà parti). Le corps poussé = la retouche + la mention (langue du contact), jamais le modèle.
  const o = await mondeEmail();
  const sig = (await q(
    `insert into signals (organization_id, external_id, kind, occurred_at, title) values ($1, $2, 'post_engagement', now() - interval '1 hour', 'Engagement fictif') returning id`,
    [o.org, `sig-${o.n}`])).rows[0].id;
  await q(`update contacts set source_signal_id = $2, created_at = now() where id = $1`, [o.contact, sig]);
  const okRetouche = await erreurDe(() => retoucher(o, o.act, 'Retouche avec mention', 0));
  const clientO = clientFactice();
  await envoyerEmailSalesBlink({ pool }, jobEmail(o), clientO);
  const corpsO = String(clientO.leads[0]?.jr_body ?? '');
  const aO = await actionDb(o.act);
  check('5g. précondition : retouche acceptée, un seul lead poussé', okRetouche === null && clientO.leads.length === 1, `${okRetouche?.message} ${clientO.leads.length}`);
  check('5g. le corps poussé porte la retouche ET la mention d\'origine en français (« Vous recevez ce message parce que »)',
    corpsO.includes('Retouche avec mention') && corpsO.includes('Vous recevez ce message parce que') && corpsO.includes('répondez simplement à ce message'), corpsO);
  check('5g. le texte du modèle est absent du corps poussé', !corpsO.includes(MODELE), corpsO);
  check('5g. la retouche précède la mention', corpsO.indexOf('Retouche avec mention') < corpsO.indexOf('Vous recevez ce message parce que'), corpsO);
  check('5g. relu en base : dispatched, gelé, le corps conservé porte la mention', aO.status === 'dispatched' && aO.body_frozen_at !== null && String(aO.payload?.body).includes('Vous recevez ce message parce que'), JSON.stringify(aO));
  // Témoin négatif : sans signal d'engageur, la mention est absente (la condition n'est pas un « toujours »).
  const sans = await mondeEmail();
  await retoucher(sans, sans.act, 'Retouche sans mention', 0);
  const clientS = clientFactice();
  await envoyerEmailSalesBlink({ pool }, jobEmail(sans), clientS);
  const corpsS = String(clientS.leads[0]?.jr_body ?? '');
  check('5g. témoin : contact non né d\'un engageur, retouche seule, aucune mention', corpsS.includes('Retouche sans mention') && !corpsS.includes('Vous recevez ce message parce que'), corpsS);
}

// ------------------------------------------------------------------ 5 bis
async function section5bis() {
  const m = await mondeEmail();
  const vue = await apercuEnvoi(ctxOp(m), { actionId: m.act });
  check('5bis. l\'aperçu rend la version 0 et un envoi retouchable', vue.version === 0 && vue.retouchable === true && vue.texteModifie === false, JSON.stringify({ v: vue.version, r: vue.retouchable }));
  const r1 = await retoucher(m, m.act, 'Première retouche', vue.version);
  const relue = await apercuEnvoi(ctxOp(m), { actionId: m.act });
  check('5bis. la version rendue par la retouche est celle que l\'aperçu relit, le texte est marqué modifié', r1.version === relue.version && relue.texteModifie === true && relue.corps === 'Première retouche', JSON.stringify({ r1, v: relue.version }));
  const r2 = await erreurDe(() => retoucher(m, m.act, 'Seconde retouche', relue.version));
  check('5bis. une seconde retouche avec la NOUVELLE version réussit', r2 === null, String(r2?.message));
  const perimee = await erreurDe(() => retoucher(m, m.act, 'Retouche sur version périmée', vue.version));
  const a = await actionDb(m.act);
  check('5bis. avec l\'ANCIENNE version : version_perimee, rien d\'écrasé', versionPerimee(perimee) && a.body_override === 'Seconde retouche' && a.body_override_version === 2, `${perimee?.message} ${JSON.stringify(a)}`);
}

// ------------------------------------------------------------------ 8
// Variable manquante dans le CORPS : bloque sauf si une retouche remplace le corps (note de concurrence, « Variables manquantes »).
const CORPS_A_TROU = 'Bonjour {{company_name}}';
const credits = async (org) => Number((await q(`select coalesce(sum(used), 0) as n from provider_daily_usage where organization_id = $1`, [org])).rows[0].n);
async function section8() {
  process.env.SALESBLINK_API_KEY = 'cle-de-test';
  // 8a : retouche + approuver sur un corps à trou -> part avec la retouche.
  const a = await mondeEmail({ corpsModele: CORPS_A_TROU, statut: 'pending_approval' });
  const ra = await retoucher(a, a.act, 'Retouche sans trou', 0, { approuver: true });
  const clientA = clientFactice();
  await envoyerEmailSalesBlink({ pool }, jobEmail(a), clientA);
  const aa = await actionDb(a.act);
  check('8a. le client SalesBlink factice reçoit la retouche, l\x27action n\x27est pas bloquée (relu en base)',
    ra.version === 1 && clientA.leads.length === 1 && clientA.leads[0].jr_body.includes('Retouche sans trou') && aa.status === 'dispatched', JSON.stringify({ leads: clientA.leads.length, aa }));

  // 8b : même corps à trou, sans retouche -> bloqué avant le crédit.
  const b = await mondeEmail({ corpsModele: CORPS_A_TROU });
  const clientB = clientFactice();
  await envoyerEmailSalesBlink({ pool }, jobEmail(b), clientB);
  const ab = await actionDb(b.act);
  const raison = (await q(`select block_reason from actions where id = $1`, [b.act])).rows[0].block_reason;
  check('8b. sans retouche : blocked missing_variable, aucun appel SalesBlink, aucun crédit consommé (relu en base)',
    ab.status === 'blocked' && raison === 'missing_variable' && clientB.leads.length === 0 && (await credits(b.org)) === 0, JSON.stringify({ ab, raison, leads: clientB.leads.length }));

  // 8c : retouche retirée entre la lecture d'avant crédit et le gel -> bloqué, aucun appel SalesBlink.
  const c = await mondeEmail({ corpsModele: CORPS_A_TROU });
  await retoucher(c, c.act, 'Retouche à retirer', 0);
  let retrait = null;
  const interceptee = poolIntercepte(async () => { retrait = await erreurDe(() => retoucher(c, c.act, null, 1)); });
  const clientC = clientFactice();
  await envoyerEmailSalesBlink({ pool: interceptee.proxy }, jobEmail(c), clientC);
  const ac = await actionDb(c.act);
  check('8c. retrait accepté avant le gel, puis blocked, aucun appel SalesBlink',
    interceptee.etat.appels === 1 && retrait === null && ac.status === 'blocked' && ac.body_override === null && clientC.leads.length === 0, JSON.stringify({ retrait: retrait?.message, ac, leads: clientC.leads.length }));

  // 8d : retouche committée entre la lecture d'avant crédit et le blocage -> le blocage est refusé (0 ligne), la retouche part.
  const d = await mondeEmail({ corpsModele: CORPS_A_TROU });
  let posee = null;
  const entre = poolIntercepte(async () => { posee = await erreurDe(() => retoucher(d, d.act, 'Retouche arrivée entre les deux', 0)); }, 'jr:bloquer_corps_sans_retouche');
  const clientD = clientFactice();
  await envoyerEmailSalesBlink({ pool: entre.proxy }, jobEmail(d), clientD);
  const ad = await actionDb(d.act);
  check('8d. la retouche committée entre la lecture et le blocage part : une seule fois interceptée, action dispatched, corps = retouche',
    entre.etat.appels === 1 && posee === null && ad.status === 'dispatched' && clientD.leads.length === 1 && clientD.leads[0].jr_body.includes('Retouche arrivée entre les deux'), JSON.stringify({ posee: posee?.message, ad, leads: clientD.leads.length }));
}

// ------------------------------------------------------------------ 6
async function section6() {
  const m = await mondeLinkedin({ enfiler: false });
  const e = await mondeEmail();
  const invite = (await q(
    `insert into actions (organization_id, enrollment_id, step_id, channel, status, idempotency_key) values ($1, $2, $3, 'linkedin_invite', 'scheduled', $4) returning id`,
    [m.org, m.insc, m.etape, `invite-${m.n}`])).rows[0].id;
  const ecrire = (id, texte) => q(`update actions set body_override = $2 where id = $1`, [id, texte]);
  const CONTRAINTE = '23514:actions_body_override_check';
  check('6a. {{ refusé (message)', (await refus(() => ecrire(m.act, 'Bonjour {{first_name}}'))) === CONTRAINTE);
  check('6b. texte blanc (espaces) refusé (message)', (await refus(() => ecrire(m.act, '     '))) === CONTRAINTE);
  check('6b2. texte fait seulement d\'espaces, tabulations et retours à la ligne refusé (message et email)',
    (await refus(() => ecrire(m.act, ' \n\t \r\n'))) === CONTRAINTE && (await refus(() => ecrire(e.act, '\t\n'))) === CONTRAINTE);
  check('6c. texte vide refusé (email)', (await refus(() => ecrire(e.act, ''))) === CONTRAINTE);
  check('6d. 8001 caractères refusés sur un message LinkedIn', (await refus(() => ecrire(m.act, 'x'.repeat(8001)))) === CONTRAINTE);
  check('6e. 20001 caractères refusés sur un email', (await refus(() => ecrire(e.act, 'x'.repeat(20001)))) === CONTRAINTE);
  check('6f. canal linkedin_invite refusé', (await refus(() => ecrire(invite, 'Une note'))) === CONTRAINTE);
  // Témoins positifs : la contrainte n'est pas un mur, elle laisse passer ce qui est valide.
  check('6g. 8000 caractères acceptés sur un message LinkedIn', (await refus(() => ecrire(m.act, 'x'.repeat(8000)))) === null);
  check('6h. 20000 caractères acceptés sur un email', (await refus(() => ecrire(e.act, 'y'.repeat(20000)))) === null);
  check('6i. null accepté partout (revenir au modèle), y compris sur une invitation', (await refus(async () => { await ecrire(m.act, null); await ecrire(invite, null); })) === null);
  const relu = (await q(`select (select body_override from actions where id = $1) as invite_texte, (select char_length(body_override) from actions where id = $2) as email_len`, [invite, e.act])).rows[0];
  check('6j. relu en base : l\'invitation n\'a rien gardé, l\'email porte ses 20000 caractères', relu.invite_texte === null && relu.email_len === 20000, JSON.stringify(relu));
}

// ------------------------------------------------------------------ 7
async function section7() {
  const m = await mondeLinkedin({ enfiler: false, statut: 'pending_approval' });
  const r = await retoucher(m, m.act, 'Retouche et envoi', 0, { approuver: true });
  const a = await actionDb(m.act);
  check('7a. retouche ET accord en un seul geste : approved, retouche posée, auteur de l\'accord relu',
    r.version === 1 && a.status === 'approved' && a.body_override === 'Retouche et envoi' && a.body_override_by === m.user, JSON.stringify(a));
  const jobs = [];
  await rejouerActionsLinkedInEnAttente({ pool, boss: { insert: async (lot) => { jobs.push(...lot); } } });
  const job = jobs.find((j) => j.data.organizationId === m.org);
  check('7b. le rejeu enfile l\'action approved', job?.data.actionId === m.act, JSON.stringify(jobs.map((j) => j.data.actionId)));
  const queue = await runLinkedInDispatch(pool, job.data);
  check('7c. la ligne de file existe, SANS la retouche (elle est lue à la réclamation)', queue !== null && (await ligneFile(queue)).message_body !== 'Retouche et envoi');
  const rec = await reclamerProchaineAction(pool, m.org, dans(120_000));
  check('7d. la réclamation rend la retouche', rec.action?.messageBody === 'Retouche et envoi', JSON.stringify(rec));
  check('7e. gelé en base', (await actionDb(m.act)).body_frozen_at !== null);

  // Atomicité : un refus de la retouche n'emporte JAMAIS l'accord (relu en base, rien n'a bougé).
  const accord = async (id) => (await q(`select status::text, approved_at, approved_by, body_override, body_override_version, body_frozen_at from actions where id = $1`, [id])).rows[0];
  const intact = (a, version, texte) =>
    a.status === 'pending_approval' && a.approved_at === null && a.approved_by === null && a.body_override === texte && a.body_override_version === version;

  // (f) version périmée : un autre opérateur est passé (version 1), celui-ci tient encore la version 0.
  const v = await mondeLinkedin({ enfiler: false, statut: 'pending_approval' });
  await retoucher(v, v.act, 'Retouche de l\'autre opérateur', 0);
  const erreurV = await erreurDe(() => retoucher(v, v.act, 'Retouche sur version périmée', 0, { approuver: true }));
  const apresV = await accord(v.act);
  check('7f. approuver:true avec une version périmée : version_perimee',
    versionPerimee(erreurV), String(erreurV?.message ?? 'acceptée'));
  check('7f. relu en base : toujours pending_approval, ni accord ni auteur d\'accord, retouche et version inchangées',
    intact(apresV, 1, 'Retouche de l\'autre opérateur'), JSON.stringify(apresV));

  // (g) envoi déjà figé : atteint par la VRAIE réclamation (qui pose body_frozen_at), puis l'action est
  // replacée en attente d'accord (précondition posée en SQL sur le seul statut, jamais sur body_frozen_at).
  const g = await mondeLinkedin();
  const recG = await reclamer(g);
  await q(`update actions set status = 'pending_approval' where id = $1`, [g.act]);
  const avantG = await accord(g.act);
  check('7g. précondition : figé par la réclamation réelle, en attente d\'accord, rien de retouché',
    recG.action?.id === g.queue && avantG.body_frozen_at !== null && intact(avantG, 0, null), JSON.stringify({ rec: recG.action?.id, avantG }));
  const erreurG = await erreurDe(() => retoucher(g, g.act, 'Retouche trop tardive', 0, { approuver: true }));
  const apresG = await accord(g.act);
  check('7g. approuver:true sur un envoi figé : trop_tard', tropTard(erreurG), String(erreurG?.message ?? 'acceptée'));
  check('7g. relu en base : toujours pending_approval, ni accord ni retouche, version inchangée, gel intact',
    intact(apresG, 0, null) && apresG.body_frozen_at !== null, JSON.stringify(apresG));
}


// ------------------------------------------------------------------ 9
/**
 * LinkedIn : le gabarit a une variable sans valeur ET une retouche remplace le corps. Le rejeu réel
 * (rejouerActionsLinkedInEnAttente) ne bloque pas, mais n'enfile JAMAIS le corps à trou : la ligne de file porte
 * un corps nul. Si l'opérateur revient au modèle avant la réclamation, la réclamation rend un corps vide (que
 * l'envoi refuse en `message_vide`) et jamais le texte à trou.
 */
async function mondeLinkedinGabarit() {
  const m = await mondeLinkedin({ enfiler: false });
  await q(`update contacts set locale = 'fr' where id = $1`, [m.contact]);
  const famille = (await q(`insert into message_templates (organization_id, name, channel, locale, body) values ($1, 'G', 'linkedin_message', 'fr', $2) returning id`, [m.org, CORPS_A_TROU])).rows[0].id;
  await q(`update sequence_steps set template_parent_id = $2 where id = $1`, [m.etape, famille]);
  return m;
}
async function rejouerEtEnfiler(m) {
  const jobs = [];
  await rejouerActionsLinkedInEnAttente({ pool, boss: { insert: async (lot) => { jobs.push(...lot); } } });
  const job = jobs.find((j) => j.data.organizationId === m.org);
  if (!job) return { job: null, queue: null };
  return { job, queue: await runLinkedInDispatch(pool, job.data) };
}
async function section9() {
  // 9a : retouche posée, rejeu, réclamation -> la retouche.
  const a = await mondeLinkedinGabarit();
  await retoucher(a, a.act, 'Retouche sans trou', 0);
  const ra = await rejouerEtEnfiler(a);
  const aa = await actionDb(a.act);
  const ligneA = ra.queue ? await ligneFile(ra.queue) : null;
  check('9a. rejeu : action non bloquée, enfilée, corps de file NUL (relu en base)',
    ra.job !== null && ra.job.data.linkedin.messageBody === null && aa.status === 'scheduled' && ligneA?.message_body === null, JSON.stringify({ aa: aa.status, ligneA, job: ra.job?.data.linkedin }));
  const recA = await reclamer(a);
  check('9a. la réclamation réelle rend la retouche', recA.action?.id === ra.queue && recA.action?.messageBody === 'Retouche sans trou', JSON.stringify(recA));

  // 9b : même chose, mais retour au modèle avant la réclamation -> corps vide, jamais de trou.
  const b = await mondeLinkedinGabarit();
  await retoucher(b, b.act, 'Retouche à retirer', 0);
  const rb = await rejouerEtEnfiler(b);
  const retrait = await erreurDe(() => retoucher(b, b.act, null, 1));
  const recB = await reclamer(b);
  const corps = recB.action?.messageBody ?? null;
  const ab = await actionDb(b.act);
  check('9b. retour au modèle accepté, réclamation : corps vide (l\x27envoi le refuse en message_vide), jamais le texte à trou',
    rb.queue !== null && retrait === null && recB.action?.id === rb.queue && (corps === null || corps.trim() === '') && !String(corps ?? '').includes('Bonjour') && ab.body_override === null,
    JSON.stringify({ retrait: retrait?.message, corps, ab: ab.status }));

  // 9c : sans retouche, le même gabarit à trou bloque (missing_variable), rien en file.
  const c = await mondeLinkedinGabarit();
  const rc = await rejouerEtEnfiler(c);
  const ac = await actionDb(c.act);
  const raison = (await q(`select block_reason from actions where id = $1`, [c.act])).rows[0].block_reason;
  check('9c. sans retouche : blocked missing_variable, rien enfilé (relu en base)',
    rc.job === null && ac.status === 'blocked' && raison === 'missing_variable', JSON.stringify({ ac: ac.status, raison }));
}


// ------------------------------------------------------------------ bugs d'envoi #196 / #197
const nl = (d) => new Date(d).getTime();
const etatLignes = async (actionId) =>
  (await q(`select id, status::text as status, error_code, reprise_le, scheduled_for from linkedin_action_queue where action_id = $1 order by created_at desc, id desc`, [actionId])).rows;
const inscDb = async (id) => (await q(`select status::text, stop_reason, current_step, next_action_at from enrollments where id = $1`, [id])).rows[0];
const actionPlan = async (id) => (await q(`select status::text, scheduled_for, error from actions where id = $1`, [id])).rows[0];
const messageDe = (e) => String(e?.message ?? 'aucune erreur');
/** Un pool à UNE connexion, dont on connaît le pid : `reporterEnvoi` loue un client, on veut savoir lequel attend. */
async function poolDedie() {
  const p = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const pid = (await p.query('select pg_backend_pid() as pid')).rows[0].pid;
  return { p, pid };
}
const reporter = (m, ex = pool) => reporterEnvoi(ctxOp(m, ex), { actionId: m.act });
const relancer = (m, ex = pool) => relancerEnvoi(ctxOp(m, ex), { actionId: m.act });
/** Une séquence à deux étapes LinkedIn : après l'étape 0 en échec puis relancée, l'étape 1 donne une échéance à poser. */
async function monde2Etapes(opts) {
  const m = await mondeLinkedin(opts);
  await q(`insert into sequence_steps (campaign_id, position, channel, delay_hours) values ($1, 1, 'linkedin_message', 24)`, [m.camp]);
  return m;
}
/**
 * L'échec LinkedIn tel que le produit le code réel : réclamation, résultat `failed` de la file, puis
 * `arreterSequenceDeLaLigne` (action `failed`, inscription en pause `linkedin_refus:<code>`).
 */
async function echecReel(m, code = 'profil_introuvable') {
  const rec = await reclamer(m);
  await enregistrerResultat(pool, { organizationId: m.org, queueId: m.queue, status: 'failed', errorCode: code, errorMessage: 'refus de test' });
  await arreterSequenceDeLaLigne(pool, m.org, m.queue, code, 'refus de test');
  return rec;
}

// ------------------------------------------------------------------ 10 : P1, le report atteint la file
async function section10() {
  const m = await mondeLinkedin();
  const avant = await ligneFile(m.queue);
  await reporter(m);
  const apres = await ligneFile(m.queue);
  const a = await actionPlan(m.act);
  check('10a. la ligne de file est décalée à l\'instant de l\'action reportée (relu en base)',
    nl(apres.scheduled_for) === nl(a.scheduled_for) && nl(apres.scheduled_for) > nl(avant.scheduled_for) + 20 * 3600_000, JSON.stringify({ avant, apres, action: a.scheduled_for }));
  const rec = await reclamer(m);
  check('10b. reclamerProchaineAction (maintenant injecté, +2 min) ne la prend pas : queue_empty', rec.action === null && rec.motif === 'queue_empty', JSON.stringify(rec));
  check('10c. la ligne reste pending', (await ligneFile(m.queue)).status === 'pending');
  // Témoin : sans report, la MÊME ligne est réclamée à ce même instant (la preuve de 10b ne vient pas d'un monde qui ne réclame rien).
  const t = await mondeLinkedin();
  const rt = await reclamer(t);
  check('10d. témoin sans report : la ligne EST réclamée', rt.action?.id === t.queue, JSON.stringify(rt));
}

// ------------------------------------------------------------------ 11 : P2, ligne déjà réclamée
async function section11() {
  const m = await mondeLinkedin();
  const rec = await reclamer(m);
  const avant = await actionPlan(m.act);
  check('11a. précondition : la ligne est processing (réclamée par le code réel)', rec.action?.id === m.queue && (await ligneFile(m.queue)).status === 'processing');
  const e = await erreurDe(() => reporter(m));
  check('11b. reporter : « Trop tard », ErreurConflit', e instanceof ErreurConflit && /Trop tard/.test(e.message), messageDe(e));
  const apres = await actionPlan(m.act);
  check('11c. l\'action est inchangée (transaction annulée)', nl(apres.scheduled_for) === nl(avant.scheduled_for) && apres.status === avant.status, JSON.stringify({ avant, apres }));
}

// ------------------------------------------------------------------ 12 : P3, courses report / réclamation
async function section12() {
  // 12a : la réclamation d'abord (A begin + R2 sans commit), le report attend puis « trop tard ».
  const m = await mondeLinkedin();
  const A = await connexion();
  const B = await poolDedie();
  try {
    await A.c.query('begin');
    const claim = await A.c.query(SQL_RECLAMER_ACTION, [m.queue, dans(120_000).toISOString(), m.org]);
    check('12a. A a réclamé sans commit', claim.rowCount === 1);
    const avant = await actionPlan(m.act);
    const rep = suivre(reporter(m, B.p));
    const bloque = await attendreVerrou(B.pid);
    check('12a. B (reporter) est réellement en attente d\'un verrou (Lock)', bloque);
    check('12a. le report n\'a pas rendu : il attend A', !rep.fini);
    await A.c.query('commit');
    await rep.promesse;
    check('12a. après le commit de A, le report est « Trop tard »', rep.erreur instanceof ErreurConflit && /Trop tard/.test(rep.erreur.message), messageDe(rep.erreur));
    const apres = await actionPlan(m.act);
    check('12a. l\'action n\'a pas été décalée', nl(apres.scheduled_for) === nl(avant.scheduled_for));
  } finally {
    await A.c.query('rollback').catch(() => undefined);
    await A.c.end(); await B.p.end();
  }
  // 12b : le report d'abord, committé ENTRE la sélection de la ligne et l'update de réclamation : race_retry.
  const n = await mondeLinkedin();
  const { proxy, etat } = poolIntercepte(async () => { await reporter(n); }, "set status = 'processing', processing_started_at");
  const rec = await reclamerProchaineAction(proxy, n.org, dans(120_000));
  check('12b. l\'update de réclamation a bien été intercepté après la sélection', etat.appels === 1, String(etat.appels));
  check('12b. la réclamation rend race_retry (le report a gagné)', rec.action === null && rec.motif === 'race_retry', JSON.stringify(rec));
  const f = await ligneFile(n.queue);
  check('12b. la ligne reste pending, jamais réclamée', f.status === 'pending');
}

/**
 * Exécuteur pour `reporterEnvoi` dont la transaction est PILOTABLE : `connect()` loue un client réel du pool et rend
 * un enveloppeur dont `query` déclenche `hooks[balise]()` AVANT d'exécuter la requête portant cette balise. Le code de
 * production tourne tel quel (jamais une copie de son SQL) ; on s'arrête à mi-transaction. `info.pid` : la connexion
 * louée, dont `attendreVerrou` lit l'attente dans pg_stat_activity.
 */
function exPilotable(hooks) {
  const info = { pid: null };
  const ex = {
    query: (...a) => pool.query(...a),
    connect: async () => {
      const c = await pool.connect();
      info.pid = (await c.query('select pg_backend_pid() as pid')).rows[0].pid;
      return {
        query: async (texte, params) => {
          const sql = typeof texte === 'string' ? texte : texte?.text;
          for (const [balise, fn] of Object.entries(hooks)) if (typeof sql === 'string' && sql.includes(balise)) await fn();
          return c.query(texte, params);
        },
        release: () => c.release(),
      };
    },
  };
  return { ex, info };
}
/** Attend qu'une connexion soit bloquée sur un verrou OU que la promesse suivie ait rendu (sans verrou, l'attente est fausse). */
async function verrouOuFin(pid, etat, delaiMs = 6000) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs && !etat.fini) {
    const r = await q(`select wait_event_type from pg_stat_activity where pid = $1`, [pid]);
    if (r.rows[0]?.wait_event_type === 'Lock') return true;
    await sleep(50);
  }
  return false;
}

// ------------------------------------------------------------------ 12c / 12d : P3 bis, report et ENFILAGE
async function section12c() {
  // 12c : le report a écrit l'action (pas committé) ; un enfilage concurrent (runLinkedInDispatch) ATTEND grâce au
  // `for share` de SQL_ENFILER_ACTION_LINKEDIN, puis lit l'heure reportée. C'est reporterEnvoi lui-même qui est arrêté
  // à mi-transaction : le crochet se déclenche juste avant la relecture de fenêtre, donc après l'écriture de l'action.
  const m = await mondeLinkedin({ enfiler: false });
  const E = await poolDedie();
  try {
    let enf = null;
    const { ex } = exPilotable({
      'jr:reporter_fenetre_enfilage': async () => {
        const apresEcriture = await actionPlan(m.act);
        check('12c. précondition : l\'action est lue sur une AUTRE connexion à l\'ancienne heure (report non committé)', apresEcriture.scheduled_for === null || nl(apresEcriture.scheduled_for) < Date.now() + 3600_000, JSON.stringify(apresEcriture));
        enf = suivre(runLinkedInDispatch(E.p, {
          organizationId: m.org, channel: 'linkedin_message', actionId: m.act,
          linkedin: { linkedinUrl: m.url, contactId: m.contact, signalId: null, messageBody: MODELE, actionId: m.act },
        }));
        const bloque = await verrouOuFin(E.pid, enf);
        check('12c. l\'enfilage concurrent est réellement en attente d\'un verrou (Lock dans pg_stat_activity)', bloque);
        check('12c. l\'enfilage n\'a pas rendu : il attend le commit du report', !enf.fini);
      },
    });
    const rep = await erreurDe(() => reporterEnvoi(ctxOp(m, ex), { actionId: m.act }));
    check('12c. le report réussit', rep === null, messageDe(rep));
    if (enf) await enf.promesse;
    check('12c. l\'enfilage a ensuite rendu un id (une ligne)', typeof enf?.valeur === 'string' && enf.valeur.length > 0, JSON.stringify(enf?.valeur));
    const a = await actionPlan(m.act);
    const lignes = await etatLignes(m.act);
    check('12c. la ligne est née à l\'heure REPORTÉE, jamais à now()',
      lignes.length === 1 && nl(lignes[0].scheduled_for) === nl(a.scheduled_for) && nl(lignes[0].scheduled_for) > Date.now() + 12 * 3600_000, JSON.stringify({ lignes, action: a.scheduled_for }));
    const rec = await reclamer(m);
    check('12c. rien ne part avant l\'heure : queue_empty', rec.action === null && rec.motif === 'queue_empty', JSON.stringify(rec));
  } finally {
    await E.p.end();
  }

  // 12d : la garde de fenêtre est la SEULE protection. Un enfilage a COMMENCÉ avant l'écriture de l'action (il tient son
  // `for share`, sa ligne pending est à l'ancienne heure, pas committée) ; la file n'a donc rien montré à
  // SQL_REPORTER_FILE. Le crochet, avant l'écriture de l'action, ouvre cet enfilage sur une autre connexion ; l'update de
  // l'action attend son commit (Lock observé), puis la relecture de fenêtre voit la ligne née à l'ancienne heure.
  const n = await mondeLinkedin({ enfiler: false });
  const C = await connexion();
  try {
    const avant = await actionPlan(n.act);
    const { ex, info } = exPilotable({
      'jr:reporter_ecrire': async () => {
        await C.c.query('begin');
        const ins = await C.c.query(SQL_ENFILER_ACTION_LINKEDIN, [n.org, n.contact, null, n.url, 'message', MODELE, 'serveur', n.act]);
        check('12d. précondition : l\'enfilage a inséré sa ligne pending (non committée) avant l\'écriture de l\'action', ins.rowCount === 1);
      },
    });
    const rep = suivre(reporterEnvoi(ctxOp(n, ex), { actionId: n.act }));
    // Le crochet rend la main quand l'insertion est faite ; l'update de l'action se bloque alors sur le `for share` de C.
    let bloque = false;
    for (let i = 0; i < 120 && !rep.fini && !bloque; i += 1) {
      if (info.pid !== null) {
        const r = await q(`select wait_event_type from pg_stat_activity where pid = $1`, [info.pid]);
        bloque = r.rows[0]?.wait_event_type === 'Lock';
      }
      if (!bloque) await sleep(50);
    }
    check('12d. l\'update de l\'action du report est réellement en attente d\'un verrou (Lock)', bloque);
    check('12d. le report n\'a pas rendu : il attend l\'enfilage', !rep.fini);
    await C.c.query('commit');
    await rep.promesse;
    check('12d. la garde de fenêtre refuse : ErreurConflit « Envoi en cours de mise en file : réessayez. »',
      rep.erreur instanceof ErreurConflit && rep.erreur.message === 'Envoi en cours de mise en file : réessayez.', messageDe(rep.erreur));
    const apres = await actionPlan(n.act);
    const lignes = await etatLignes(n.act);
    check('12d. rollback complet : l\'action n\'est pas décalée', apres.scheduled_for === avant.scheduled_for || nl(apres.scheduled_for) === nl(avant.scheduled_for), JSON.stringify({ avant, apres }));
    check('12d. la ligne de l\'enfilage est intacte (pending, ancienne heure)', lignes.length === 1 && lignes[0].status === 'pending' && nl(lignes[0].scheduled_for) < Date.now() + 3600_000, JSON.stringify(lignes));
    // Le réessai demandé par le message réussit : cette fois la ligne pending est décalée avec l'action.
    const re = await erreurDe(() => reporter(n));
    const a2 = await actionPlan(n.act);
    const l2 = await etatLignes(n.act);
    check('12d. le réessai réussit et décale la ligne avec l\'action', re === null && l2.length === 1 && nl(l2[0].scheduled_for) === nl(a2.scheduled_for) && nl(l2[0].scheduled_for) > Date.now() + 12 * 3600_000, JSON.stringify({ re: messageDe(re), l2, a2 }));
  } finally {
    await C.c.query('rollback').catch(() => undefined);
    await C.c.end();
  }
}

// ------------------------------------------------------------------ 13 : P4, report sans ligne puis approbation
async function section13() {
  const m = await mondeLinkedin({ enfiler: false, statut: 'pending_approval' });
  await reporter(m);
  check('13a. précondition : aucune ligne de file au moment du report', (await etatLignes(m.act)).length === 0);
  await approuverEnvoi(ctxOp(m), { actionId: m.act });
  const jobs = [];
  await rejouerActionsLinkedInEnAttente({ pool, boss: { insert: async (lot) => { jobs.push(...lot); } } });
  const job = jobs.find((j) => j.data.organizationId === m.org);
  check('13b. le rejeu des attentes enfile l\'action approuvée (created_at antidaté, filtre des 2 min passé)', job !== undefined);
  const queue = job ? await runLinkedInDispatch(pool, job.data) : null;
  const ligne = queue ? await ligneFile(queue) : null;
  const a = await actionPlan(m.act);
  check('13c. la ligne est née à l\'instant reporté (action.scheduled_for), pas à now()',
    ligne !== null && nl(ligne.scheduled_for) === nl(a.scheduled_for) && nl(ligne.scheduled_for) > Date.now() + 12 * 3600_000, JSON.stringify({ ligne, action: a.scheduled_for }));
  const rec = await reclamer(m);
  check('13d. rien ne part avant l\'heure : queue_empty', rec.action === null && rec.motif === 'queue_empty', JSON.stringify(rec));
}

// ------------------------------------------------------------------ 14 : P5 / P6, la relance d'un échec LinkedIn
async function section14() {
  // 14a : état réel d'un échec, relance, balayage des orphelines (ne doit rien faire), rejeu des reprises, départ réel.
  const m = await monde2Etapes();
  await echecReel(m);
  const apresEchec = await inscDb(m.insc);
  check('14a. précondition (code réel) : action failed, inscription paused linkedin_refus, current_step = rang 0',
    (await actionPlan(m.act)).status === 'failed' && apresEchec.status === 'paused' && apresEchec.stop_reason === 'linkedin_refus:profil_introuvable' && apresEchec.current_step === 0, JSON.stringify(apresEchec));
  await relancer(m);
  const insc = await inscDb(m.insc);
  const lignes = await etatLignes(m.act);
  check('14a. relancée : action scheduled, inscription active sans échéance, ligne refusée marquée reprise',
    (await actionPlan(m.act)).status === 'scheduled' && insc.status === 'active' && insc.stop_reason === null && insc.next_action_at === null && lignes[0].reprise_le !== null,
    JSON.stringify({ insc, lignes }));
  const evts = (await q(`select action, count(*)::int as n from audit_events where organization_id = $1 and entity_id = $2 and action in ('action_retried', 'enrollment_resumed') group by action`, [m.org, m.contact])).rows;
  check('14a. le fil d\'activité reçoit action_retried et enrollment_resumed, une seule fois chacun',
    evts.length === 2 && evts.every((e) => e.n === 1), JSON.stringify(evts));
  // Les balayages sont GLOBAUX (toutes organisations) : on juge l'effet sur NOTRE action, pas leur compte.
  await mettreEnPauseActionsLinkedInOrphelines({ pool });
  check('14a. le balayage des orphelines ne défait PAS la relance (action toujours scheduled, inscription active, ligne sans nouvel échec)',
    (await actionPlan(m.act)).status === 'scheduled' && (await inscDb(m.insc)).status === 'active', JSON.stringify(await inscDb(m.insc)));
  await rejouerActionsLinkedInReprises({ pool });
  const apresRejeu = await etatLignes(m.act);
  check('14a. le rejeu des reprises réenfile : une nouvelle ligne pending, plus récente que la refusée',
    apresRejeu.length === 2 && apresRejeu[0].status === 'pending', JSON.stringify({ apresRejeu }));
  const rec = await reclamer(m);
  check('14a. la nouvelle ligne est réclamée', rec.action !== null && rec.action.id === apresRejeu[0].id, JSON.stringify(rec));
  await enregistrerResultat(pool, { organizationId: m.org, queueId: apresRejeu[0].id, status: 'sent' });
  const fin = await inscDb(m.insc);
  check('14a. départ réel : current_step = rang + 1 (1), échéance de l\'étape suivante posée, inscription active',
    fin.status === 'active' && fin.current_step === 1 && fin.next_action_at !== null, JSON.stringify(fin));

  // 14b : dernière étape, inscription laissée `completed` par l'échec (R4.5).
  const d = await mondeLinkedin();
  await q(`update enrollments set status = 'completed', ended_at = now() where id = $1`, [d.insc]);
  await echecReel(d);
  const dApres = await inscDb(d.insc);
  check('14b. précondition (code réel) : action failed, inscription restée completed', (await actionPlan(d.act)).status === 'failed' && dApres.status === 'completed' && dApres.current_step === 1, JSON.stringify(dApres));
  await relancer(d);
  check('14b. relancée : inscription laissée completed, action scheduled, ligne marquée reprise',
    (await inscDb(d.insc)).status === 'completed' && (await actionPlan(d.act)).status === 'scheduled' && (await etatLignes(d.act))[0].reprise_le !== null);
  await mettreEnPauseActionsLinkedInOrphelines({ pool });
  check('14b. orphelines : l\'action reste scheduled', (await actionPlan(d.act)).status === 'scheduled');
  await rejouerActionsLinkedInReprises({ pool });
  const lD = await etatLignes(d.act);
  check('14b. le rejeu des reprises voit l\'inscription completed : une nouvelle ligne pending', lD.length === 2 && lD[0].status === 'pending', JSON.stringify({ lD }));
  await reclamer(d);
  await enregistrerResultat(pool, { organizationId: d.org, queueId: lD[0].id, status: 'sent' });
  const dFin = await inscDb(d.insc);
  check('14b. départ réel : inscription toujours completed, current_step inchangé (1)', dFin.status === 'completed' && dFin.current_step === 1, JSON.stringify(dFin));

  // 14c : politique d'approbation exigée : l'action retourne dans la file d'approbation, comme les autres déblocages.
  const c = await mondeLinkedin();
  await q(`update campaigns set approval_policy = '{"mode":"all"}'::jsonb where id = $1`, [c.camp]);
  await echecReel(c);
  await relancer(c);
  check('14c. politique « tout approuver » : l\'action est pending_approval, pas scheduled', (await actionPlan(c.act)).status === 'pending_approval');
  await rejouerActionsLinkedInReprises({ pool });
  check('14c. pending_approval : le rejeu des reprises ne la réenfile pas', (await etatLignes(c.act)).length === 1);
  await approuverEnvoi(ctxOp(c), { actionId: c.act });
  await rejouerActionsLinkedInReprises({ pool });
  check('14c. une fois approuvée, le rejeu des reprises la réenfile', (await etatLignes(c.act)).length === 2);

  // 14d : inscription qui n'est plus celle de l'échec : refus, TOUT annulé (action restée failed, pas de marque).
  const ARRETEE = 'La séquence de ce contact est arrêtée : l’envoi ne peut pas repartir.';
  const EN_PAUSE = 'La séquence de ce contact est en pause : reprenez-la depuis sa fiche.';
  const refus = async (libelle, prepare, message = ARRETEE) => {
    const w = await mondeLinkedin();
    await echecReel(w);
    await prepare(w);
    const insc0 = await inscDb(w.insc);
    const e = await erreurDe(() => relancer(w));
    const l = await etatLignes(w.act);
    const insc1 = await inscDb(w.insc);
    check(`${libelle} : refusée`, e instanceof ErreurConflit && e.message === message, messageDe(e));
    check(`${libelle} : rien n'a bougé (action failed, pas de marque, inscription intacte)`,
      (await actionPlan(w.act)).status === 'failed' && l.every((x) => x.reprise_le === null) && JSON.stringify(insc0) === JSON.stringify(insc1), JSON.stringify({ l, insc1 }));
  };
  await refus('14d. pause d\'absence', (w) => q(`update enrollments set status = 'paused_absence', stop_reason = 'absence' where id = $1`, [w.insc]), EN_PAUSE);
  await refus('14d. pause pour un autre motif', (w) => q(`update enrollments set stop_reason = 'gate_variable' where id = $1`, [w.insc]), EN_PAUSE);
  await refus('14d. inscription sur une autre étape (current_step 3)', (w) => q(`update enrollments set current_step = 3 where id = $1`, [w.insc]));
  await refus('14d. inscription active', (w) => q(`update enrollments set status = 'active', stop_reason = null where id = $1`, [w.insc]));
  await refus('14d. étape supprimée (rang illisible)', (w) => q(`update actions set step_id = null where id = $1`, [w.act]));
  await refus('14e. inscription ayant répondu', (w) => q(`update enrollments set status = 'replied' where id = $1`, [w.insc]));
  await refus('14e. inscription arrêtée', (w) => q(`update enrollments set status = 'stopped' where id = $1`, [w.insc]));

  const PEUT_ETRE_PARTI = 'Cet envoi est peut-être déjà parti : il ne peut pas être relancé.';
  // 14f : P6, un envoi peut être parti : refus net, rien d'écrit.
  const u = await mondeLinkedin();
  await echecReel(u, 'resultat_indetermine');
  const eu = await erreurDe(() => relancer(u));
  check('14f. résultat indéterminé : relance refusée « peut-être déjà parti »', eu instanceof ErreurConflit && eu.message === PEUT_ETRE_PARTI, messageDe(eu));
  check('14f. rien d\'écrit : action failed, ligne sans marque', (await actionPlan(u.act)).status === 'failed' && (await etatLignes(u.act))[0].reprise_le === null);
  // Une ligne plus récente qui n'est pas un échec définitif (ici pending) : refus aussi.
  const v = await mondeLinkedin();
  await echecReel(v);
  await q(`insert into linkedin_action_queue (organization_id, contact_id, linkedin_url, kind, method, action_id, status) values ($1, $2, $3, 'message', 'serveur', $4, 'pending')`, [v.org, v.contact, v.url, v.act]);
  const ev = await erreurDe(() => relancer(v));
  check('14f. une ligne pending plus récente : relance refusée', ev instanceof ErreurConflit && ev.message === PEUT_ETRE_PARTI, messageDe(ev));
  // 14g : la ligne la plus récente est annulée : message propre, rien d'écrit.
  const x = await mondeLinkedin();
  await echecReel(x);
  await q(`insert into linkedin_action_queue (organization_id, contact_id, linkedin_url, kind, method, action_id, status) values ($1, $2, $3, 'message', 'serveur', $4, 'cancelled')`, [x.org, x.contact, x.url, x.act]);
  const ex = await erreurDe(() => relancer(x));
  check('14g. ligne la plus récente annulée : « Cet envoi a été annulé : il ne peut pas être relancé. »',
    ex instanceof ErreurConflit && ex.message === 'Cet envoi a été annulé : il ne peut pas être relancé.', messageDe(ex));
  check('14g. rien d\'écrit : action failed, aucune marque', (await actionPlan(x.act)).status === 'failed' && (await etatLignes(x.act)).every((l) => l.reprise_le === null));
}

// ------------------------------------------------------------------ 10
/** Unités de crédit SalesBlink du jour de l'organisation (0 si la ligne n'existe pas encore). */
const usedDuJour = async (org) => Number((await q(
  `select coalesce(sum(used), 0) as n from provider_daily_usage where organization_id = $1 and provider_id = 'salesblink' and usage_date = current_date`, [org])).rows[0].n);

/** Envoie un email neuf avec le client donné ; rend l'unité avant, après, l'erreur levée et l'action relue. */
async function envoyerEtMesurer({ corpsModele, client, pool: pl = pool, preparer }) {
  const m = await mondeEmail(corpsModele ? { corpsModele } : {});
  if (preparer) await preparer(m);
  const avant = await usedDuJour(m.org);
  const erreur = await erreurDe(() => envoyerEmailSalesBlink({ pool: pl }, jobEmail(m), client));
  return { m, avant, apres: await usedDuJour(m.org), erreur, action: await actionDb(m.act) };
}

const cleDeTest = () => { process.env.SALESBLINK_API_KEY = 'cle-de-test'; };

async function section15a() {
  cleDeTest();
  // 15a. gel à 0 ligne : l'action est écartée entre le crédit et le gel.
  const a0 = await mondeEmail();
  const ia = poolIntercepte(async () => { await q(`update actions set status = 'skipped' where id = $1`, [a0.act]); });
  const ca = clientFactice();
  const avantA = await usedDuJour(a0.org);
  await envoyerEmailSalesBlink({ pool: ia.proxy }, jobEmail(a0), ca);
  const apresA = await usedDuJour(a0.org);
  check('15a. gel à 0 ligne : used avant = après (0 -> 0, l\'unité prise puis rendue), rien poussé',
    ia.etat.appels === 1 && avantA === 0 && apresA === 0 && ca.leads.length === 0, JSON.stringify({ avantA, apresA, leads: ca.leads.length }));
}

async function section15b() {
  cleDeTest();
  // 15b. retouche retirée après la lecture d'avant crédit, sur un corps à trou : bloqué après gel.
  const b0 = await mondeEmail({ corpsModele: CORPS_A_TROU });
  await retoucher(b0, b0.act, 'Retouche à retirer', 0);
  const ib = poolIntercepte(async () => { await erreurDe(() => retoucher(b0, b0.act, null, 1)); });
  const cb = clientFactice();
  const avantB = await usedDuJour(b0.org);
  await envoyerEmailSalesBlink({ pool: ib.proxy }, jobEmail(b0), cb);
  const apresB = await usedDuJour(b0.org);
  const ab = await actionDb(b0.act);
  check('15b. variable manquante après gel : blocked, rien poussé, used avant = après',
    ab.status === 'blocked' && cb.leads.length === 0 && avantB === 0 && apresB === 0, JSON.stringify({ avantB, apresB, status: ab.status }));
}

async function section15c() {
  cleDeTest();
  // 15c. 429 (limite) : refus net, unité rendue ; l'action reste envoyable pour le nouvel essai.
  const c = await envoyerEtMesurer({ client: clientFactice({ echec: new ErreurSalesBlink('limite', 429, 'trop') }) });
  check('15c. 429 : unité rendue (avant = après = 0), nouvel essai prévu (essais = 1), action toujours scheduled',
    c.erreur === null && c.avant === 0 && c.apres === 0 && c.action.status === 'scheduled' && c.action.payload?.essais === 1, JSON.stringify({ avant: c.avant, apres: c.apres, erreur: c.erreur?.message, action: c.action }));
  // Un nouvel essai qui échoue encore ne cumule pas : une unité prise, une rendue, à chaque passage.
  await envoyerEmailSalesBlink({ pool }, jobEmail(c.m), clientFactice({ echec: new ErreurSalesBlink('limite', 429, 'trop') }));
  check('15c. second passage sous 429 : used toujours 0 (pas de fuite par essai)', (await usedDuJour(c.m.org)) === 0, String(await usedDuJour(c.m.org)));
}

async function section15d() {
  cleDeTest();
  // 15d. client : échec définitif, unité rendue.
  const d = await envoyerEtMesurer({ client: clientFactice({ echec: new ErreurSalesBlink('client', 422, 'refus') }) });
  check('15d. client : failed, unité rendue (avant = après = 0)',
    d.erreur === null && d.action.status === 'failed' && d.avant === 0 && d.apres === 0, JSON.stringify({ avant: d.avant, apres: d.apres, erreur: d.erreur?.message, status: d.action.status }));
}

async function section15e() {
  cleDeTest();
  // 15e. serveur : SalesBlink a peut-être reçu, unité GARDÉE (reseau de même).
  const e = await envoyerEtMesurer({ client: clientFactice({ echec: new ErreurSalesBlink('serveur', 503, 'indispo') }) });
  check('15e. serveur : unité GARDÉE (avant 0, après 1), nouvel essai prévu', e.erreur === null && e.avant === 0 && e.apres === 1 && e.action.payload?.essais === 1, JSON.stringify({ avant: e.avant, apres: e.apres, erreur: e.erreur?.message }));
  const r = await envoyerEtMesurer({ client: clientFactice({ echec: new ErreurSalesBlink('reseau', null, 'coupé') }) });
  check('15e. reseau : unité GARDÉE (avant 0, après 1)', r.erreur === null && r.avant === 0 && r.apres === 1, JSON.stringify({ avant: r.avant, apres: r.apres }));
}

async function section15f() {
  cleDeTest();
  // 15f. exception quelconque avant le premier appel réseau qui livre : unité rendue, l'erreur remonte (pg-boss rejoue).
  const f = await envoyerEtMesurer({ client: clientFactice({ surCreerListe: async () => { throw new Error('panne locale avant pousserLeads'); } }) });
  check('15f. exception avant pousserLeads : elle remonte, unité rendue (avant = après = 0)',
    f.erreur?.message === 'panne locale avant pousserLeads' && f.avant === 0 && f.apres === 0, JSON.stringify({ avant: f.avant, apres: f.apres, erreur: f.erreur?.message }));
}

async function section15g() {
  cleDeTest();
  // 15g. témoins : un envoi réussi garde son unité ; et le rendu ne descend jamais sous zéro ni ne touche un autre jour.
  const g = await envoyerEtMesurer({ client: clientFactice() });
  check('15g. envoi réussi : unité gardée (avant 0, après 1), action dispatched', g.avant === 0 && g.apres === 1 && g.action.status === 'dispatched', JSON.stringify({ avant: g.avant, apres: g.apres, status: g.action.status }));
  // Exception APRÈS l'appel réseau (le suivi en base échoue alors que le lead est parti) : unité GARDÉE, l'erreur remonte.
  const clientP = clientFactice();
  const panne = poolIntercepte(async () => { throw new Error('panne après pousserLeads'); }, 'mark_action_dispatched');
  const p = await envoyerEtMesurer({ client: clientP, pool: panne.proxy });
  check('15g. exception après pousserLeads (email remis) : elle remonte, unité GARDÉE (avant 0, après 1), un lead poussé',
    p.erreur?.message === 'panne après pousserLeads' && p.avant === 0 && p.apres === 1 && clientP.leads.length === 1, JSON.stringify({ avant: p.avant, apres: p.apres, erreur: p.erreur?.message, leads: clientP.leads.length }));
  const h = await organisation();
  await q(`insert into provider_daily_usage (organization_id, provider_id, usage_date, used, daily_cap) values ($1, 'salesblink', current_date - 1, 5, 100), ($1, 'salesblink', current_date, 0, 100)`, [h.org]);
  await q(SQL_RENDRE_CREDIT_EMAIL, [h.org, 'salesblink', new Date().toISOString().slice(0, 10)]);
  const veille = Number((await q(`select used from provider_daily_usage where organization_id = $1 and usage_date = current_date - 1`, [h.org])).rows[0].used);
  check('15g. rendre sur un compteur à 0 : reste à 0 (jamais négatif) ; le jour voisin n\'est pas touché', (await usedDuJour(h.org)) === 0 && veille === 5, JSON.stringify({ aujourdhui: await usedDuJour(h.org), veille }));
}

// ------------------------------------------------------------------ 16
/** Une accroche d'issue donnée pour l'inscription du monde, et l'action passée `blocked` / `missing_variable`. */
async function bloquerFauteDAccroche(m, statutAccroche) {
  if (statutAccroche) {
    await q(`insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status) values ($1, $2, $3, $4, $5)`, [m.org, m.insc, m.contact, m.camp, statutAccroche]);
  }
  await q(`update actions set status = 'blocked', block_reason = 'missing_variable', payload = '{"missingVariables":["accroche_ia"]}'::jsonb where id = $1`, [m.act]);
}
async function section16() {
  process.env.SALESBLINK_API_KEY = 'cle-de-test';
  const CORPS = '{{accroche_ia}} Bonjour {{prenom}}';
  // 16a : guard_failed -> retouche -> pending_approval -> approbation ordinaire -> le départ porte la retouche, sans se rebloquer.
  for (const statut of ['guard_failed', 'refused', 'failed']) {
    const a = await mondeEmail({ corpsModele: CORPS });
    await bloquerFauteDAccroche(a, statut);
    const vue = await apercuEnvoi(ctxOp(a), { actionId: a.act });
    check(`16a (${statut}). l'aperçu dit l'action retouchable`, vue.retouchable === true && vue.statut === 'blocked', JSON.stringify({ r: vue.retouchable, s: vue.statut }));
    const r = await retoucher(a, a.act, 'Retouche sans accroche', 0);
    const apres = await actionDb(a.act);
    const raison = (await q(`select block_reason, payload from actions where id = $1`, [a.act])).rows[0];
    check(`16a (${statut}). la retouche pose le texte ET passe l'action pending_approval, motif levé`,
      r.version === 1 && apres.status === 'pending_approval' && apres.body_override === 'Retouche sans accroche' && raison.block_reason === null && raison.payload.missingVariables === undefined, JSON.stringify({ apres, raison }));
    await approuverEnvoi(ctxOp(a), { actionId: a.act });
    check(`16a (${statut}). l'approbation ordinaire la passe approved`, (await actionDb(a.act)).status === 'approved');
    const client = clientFactice();
    await envoyerEmailSalesBlink({ pool }, jobEmail(a), client);
    const fin = await actionDb(a.act);
    check(`16a (${statut}). le départ ne re-résout pas les variables : un lead poussé avec la retouche, dispatched`,
      client.leads.length === 1 && client.leads[0].jr_body.includes('Retouche sans accroche') && fin.status === 'dispatched', JSON.stringify({ leads: client.leads.length, fin }));
  }
  // 16b : « Retoucher et approuver » en un geste.
  const b = await mondeEmail({ corpsModele: CORPS });
  await bloquerFauteDAccroche(b, 'guard_failed');
  const rb = await retoucher(b, b.act, 'Retouche et accord', 0, { approuver: true });
  const ab = (await q(`select status::text, approved_by, body_override from actions where id = $1`, [b.act])).rows[0];
  check('16b. retoucher et approuver : approved, approbateur posé, texte posé', rb.version === 1 && ab.status === 'approved' && ab.approved_by === b.user && ab.body_override === 'Retouche et accord', JSON.stringify(ab));
  // 16c : un prénom manquant (aucune accroche sans texte) reste non retouchable ; une accroche pending ou écrite aussi.
  for (const [nom, statut] of [['aucune accroche', null], ['accroche pending', 'pending'], ['accroche written', 'written']]) {
    const c = await mondeEmail({ corpsModele: CORPS });
    await bloquerFauteDAccroche(c, statut);
    const vue = await apercuEnvoi(ctxOp(c), { actionId: c.act });
    const e = await erreurDe(() => retoucher(c, c.act, 'Tentative', 0));
    const apres = await actionDb(c.act);
    check(`16c (${nom}). non retouchable : aperçu faux, plus_modifiable, rien d'écrit`,
      vue.retouchable === false && plusModifiable(e) && apres.status === 'blocked' && apres.body_override === null && apres.body_override_version === 0, JSON.stringify({ r: vue.retouchable, e: e?.message, apres }));
    const eA = await erreurDe(() => retoucher(c, c.act, 'Tentative', 0, { approuver: true }));
    check(`16c (${nom}). retoucher et approuver refusé aussi`, eA instanceof ErreurConflit && (await actionDb(c.act)).status === 'blocked', String(eA?.message));
  }
  // 16d : un autre motif de blocage (post à relire) n'est pas concerné, même avec une accroche en échec.
  const d = await mondeEmail({ corpsModele: CORPS });
  await bloquerFauteDAccroche(d, 'failed');
  await q(`update actions set block_reason = 'post_a_relire' where id = $1`, [d.act]);
  check('16d. blocked post_a_relire : refusé', plusModifiable(await erreurDe(() => retoucher(d, d.act, 'Tentative', 0))) && (await actionDb(d.act)).body_override === null);
  // 16e : version périmée, autre organisation, inscription inactive, file prise.
  const e1 = await mondeEmail({ corpsModele: CORPS });
  await bloquerFauteDAccroche(e1, 'guard_failed');
  check('16e. version périmée : version_perimee, rien d\'écrit', versionPerimee(await erreurDe(() => retoucher(e1, e1.act, 'Tentative', 3))) && (await actionDb(e1.act)).body_override === null);
  const autre = await organisation();
  const intrus = await erreurDe(() => retoucherEnvoi(ctxOp(autre), { actionId: e1.act, texte: 'Intrus', version: 0 }));
  check('16e. une autre organisation : introuvable, rien d\'écrit', intrus !== null && !(intrus instanceof ErreurConflit) && (await actionDb(e1.act)).body_override === null, String(intrus?.message));
  await q(`update enrollments set status = 'stopped' where id = $1`, [e1.insc]);
  check('16e. inscription arrêtée : refusé', plusModifiable(await erreurDe(() => retoucher(e1, e1.act, 'Tentative', 0))) && (await actionDb(e1.act)).status === 'blocked');
  // 16f : une retouche vide (retrait) ne fait pas passer l'action.
  const f = await mondeEmail({ corpsModele: CORPS });
  await bloquerFauteDAccroche(f, 'guard_failed');
  const retrait = await erreurDe(() => retoucher(f, f.act, null, 0));
  check('16f. retirer une retouche sur une action bloquée : refusé, toujours bloquée', retrait !== null && (await actionDb(f.act)).status === 'blocked');
  // 16g : LinkedIn, même chemin.
  const g = await mondeLinkedin({ enfiler: false, statut: 'blocked' });
  await q(`update actions set block_reason = 'missing_variable' where id = $1`, [g.act]);
  await q(`insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status) values ($1, $2, $3, $4, 'guard_failed')`, [g.org, g.insc, g.contact, g.camp]);
  await retoucher(g, g.act, 'Message LinkedIn retouché', 0);
  check('16g. LinkedIn : pending_approval avec le texte', (await actionDb(g.act)).status === 'pending_approval' && (await actionDb(g.act)).body_override === 'Message LinkedIn retouché');
  // 16h : les garanties sont dans le `where` du SQL, jouées SANS le prédicat TS qui choisit la requête.
  const jouerSql = (m, actionId, version = 0, org = m.org) => q(SQL_RETOUCHER_ACCROCHE_ABSENTE, [actionId, org, 'Texte', m.user, version]).then((r) => r.rowCount);
  const h1 = await mondeEmail({ corpsModele: CORPS });
  await bloquerFauteDAccroche(h1, null);
  check('16h. SQL : un prénom manquant (aucune accroche sans texte) ne passe pas', (await jouerSql(h1, h1.act)) === 0 && (await actionDb(h1.act)).status === 'blocked');
  const h2 = await mondeEmail({ corpsModele: CORPS });
  await bloquerFauteDAccroche(h2, 'guard_failed');
  check('16h. SQL : version vue périmée, autre organisation : 0 ligne', (await jouerSql(h2, h2.act, 7)) === 0 && (await jouerSql(h2, h2.act, 0, (await organisation()).org)) === 0 && (await actionDb(h2.act)).status === 'blocked');
  await q(`update actions set status = 'approved', block_reason = null where id = $1`, [h2.act]);
  check('16h. SQL : une action non bloquée ne passe pas', (await jouerSql(h2, h2.act)) === 0);
  const h3 = await mondeEmail({ corpsModele: CORPS });
  await bloquerFauteDAccroche(h3, 'guard_failed');
  await q(`update actions set body_frozen_at = now() where id = $1`, [h3.act]);
  check('16h. SQL : un blocage gelé (avant le crédit rendu) est retouchable et dégelé', (await jouerSql(h3, h3.act)) === 1 && (await actionDb(h3.act)).body_frozen_at === null);
  const h4 = await mondeEmail({ corpsModele: CORPS });
  await bloquerFauteDAccroche(h4, 'guard_failed');
  await q(`update actions set dispatched_at = now() where id = $1`, [h4.act]);
  check('16h. SQL : une action déjà partie ne passe pas', (await jouerSql(h4, h4.act)) === 0);
}

// ------------------------------------------------------------------ 17
/** La File du jour (liste, pas l'aperçu) dit la même chose que `peutRetoucher` : `retouchable` seulement pour un blocage d'accroche sans texte. */
async function section17() {
  const ligneDe = async (m) => {
    await q(`update actions set scheduled_for = now() where id = $1`, [m.act]);
    const f = await listerFileDuJour(ctxOp(m), { campagneId: m.camp });
    return [...f.prevus, ...f.partis].find((e) => e.id === m.act);
  };
  const CORPS = '{{accroche_ia}} Bonjour {{prenom}}';
  for (const statut of ['guard_failed', 'refused', 'failed']) {
    const m = await mondeEmail({ corpsModele: CORPS });
    await bloquerFauteDAccroche(m, statut);
    const l = await ligneDe(m);
    check(`17a (${statut}). la liste de la File du jour marque la ligne bloquée retouchable`, l !== undefined && l.etatDetaille === 'blocked' && l.retouchable === true && l.accrocheManquante === true, JSON.stringify(l));
  }
  for (const [nom, statut] of [['aucune accroche (prénom manquant)', null], ['accroche pending', 'pending'], ['accroche written', 'written']]) {
    const m = await mondeEmail({ corpsModele: CORPS });
    await bloquerFauteDAccroche(m, statut);
    const l = await ligneDe(m);
    check(`17b (${nom}). la liste ne la marque pas retouchable`, l !== undefined && l.etatDetaille === 'blocked' && l.retouchable === false, JSON.stringify(l));
  }
  const n = await mondeEmail({ corpsModele: CORPS });
  const ln = await ligneDe(n);
  check('17c. une action non bloquée n\'est pas marquée retouchable par la liste', ln !== undefined && ln.retouchable === false && ln.accrocheManquante === false, JSON.stringify(ln));
  // Une accroche d'une autre inscription ne compte pas.
  const a = await mondeEmail({ corpsModele: CORPS });
  const b = await mondeEmail({ corpsModele: CORPS });
  await bloquerFauteDAccroche(a, 'guard_failed');
  await bloquerFauteDAccroche(b, null);
  check('17d. l\'accroche d\'une autre inscription ne rend pas la ligne retouchable', (await ligneDe(b))?.retouchable === false);
}

// ------------------------------------------------------------------ 18
/** N1 : un OBJET à variable manquante, passé par le VRAI départ, n'est jamais retouchable (la retouche ne change que le corps). */
async function section18() {
  process.env.SALESBLINK_API_KEY = 'cle-de-test';
  const CORPS = '{{accroche_ia}} Bonjour';
  const accroche = (m, statut) => q(`insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status) values ($1, $2, $3, $4, $5)`, [m.org, m.insc, m.contact, m.camp, statut]);
  const jouerSql = (m) => q(SQL_RETOUCHER_ACCROCHE_ABSENTE, [m.act, m.org, 'Texte', m.user, 0]).then((r) => r.rowCount);
  const SANS_CLAUSE = SQL_RETOUCHER_ACCROCHE_ABSENTE.replace(/\n\s+and not coalesce\(\(a\.payload ->> 'objetManquant'\)::boolean, false\)[^\n]*/, '');
  check('18 (témoin). le retrait de la clause change bien le SQL', SANS_CLAUSE !== SQL_RETOUCHER_ACCROCHE_ABSENTE && !SANS_CLAUSE.includes('objetManquant'));
  for (const [nom, opts] of [
    ['objet {{company_name}} sans entreprise', { objet: '{{company_name}}, une question' }],
    ['objet {{accroche_ia}} refusée', { objet: '{{accroche_ia}}, une question' }],
  ]) {
    const m = await mondeEmail({ corpsModele: CORPS, ...opts });
    await accroche(m, nom.includes('accroche') ? 'refused' : 'guard_failed');
    const client = clientFactice();
    await envoyerEmailSalesBlink({ pool }, jobEmail(m), client);
    const ligne = (await q(`select status::text, block_reason, payload from actions where id = $1`, [m.act])).rows[0];
    check(`18a (${nom}). le départ réel bloque missing_variable et pose objetManquant, rien poussé`,
      ligne.status === 'blocked' && ligne.block_reason === 'missing_variable' && ligne.payload.objetManquant === true && client.leads.length === 0, JSON.stringify(ligne));
    const vue = await apercuEnvoi(ctxOp(m), { actionId: m.act });
    const e = await erreurDe(() => retoucher(m, m.act, 'Tentative', 0));
    check(`18b (${nom}). aperçu non retouchable, retouche refusée, rien d'écrit`, vue.retouchable === false && plusModifiable(e) && (await actionDb(m.act)).body_override === null, JSON.stringify({ r: vue.retouchable, e: e?.message }));
    await q(`update actions set scheduled_for = now() where id = $1`, [m.act]);
    const f = await listerFileDuJour(ctxOp(m), { campagneId: m.camp });
    const l = [...f.prevus, ...f.partis].find((x) => x.id === m.act);
    check(`18c (${nom}). la liste de la File du jour ne la marque pas retouchable`, l !== undefined && l.retouchable === false, JSON.stringify(l));
    check(`18d (${nom}). SQL : 0 ligne avec la clause`, (await jouerSql(m)) === 0 && (await actionDb(m.act)).status === 'blocked');
    // Preuve par retrait : sans la clause, le même SQL retoucherait (le contrôle 18d rougirait).
    const sans = (await q(SANS_CLAUSE, [m.act, m.org, 'Texte', m.user, 0])).rowCount;
    check(`18e (${nom}). preuve par retrait : sans la clause, le SQL retoucherait (1 ligne)`, sans === 1, String(sans));
  }
  // Seul le CORPS porte l'accroche refusée : l'objet est propre, l'action reste retouchable.
  const c = await mondeEmail({ corpsModele: CORPS });
  await accroche(c, 'refused');
  await envoyerEmailSalesBlink({ pool }, jobEmail(c), clientFactice());
  const lc = (await q(`select status::text, payload from actions where id = $1`, [c.act])).rows[0];
  const vue = await apercuEnvoi(ctxOp(c), { actionId: c.act });
  check('18f. accroche refusée dans le seul corps : bloquée sans objetManquant, retouchable', lc.status === 'blocked' && !lc.payload.objetManquant && vue.retouchable === true, JSON.stringify({ lc, r: vue.retouchable }));
  check('18g. SQL : 1 ligne pour ce blocage de corps', (await jouerSql(c)) === 1);
}

async function main() {
  await jouer(
    ['1. retouche puis réclamation', section1],
    ['2. course app d\'abord', section2],
    ['3. course moteur d\'abord', section3],
    ['4. dégels de la file LinkedIn (attente, remise)', section4],
    ['4 bis. dégels après échec (relance, reprise pending_approval)', section4bis],
    ['5. email : retouche entre le rendu et le gel', section5],
    ['5 bis. version entre deux opérateurs', section5bis],
    ['6. contrainte en base', section6],
    ['7. enregistrer et envoyer', section7],
    ['8. email : variable manquante du corps et retouche', section8],
    ['9. LinkedIn : corps à trou jamais en file', section9],
    ['10. report : la ligne de file est décalée (#196)', section10],
    ['11. report : ligne déjà réclamée, « trop tard »', section11],
    ['12. report et réclamation : les deux ordres de la course', section12],
    ['12c. report et enfilage : `for share` et garde de fenêtre', section12c],
    ['13. report sans ligne, approbation, rejeu : la ligne naît à l\'heure reportée', section13],
    ['14. relance d\'un échec LinkedIn : l\'inscription, la marque, le rejeu (#197)', section14],
    ['15a. crédit email : gel à 0 ligne, unité rendue (#198)', section15a],
    ['15b. crédit email : variable manquante après gel, unité rendue', section15b],
    ['15c. crédit email : 429 (limite), unité rendue à chaque essai', section15c],
    ['15d. crédit email : erreur client, unité rendue', section15d],
    ['15e. crédit email : serveur et réseau, unité GARDÉE', section15e],
    ['15f. crédit email : exception avant l\'appel réseau, unité rendue', section15f],
    ['15g. crédit email : témoins (envoi réussi, jamais négatif, autre jour)', section15g],
    ['16. accroche absente : retouche d\'une action missing_variable', section16],
    ['17. File du jour : la liste marque les lignes retouchables', section17],
    ['18. objet à variable manquante : jamais retouchable (N1)', section18],
  );
  console.log('\nVerdict par section :');
  for (const [nom, ok] of verdicts) console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${nom}`);
  console.log(`\n[retouche-envoi] ${failures === 0 ? 'TOUT VERT' : `${failures} ÉCHEC(S)`}`);
  await pool.end();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('[retouche-envoi] ERREUR', e);
  process.exit(2);
});
