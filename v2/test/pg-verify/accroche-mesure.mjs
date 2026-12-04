// Accroche IA, tâche 8 : exécution RÉELLE de la mesure par angle, de l'apprentissage et des fonctions de
// l'écran « Ton des messages » sur Postgres. Les requêtes de production ne sont pas recopiées : seules les
// fixtures sont en SQL.
//
// Mutations qui font rougir :
//   1. accroches.ts SQL_ACCROCHES_COMPTEES : retirer `and a.body_override is null` : 1b rougit.
//   2. accroches.ts : remplacer `o.occurred_at > p.premier_depart` par `true` : 1c rougit.
//   3. accroches.ts : retirer `and a.dispatched_at is not null` : 1e rougit.
//   4. accroches.ts : retirer `and acc.status = 'written'` : 1f rougit.
//   5. accroches.ts : remplacer `group by a.enrollment_id` par `group by a.enrollment_id, a.id` : 1g rougit.
//   6. accroches.ts apprendreExemples : retirer `on conflict (accroche_id) do nothing` : 2b rougit (violation d'unicité).
//   7. accroches.ts : remplacer `t.organization_id = $1` par `true` : 1j rougit ; `a.organization_id = $1` du sous-select : 1k ; `acc.organization_id = $1` de la jointure : 1l.
//   8. ton.ts ajouterExemple : retirer `exiger(ctx, 'admin')` : 4a rougit.
//   9. ton.ts modifierExemple : retirer `and organization_id = $1` : 4d rougit.
//  11. ton.ts modifierExemple : retirer `and origin = 'operator'` : 4f2 rougit.
//  12. accroches.ts lireExemplesPourConsigne : retirer `limit` de la requête opérateur : 3e rougit.
//  10. accroches.ts lireExemplesPourConsigne : retirer `and active` de la requête opérateur : 3a rougit ; `and e.active` de la requête appris : 3b rougit.
import pg from 'pg';
import {
  lireComptesAngles,
  apprendreExemples,
  lireExemplesPourConsigne,
  lireTon,
  ajouterExemple,
  modifierExemple,
  basculerExemple,
  ecrireReglage,
  ForbiddenError,
  ErreurIntrouvable,
} from './_accroche-mesure-bundle.mjs';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pool.query(sql, params);
let failures = 0;
function check(label, cond, extra = '') {
  console.log(`  ${cond ? 'OK  ' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
}
const refuse = async (fn, classe) => {
  try {
    await fn();
    return false;
  } catch (e) {
    return classe ? e instanceof classe : true;
  }
};

let seq = 0;
async function monde(gabarit = 'Bonjour {{prenom}}, {{accroche_ia}} Cordialement.') {
  seq += 1;
  const n = `${Date.now().toString(36)}${seq}`;
  const org = (await q(`insert into organizations (name, slug) values ($1, $2) returning id`, [`Org ${n}`, `org-${n}`])).rows[0].id;
  const campagne = (await q(`insert into campaigns (organization_id, name) values ($1, 'C') returning id`, [org])).rows[0].id;
  const modele = (
    await q(
      `insert into message_templates (organization_id, name, channel, locale, body) values ($1, 'M', 'email', 'fr', $2) returning id`,
      [org, gabarit],
    )
  ).rows[0].id;
  const etape = (
    await q(
      `insert into sequence_steps (campaign_id, position, channel, template_parent_id) values ($1, 1, 'email', $2) returning id`,
      [campagne, modele],
    )
  ).rows[0].id;
  const ctx = (role) => ({ ex: pool, organisationId: org, utilisateurId: null, role });
  return { org, campagne, modele, etape, ctx };
}

let cle = 0;
/**
 * Une inscription avec son accroche et une action. `depart` : décalage en heures du `dispatched_at`
 * (null = pas partie). `reponse` : décalage en heures du `occurred_at` d'une réponse (null = aucune).
 */
async function inscrire(m, o = {}) {
  const { famille = 'engageur', angle = 'post_reagi', statut = 'written', texte = 'Une accroche fictive.', depart = 0, reponse = null, override = null, etape = m.etape } = o;
  cle += 1;
  const contact = (await q(`insert into contacts (organization_id, first_name) values ($1, 'Test') returning id`, [m.org])).rows[0].id;
  const enr = (
    await q(`insert into enrollments (organization_id, campaign_id, contact_id) values ($1, $2, $3) returning id`, [m.org, m.campagne, contact])
  ).rows[0].id;
  const acc = (
    await q(
      `insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status, angle, famille, text)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [m.org, enr, contact, m.campagne, statut, angle, famille, texte],
    )
  ).rows[0].id;
  const action = async (decalageDepart, ov) =>
    (
      await q(
        `insert into actions (organization_id, enrollment_id, step_id, channel, status, dispatched_at, body_override, idempotency_key)
         values ($1, $2, $3, 'email', 'dispatched', case when $4::numeric is null then null else timestamp '2026-01-10 10:00' + ($4::numeric * interval '1 hour') end, $5, $6) returning id`,
        [m.org, enr, etape, decalageDepart, ov, `k-${cle}-${Math.random()}`],
      )
    ).rows[0].id;
  const a = await action(depart, override);
  if (reponse !== null) {
    await q(`insert into outcomes (action_id, type, occurred_at) values ($1, 'replied', timestamp '2026-01-10 10:00' + ($2::numeric * interval '1 hour'))`, [a, reponse]);
  }
  return { enr, acc, action: a, ajouterAction: action };
}
const compte = async (m, famille, angle) =>
  (await lireComptesAngles(pool, m.org)).find((c) => c.famille === famille && c.angle === angle);

async function section1() {
  console.log('\n# lireComptesAngles : ce qui compte, et ce qui ne compte pas');
  const m = await monde();
  await inscrire(m, { reponse: 5 });
  let c = await compte(m, 'engageur', 'post_reagi');
  check('1a. un envoi répondu compte : 1 envoi, 1 réponse', c?.envois === 1 && c?.reponses === 1, JSON.stringify(c));

  const m2 = await monde();
  await inscrire(m2, { override: 'Texte retouché à la main.', reponse: 5 });
  await inscrire(m2, { depart: 0 });
  c = await compte(m2, 'engageur', 'post_reagi');
  check('1b. une action avec body_override ne compte pas', c?.envois === 1 && c?.reponses === 0, JSON.stringify(c));

  const m3 = await monde();
  await inscrire(m3, { depart: 10, reponse: 2 });
  c = await compte(m3, 'engageur', 'post_reagi');
  check('1c. une réponse antérieure au premier départ ne compte pas', c?.envois === 1 && c?.reponses === 0, JSON.stringify(c));
  const m3b = await monde();
  await inscrire(m3b, { depart: 10, reponse: 10 });
  c = await compte(m3b, 'engageur', 'post_reagi');
  check('1c2. une réponse au même instant que le départ ne compte pas (postérieure = strictement)', c?.reponses === 0, JSON.stringify(c));

  const m4 = await monde('Bonjour, voici un message sans accroche.');
  await inscrire(m4, { reponse: 5 });
  check('1d. un modèle sans accroche_ia ne compte pas', (await lireComptesAngles(pool, m4.org)).length === 0);

  const m5 = await monde();
  await inscrire(m5, { depart: null });
  check('1e. une action pas partie (dispatched_at nul) ne compte pas', (await lireComptesAngles(pool, m5.org)).length === 0);

  const m6 = await monde();
  for (const statut of ['pending', 'refused', 'guard_failed', 'failed']) await inscrire(m6, { statut, reponse: 5 });
  check('1f. une accroche non écrite ne compte pas', (await lireComptesAngles(pool, m6.org)).length === 0);

  const m7 = await monde();
  const i = await inscrire(m7, { depart: 0, reponse: 30 });
  await i.ajouterAction(48, null);
  await i.ajouterAction(96, null);
  c = await compte(m7, 'engageur', 'post_reagi');
  check('1g. une inscription à trois envois compte une fois (réponse après le premier départ)', c?.envois === 1 && c?.reponses === 1, JSON.stringify(c));

  const m8 = await monde('Bonjour {{  Accroche_IA | rien }}');
  await inscrire(m8, { reponse: 5 });
  check('1h. la tolérance aux espaces, à la casse et aux filtres comme utiliseAccroche', (await compte(m8, 'engageur', 'post_reagi'))?.envois === 1);
  const m8b = await monde('Pas ici');
  await q(`update message_templates set subject = '{{accroche_ia}}' where id = $1`, [m8b.modele]);
  await inscrire(m8b, { reponse: 5 });
  check('1h2. une accroche dans l\'objet compte', (await compte(m8b, 'engageur', 'post_reagi'))?.envois === 1);
  const m8c = await monde('Pas ici');
  const fils = (
    await q(`insert into message_templates (organization_id, name, channel, locale, body, parent_id, version) values ($1, 'F', 'email', 'nl', '{{accroche_ia}}', $2, 2) returning id`, [m8c.org, m8c.modele])
  ).rows[0].id;
  void fils;
  await inscrire(m8c, { reponse: 5 });
  check('1h3. une traduction du modèle qui utilise l\'accroche compte', (await compte(m8c, 'engageur', 'post_reagi'))?.envois === 1);

  const m9 = await monde();
  const autre = await monde();
  await inscrire(autre, { reponse: 5 });
  await inscrire(m9, { famille: 'autre', angle: 'titre', reponse: null });
  const comptes = await lireComptesAngles(pool, m9.org);
  check('1i. les comptes d\'une autre organisation ne sont pas lus', comptes.length === 1 && comptes[0].famille === 'autre' && comptes[0].envois === 1 && comptes[0].reponses === 0, JSON.stringify(comptes));
  // Lignes incohérentes (organisation différente sur l'action ou l'accroche d'une même inscription) : ne se lisent pas.
  const m11 = await monde();
  const i11 = await inscrire(m11, { reponse: 5 });
  await q(`update actions set organization_id = $2 where id = $1`, [i11.action, autre.org]);
  check('1k. une action rattachée à une autre organisation ne compte pas', (await lireComptesAngles(pool, m11.org)).length === 0);
  const m12 = await monde();
  const i12 = await inscrire(m12, { reponse: 5 });
  await q(`update accroches set organization_id = $2 where id = $1`, [i12.acc, autre.org]);
  check('1l. une accroche rattachée à une autre organisation ne compte pas', (await lireComptesAngles(pool, m12.org)).length === 0);
  // Un gabarit d'une autre organisation, même identifiant d'étape : ne rend pas le modèle « utilisateur d'accroche ».
  const m10 = await monde('Sans accroche');
  const etranger = await monde();
  await q(`update sequence_steps set template_parent_id = $1 where id = $2`, [etranger.modele, m10.etape]);
  await inscrire(m10, { reponse: 5 });
  check('1j. un modèle d\'une autre organisation ne désigne pas l\'accroche', (await lireComptesAngles(pool, m10.org)).length === 0);
}

async function section2() {
  console.log('\n# apprendreExemples');
  const m = await monde();
  const gagne = await inscrire(m, { texte: 'Votre post sur la logistique m\'a fait réfléchir.', reponse: 5 });
  await inscrire(m, { texte: 'Sans réponse.', reponse: null });
  await inscrire(m, { texte: 'Retouchée.', override: 'x', reponse: 5 });
  await inscrire(m, { texte: 'Réponse trop tôt.', depart: 10, reponse: 1 });
  const n1 = await apprendreExemples(pool, m.org);
  const lignes = (await q(`select body, origin, accroche_id, active from ton_exemples where organization_id = $1`, [m.org])).rows;
  check('2a. seule l\'accroche répondue devient un exemple appris', n1 === 1 && lignes.length === 1 && lignes[0].origin === 'learned' && lignes[0].accroche_id === gagne.acc && lignes[0].active === true && lignes[0].body === 'Votre post sur la logistique m\'a fait réfléchir.', JSON.stringify(lignes));
  const n2 = await apprendreExemples(pool, m.org);
  check('2b. un exemple appris n\'est créé qu\'une fois', n2 === 0 && (await q(`select 1 from ton_exemples where organization_id = $1`, [m.org])).rowCount === 1, String(n2));
  await q(`update ton_exemples set active = false where organization_id = $1`, [m.org]);
  await apprendreExemples(pool, m.org);
  const l2 = (await q(`select active from ton_exemples where organization_id = $1`, [m.org])).rows;
  check('2c. un exemple désactivé par l\'opérateur n\'est pas recréé ni réactivé', l2.length === 1 && l2[0].active === false);
  const autre = await monde();
  check('2d. une autre organisation n\'apprend rien de celle-ci', (await apprendreExemples(pool, autre.org)) === 0);
}

async function section3() {
  console.log('\n# lireExemplesPourConsigne');
  const m = await monde();
  const insere = (body, origin, extra = {}) =>
    q(
      `insert into ton_exemples (organization_id, body, origin, accroche_id, active, created_at) values ($1,$2,$3,$4,$5, timestamp '2026-01-01' + ($6::int * interval '1 day'))`,
      [m.org, body, origin, extra.accroche ?? null, extra.active ?? true, extra.jour ?? 0],
    );
  await insere('Op 2', 'operator', { jour: 2 });
  await insere('Op 1', 'operator', { jour: 1 });
  await insere('Op inactif', 'operator', { jour: 3, active: false });
  const e1 = await inscrire(m, { famille: 'engageur', angle: 'post_reagi' });
  const e2 = await inscrire(m, { famille: 'engageur', angle: 'titre' });
  const e3 = await inscrire(m, { famille: 'autre', angle: 'entreprise' });
  const e4 = await inscrire(m, { famille: 'engageur', angle: 'nomination' });
  await insere('Appris ancien', 'learned', { accroche: e1.acc, jour: 4 });
  await insere('Appris récent', 'learned', { accroche: e2.acc, jour: 6 });
  await insere('Appris autre famille', 'learned', { accroche: e3.acc, jour: 7 });
  await insere('Appris inactif', 'learned', { accroche: e4.acc, jour: 8, active: false });
  const r = await lireExemplesPourConsigne(pool, m.org, 'engageur');
  check('3a. opérateur : actifs, du plus ancien au plus récent', JSON.stringify(r.operateur) === JSON.stringify(['Op 1', 'Op 2']), JSON.stringify(r.operateur));
  check(
    '3b. appris : actifs de la famille, du plus récent au plus ancien, avec angle et famille',
    JSON.stringify(r.appris) ===
      JSON.stringify([
        { body: 'Appris récent', angle: 'titre', famille: 'engageur' },
        { body: 'Appris ancien', angle: 'post_reagi', famille: 'engageur' },
      ]),
    JSON.stringify(r.appris),
  );
  const rAutre = await lireExemplesPourConsigne(pool, m.org, 'autre');
  check('3c. la famille filtre les appris, pas ceux de l\'opérateur', rAutre.appris.length === 1 && rAutre.appris[0].body === 'Appris autre famille' && rAutre.operateur.length === 2);
  // 3e. plafond : douze exemples actifs en base, les dix plus récents sortent, un inactif ne compte pas.
  const p = await monde();
  for (let i = 1; i <= 12; i++) {
    await q(
      `insert into ton_exemples (organization_id, body, origin, active, created_at) values ($1, $2, 'operator', true, timestamp '2026-02-01' + ($3::int * interval '1 day'))`,
      [p.org, `Plaf ${i}`, i],
    );
  }
  await q(`insert into ton_exemples (organization_id, body, origin, active, created_at) values ($1, 'Plaf inactif', 'operator', false, timestamp '2026-03-01')`, [p.org]);
  const rp = await lireExemplesPourConsigne(pool, p.org, 'engageur');
  const attendu = Array.from({ length: 10 }, (_, i) => `Plaf ${i + 3}`);
  check('3e. douze exemples actifs : les dix plus récents, du plus ancien au plus récent, l\'inactif ignoré', JSON.stringify(rp.operateur) === JSON.stringify(attendu), JSON.stringify(rp.operateur));
  const etranger = await monde();
  const vide = await lireExemplesPourConsigne(pool, etranger.org, 'engageur');
  check('3d. une autre organisation ne voit rien', vide.operateur.length === 0 && vide.appris.length === 0);
}

async function section4() {
  console.log('\n# fonctions de l\'écran : rôles, validation, isolation');
  const m = await monde();
  check('4a. un viewer ne peut pas ajouter d\'exemple', await refuse(() => ajouterExemple(m.ctx('viewer'), { body: 'Texte' }), ForbiddenError));
  check('4a2. un operator non plus', await refuse(() => ajouterExemple(m.ctx('operator'), { body: 'Texte' }), ForbiddenError));
  check('4a3. rien n\'a été écrit', (await q(`select 1 from ton_exemples where organization_id = $1`, [m.org])).rowCount === 0);
  const ex = await ajouterExemple(m.ctx('admin'), { body: '  Une phrase de ton.  ' });
  check('4b. un admin ajoute un exemple opérateur actif, texte nettoyé', ex.origin === 'operator' && ex.active === true && ex.body === 'Une phrase de ton.', JSON.stringify(ex));
  check('4c. corps vide, blanc ou trop long refusés', (await refuse(() => ajouterExemple(m.ctx('admin'), { body: '   ' }))) && (await refuse(() => ajouterExemple(m.ctx('admin'), { body: 'x'.repeat(1001) }))) && !(await refuse(() => ajouterExemple(m.ctx('admin'), { body: 'x'.repeat(1000) }))));
  const autre = await monde();
  check('4d. modifier / basculer l\'exemple d\'une autre organisation : introuvable', (await refuse(() => modifierExemple(autre.ctx('admin'), ex.id, { body: 'Piraté' }))) && (await refuse(() => basculerExemple(autre.ctx('admin'), ex.id, false))));
  check('4d2. et l\'exemple n\'a pas bougé', (await q(`select body, active from ton_exemples where id = $1`, [ex.id])).rows[0].body === 'Une phrase de ton.');
  check('4e. un viewer ne modifie ni ne bascule', (await refuse(() => modifierExemple(m.ctx('viewer'), ex.id, { body: 'x' }), ForbiddenError)) && (await refuse(() => basculerExemple(m.ctx('viewer'), ex.id, false), ForbiddenError)));
  await q(`update ton_exemples set updated_at = timestamp '2020-01-01' where id = $1`, [ex.id]);
  const modif = await modifierExemple(m.ctx('admin'), ex.id, { body: 'Nouveau texte.' });
  const bas = await basculerExemple(m.ctx('admin'), ex.id, false);
  const ligne = (await q(`select body, active, updated_at > timestamp '2020-01-02' as touche from ton_exemples where id = $1`, [ex.id])).rows[0];
  check('4f. modifier et basculer écrivent, et posent updated_at', modif.body === 'Nouveau texte.' && bas.active === false && ligne.body === 'Nouveau texte.' && ligne.active === false && ligne.touche === true, JSON.stringify(ligne));
  const appris = (await q(`insert into ton_exemples (organization_id, body, origin, active) values ($1, 'Accroche apprise.', 'learned', true) returning id`, [m.org])).rows[0];
  check('4f2. un admin ne peut pas réécrire un exemple appris (introuvable), qui reste intact et peut se désactiver', (await refuse(() => modifierExemple(m.ctx('admin'), appris.id, { body: 'Réécrit.' }), ErreurIntrouvable)) && (await q(`select body from ton_exemples where id = $1`, [appris.id])).rows[0].body === 'Accroche apprise.' && (await basculerExemple(m.ctx('admin'), appris.id, false)).active === false);
  check('4g. un identifiant qui n\'est pas un uuid est refusé', await refuse(() => modifierExemple(m.ctx('admin'), 'abc', { body: 'x' })));

  console.log('\n# règles de style (ton_regles) et lireTon');
  check('4h. ton_regles : un viewer ne peut pas écrire', await refuse(() => ecrireReglage(m.ctx('viewer'), { cle: 'ton_regles', valeur: 'Tutoiement.' }), ForbiddenError));
  await ecrireReglage(m.ctx('admin'), { cle: 'ton_regles', valeur: 'Pas de point d\'exclamation.' });
  check('4i. 2000 caractères passent, 2001 non', (await refuse(() => ecrireReglage(m.ctx('admin'), { cle: 'ton_regles', valeur: 'x'.repeat(2001) }))) === true && (await refuse(() => ecrireReglage(m.ctx('admin'), { cle: 'ton_regles', valeur: 'x'.repeat(2000) }))) === false);
  await ecrireReglage(m.ctx('admin'), { cle: 'ton_regles', valeur: 'Pas de point d\'exclamation.' });
  check('4j. un nombre est refusé pour ton_regles ; la chaîne vide pour un plafond aussi', (await refuse(() => ecrireReglage(m.ctx('admin'), { cle: 'ton_regles', valeur: 5 }))) && (await refuse(() => ecrireReglage(m.ctx('admin'), { cle: 'fuseau', valeur: '' }))));
  const e = await inscrire(m, { reponse: 5 });
  void e;
  const ton = await lireTon(m.ctx('viewer'));
  check('4k. lireTon : tous les exemples (inactifs compris), les règles, les comptes', ton.exemples.some((x) => x.id === ex.id && x.active === false && x.angle === null) && ton.regles === 'Pas de point d\'exclamation.' && ton.comptes.length === 1 && ton.comptes[0].reponses === 1, JSON.stringify(Object.keys(ton)));
  await apprendreExemples(pool, m.org);
  const tonApres = await lireTon(m.ctx('viewer'));
  check('4k2. lireTon : un exemple appris porte l\'angle de son accroche, jamais un exemple de l\'opérateur', tonApres.exemples.some((x) => x.origin === 'learned' && x.angle !== null) && tonApres.exemples.filter((x) => x.origin === 'operator').every((x) => x.angle === null), JSON.stringify(tonApres.exemples.map((x) => [x.origin, x.angle])));
  await ecrireReglage(m.ctx('admin'), { cle: 'ton_regles', valeur: '' });
  check('4l. la chaîne vide efface les règles', (await lireTon(m.ctx('viewer'))).regles === '');
  const vide = await lireTon(autre.ctx('viewer'));
  check('4m. une autre organisation ne lit ni exemples ni règles de celle-ci', vide.exemples.length === 0 && vide.regles === '' && vide.comptes.length === 0);
  check('4n. sans rôle, lireTon est refusé', await refuse(() => lireTon(m.ctx(null)), ForbiddenError));
}

for (const [nom, f] of [['section1', section1], ['section2', section2], ['section3', section3], ['section4', section4]]) {
  try {
    await f();
  } catch (e) {
    check(`${nom} : exception, ses contrôles n'ont PAS été joués`, false, String(e?.stack ?? e));
  }
}
await pool.end();
process.exit(failures === 0 ? 0 : 1);
