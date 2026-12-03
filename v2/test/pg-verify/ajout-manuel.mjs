// Ajout manuel de leads, tache 1 : execution REELLE, sur Postgres, de `sourceManuelleDeCampagne` et des lanceurs
// de sources (producteurs du worker, lancerTache, lancerPassage). Aucune requete de production n'est recopiee.
//
// Mutations qui font rougir :
//   1. migration : retirer `sources_manual_par_campagne_idx` -> 1a/1b rougissent (deux sources) ;
//   2. migration : retirer `lists_manual_par_campagne_idx` -> 1a rougit (le `on conflict` echoue ou deux listes) ;
//   3. producer.ts : retirer un `provider_id is distinct from 'manual'` -> 2a (collecte), 2b (demande) ou 2c (tour) rougit ;
//   4. moteur.ts / sources.ts : idem -> 3a / 3b.
//   5. ajout-manuel.ts : retirer la portee `linkedin` des suppressions -> 4b rougit (verifie par mutation le 03/12).
import pg from 'pg';
import {
  activerSessionLinkedIn,
  apercuAjoutManuel,
  enqueueDiscoverForActiveSources,
  enqueueLinkedInTours,
  enqueueRequestedRuns,
  lancerPassage,
  lancerTache,
  sourceManuelleDeCampagne,
} from './_ajout-manuel-bundle.mjs';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 12 });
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
  const campagne = async (status = 'active') =>
    (await q(`insert into campaigns (organization_id, name, status) values ($1, 'C', $2) returning id`, [org, status])).rows[0].id;
  const ctx = { ex: pool, organisationId: org, utilisateurId: null, role: null };
  return { org, campagne, ctx };
}
const ROLE = 'operator';
const avecRole = (ctx) => ({ ...ctx, role: ROLE });

/** Une source de collecte ordinaire (config de mots-cles, fournisseur rattache) liee a une campagne. */
async function sourceOrdinaire(m, campagne, { provider = 'test_provider', config = { keywords: ['vente'] }, requested = false } = {}) {
  const so = (await q(
    `insert into sources (organization_id, provider_id, name, config, is_active, run_requested_at)
     values ($1, $2, 'S', $3::jsonb, true, case when $4 then now() end) returning id`,
    [m.org, provider, JSON.stringify(config), requested],
  )).rows[0].id;
  await q(`insert into source_providers (source_id, provider_id, is_active) values ($1, $2, true)`, [so, provider]);
  await q(`insert into campaign_sources (campaign_id, source_id) values ($1, $2)`, [campagne, so]);
  return so;
}
function fauxBoss() {
  const envois = [];
  return {
    envois,
    boss: {
      send: async (nom, data) => (envois.push({ nom, data }), 'id'),
      insert: async (lot) => (lot.forEach((j) => envois.push({ nom: j.name, data: j.data })), undefined),
    },
  };
}
const pourSource = (envois, id) => envois.filter((e) => e.data?.sourceId === id);

async function concurrence() {
  console.log('1. source manuelle : idempotence et concurrence');
  const m = await monde();
  const c = await m.campagne();
  const resultats = await Promise.all(Array.from({ length: 8 }, () => sourceManuelleDeCampagne(avecRole(m.ctx), c)));
  const ids = new Set(resultats.map((r) => r.sourceId));
  const listes = new Set(resultats.map((r) => r.listId));
  check('1a. huit appels simultanes rendent la meme source et la meme liste', ids.size === 1 && listes.size === 1, `${ids.size} sources, ${listes.size} listes`);
  const s = (await q(`select count(*)::int n from sources where organization_id = $1 and provider_id = 'manual'`, [m.org])).rows[0].n;
  const l = (await q(`select count(*)::int n from lists where organization_id = $1 and origin = 'manual' and campaign_id = $2`, [m.org, c])).rows[0].n;
  const cs = (await q(`select count(*)::int n from campaign_sources where campaign_id = $1`, [c])).rows[0].n;
  check('1b. exactement une source, une liste, une ligne campaign_sources', s === 1 && l === 1 && cs === 1, `${s}/${l}/${cs}`);
  const src = (await q(`select * from sources where id = $1`, [resultats[0].sourceId])).rows[0];
  check('1c. source manual, nommee Ajouts manuels, inactive, sans planification', src.provider_id === 'manual' && src.name === 'Ajouts manuels' && src.is_active === false && src.schedule === null);
  const li = (await q(`select * from lists where id = $1`, [resultats[0].listId])).rows[0];
  check('1d. la liste est origin manual, de la bonne organisation', li.origin === 'manual' && li.organization_id === m.org);
  const encore = await sourceManuelleDeCampagne(avecRole(m.ctx), c);
  check('1e. un appel ulterieur retrouve les memes lignes', encore.sourceId === resultats[0].sourceId && encore.listId === resultats[0].listId);
  const c2 = await m.campagne();
  const autre = await sourceManuelleDeCampagne(avecRole(m.ctx), c2);
  check('1f. une autre campagne a sa propre source et sa propre liste', autre.sourceId !== encore.sourceId && autre.listId !== encore.listId);
  const etranger = await monde();
  let refus = null;
  try { await sourceManuelleDeCampagne(avecRole(etranger.ctx), c); } catch (e) { refus = e; }
  const apres = (await q(`select count(*)::int n from sources where provider_id = 'manual' and organization_id = $1`, [etranger.org])).rows[0].n;
  check('1g. une campagne d une autre organisation est refusee, rien n est cree', refus?.name === 'ErreurIntrouvable' && apres === 0, refus?.name);
}

async function lanceurs() {
  console.log('2. une source manual n est jamais prise par un producteur');
  const m = await monde();
  const c = await m.campagne('active');
  const { sourceId } = await sourceManuelleDeCampagne(avecRole(m.ctx), c);
  // Pire cas : active, programmee, demande posee, config d une vraie source de collecte, fournisseur rattache.
  await q(`update sources set is_active = true, schedule = '*/15 * * * *', run_requested_at = now(),
           config = config || '{"keywords":["vente"],"sourceType":"linkedin_post_engagers"}'::jsonb where id = $1`, [sourceId]);
  await q(`insert into source_providers (source_id, provider_id, is_active) values ($1, 'test_provider', true)`, [sourceId]);
  // Une seconde manuelle sans type LinkedIn : seule la garde `manual` peut l ecarter de la collecte planifiee
  // (la premiere est deja ecartee par l exclusion des types LinkedIn).
  const c3 = await m.campagne('active');
  const manuelleNue = (await sourceManuelleDeCampagne(avecRole(m.ctx), c3)).sourceId;
  await q(`update sources set is_active = true, schedule = '*/15 * * * *', config = config || '{"keywords":["vente"]}'::jsonb where id = $1`, [manuelleNue]);
  await q(`insert into source_providers (source_id, provider_id, is_active) values ($1, 'test_provider', true)`, [manuelleNue]);
  const temoin = await sourceOrdinaire(m, c);
  const temoinDemande = await sourceOrdinaire(m, c, { requested: true });

  const a = fauxBoss();
  await enqueueDiscoverForActiveSources(a.boss, pool);
  check('2a. la collecte planifiee ignore la source manuelle, et prend la source ordinaire (temoin)',
    pourSource(a.envois, sourceId).length === 0 && pourSource(a.envois, manuelleNue).length === 0 && pourSource(a.envois, temoin).length >= 1, `${a.envois.length} envois`);

  const b = fauxBoss();
  await enqueueRequestedRuns(b.boss, pool);
  const restante = (await q(`select run_requested_at from sources where id = $1`, [sourceId])).rows[0].run_requested_at;
  check('2b. la demande de passage de la source manuelle n est ni consommee ni enfilee ; celle du temoin l est',
    pourSource(b.envois, sourceId).length === 0 && restante !== null && pourSource(b.envois, temoinDemande).length >= 1);

  // Tour LinkedIn : une organisation avec une source manuelle (config de post LinkedIn) et une organisation temoin.
  const t = await monde();
  const ct = await t.campagne('active');
  const manuelT = await sourceManuelleDeCampagne(avecRole(t.ctx), ct);
  await q(`update sources set is_active = true, config = config || '{"sourceType":"linkedin_post_engagers","urlPost":"https://example.test/p"}'::jsonb where id = $1`, [manuelT.sourceId]);
  const w = await monde();
  const cw = await w.campagne('active');
  const ordinaire = (await q(
    `insert into sources (organization_id, provider_id, name, config, is_active)
     values ($1,'linkedin_post_engagers','P','{"sourceType":"linkedin_post_engagers","urlPost":"https://example.test/p"}'::jsonb, true) returning id`, [w.org])).rows[0].id;
  await q(`insert into campaign_sources (campaign_id, source_id) values ($1, $2)`, [cw, ordinaire]);
  for (const o of [t, w]) {
    await activerSessionLinkedIn({ ex: pool, organisationId: o.org, utilisateurId: null, role: null }, '203.0.113.7');
    await q(`insert into linkedin_settings (organization_id, send_from_hour, send_to_hour, send_days, collect_auto)
             values ($1, 0, 24, '{1,2,3,4,5,6,7}', true)
             on conflict (organization_id) do update set send_from_hour = 0, send_to_hour = 24, send_days = '{1,2,3,4,5,6,7}', collect_auto = true`, [o.org]);
  }
  const d = fauxBoss();
  await enqueueLinkedInTours(d.boss, pool);
  const parSource = (id) => d.envois.filter((e) => JSON.stringify(e.data).includes(id)).length;
  check('2c. le tour LinkedIn ignore la source manuelle (temoin : la source ordinaire de l autre organisation est enfilee)',
    parSource(manuelT.sourceId) === 0 && parSource(ordinaire) >= 1, `manuelle ${parSource(manuelT.sourceId)}, temoin ${parSource(ordinaire)}`);
}

async function boutons() {
  console.log('3. les boutons de lancement ignorent la source manual');
  const m = await monde();
  const c = await m.campagne('active');
  const { sourceId } = await sourceManuelleDeCampagne(avecRole(m.ctx), c);
  await q(`update sources set is_active = true where id = $1`, [sourceId]);
  const ordinaire = await sourceOrdinaire(m, c);
  const r = await lancerTache(avecRole(m.ctx), { tache: 'sources' });
  const posee = (await q(`select id, run_requested_at is not null as pose from sources where organization_id = $1`, [m.org])).rows;
  const parId = Object.fromEntries(posee.map((x) => [x.id, x.pose]));
  check('3a. « tout lancer » pose la demande sur la source ordinaire, jamais sur la manuelle', parId[ordinaire] === true && parId[sourceId] === false && r.sourcesDeclenchees === 1, JSON.stringify(r));
  let refus = null;
  try { await lancerPassage(avecRole(m.ctx), { sourceId }); } catch (e) { refus = e; }
  const pose = (await q(`select run_requested_at is not null as p from sources where id = $1`, [sourceId])).rows[0].p;
  check('3b. lancer un passage sur la source manuelle est refuse', refus?.name === 'ErreurIntrouvable' && pose === false, refus?.name);
}

async function apercu() {
  console.log('4. apercu : classement des leads (une seule lecture)');
  const m = await monde();
  const ici = await m.campagne();
  const ailleurs = await m.campagne();
  await q(`update campaigns set name = 'Campagne Ailleurs' where id = $1`, [ailleurs]);
  const contact = async (url, extra = {}) =>
    (await q(
      `insert into contacts (organization_id, first_name, linkedin_url, email, status) values ($1, 'T', $2, $3, $4) returning id`,
      [m.org, url, extra.email ?? null, extra.status ?? 'active'],
    )).rows[0].id;
  const inscrire = async (campagne, c, statut, fin = null) =>
    (await q(
      `insert into enrollments (organization_id, campaign_id, contact_id, status, ended_at) values ($1, $2, $3, $4, $5) returning id`,
      [m.org, campagne, c, statut, fin],
    )).rows[0].id;
  const P = (n) => `https://www.linkedin.com/in/apercu-${n}`;

  await contact(P('dnc'), { status: 'do_not_contact' });
  await q(`insert into suppressions (organization_id, scope, value, reason, origin) values ($1, 'linkedin', $2, 't', 'manual')`, [m.org, 'https://linkedin.com/in/apercu-supp/']);
  await q(`insert into suppressions (organization_id, scope, value, reason, origin, expires_at) values ($1, 'linkedin', $2, 't', 'manual', now() - interval '1 day')`, [m.org, P('expiree')]);
  const rep = await contact(P('rep'));
  await inscrire(ailleurs, rep, 'replied', '2026-11-05T09:00:00Z');
  const enCours = await contact(P('encours'));
  await inscrire(ailleurs, enCours, 'active');
  const parti = await contact(P('parti'));
  const ep = await inscrire(ailleurs, parti, 'active');
  await q(`insert into actions (organization_id, enrollment_id, channel, status, dispatched_at, idempotency_key) values
           ($1, $2::uuid, 'email', 'dispatched', '2026-11-01T08:00:00Z', 'k1-' || $2::text), ($1, $2::uuid, 'email', 'delivered', '2026-11-08T08:00:00Z', 'k2-' || $2::text),
           ($1, $2::uuid, 'email', 'scheduled', null, 'k3-' || $2::text)`, [m.org, ep]);
  const termine = await contact(P('termine'));
  await inscrire(ailleurs, termine, 'completed', '2026-11-02T09:00:00Z');
  const dansCette = await contact(P('ici'));
  await inscrire(ici, dansCette, 'active');
  const parEmail = await contact(null, { email: 'dejavu@exemple.test' });
  await inscrire(ici, parEmail, 'paused');
  await contact(P('libre'));

  const lead = (u, extra = {}) => ({ linkedinUrl: u, prenom: 'P', ...extra });
  const r = await apercuAjoutManuel(m.ctx = { ...m.ctx, role: 'viewer' }, {
    campagneId: ici,
    leads: [
      lead(P('dnc')),
      lead('https://LinkedIn.com/in/Apercu-Supp?utm=1'),
      lead(P('rep')),
      lead(P('encours')),
      lead(P('parti')),
      lead(P('termine')),
      lead(P('ici')),
      { email: 'DejaVu@exemple.test', prenom: 'P' },
      lead(P('libre')),
      lead(P('neuf')),
      lead(P('expiree')),
      {},
      { email: 'sans-prenom@exemple.test' },
      lead('LinkedIn.com/in/Apercu-Neuf/?utm=1'),
    ],
  });
  const par = (cle) => r.lignes.find((l) => l.cle === cle)?.classe;
  const cle = (n) => `https://www.linkedin.com/in/apercu-${n}`;
  check('4a. do_not_contact : refuse/ne_plus_contacter', par(cle('dnc'))?.motif === 'ne_plus_contacter', JSON.stringify(par(cle('dnc'))));
  check('4b. suppression LinkedIn active : refuse/exclusion (url saisie en autre forme) ; expiree : ajoutable',
    par(cle('supp'))?.motif === 'exclusion' && par(cle('expiree'))?.etat === 'ajoutable', JSON.stringify([par(cle('supp')), par(cle('expiree'))]));
  const c4 = par(cle('rep'));
  check('4c. replied ailleurs : refuse/a_repondu avec la date de fin', c4?.motif === 'a_repondu' && new Date(c4.date).toISOString() === '2026-11-05T09:00:00.000Z', JSON.stringify(c4));
  const c4d = par(cle('encours'));
  check('4d. active ailleurs sans depart : deja_ailleurs, contacte=false, nom de la campagne', c4d?.etat === 'deja_ailleurs' && c4d.contacte === false && c4d.campagne === 'Campagne Ailleurs', JSON.stringify(c4d));
  const c4e = par(cle('parti'));
  check('4e. dispatched/delivered ailleurs : contacte=true, depuis = dernier depart', c4e?.etat === 'deja_ailleurs' && c4e.contacte === true && new Date(c4e.depuis).toISOString() === '2026-11-08T08:00:00.000Z', JSON.stringify(c4e));
  check('4f. inscription terminee ailleurs sans depart : ajoutable', par(cle('termine'))?.etat === 'ajoutable', JSON.stringify(par(cle('termine'))));
  check('4g. inscription dans cette campagne : deja_ici (url, et email d un contact sans url)', par(cle('ici'))?.etat === 'deja_ici' && par('dejavu@exemple.test')?.etat === 'deja_ici');
  check('4h. contact connu sans inscription / lead inconnu : ajoutable', par(cle('libre'))?.etat === 'ajoutable' && par(cle('neuf'))?.etat === 'ajoutable');
  check('4i. ni email ni URL : sans_identite ; email seul sans prenom : prenom_manquant',
    r.lignes.some((l) => l.classe.motif === 'sans_identite') && par('sans-prenom@exemple.test')?.motif === 'prenom_manquant');
  check('4j. deux saisies du meme profil : une seule ligne', r.lignes.filter((l) => l.cle === cle('neuf')).length === 1 && r.lignes.length === 13, `${r.lignes.length} lignes`);
  check('4k. campagneNommeUnPost est un booleen (campagne sans etape : faux)', r.campagneNommeUnPost === false);
  const nomme = await m.campagne();
  const gabarit = (await q(`insert into message_templates (organization_id, name, channel, locale, body) values ($1, 'G', 'linkedin_message', 'fr', 'Bravo pour votre post sur {{post_sujet}}') returning id`, [m.org])).rows[0].id;
  await q(`insert into sequence_steps (campaign_id, position, channel, template_parent_id) values ($1, 1, 'linkedin_message', $2)`, [nomme, gabarit]);
  const rn = await apercuAjoutManuel(m.ctx, { campagneId: nomme, leads: [lead(P('libre'))] });
  check('4n. campagne dont une etape nomme le post : campagneNommeUnPost vrai', rn.campagneNommeUnPost === true);
  let refus = null;
  try { await apercuAjoutManuel({ ...(await monde()).ctx, role: 'viewer' }, { campagneId: ici, leads: [lead(P('x'))] }); } catch (e) { refus = e; }
  check('4l. campagne d une autre organisation : introuvable', refus?.name === 'ErreurIntrouvable', refus?.name);
  const autre = await monde();
  const dansAutre = await autre.campagne();
  const intrus = (await q(`insert into contacts (organization_id, linkedin_url, status) values ($1, $2, 'do_not_contact') returning id`, [autre.org, P('libre')])).rows[0].id;
  const r2 = await apercuAjoutManuel(m.ctx, { campagneId: ici, leads: [lead(P('libre'))] });
  check('4m. un contact d une autre organisation n influence pas le classement', r2.lignes[0]?.classe.etat === 'ajoutable' && !!intrus && !!dansAutre);
}

await jouer(concurrence, lanceurs, boutons, apercu);
await pool.end();
console.log(failures === 0 ? '\nTOUS LES CONTROLES PASSENT' : `\n${failures} CONTROLE(S) EN ECHEC`);
process.exit(failures === 0 ? 0 : 1);
