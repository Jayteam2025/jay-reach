// Réordonner les étapes d'une séquence : exécution RÉELLE de `deplacerEtape` sur Postgres.
// Aucune requête de production n'est recopiée ici : seules les fixtures sont en SQL.
//
// Mutations qui font rougir :
//   1. sequence.ts, deplacerEtape : retirer le `if (figee.rows[0]?.fige) throw` — 4, 4b, 8b, 10a et 10b rougissent.
//   2. sequence.ts, deplacerEtape : remplacer `position < $2`/`position > $2` par `position = $2 -/+ 1`
//      (rang au lieu de voisine) — 1 et 2 rougissent (positions 1, 3, 7 : trous).
//   3. sequence.ts, deplacerEtape : retirer le filtre `campaign_id = $2` de la recherche d'étape — 5 rougit.
//   4. sequence.ts, deplacerEtape : retirer la garde invitation/message — 6 et 6b rougissent.
//   6. sequence.ts, SQL_ORDRE_FIGE : retirer l'exclusion `not like 'test:%'` — 8 et 8a (action test seule) rougissent.
//   8. sequence.ts, SQL_ORDRE_FIGE : retirer la branche « campagne active » — 10b et 10c rougissent.
//   9. sequence.ts, SQL_ORDRE_FIGE : retirer la branche « action réelle » — 4, 4b, 4d, 8b, 8c et 10a rougissent.
//  10. sequence.ts, SQL_ORDRE_FIGE : ajouter une branche « une inscription existe » — 4e, 4f, 10d et 10e (inscrit sans action) rougissent.
//  11. sequence.ts, SQL_ORDRE_FIGE : remplacer `a.idempotency_key not like` par `like` — 8, 8a, 4, 4b, 4d et 10a rougissent.
//  12. sequence.ts, SQL_ORDRE_FIGE : retirer `or c.activated_at is not null` — 10f et 10g rougissent.
//   7. sequence.ts, deplacerEtape : retirer le filtre de canal des voisines — 9 rougit.
//   5. sequence.ts, lireSequence : `ordreFige` toujours false — 4d, 8c, 10a et 10b rougissent.
import pg from 'pg';
import { deplacerEtape, lireSequence, ErreurConflit, ErreurIntrouvable, ForbiddenError } from './_sequence-reordonner-bundle.mjs';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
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
      check(`section ${section.name} : exception, ses contrôles n'ont PAS été joués`, false, String(e?.message ?? e));
    }
  }
}

let seq = 0;
async function monde() {
  seq += 1;
  const n = `${Date.now().toString(36)}${seq}`;
  const org = (await q(`insert into organizations (name, slug) values ($1, $2) returning id`, [`Org ${n}`, `org-${n}`])).rows[0].id;
  const admin = (await q(`insert into auth.users (id, email) values (gen_random_uuid(), $1) returning id`, [`u${n}@test.local`])).rows[0].id;
  await q(`insert into memberships (organization_id, user_id, role) values ($1, $2, 'admin')`, [org, admin]);
  const campagne = await nouvelleCampagne(org);
  const ctx = { ex: pool, organisationId: org, utilisateurId: admin, role: 'admin' };
  return { org, admin, campagne, ctx };
}
const nouvelleCampagne = async (org) =>
  (await q(`insert into campaigns (organization_id, name, status, entry_rules) values ($1, 'C', 'draft', '{}'::jsonb) returning id`, [org])).rows[0].id;

/** Étapes A, B, C aux positions données ; le délai les identifie (A=24, B=48, C=72). */
async function sequence(campagne, specs) {
  const ids = [];
  for (const [position, canal, delai] of specs) {
    ids.push((await q(`insert into sequence_steps (campaign_id, position, channel, delay_hours) values ($1, $2, $3::channel_kind, $4) returning id`, [campagne, position, canal, delai])).rows[0].id);
  }
  return ids;
}
const lire = async (campagne) =>
  (await q(`select position, delay_hours, channel from sequence_steps where campaign_id = $1 order by position`, [campagne])).rows;
const ordre = (rows) => rows.map((r) => r.delay_hours).join(',');
const positions = (rows) => rows.map((r) => r.position).join(',');
async function echoue(fn, classe) {
  try { await fn(); } catch (e) { return e instanceof classe; }
  return false;
}
async function inscrire(m) {
  const contact = (await q(`insert into contacts (organization_id, first_name) values ($1, 'Lou') returning id`, [m.org])).rows[0].id;
  await q(`insert into enrollments (organization_id, campaign_id, contact_id, status, current_step) values ($1, $2, $3, 'stopped', 0)`, [m.org, m.campagne, contact]);
}

async function echangeBasEtHaut() {
  console.log('\n# 1-2. échange avec la voisine, positions à trous (1, 3, 7)');
  const m = await monde();
  const [a, b, c] = await sequence(m.campagne, [[1, 'email', 24], [3, 'email', 48], [7, 'email', 72]]);
  await deplacerEtape(m.ctx, { campagneId: m.campagne, etapeId: a, sens: 'bas' });
  let rows = await lire(m.campagne);
  check('1 descendre A : ordre B, A, C avec leurs délais', ordre(rows) === '48,24,72', ordre(rows));
  check('1a les positions existantes sont conservées (1, 3, 7)', positions(rows) === '1,3,7', positions(rows));
  await deplacerEtape(m.ctx, { campagneId: m.campagne, etapeId: c, sens: 'haut' });
  rows = await lire(m.campagne);
  check('2 monter C : ordre B, C, A', ordre(rows) === '48,72,24', ordre(rows));
  const ev = (await q(`select count(*)::int n from audit_events where entity_id = $1 and action = 'step.moved'`, [m.campagne])).rows[0].n;
  check('2a deux déplacements, deux événements step.moved', ev === 2, String(ev));
  void b;
}

async function boutsDeSequence() {
  console.log('\n# 3. bouts de séquence : rien ne bouge, pas d\'exception');
  const m = await monde();
  const [a, , c] = await sequence(m.campagne, [[1, 'email', 24], [3, 'email', 48], [7, 'email', 72]]);
  await deplacerEtape(m.ctx, { campagneId: m.campagne, etapeId: a, sens: 'haut' });
  await deplacerEtape(m.ctx, { campagneId: m.campagne, etapeId: c, sens: 'bas' });
  const rows = await lire(m.campagne);
  check('3 monter la première / descendre la dernière : inchangé', ordre(rows) === '24,48,72' && positions(rows) === '1,3,7', `${ordre(rows)} ${positions(rows)}`);
  const ev = (await q(`select count(*)::int n from audit_events where entity_id = $1 and action = 'step.moved'`, [m.campagne])).rows[0].n;
  check('3a aucun événement écrit', ev === 0, String(ev));
}

async function ordreFige() {
  console.log('\n# 4. ordre figé dès qu\'une action réelle existe');
  const m = await monde();
  const [a] = await sequence(m.campagne, [[1, 'email', 24], [3, 'email', 48], [7, 'email', 72]]);
  const avant = await lireSequence(m.ctx, { campagneId: m.campagne });
  check('4c sans inscription : ordreFige false', avant.ordreFige === false);
  await inscrire(m);
  const sans = await lireSequence(m.ctx, { campagneId: m.campagne });
  check('4e brouillon avec une inscription sans action : ordreFige false (cas de l\'opérateur)', sans.ordreFige === false);
  await deplacerEtape(m.ctx, { campagneId: m.campagne, etapeId: a, sens: 'bas' });
  check('4f ... et le déplacement passe', ordre(await lire(m.campagne)) === '48,24,72', ordre(await lire(m.campagne)));
  await inscriptionAvecActions(m, ['reel']);
  const refus = await echoue(() => deplacerEtape(m.ctx, { campagneId: m.campagne, etapeId: a, sens: 'bas' }), ErreurConflit);
  check('4 une action réelle (scheduled, campagne en brouillon) : ErreurConflit', refus);
  const rows = await lire(m.campagne);
  check('4b positions et ordre inchangés', ordre(rows) === '48,24,72' && positions(rows) === '1,3,7', `${ordre(rows)} ${positions(rows)}`);
  const apres = await lireSequence(m.ctx, { campagneId: m.campagne });
  check('4d avec action réelle : ordreFige true', apres.ordreFige === true);
}

async function inscriptionAvecActions(m, cles) {
  const contact = (await q(`insert into contacts (organization_id, first_name) values ($1, 'Test') returning id`, [m.org])).rows[0].id;
  const enr = (await q(`insert into enrollments (organization_id, campaign_id, contact_id, status, current_step) values ($1, $2, $3, 'active', 0) returning id`, [m.org, m.campagne, contact])).rows[0].id;
  for (const cle of cles) {
    await q(`insert into actions (organization_id, enrollment_id, channel, status, idempotency_key) values ($1, $2, 'email', 'scheduled', $3)`, [m.org, enr, `${cle}:${m.campagne}:${Math.random()}`]);
  }
}

async function ordreFigeEtTests() {
  console.log('\n# 8. un envoi de test ne fige pas l\'ordre');
  const m = await monde();
  const [a] = await sequence(m.campagne, [[1, 'email', 24], [3, 'email', 48]]);
  await inscriptionAvecActions(m, ['test']);
  const lue = await lireSequence(m.ctx, { campagneId: m.campagne });
  check('8 inscription ne portant qu\'une action test : ordreFige false', lue.ordreFige === false);
  await deplacerEtape(m.ctx, { campagneId: m.campagne, etapeId: a, sens: 'bas' });
  check('8a le déplacement passe', ordre(await lire(m.campagne)) === '48,24', ordre(await lire(m.campagne)));
  const m2 = await monde();
  const [a2] = await sequence(m2.campagne, [[1, 'email', 24], [3, 'email', 48]]);
  await inscriptionAvecActions(m2, ['test', 'reel']);
  const refus = await echoue(() => deplacerEtape(m2.ctx, { campagneId: m2.campagne, etapeId: a2, sens: 'bas' }), ErreurConflit);
  check('8b test + action non-test : ErreurConflit', refus);
  const lue2 = await lireSequence(m2.ctx, { campagneId: m2.campagne });
  check('8c test + action non-test : ordreFige true', lue2.ordreFige === true);
  check('8d positions inchangées', ordre(await lire(m2.campagne)) === '24,48');
}

async function statutDeCampagne() {
  console.log('\n# 10. le statut de la campagne entre dans le critère');
  const m = await monde();
  const [a] = await sequence(m.campagne, [[1, 'email', 24], [3, 'email', 48]]);
  await q(`update campaigns set status = 'paused' where id = $1`, [m.campagne]);
  await inscrire(m);
  const lue = await lireSequence(m.ctx, { campagneId: m.campagne });
  check('10d campagne en pause, inscrit sans action : ordreFige false', lue.ordreFige === false);
  await deplacerEtape(m.ctx, { campagneId: m.campagne, etapeId: a, sens: 'bas' });
  check('10e ... et le déplacement passe', ordre(await lire(m.campagne)) === '48,24', ordre(await lire(m.campagne)));
  const m2 = await monde();
  const [a2] = await sequence(m2.campagne, [[1, 'email', 24], [3, 'email', 48]]);
  await q(`update campaigns set status = 'paused' where id = $1`, [m2.campagne]);
  await inscriptionAvecActions(m2, ['reel']);
  check('10a pause + action réelle : ErreurConflit', await echoue(() => deplacerEtape(m2.ctx, { campagneId: m2.campagne, etapeId: a2, sens: 'bas' }), ErreurConflit));
  check('10a2 ... ordreFige true', (await lireSequence(m2.ctx, { campagneId: m2.campagne })).ordreFige === true);
  const m3 = await monde();
  const [a3] = await sequence(m3.campagne, [[1, 'email', 24], [3, 'email', 48]]);
  await q(`update campaigns set status = 'active' where id = $1`, [m3.campagne]);
  check('10b active sans inscription ni action : ErreurConflit', await echoue(() => deplacerEtape(m3.ctx, { campagneId: m3.campagne, etapeId: a3, sens: 'bas' }), ErreurConflit));
  check('10c ... ordreFige true, ordre inchangé', (await lireSequence(m3.ctx, { campagneId: m3.campagne })).ordreFige === true && ordre(await lire(m3.campagne)) === '24,48');
  const m4 = await monde();
  const [a4] = await sequence(m4.campagne, [[1, 'email', 24], [3, 'email', 48]]);
  await q(`update campaigns set status = 'paused', activated_at = now() where id = $1`, [m4.campagne]);
  await inscrire(m4);
  check('10f lancée puis en pause, sans action réelle : ErreurConflit', await echoue(() => deplacerEtape(m4.ctx, { campagneId: m4.campagne, etapeId: a4, sens: 'bas' }), ErreurConflit));
  check('10g ... ordreFige true, ordre inchangé', (await lireSequence(m4.ctx, { campagneId: m4.campagne })).ordreFige === true && ordre(await lire(m4.campagne)) === '24,48');
}

async function voisineCanalCache() {
  console.log('\n# 9. la voisine est cherchée parmi les canaux affichés');
  const m = await monde();
  const [a, , c] = await sequence(m.campagne, [[1, 'email', 24], [2, 'letter', 48], [3, 'email', 72]]);
  await deplacerEtape(m.ctx, { campagneId: m.campagne, etapeId: a, sens: 'bas' });
  const rows = await lire(m.campagne);
  check('9 descendre le premier email : échange avec l\'email en 3', ordre(rows) === '72,48,24', ordre(rows));
  check('9a la ligne cachée garde sa position', rows[1].channel === 'letter' && rows[1].position === 2, positions(rows));
  void c;
}

async function etapeEtrangere() {
  console.log('\n# 5. étape d\'une autre campagne ou d\'une autre organisation');
  const m = await monde();
  const autre = await nouvelleCampagne(m.org);
  const [x] = await sequence(autre, [[1, 'email', 11], [2, 'email', 22]]);
  await sequence(m.campagne, [[1, 'email', 24], [2, 'email', 48]]);
  const refus = await echoue(() => deplacerEtape(m.ctx, { campagneId: m.campagne, etapeId: x, sens: 'bas' }), ErreurIntrouvable);
  check('5 étape d\'une autre campagne : ErreurIntrouvable', refus);
  check('5a rien de modifié (ni l\'une ni l\'autre)', ordre(await lire(autre)) === '11,22' && ordre(await lire(m.campagne)) === '24,48');
  const m2 = await monde();
  const refus2 = await echoue(() => deplacerEtape(m2.ctx, { campagneId: m.campagne, etapeId: x, sens: 'bas' }), ErreurIntrouvable);
  check('5b campagne d\'une autre organisation : ErreurIntrouvable', refus2);
}

async function gardeInvitation() {
  console.log('\n# 6. une invitation LinkedIn garde son message derrière elle');
  const m = await monde();
  const [inv, msg] = await sequence(m.campagne, [[1, 'linkedin_invite', 24], [2, 'linkedin_message', 48]]);
  const r1 = await echoue(() => deplacerEtape(m.ctx, { campagneId: m.campagne, etapeId: msg, sens: 'haut' }), ErreurConflit);
  check('6 monter le message : ErreurConflit', r1);
  const r2 = await echoue(() => deplacerEtape(m.ctx, { campagneId: m.campagne, etapeId: inv, sens: 'bas' }), ErreurConflit);
  check('6a descendre l\'invitation : ErreurConflit', r2);
  const rows = await lire(m.campagne);
  check('6b positions inchangées', rows[0].channel === 'linkedin_invite' && positions(rows) === '1,2');
  const m2 = await monde();
  const [e, i2] = await sequence(m2.campagne, [[1, 'email', 24], [2, 'linkedin_invite', 48]]);
  await deplacerEtape(m2.ctx, { campagneId: m2.campagne, etapeId: i2, sens: 'haut' });
  check('6c témoin : une invitation passe devant un email', ordre(await lire(m2.campagne)) === '48,24');
  void e;
}

async function droits() {
  console.log('\n# 7. droits');
  const m = await monde();
  const [a] = await sequence(m.campagne, [[1, 'email', 24], [2, 'email', 48]]);
  const refus = await echoue(() => deplacerEtape({ ...m.ctx, role: 'operator' }, { campagneId: m.campagne, etapeId: a, sens: 'bas' }), ForbiddenError);
  check('7 non admin : ForbiddenError', refus);
  check('7a rien de modifié', ordre(await lire(m.campagne)) === '24,48');
}

async function main() {
  await jouer(echangeBasEtHaut, boutsDeSequence, ordreFige, ordreFigeEtTests, statutDeCampagne, voisineCanalCache, etapeEtrangere, gardeInvitation, droits);
  console.log(`\n[sequence-reordonner] ${failures === 0 ? 'TOUT VERT' : `${failures} ÉCHEC(S)`}`);
  await pool.end();
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => {
  console.error('[sequence-reordonner] ERREUR', e);
  process.exit(2);
});
