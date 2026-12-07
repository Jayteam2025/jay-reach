// « Voir un exemple » d'accroche : exécution RÉELLE sur Postgres. Les fonctions de production tournent telles quelles
// (choix de la personne, contexte virtuel, crédit, écriture du worker, rendu) ; seuls le modèle de langage et les
// fixtures sont factices. Les lectures passent par un pool OUVERT EN LECTURE SEULE : une écriture oubliée échoue.
//
// Mutations qui font rougir (chacune jouée, voir le rapport de la tâche) :
//   1. accroche-exemple.ts : `prendreCredit` rend le crédit à chaque appel (retirer la mémorisation) : b2 rougit.
//   2. accroche-exemple.ts : retirer l'écrasement `ecrire` (laisser celui de la base) : a2/a4 rougissent.
//   3. accroches.ts lireCandidatExemple : retirer `where e.organization_id = $1` : a1 rougit.
//   4. accroches.ts lireCandidatExemple : retirer `sqlEcrivable` : a1 rougit (le post à relire est choisi).
import pg from 'pg';
import { dependancesExempleReelles, ecrireExempleAccroche, lireCandidatExemple } from './_accroche-exemple-bundle.mjs';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pool.query(sql, params);
let failures = 0;
function check(label, cond, extra = '') {
  console.log(`  ${cond ? 'OK  ' : 'FAIL'} ${label}${extra ? ` — ${String(extra).slice(0, 300)}` : ''}`);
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
async function campagne(org, nom, status = 'active') {
  return (await q(`insert into campaigns (organization_id, name, status) values ($1, $2, $3) returning id`, [org, nom, status])).rows[0].id;
}
/** Un inscrit ; `post` : null (aucun) ou le review_status de sa fiche de post. */
async function inscrire(org, camp, { minutes = 0, post = null, prenom = 'Camille' } = {}) {
  seq += 1;
  const compte = (await q(`insert into accounts (organization_id, name) values ($1, $2) returning id`, [org, `Société Fictive ${seq}`])).rows[0].id;
  const contact = (
    await q(
      `insert into contacts (organization_id, first_name, last_name, job_title, locale, email, account_id) values ($1, $2, 'Durand', 'Responsable logistique', 'fr', $3, $4) returning id`,
      [org, prenom, `c${seq}@exemple.invalid`, compte],
    )
  ).rows[0].id;
  let signal = null;
  if (post !== null) {
    const p = (
      await q(
        `insert into linkedin_posts (organization_id, post_key, url, review_status, expires_at) values ($1, $2, $3, $4, now() + interval '10 days') returning id`,
        [org, `k${seq}`, `https://www.linkedin.com/feed/update/urn:li:activity:${seq}`, post],
      )
    ).rows[0].id;
    const src = (await q(`select id from sources where organization_id = $1 limit 1`, [org])).rows[0]?.id ?? null;
    signal = (
      await q(`insert into signals (organization_id, source_id, external_id, kind, occurred_at, linkedin_post_id) values ($1, $2, $3, 'post_engagement'::signal_kind, now(), $4) returning id`, [org, src, `ext${seq}`, p])
    ).rows[0].id;
  }
  const enrollment = (
    await q(
      `insert into enrollments (organization_id, campaign_id, contact_id, status, started_at, signal_id) values ($1, $2, $3, 'active', now() - make_interval(mins => $4), $5) returning id`,
      [org, camp, contact, minutes, signal],
    )
  ).rows[0].id;
  return enrollment;
}

async function monde() {
  const org = await nouvelleOrg();
  const editee = await campagne(org, 'Brouillon édité', 'draft');
  const autre = await campagne(org, 'Autre campagne');
  const ecrivable = await inscrire(org, autre, { minutes: 30 });
  const aRelire = await inscrire(org, autre, { minutes: 1, post: 'pending' });
  const orgB = await nouvelleOrg();
  const campB = await campagne(orgB, 'Campagne étrangère');
  const etranger = await inscrire(orgB, campB, { minutes: 2 });
  return { org, editee, autre, ecrivable, aRelire, orgB, etranger };
}

/** Empreinte du contenu de chaque table que l'exemple ne doit pas toucher, pour l'organisation. */
async function instantane(org) {
  const empreinte = async (table) =>
    (await q(`select count(*)::int as n, md5(coalesce(string_agg(to_jsonb(t)::text, '|' order by t.id), '')) as h from ${table} t where t.organization_id = $1`, [org])).rows[0];
  return { accroches: await empreinte('accroches'), actions: await empreinte('actions'), enrollments: await empreinte('enrollments'), contacts: await empreinte('contacts') };
}
const usage = async (org, provider) =>
  Number((await q(`select coalesce(sum(used), 0) as n from provider_daily_usage where organization_id = $1 and provider_id = $2`, [org, provider])).rows[0].n);

const BONNE = JSON.stringify({
  angle: 'titre',
  phrase: 'Comment organisez-vous la logistique au quotidien ?',
  faits: [{ champ: 'titre', valeur: 'Responsable logistique' }],
});
/** Pool espion : lectures par un pool en lecture seule, seul le crédit passe par le pool normal ; chaque requête est notée. */
const journal = [];
const poolLecture = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2, options: '-c default_transaction_read_only=on' });
const poolEspion = {
  query: (sql, params) => {
    journal.push(String(sql));
    return /consume_provider_credit/.test(String(sql)) ? pool.query(sql, params) : poolLecture.query(sql, params);
  },
};
const ecrituresHorsCredit = () => journal.filter((s) => (/^\s*(insert|update|delete|with)\b/i.test(s) || /\bfor\s+update\b/i.test(s)) && !/consume_provider_credit/.test(s));
const creditsReels = () => journal.filter((s) => /consume_provider_credit/.test(s));

/** Les VRAIES dépendances ; seul le modèle est factice (`textes` rendus dans l'ordre). */
function depsExemple(textes) {
  const d = dependancesExempleReelles(poolEspion, undefined);
  let appels = 0;
  return {
    d: {
      ...d,
      base: {
        ...d.base,
        modelePour: async () => ({
          modele: 'modele-test',
          complete: async () => ({ text: textes[Math.min(appels++, textes.length - 1)], usage: { input_tokens: 1, output_tokens: 1 } }),
        }),
        alea: () => 0.9,
      },
    },
    appels: () => appels,
  };
}
const demande = (m, extra = {}) => ({
  organisationId: m.org,
  campagneId: m.editee,
  canal: 'email',
  corps: 'Bonjour {{prenom}},\n\n{{accroche_ia}}\n\nBonne journée.',
  sujet: 'Une question, {{prenom}}',
  locale: null,
  exclure: [],
  ...extra,
});

async function ecriture() {
  console.log('\n# (a) l\'exemple n\'écrit rien et ne prend que son crédit');
  const m = await monde();
  const avant = await instantane(m.org);
  journal.length = 0;
  const { d } = depsExemple([BONNE]);
  const r = await ecrireExempleAccroche(d, demande(m));
  const apres = await instantane(m.org);
  check('a1. l\'exemple porte sur l\'inscrit écrivable de l\'autre campagne (jamais le post à relire ni l\'autre organisation)',
    r.etat === 'ecrit' && r.personne.enrollmentId === m.ecrivable && r.personne.memeCampagne === false && r.personne.campagneNom === 'Autre campagne' && r.personne.initialeNom === 'D', JSON.stringify(r));
  check('a1b. message complet rendu : prénom et accroche, objet rendu, longueur du message, limite null (email)',
    r.etat === 'ecrit' && r.message.includes('Bonjour Camille,') && r.message.includes('Comment organisez-vous') && !r.message.includes('{{') && r.sujet === 'Une question, Camille' && r.longueur === r.message.length && r.limite === null, JSON.stringify(r));
  check('a2. accroches, actions, enrollments, contacts identiques à l\'avant (empreinte)',
    JSON.stringify(apres) === JSON.stringify(avant) && avant.accroches.n === 0, JSON.stringify({ avant, apres }));
  check('a3. crédit : +1 sur anthropic_accroche_exemple, 0 sur anthropic_accroche', (await usage(m.org, 'anthropic_accroche_exemple')) === 1 && (await usage(m.org, 'anthropic_accroche')) === 0);
  check('a4. aucune requête d\'écriture émise hors consume_provider_credit', ecrituresHorsCredit().length === 0 && creditsReels().length === 1, JSON.stringify({ e: ecrituresHorsCredit(), c: creditsReels().length }));
}

async function creditUneFois() {
  console.log('\n# (b) une unité par clic, même avec deux appels au modèle');
  const m = await monde();
  const { d, appels } = depsExemple(['pas du json', BONNE]);
  const r = await ecrireExempleAccroche(d, demande(m));
  check('b1. le modèle a été appelé deux fois et l\'exemple est écrit', appels() === 2 && r.etat === 'ecrit', JSON.stringify(r));
  check('b2. mais une seule unité de crédit des exemples, aucune des vraies accroches', (await usage(m.org, 'anthropic_accroche_exemple')) === 1 && (await usage(m.org, 'anthropic_accroche')) === 0, `${await usage(m.org, 'anthropic_accroche_exemple')}`);
}

async function selection() {
  console.log('\n# (c) choix de la personne et exclusions');
  const m = await monde();
  const choix = new Set();
  for (let i = 0; i < 20; i += 1) {
    const c = await lireCandidatExemple(poolLecture, m.org, m.editee, [], Math.random);
    choix.add(c?.enrollmentId);
  }
  check('c1. vingt tirages : toujours l\'inscrit écrivable, jamais le post à relire ni l\'autre organisation', choix.size === 1 && choix.has(m.ecrivable), JSON.stringify([...choix]));
  const exclu = await ecrireExempleAccroche(depsExemple([BONNE]).d, demande(m, { exclure: [m.ecrivable] }));
  check('c2. avec l\'inscrit écrivable dans exclure : aucun_contact', exclu.etat === 'aucun_contact', JSON.stringify(exclu));
  const etranger = await ecrireExempleAccroche(depsExemple([BONNE]).d, demande(m, { exclure: [m.etranger] }));
  check('c3. une inscription d\'une autre organisation dans exclure est sans effet', etranger.etat === 'ecrit' && etranger.personne.enrollmentId === m.ecrivable, JSON.stringify(etranger));
  const autreOrg = await ecrireExempleAccroche(depsExemple([BONNE]).d, demande(m, { organisationId: m.orgB, campagneId: m.editee }));
  check('c4. la campagne d\'une autre organisation ne sert pas : la personne vient de l\'organisation demandée', autreOrg.etat === 'ecrit' && autreOrg.personne.enrollmentId === m.etranger, JSON.stringify(autreOrg));
  const garbage = await ecrireExempleAccroche(depsExemple([BONNE]).d, demande(m, { exclure: ['pas-un-uuid', m.etranger] }));
  check('c5. un exclure qui n\'est pas un uuid est écarté sans lever', garbage.etat === 'ecrit', JSON.stringify(garbage));
}

async function memeCampagne() {
  console.log('\n# (d) la campagne éditée d\'abord quand elle a un inscrit écrivable');
  const m = await monde();
  const propre = await inscrire(m.org, m.editee, { minutes: 90 });
  const r = await ecrireExempleAccroche(depsExemple([BONNE]).d, demande(m));
  check('d1. memeCampagne vrai, personne de la campagne éditée', r.etat === 'ecrit' && r.personne.enrollmentId === propre && r.personne.memeCampagne === true, JSON.stringify(r));
}

async function plafond() {
  console.log('\n# (e) plafond du jour et invitation');
  const m = await monde();
  const { d } = depsExemple([BONNE]);
  for (let i = 0; i < 30; i += 1) await d.prendreCreditExemple(m.org);
  journal.length = 0;
  const { d: d2, appels } = depsExemple([BONNE]);
  const r = await ecrireExempleAccroche(d2, demande(m));
  check('e1. 30 unités prises : plafond_atteint, modèle jamais appelé, rien d\'écrit hors crédit', r.etat === 'plafond_atteint' && appels() === 0 && ecrituresHorsCredit().length === 0, JSON.stringify(r));
  check('e2. le plafond n\'a pas été dépassé', (await usage(m.org, 'anthropic_accroche_exemple')) === 30);
  const m2 = await monde();
  const inv = await ecrireExempleAccroche(depsExemple([BONNE]).d, demande(m2, { canal: 'linkedin_invite', corps: '{{accroche_ia}}', sujet: null }));
  check('e3. invitation : limite 300, longueur = message rendu', inv.etat === 'ecrit' && inv.limite === 300 && inv.longueur === inv.message.length && inv.sujet === null, JSON.stringify(inv));
}

async function sansCle() {
  console.log('\n# (f) sans clé Anthropic : rien consommé');
  const m = await monde();
  const d = dependancesExempleReelles(poolEspion, undefined);
  const r = await ecrireExempleAccroche(d, demande(m));
  check('f1. sans clé en base : sans_cle', r.etat === 'sans_cle', JSON.stringify(r));
  check('f2. aucun crédit consommé (la clé est vérifiée avant la prise)', (await usage(m.org, 'anthropic_accroche_exemple')) === 0, `${await usage(m.org, 'anthropic_accroche_exemple')}`);
}

await jouer(ecriture, creditUneFois, selection, memeCampagne, plafond, sansCle);
await poolLecture.end();
await pool.end();
process.exit(failures === 0 ? 0 : 1);
