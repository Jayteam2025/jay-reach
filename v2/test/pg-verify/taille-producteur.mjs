// Lot taille d'entreprise, tache 5 : le producteur d'inscriptions attend la mesure de taille.
// Execution REELLE sur Postgres 16 : AUCUNE requete de production n'est recopiee ici (la reference
// « avant » est le producteur du commit precedent, bundle a cote). Seules les fixtures sont en SQL.
//
// Mutations qui font rougir :
//   1. producer.ts : retirer `and not ${sqlAttendLaMesureDeTaille('s', 'src_t', 'ct')}` : 1a, 1e et 2a rougissent. Retirer `and ${contact}.linkedin_url is not null` de sqlAttendLaMesureDeTaille : 1g rougit.
//   2. taille-entreprise.ts : remplacer `<> 'null'` par `= 'null'` (branche minCommerciaux) : 1a rougit.
//   3. taille-linkedin.ts : retirer `resoudreReglagesIllisibles` : 3b et 3d rougissent.
//   4. accroche-post.ts : retirer le compte `en_attente_de_taille` : 4a rougit.
import pg from 'pg';
import { sqlPairesEligibles as apres, lireCandidatsTaille, traiterTailleLinkedIn, compterRetenuesParPost } from './_taille-producteur-bundle.mjs';
import { sqlPairesEligibles as avant } from './_taille-producteur-avant.mjs';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pool.query(sql, params);
let failures = 0;
function check(label, cond, extra = '') {
  console.log(`  ${cond ? 'OK  ' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
}
async function jouer(...sections) {
  for (const section of sections) {
    try {
      await section();
    } catch (e) {
      check(`section ${section.name} : exception, ses controles n'ont PAS ete joues`, false, String(e?.stack ?? e));
    }
  }
}

let seq = 0;
async function monde() {
  seq += 1;
  const n = `${Date.now().toString(36)}${seq}`;
  const org = (await q(`insert into organizations (name, slug) values ($1, $2) returning id`, [`Org ${n}`, `org-${n}`])).rows[0].id;
  const persona = (await q(`insert into personas (organization_id, name, scoring_prompt) values ($1, 'P', 'x') returning id`, [org])).rows[0].id;
  const campagne = (await q(`insert into campaigns (organization_id, name, status, entry_rules) values ($1, 'C', 'active', $2::jsonb) returning id`, [org, JSON.stringify({ personas: [persona] })])).rows[0].id;
  return { org, persona, campagne };
}
async function source(m, config) {
  const so = (await q(`insert into sources (organization_id, provider_id, name, config) values ($1,'linkedin_post_engagers','S',$2::jsonb) returning id`, [m.org, JSON.stringify(config)])).rows[0].id;
  await q(`insert into campaign_sources (campaign_id, source_id) values ($1, $2)`, [m.campagne, so]);
  return so;
}
let ext = 0;
/** Un engageur qualifie, avec email (la garde « sans email » ne joue pas ici) et persona acceptee. */
async function personne(m, so, { resolu = false, sansAdresse = false } = {}) {
  ext += 1;
  const s = (await q(
    `insert into signals (organization_id, source_id, provider_id, external_id, kind, occurred_at, status, score, scored_at, taille_resolue_le)
     values ($1,$2,'t',$3,'post_engagement', now(), 'qualified', 50, now() - interval '1 hour', $4) returning id`,
    [m.org, so, `e:${ext}`, resolu ? new Date() : null],
  )).rows[0].id;
  const c = (await q(
    `insert into contacts (organization_id, first_name, email, linkedin_url, persona_id, source_signal_id)
     values ($1,'Alice',$2,$3,$4,$5) returning id`,
    [m.org, `p${ext}@exemple.test`, sansAdresse ? null : `https://www.linkedin.com/in/personne-fictive-${ext}`, m.persona, s],
  )).rows[0].id;
  return { s, c };
}
const eligibles = async (sqlFn, org) =>
  (await q(`select ct.id /* jr:harnais_eligibles */ ${sqlFn()} and ct.organization_id = $1 order by ct.id`, [org])).rows.map((r) => r.id);
const sansLes = (ids, exclus) => ids.filter((i) => !exclus.includes(i));

async function gardeEtNonRegression() {
  console.log('1. garde du producteur, AVANT/APRES sur le meme jeu');
  const m = await monde();
  const sA = await source(m, { taille: { categories: ['eti'] } });
  const sB = await source(m, {});
  const sC = await source(m, { taille: {} });
  const sD = await source(m, { taille: { minCommerciaux: 5 } });
  const sE = await source(m, { taille: { categories: ['geante'] } }); // refuse par Zod, retenu par le SQL
  const sF = await source(m, { taille: { minCommerciaux: null } });
  const sG = await source(m, { taille: { categories: [] } });
  const A = await personne(m, sA);
  const Aok = await personne(m, sA, { resolu: true });
  const B = await personne(m, sB);
  const C = await personne(m, sC);
  const D = await personne(m, sD);
  const E = await personne(m, sE);
  const F = await personne(m, sF);
  const G = await personne(m, sG);
  const retenus = [A.c, D.c, E.c];

  const av = await eligibles(avant, m.org);
  const ap = await eligibles(apres, m.org);
  check('1.0 reference : avant la garde, les huit personnes sont eligibles', av.length === 8, `${av.length}`);
  check('1a. apres : les trois personnes au reglage non resolu ne sont plus eligibles', retenus.every((r) => !ap.includes(r)), `${ap.length} eligibles`);
  check('1b. NON-REGRESSION : sans les trois retenues, la liste est IDENTIQUE a celle d avant (meme jeu, meme ordre)',
    JSON.stringify(sansLes(av, retenus)) === JSON.stringify(ap), `${sansLes(av, retenus).length} vs ${ap.length}`);
  check('1c. sources sans reglage, au reglage vide, a minCommerciaux nul ou a categories vides : eligibles comme avant',
    [B.c, C.c, F.c, G.c].every((c) => ap.includes(c)));
  check('1d. la personne de la source au reglage, DEJA resolue, est eligible', ap.includes(Aok.c));

  await q(`update signals set taille_resolue_le = now() where id = $1`, [A.s]);
  const ap2 = await eligibles(apres, m.org);
  check('1e. resolue (taille_resolue_le pose) : la personne devient eligible', ap2.includes(A.c) && ap2.length === ap.length + 1);

  // I2 : sans adresse de profil, le job ne peut rien mesurer : la personne n attend pas
  const H = await personne(m, sA, { sansAdresse: true });
  const ap3 = await eligibles(apres, m.org);
  check('1g. I2 : un contact SANS adresse de profil, source au reglage non resolu, est eligible sans attendre', ap3.includes(H.c));

  const m2 = await monde();
  const s2 = await source(m2, {});
  const X = await personne(m2, s2);
  check('1f. une autre organisation, sans reglage, reste eligible', (await eligibles(apres, m2.org)).includes(X.c));
}

async function requeteDEnfilage() {
  console.log('2. la requete d enfilage elle-meme (limit/ordre)');
  const m = await monde();
  const sB = await source(m, {});
  const sA = await source(m, { taille: { categories: ['eti'] } });
  const B = await personne(m, sB);
  await personne(m, sA);
  const res = (await q(`select distinct on (ct.id) ct.id /* jr:harnais_enfilage */ ${apres()} and ct.organization_id = $1 order by ct.id, s.score desc nulls last, c.created_at limit 50`, [m.org])).rows.map((r) => r.id);
  check('2a. seule la personne sans reglage est enfilee', res.length === 1 && res[0] === B.c, `${res.length}`);
}

async function pariteAvecLeJob() {
  console.log('3. le job de mesure voit exactement ce que le producteur retient');
  const m = await monde();
  const sA = await source(m, { taille: { categories: ['eti'] } });
  const sD = await source(m, { taille: { minCommerciaux: 5 } });
  const A = await personne(m, sA);
  const D = await personne(m, sD);
  const cands = (await lireCandidatsTaille(pool, m.org)).map((c) => c.signalId).sort();
  check('3.0 les personnes au reglage valide retenues par le producteur sont toutes candidates du job',
    JSON.stringify(cands) === JSON.stringify([A.s, D.s].sort()), `${cands.length}`);

  // Reglage retenu par le SQL mais refuse par Zod : le job doit le RESOUDRE, sans requete ni ecriture de taille.
  const m3 = await monde();
  const sE = await source(m3, { taille: { categories: ['geante'] } });
  const E = await personne(m3, sE);
  check('3a. avant le job : la personne est retenue par le producteur', !(await eligibles(apres, m3.org)).includes(E.c));
  const appels = [];
  let ouvert = 0;
  const deps = {
    pool,
    env: { JAY_REACH_LINKEDIN: '1' },
    ouvrirNavigateur: async () => ((ouvert += 1), { aller: async () => undefined, url: async () => '', fermer: async () => undefined, requete: async (u) => (appels.push(u), { statut: 200, corps: '' }) }),
    releverSortie: async () => ({ ip: '203.0.113.7' }),
    pause: async () => undefined,
    maintenant: () => new Date(),
  };
  const bilan = await traiterTailleLinkedIn(deps, { organizationId: m3.org });
  const sig = (await q(`select taille_resolue_le from signals where id = $1`, [E.s])).rows[0];
  const ct = (await q(`select taille_statut, taille_motif from contacts where id = $1`, [E.c])).rows[0];
  check('3b. le job resout le signal au reglage illisible', sig.taille_resolue_le !== null);
  check('3c. aucune requete LinkedIn, navigateur jamais ouvert, aucune ecriture de taille sur le contact',
    appels.length === 0 && ouvert === 0 && ct.taille_statut === null && ct.taille_motif === null, JSON.stringify(bilan));
  check('3d. la personne est gardee et devient eligible', (await eligibles(apres, m3.org)).includes(E.c));
}

async function decompteEcran() {
  console.log('4. le decompte de l ecran de campagne');
  const m = await monde();
  const sA = await source(m, { taille: { categories: ['eti'] } });
  const sB = await source(m, {});
  const A = await personne(m, sA);
  await personne(m, sA);
  await personne(m, sB);
  const ex = { query: (s, p) => pool.query(s, p) };
  const r = await compterRetenuesParPost(ex, m.org, m.campagne);
  check('4a. les deux personnes en attente de la mesure sont comptees', r.enAttenteDeTaille === 2, JSON.stringify(r));
  check('4b. elles ne sont comptees dans aucune retenue de post', r.enAttenteDeValidation === 0 && r.postInexploitable === 0);
  await q(`update signals set taille_resolue_le = now() where id = $1`, [A.s]);
  const r2 = await compterRetenuesParPost(ex, m.org, m.campagne);
  check('4c. une fois mesuree, la personne n est plus comptee', r2.enAttenteDeTaille === 1, JSON.stringify(r2));
}

async function main() {
  await jouer(gardeEtNonRegression, requeteDEnfilage, pariteAvecLeJob, decompteEcran);
  await pool.end();
  console.log(failures === 0 ? 'TOUT VERT' : `${failures} ECHEC(S)`);
  process.exit(failures === 0 ? 0 : 1);
}
main();
