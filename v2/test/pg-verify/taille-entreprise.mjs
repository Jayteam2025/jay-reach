// Lot taille d'entreprise, tache 3 : execution REELLE de la migration 20261203090000 sur Postgres.
// SQL pur : aucune requete de production n'est recopiee, seul le `on conflict` est ecrit ici
// parce que c'est precisement la forme qu'une tache ulterieure devra repeter a l'identique.
import pg from 'pg';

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
      check(`section ${section.name} : exception, ses controles n'ont PAS ete joues`, false, String(e?.message ?? e));
    }
  }
}
let seq = 0;
async function orgNeuve() {
  seq += 1;
  const n = `${Date.now().toString(36)}${seq}`;
  return (await q(`insert into organizations (name, slug) values ($1, $2) returning id`, [`Org ${n}`, `org-${n}`])).rows[0].id;
}
const compte = (org, name, lid) =>
  q(`insert into accounts (organization_id, name, linkedin_company_id) values ($1, $2, $3) returning id`, [org, name, lid]);
async function refuse(fn) {
  try {
    await fn();
    return null;
  } catch (e) {
    return e;
  }
}

async function indexPartiel() {
  console.log('indexPartiel');
  const A = await orgNeuve();
  const B = await orgNeuve();
  await compte(A, 'a1', '1234');
  const e = await refuse(() => compte(A, 'a2', '1234'));
  check('meme org + meme linkedin_company_id : violation unique', e?.code === '23505', e?.constraint);
  check('la violation vient de accounts_org_linkedin_company_uidx', e?.constraint === 'accounts_org_linkedin_company_uidx');
  check('deux orgs, meme id : OK', (await refuse(() => compte(B, 'b1', '1234'))) === null);
  check(
    'null deux fois dans la meme org : OK',
    (await refuse(async () => {
      await compte(A, 'n1', null);
      await compte(A, 'n2', null);
    })) === null,
  );
}

async function onConflictPremierPassage() {
  console.log('onConflictPremierPassage');
  const A = await orgNeuve();
  const sql = `insert into accounts (organization_id, name, linkedin_company_id, taille_statut)
               values ($1, $2, $3, 'mesuree')
               on conflict (organization_id, linkedin_company_id) where linkedin_company_id is not null
               do update set taille_statut = 'mesuree', name = excluded.name returning id, name`;
  const e1 = await refuse(() => q(sql, [A, 'premier', '777']));
  check("premier passage (insertion) : pas d'erreur", e1 === null, e1?.message);
  const r2 = await q(sql, [A, 'second', '777']);
  const n = (await q(`select count(*)::int n from accounts where organization_id=$1 and linkedin_company_id='777'`, [A])).rows[0].n;
  check('second passage : mise a jour, une seule ligne', r2.rows[0]?.name === 'second' && n === 1);
  const e3 = await refuse(() =>
    q(
      `insert into accounts (organization_id, name, linkedin_company_id) values ($1,'x','888')
       on conflict (organization_id, linkedin_company_id) do nothing`,
      [A],
    ),
  );
  check('sans predicat : refuse (42P10), le predicat doit correspondre', e3?.code === '42P10', e3?.code);
}

async function contraintes() {
  console.log('contraintes');
  const A = await orgNeuve();
  const e1 = await refuse(() => q(`insert into accounts (organization_id,name,commerciaux_linkedin) values ($1,'c',-1)`, [A]));
  check('commerciaux_linkedin < 0 refuse', e1?.code === '23514');
  const e2 = await refuse(() => q(`insert into accounts (organization_id,name,taille_statut) values ($1,'c','bof')`, [A]));
  check('accounts.taille_statut hors liste refuse', e2?.code === '23514');
  const e3 = await refuse(() =>
    q(
      `insert into accounts (organization_id,name,taille_statut,taille_tranche_min,taille_tranche_max,commerciaux_linkedin,taille_motif,taille_mesuree_le)
       values ($1,'ok','inconnue',51,200,0,'motif',now())`,
      [A],
    ),
  );
  check('compte avec tous les champs de taille valides : OK', e3 === null, e3?.message);
  const c = await q(`insert into contacts (organization_id) values ($1) returning id`, [A]);
  const cid = c.rows[0].id;
  const r = (await q(`select taille_statut, taille_motif from contacts where id=$1`, [cid])).rows[0];
  check('contacts.taille_* : defaut null', r.taille_statut === null && r.taille_motif === null);
  const e4 = await refuse(() => q(`update contacts set taille_statut='x' where id=$1`, [cid]));
  check('contacts.taille_statut hors liste refuse', e4?.code === '23514');
  check(
    'contacts.taille_statut inconnue + motif : OK',
    (await refuse(() => q(`update contacts set taille_statut='inconnue', taille_motif='sans entreprise' where id=$1`, [cid]))) === null,
  );
}

async function signaux() {
  console.log('signaux');
  const cols = (
    await q(`select column_name, is_nullable, column_default from information_schema.columns
    where table_name='signals' and column_name in ('taille_tentatives','taille_resolue_le')`)
  ).rows;
  const t = cols.find((c) => c.column_name === 'taille_tentatives');
  check('taille_tentatives not null default 0', t?.is_nullable === 'NO' && String(t?.column_default).startsWith('0'));
  const idx = (await q(`select indexdef from pg_indexes where indexname='signals_taille_a_traiter_idx'`)).rows[0]?.indexdef ?? '';
  check('index partiel signals_taille_a_traiter_idx', /status = 'qualified'/.test(idx) && /taille_resolue_le IS NULL/.test(idx), idx);
}

async function kindEtNotifications() {
  console.log('kindEtNotifications');
  const r = await q(`select 1 from pg_constraint where conname='linkedin_requetes_une_origine'`);
  check('linkedin_requetes_une_origine existe', r.rows.length === 1);
  const n = (
    await q(`select count(*)::int n from pg_constraint where conrelid='public.linkedin_requetes'::regclass and contype='c'
      and pg_get_constraintdef(oid) ilike '%kind%' and conname <> 'linkedin_requetes_une_origine'`)
  ).rows[0].n;
  check('aucune autre contrainte sur kind', n === 0);
  const ev = (await q(`select data_type from information_schema.columns where table_name='notifications' and column_name='event'`)).rows[0]
    ?.data_type;
  check('notifications.event est du texte libre', ev === 'text');
  const A = await orgNeuve();
  const src = (await q(`insert into sources (organization_id, name, config) values ($1,'s','{}'::jsonb) returning id`, [A])).rows[0].id;
  const run = (await q(`insert into source_runs (source_id, started_at) values ($1, now()) returning id`, [src])).rows[0].id;
  const e = await refuse(() => q(`insert into linkedin_requetes (organization_id, kind, source_run_id) values ($1,'taille',$2)`, [A, run]));
  check('requete kind=taille avec source_run_id : acceptee', e === null, e?.message);
  const e2 = await refuse(() => q(`insert into linkedin_requetes (organization_id, kind) values ($1,'taille')`, [A]));
  check('requete kind=taille sans origine (verification manuelle) : acceptee', e2 === null, e2?.message);
  const e3 = await refuse(() =>
    q(`insert into linkedin_requetes (organization_id, kind, source_run_id, post_id) values ($1,'taille',$2,gen_random_uuid())`, [A, run]),
  );
  check('requete kind=taille avec DEUX origines : refusee', e3?.code === '23514', e3?.code);
  const e4 = await refuse(() => q(`insert into linkedin_requetes (organization_id, kind) values ($1,'profil')`, [A]));
  check('requete kind=profil sans origine : toujours refusee (non-regression)', e4?.code === '23514', e4?.code);
  const e5 = await refuse(() => q(`insert into linkedin_requetes (organization_id, source_run_id) values ($1,$2)`, [A, run]));
  check('requete de collecte (kind nul) avec une origine : toujours acceptee', e5 === null, e5?.message);
}

await jouer(indexPartiel, onConflictPremierPassage, contraintes, signaux, kindEtNotifications);
await pool.end();
console.log(failures === 0 ? 'TOUS LES CONTROLES OK' : `${failures} ECHEC(S)`);
process.exit(failures === 0 ? 0 : 1);
