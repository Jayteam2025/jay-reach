// Accroche IA, tâche 5 : exécution RÉELLE de `lireValeursContact` sur Postgres. La requête de
// production n'est pas recopiée : seules les fixtures sont en SQL.
//
// Mutations qui font rougir :
//   1. valeurs-contact.ts : retirer `and acc.status = 'written'` de la jointure — 1b rougit (refused, guard_failed, failed).
//   2. valeurs-contact.ts : retirer `and acc.campaign_id = $3::uuid` — 1g rougit (sans campagne, une accroche se résoudrait).
//   3. valeurs-contact.ts : retirer `and acc.organization_id = c.organization_id` — 1f rougit avec la mutation 4 (non isolée seule : la jointure par inscription la couvre).
//   4. valeurs-contact.ts : retirer `acc.enrollment_id = e.id` — 1e et 1f rougissent.
import pg from 'pg';
import { lireValeursContact, renderTemplate } from './_accroche-valeurs-bundle.mjs';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pool.query(sql, params);
let failures = 0;
function check(label, cond, extra = '') {
  console.log(`  ${cond ? 'OK  ' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
}

let seq = 0;
async function org() {
  seq += 1;
  const n = `${Date.now().toString(36)}${seq}`;
  return (await q(`insert into organizations (name, slug) values ($1, $2) returning id`, [`Org ${n}`, `org-${n}`])).rows[0].id;
}
const campagne = async (o, nom) => (await q(`insert into campaigns (organization_id, name) values ($1, $2) returning id`, [o, nom])).rows[0].id;
const inscrire = async (o, camp, contact, statut) =>
  (await q(`insert into enrollments (organization_id, campaign_id, contact_id, status) values ($1,$2,$3,$4) returning id`, [o, camp, contact, statut])).rows[0].id;
const accroche = (o, enr, contact, camp, statut, texte) =>
  q(
    `insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status, text) values ($1,$2,$3,$4,$5,$6)`,
    [o, enr, contact, camp, statut, texte],
  );
const valeur = async (o, contact, camp) => (await lireValeursContact(pool, o, contact, camp))?.valeurs.accroche_ia;

async function section1() {
  console.log('\n# lireValeursContact ne résout que l\'accroche written de la campagne');
  const o = await org();
  const c1 = await campagne(o, 'Campagne un');
  const c2 = await campagne(o, 'Campagne deux');
  const contact = (await q(`insert into contacts (organization_id, first_name) values ($1, 'Test') returning id`, [o])).rows[0].id;

  // Une inscription terminée dans c2 (écrite), l'active dans c1 (en attente d'abord).
  const e2 = await inscrire(o, c2, contact, 'completed');
  await accroche(o, e2, contact, c2, 'written', 'Accroche de la campagne deux.');
  const e1 = await inscrire(o, c1, contact, 'active');
  await accroche(o, e1, contact, c1, 'pending', null);

  check('1a. une accroche pending ne se résout pas', (await valeur(o, contact, c1)) === undefined, String(await valeur(o, contact, c1)));
  check('1d. l\'accroche written d\'une AUTRE campagne ne se résout pas dans celle-ci', (await valeur(o, contact, c1)) === undefined);
  check('1d2. elle se résout dans sa propre campagne', (await valeur(o, contact, c2)) === 'Accroche de la campagne deux.');

  for (const statut of ['refused', 'guard_failed', 'failed']) {
    await q(`update accroches set status = $2, text = 'Texte qui ne doit pas sortir.' where enrollment_id = $1`, [e1, statut]);
    check(`1b. une accroche ${statut} ne se résout pas`, (await valeur(o, contact, c1)) === undefined);
  }
  await q(`update accroches set status = 'written', text = 'Accroche de la campagne un.' where enrollment_id = $1`, [e1]);
  check('1c. une accroche written se résout', (await valeur(o, contact, c1)) === 'Accroche de la campagne un.');
  check('1g. sans campagne, elle reste non résolue', (await valeur(o, contact, undefined)) === undefined);
  const r = renderTemplate('{{accroche_ia}} Bonjour', (await lireValeursContact(pool, o, contact, c1)).valeurs);
  check('1h. le rendu la substitue', r.text === 'Accroche de la campagne un. Bonjour' && r.missing.length === 0, r.text);

  // 1e : une autre inscription du même contact dans la MÊME campagne ne prête pas son accroche.
  await q(`update enrollments set status = 'stopped' where id = $1`, [e1]);
  const e1b = await inscrire(o, c1, contact, 'active');
  await accroche(o, e1b, contact, c1, 'pending', null);
  check('1e. l\'accroche d\'une inscription précédente ne sert pas à la nouvelle', (await valeur(o, contact, c1)) === undefined);

  // 1f : une accroche d'une autre organisation, rattachée par erreur au même couple, ne se lit pas.
  const autre = await org();
  await q(`update accroches set status = 'written', text = 'Texte étranger.', organization_id = $2 where enrollment_id = $1`, [e1b, autre]);
  check('1f. une accroche d\'une autre organisation ne se lit pas', (await valeur(o, contact, c1)) === undefined);
}

try {
  await section1();
} catch (e) {
  check('section1 : exception, ses contrôles n\'ont PAS été joués', false, String(e?.message ?? e));
}
await pool.end();
process.exit(failures === 0 ? 0 : 1);
