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
  ajouterManuellement,
  importerCsv,
  listerContactsCampagne,
  inscrireAvecGarde,
  enqueueDiscoverForActiveSources,
  enqueueLinkedInTours,
  enqueueRequestedRuns,
  lancerPassage,
  lancerTache,
  sourceManuelleDeCampagne,
  listerDemandesAjout,
  retirerDemandeAjout,
  lecturesProfilRestantes,
  RESERVE_VISITES_AJOUT_MANUEL,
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


async function enregistrement() {
  console.log('5. enregistrement : inscription directe ou demande');
  const m = await monde();
  const user = (await q(`insert into auth.users (email) values ('operateur@exemple.test') returning id`)).rows[0].id;
  const op = { ...m.ctx, role: 'operator', utilisateurId: user };
  const c = await m.campagne();
  const ailleurs = await m.campagne();
  const { listId } = await sourceManuelleDeCampagne(op, c);
  const U = (n) => `https://www.linkedin.com/in/enreg-${n}`;
  const inscr = async (contactId, campagne = c) => (await q(`select * from enrollments where contact_id = $1 and campaign_id = $2`, [contactId, campagne])).rows;
  const contactsDe = async (like) => (await q(`select * from contacts where organization_id = $1 and linkedin_url ilike $2`, [m.org, like])).rows;

  // 5a. complet sans post : inscrit maintenant, membre de la liste manuelle, casse de l URL conservee.
  const ra = await ajouterManuellement(op, { campagneId: c, forcer: [], leads: [{ linkedinUrl: 'LinkedIn.com/in/Enreg-Complet/?utm=1', prenom: 'Jean', nom: 'Fictif', entreprise: 'Atelier Fictif', titre: 'Directeur' }] });
  const ca = (await contactsDe('%enreg-complet'))[0];
  const ea = ca ? await inscr(ca.id) : [];
  const ma = ca ? (await q(`select list_id from list_members where contact_id = $1`, [ca.id])).rows : [];
  check('5a. lead complet sans post : inscription active, liste manuelle, URL en casse conservee',
    ra.inscrits === 1 && ra.enAttente === 0 && ea.length === 1 && ea[0].status === 'active' && ea[0].list_id === listId
      && ma.length === 1 && ma[0].list_id === listId && ca.linkedin_url === 'https://www.linkedin.com/in/Enreg-Complet' && ca.first_name === 'Jean' && ca.account_id !== null,
    JSON.stringify({ ra, url: ca?.linkedin_url, ea: ea.length }));

  // 5b. URL seule : demande, lire_profil, aucune inscription.
  const rb = await ajouterManuellement(op, { campagneId: c, forcer: [], leads: [{ linkedinUrl: U('seule') }] });
  const cb = (await contactsDe('%enreg-seule'))[0];
  const ab = (await q(`select * from ajouts_manuels where campaign_id = $1 and linkedin_url = $2`, [c, U('seule')])).rows;
  check('5b. URL seule : demande en_attente, lire_profil vrai, liste null, auteur, contact cree, aucune inscription',
    rb.inscrits === 0 && rb.enAttente === 1 && ab.length === 1 && ab[0].status === 'en_attente' && ab[0].lire_profil === true
      && ab[0].list_id === null && ab[0].created_by === user && ab[0].contact_id === cb?.id && (await inscr(cb.id)).length === 0, JSON.stringify(rb));

  // 5c. complet avec post : demande, lire_profil faux.
  const rc = await ajouterManuellement(op, { campagneId: c, forcer: [], leads: [{ linkedinUrl: U('post'), prenom: 'Paula', postUrl: 'https://www.linkedin.com/posts/exemple-123' }] });
  const ac = (await q(`select * from ajouts_manuels where campaign_id = $1 and linkedin_url = $2`, [c, U('post')])).rows;
  const cc = (await contactsDe('%enreg-post'))[0];
  check('5c. lead complet avec post : demande lire_profil faux, post conserve, aucune inscription',
    rc.enAttente === 1 && ac.length === 1 && ac[0].lire_profil === false && ac[0].post_url === 'https://www.linkedin.com/posts/exemple-123' && (await inscr(cc.id)).length === 0);

  // 5d / 5e. deja_ailleurs : non force rien ; force inscrit.
  const dej = (await q(`insert into contacts (organization_id, first_name, linkedin_url) values ($1, 'D', $2) returning id`, [m.org, U('ailleurs')])).rows[0].id;
  const ee = (await q(`insert into enrollments (organization_id, campaign_id, contact_id, status) values ($1, $2, $3, 'completed') returning id`, [m.org, ailleurs, dej])).rows[0].id;
  await q(`insert into actions (organization_id, enrollment_id, channel, status, dispatched_at, idempotency_key) values ($1, $2::uuid, 'email', 'dispatched', now() - interval '3 days', 'enreg-' || $2::text)`, [m.org, ee]);
  const rd = await ajouterManuellement(op, { campagneId: c, forcer: [], leads: [{ linkedinUrl: U('ailleurs'), prenom: 'D' }] });
  check('5d. deja_ailleurs non force : rien, rendu dans ignores', rd.inscrits === 0 && (await inscr(dej)).length === 0 && rd.ignores.length === 1 && rd.ignores[0].classe.etat === 'deja_ailleurs', JSON.stringify(rd));
  const re = await ajouterManuellement(op, { campagneId: c, forcer: [U('ailleurs')], leads: [{ linkedinUrl: U('ailleurs'), prenom: 'D' }] });
  check('5e. deja_ailleurs force : inscrit', re.inscrits === 1 && (await inscr(dej)).length === 1, JSON.stringify(re));
  // Une cle forcee ne rend pas ajoutable ce qui est refuse.
  const dnc = (await q(`insert into contacts (organization_id, first_name, linkedin_url, status) values ($1, 'N', $2, 'do_not_contact') returning id`, [m.org, U('dnc')])).rows[0].id;
  const rf = await ajouterManuellement(op, { campagneId: c, forcer: [U('dnc')], leads: [{ linkedinUrl: U('dnc'), prenom: 'N' }] });
  check('5f. refuse (ne plus contacter) meme force : jamais inscrit, aucune demande', rf.inscrits === 0 && rf.ignores[0]?.classe.motif === 'ne_plus_contacter' && (await inscr(dnc)).length === 0);

  // 5q. deja_ailleurs : forcable seulement si l autre inscription est terminee.
  const vif = (await q(`insert into contacts (organization_id, first_name, linkedin_url) values ($1, 'V', $2) returning id`, [m.org, U('vivant')])).rows[0].id;
  await q(`insert into enrollments (organization_id, campaign_id, contact_id, status) values ($1, $2, $3, 'active')`, [m.org, ailleurs, vif]);
  const fini = (await q(`insert into contacts (organization_id, first_name, linkedin_url) values ($1, 'F', $2) returning id`, [m.org, U('fini')])).rows[0].id;
  const ef = (await q(`insert into enrollments (organization_id, campaign_id, contact_id, status) values ($1, $2, $3, 'completed') returning id`, [m.org, ailleurs, fini])).rows[0].id;
  await q(`insert into actions (organization_id, enrollment_id, channel, status, dispatched_at, idempotency_key) values ($1, $2::uuid, 'email', 'dispatched', now() - interval '3 days', 'enreg-f-' || $2::text)`, [m.org, ef]);
  const apv = await apercuAjoutManuel({ ...m.ctx, role: 'viewer' }, { campagneId: c, leads: [{ linkedinUrl: U('vivant'), prenom: 'V' }, { linkedinUrl: U('fini'), prenom: 'F' }] });
  const rq = await ajouterManuellement(op, { campagneId: c, forcer: [U('vivant')], leads: [{ linkedinUrl: U('vivant'), prenom: 'V' }] });
  check('5q. deja_ailleurs : forcable=false si inscription vivante ailleurs (cle forcee ignoree, rendue dans ignores), forcable=true si terminee',
    apv.lignes[0].classe.forcable === false && apv.lignes[1].classe.forcable === true && rq.inscrits === 0 && (await inscr(vif)).length === 0
      && rq.ignores[0]?.classe.etat === 'deja_ailleurs' && rq.ignores[0].classe.forcable === false, JSON.stringify([apv.lignes.map((l) => l.classe.forcable), rq]));

  // 5r. un lead qui echoue (created_by inconnu : cle etrangere) ne fait pas tomber le lot et est rapporte.
  const mauvais = { ...op, utilisateurId: '99999999-9999-4999-8999-999999999999' };
  const rr = await ajouterManuellement(mauvais, { campagneId: c, forcer: [], leads: [
    { linkedinUrl: U('lot-a'), prenom: 'A' }, { linkedinUrl: U('lot-casse') }, { linkedinUrl: U('lot-b'), prenom: 'B' } ] });
  const lotA = (await contactsDe('%enreg-lot-a'))[0], lotB = (await contactsDe('%enreg-lot-b'))[0], casse = (await contactsDe('%enreg-lot-casse'))[0];
  check('5r. un lead en echec : les autres sont traites, l echec est rapporte (erreurs), rien d avale ni de demi-ecrit',
    rr.inscrits === 2 && rr.enAttente === 0 && rr.erreurs.length === 1 && rr.erreurs[0].cle === U('lot-casse').toLowerCase()
      && !!lotA && !!lotB && (await inscr(lotA.id)).length === 1 && (await inscr(lotB.id)).length === 1 && !casse, JSON.stringify(rr));

  // 5g. l INSERT garde lui-meme : do_not_contact pose APRES l apercu, exclusion posee, deja inscrit.
  const tard = (await q(`insert into contacts (organization_id, first_name, linkedin_url, email) values ($1, 'T', $2, 'tard@exemple.test') returning id`, [m.org, U('tard')])).rows[0].id;
  await q(`update contacts set status = 'do_not_contact' where id = $1`, [tard]);
  const gt = await inscrireAvecGarde(m.ctx.ex, { organisationId: m.org, campagneId: c, contactId: tard, listId });
  check('5g. do_not_contact pose entre l apercu et l ajout : non inscrit, motif ne_plus_contacter', gt.inscrit === false && gt.motif === 'ne_plus_contacter' && (await inscr(tard)).length === 0, JSON.stringify(gt));
  const sup = (await q(`insert into contacts (organization_id, first_name, email) values ($1, 'S', 'supprime@exemple.test') returning id`, [m.org])).rows[0].id;
  await q(`insert into suppressions (organization_id, scope, value, reason, origin) values ($1, 'email', 'Supprime@Exemple.test', 't', 'manual')`, [m.org]);
  const gs = await inscrireAvecGarde(m.ctx.ex, { organisationId: m.org, campagneId: c, contactId: sup, listId });
  check('5h. suppression active posee apres l apercu : non inscrit, motif exclusion', gs.inscrit === false && gs.motif === 'exclusion' && (await inscr(sup)).length === 0, JSON.stringify(gs));
  const go = await inscrireAvecGarde(m.ctx.ex, { organisationId: m.org, campagneId: c, contactId: ca.id, listId });
  check('5i. deja inscrit dans la campagne (meme termine) : non inscrit, motif deja_inscrit', go.inscrit === false && go.motif === 'deja_inscrit' && (await inscr(ca.id)).length === 1, JSON.stringify(go));

  // 5j. apercu : un contact retrouve par URL dont l email STOCKE est supprime.
  const ps = (await q(`insert into contacts (organization_id, first_name, linkedin_url, email) values ($1, 'E', $2, 'stocke@exemple.test') returning id`, [m.org, U('stocke')])).rows[0].id;
  await q(`insert into suppressions (organization_id, scope, value, reason, origin) values ($1, 'email', 'stocke@exemple.test', 't', 'manual')`, [m.org]);
  const ap = await apercuAjoutManuel({ ...m.ctx, role: 'viewer' }, { campagneId: c, leads: [{ linkedinUrl: U('stocke'), prenom: 'E' }] });
  const rj = await ajouterManuellement(op, { campagneId: c, forcer: [], leads: [{ linkedinUrl: U('stocke'), prenom: 'E' }] });
  check('5j. lead saisi par URL dont le contact a un email supprime : refuse/exclusion (apercu et ajout)',
    ap.lignes[0].classe.etat === 'refuse' && ap.lignes[0].classe.motif === 'exclusion' && rj.inscrits === 0 && (await inscr(ps)).length === 0, JSON.stringify(ap.lignes[0].classe));
  const pl = (await q(`insert into contacts (organization_id, first_name, linkedin_url, email) values ($1, 'L', 'x', $2) returning id`, [m.org, 'lie@exemple.test'])).rows[0].id;
  await q(`update contacts set linkedin_url = $2 where id = $1`, [pl, U('lie-stocke')]);
  await q(`insert into suppressions (organization_id, scope, value, reason, origin) values ($1, 'linkedin', $2, 't', 'manual')`, [m.org, 'https://linkedin.com/in/Enreg-Lie-Stocke/']);
  const ap2 = await apercuAjoutManuel({ ...m.ctx, role: 'viewer' }, { campagneId: c, leads: [{ email: 'lie@exemple.test', prenom: 'L' }] });
  check('5k. lead saisi par email dont le contact a une URL supprimee : refuse/exclusion', ap2.lignes[0].classe.motif === 'exclusion', JSON.stringify(ap2.lignes[0].classe));

  // 5l. contact stocke dans une autre casse : pas de second contact, l existant est inscrit.
  const maj = (await q(`insert into contacts (organization_id, first_name, linkedin_url) values ($1, 'Jean', 'https://www.linkedin.com/in/Jean-Fictif') returning id`, [m.org])).rows[0].id;
  const rl = await ajouterManuellement(op, { campagneId: c, forcer: [], leads: [{ linkedinUrl: 'linkedin.com/in/jean-fictif', prenom: 'Jean' }] });
  const tous = await contactsDe('%/in/jean-fictif');
  check('5l. contact existant en casse differente : pas de doublon, l existant est inscrit',
    tous.length === 1 && tous[0].id === maj && rl.inscrits === 1 && (await inscr(maj)).length === 1, `${tous.length} contacts, ${JSON.stringify(rl)}`);

  // 5m. demande deja en attente : pas d erreur, une seule ligne.
  const rm = await ajouterManuellement(op, { campagneId: c, forcer: [], leads: [{ linkedinUrl: U('seule') }] });
  const nb = (await q(`select count(*)::int n from ajouts_manuels where campaign_id = $1 and linkedin_url = $2`, [c, U('seule')])).rows[0].n;
  check('5m. meme URL redemandee : aucune erreur, une seule demande en attente', nb === 1 && rm.inscrits === 0 && rm.enAttente === 1, JSON.stringify(rm));

  // 5n. email seul (avec prenom) : contact cree et inscrit.
  const rn = await ajouterManuellement(op, { campagneId: c, forcer: [], leads: [{ email: 'Formulaire@Exemple.test', prenom: 'Fanny' }] });
  const cn = (await q(`select * from contacts where organization_id = $1 and lower(email) = 'formulaire@exemple.test'`, [m.org])).rows;
  check('5n. email + prenom : contact cree, inscrit', rn.inscrits === 1 && cn.length === 1 && (await inscr(cn[0].id)).length === 1, JSON.stringify(rn));

  // 5o. concurrence : six ajouts simultanes du meme lead, un contact, une inscription, aucune erreur.
  const rs = await Promise.allSettled(Array.from({ length: 6 }, () => ajouterManuellement(op, { campagneId: c, forcer: [], leads: [{ linkedinUrl: U('course'), prenom: 'C' }] })));
  const cco = await contactsDe('%enreg-course');
  const nIns = cco[0] ? (await inscr(cco[0].id)).length : -1;
  check('5o. six ajouts simultanes : un contact, une inscription, aucune erreur', rs.every((r) => r.status === 'fulfilled') && cco.length === 1 && nIns === 1,
    JSON.stringify(rs.filter((r) => r.status === 'rejected').map((r) => String(r.reason?.message ?? r.reason))));

  // 5p. le plafond quotidien ne s applique pas.
  await q(`update campaigns set daily_cap = 1 where id = $1`, [c]).catch(() => {});
  const rp = await ajouterManuellement(op, { campagneId: c, forcer: [], leads: [{ linkedinUrl: U('plafond1'), prenom: 'A' }, { linkedinUrl: U('plafond2'), prenom: 'B' }] });
  check('5p. deux inscriptions malgre un plafond de 1', rp.inscrits === 2, JSON.stringify(rp));

  // 5t. contact deja connu AVEC prenom, URL seule : inscrit tout de suite, aucune demande (pas de lecture de profil).
  const connu = (await q(`insert into contacts (organization_id, first_name, linkedin_url) values ($1, 'Ana', $2) returning id`, [m.org, U('connu')])).rows[0].id;
  const rqc = await ajouterManuellement(op, { campagneId: c, forcer: [], leads: [{ linkedinUrl: U('connu') }] });
  const dqc = (await q(`select 1 from ajouts_manuels where campaign_id = $1 and contact_id = $2`, [c, connu])).rows;
  check('5t. contact connu avec prenom + URL seule : inscrit, aucune demande', rqc.inscrits === 1 && rqc.enAttente === 0 && dqc.length === 0 && (await inscr(connu)).length === 1, JSON.stringify(rqc));

  // 5u. contact connu avec prenom + post : demande SANS lecture de profil, post sous sa forme normalisee.
  const connu2 = (await q(`insert into contacts (organization_id, first_name, linkedin_url) values ($1, 'Bea', $2) returning id`, [m.org, U('connu2')])).rows[0].id;
  const rrc = await ajouterManuellement(op, { campagneId: c, forcer: [], leads: [{ linkedinUrl: U('connu2'), postUrl: 'LinkedIn.com/posts/exemple-9/?utm=1' }] });
  const drc = (await q(`select * from ajouts_manuels where campaign_id = $1 and contact_id = $2`, [c, connu2])).rows;
  check('5u. contact connu + post : demande lire_profil faux, post normalise', rrc.enAttente === 1 && drc.length === 1 && drc[0].lire_profil === false && drc[0].post_url === 'https://www.linkedin.com/posts/exemple-9', JSON.stringify(drc));

  // 5v. post invalide : refuse post_invalide, rien en base (ni contact, ni demande, ni inscription).
  for (const [i, postUrl] of ['https://exemple.test/posts/abc', 'file:///etc/passwd', 'https://www.linkedin.com/pulse/un-article-x'].entries()) {
    const rs2 = await ajouterManuellement(op, { campagneId: c, forcer: [], leads: [{ linkedinUrl: U(`postko${i}`), prenom: 'Z', postUrl }] });
    const nc = (await contactsDe(`%enreg-postko${i}`)).length;
    const nd = (await q(`select count(*)::int n from ajouts_manuels where campaign_id = $1 and linkedin_url ilike $2`, [c, `%enreg-postko${i}`])).rows[0].n;
    check(`5v${i}. post invalide (${postUrl}) : refuse post_invalide, rien en base`,
      rs2.inscrits === 0 && rs2.enAttente === 0 && rs2.ignores[0]?.classe?.motif === 'post_invalide' && nc === 0 && nd === 0, JSON.stringify(rs2));
  }
}

async function csv() {
  console.log('6. importerCsv : colonne post_url');
  const m = await monde();
  const op = { ...m.ctx, role: 'operator', utilisateurId: null };
  const c = await m.campagne();
  const mapping = { Prenom: 'first_name', Nom: 'last_name', Email: 'email', Profil: 'linkedin_url' };
  // Fichier sans post_url : rapport inchange, inscriptions comme avant.
  const sans = await importerCsv(op, {
    campagneId: c, nom: 'Sans post', fileName: 'a.csv', mapping,
    parsed: { headers: Object.keys(mapping), rows: [
      { Prenom: 'Ana', Nom: 'Fictive', Email: 'ana@exemple.test', Profil: '' },
      { Prenom: 'Ben', Nom: 'Fictif', Email: '', Profil: 'linkedin.com/in/csv-ben' },
      { Prenom: 'Cleo', Nom: 'Fictive', Email: '', Profil: '' },
    ] },
  });
  const nIns = (await q(`select count(*)::int n from enrollments where campaign_id = $1`, [c])).rows[0].n;
  check('6a. fichier sans post_url : rapport inchange, trois inscriptions', JSON.stringify(sans) === JSON.stringify({ lignesLues: 3, contactsNouveaux: 3, dejaConnus: 0, sansEmailValide: 2, demandesEnAttente: 0 }) && nIns === 3, JSON.stringify(sans));

  const mapP = { ...mapping, Post: 'post_url' };
  const avec = await importerCsv(op, {
    campagneId: c, nom: 'Avec post', fileName: 'b.csv', mapping: mapP,
    parsed: { headers: Object.keys(mapP), rows: [
      { Prenom: 'Dan', Nom: 'Fictif', Email: '', Profil: 'linkedin.com/in/csv-dan', Post: 'https://www.linkedin.com/posts/exemple-1' },
      { Prenom: '', Nom: 'Fictive', Email: 'eve@exemple.test', Profil: 'linkedin.com/in/csv-eve', Post: 'https://www.linkedin.com/posts/exemple-2' },
      { Prenom: 'Fay', Nom: 'Fictive', Email: 'fay@exemple.test', Profil: '', Post: '' },
    ] },
  });
  const liste = (await q(`select id from lists where organization_id = $1 and name = 'Avec post'`, [m.org])).rows[0].id;
  const dem = (await q(`select * from ajouts_manuels where campaign_id = $1 order by linkedin_url`, [c])).rows;
  const insc = (await q(`select ct.email, e.status from enrollments e join contacts ct on ct.id = e.contact_id where e.campaign_id = $1 and ct.email = 'fay@exemple.test'`, [c])).rows;
  const dansLaListe = (await q(`select count(*)::int n from list_members where list_id = $1`, [liste])).rows[0].n;
  check('6b. lignes avec post : deux demandes avec la liste du fichier ; ligne sans post inscrite comme avant',
    dem.length === 2 && dem.every((d) => d.list_id === liste && d.status === 'en_attente') && dem[0].lire_profil === false && dem[1].lire_profil === true
      && insc.length === 1 && insc[0].status === 'active' && dansLaListe === 3 && avec.lignesLues === 3 && avec.contactsNouveaux === 3 && avec.demandesEnAttente === 2, JSON.stringify({ avec, dem: dem.map((d) => [d.linkedin_url, d.lire_profil]) }));
  const pasInscrits = (await q(`select count(*)::int n from enrollments e join contacts ct on ct.id = e.contact_id where e.campaign_id = $1 and (ct.email = 'eve@exemple.test' or ct.linkedin_url ilike '%csv-dan')`, [c])).rows[0].n;
  // 6d. une colonne « Post » qui porte des intitules de poste : le fichier s importe exactement comme avant.
  const m2 = await monde();
  const op2 = { ...m2.ctx, role: 'operator', utilisateurId: null };
  const c2 = await m2.campagne();
  const mapPoste = { ...mapping, Post: 'post_url' };
  const poste = await importerCsv(op2, {
    campagneId: c2, nom: 'Postes', fileName: 'c.csv', mapping: mapPoste,
    parsed: { headers: Object.keys(mapPoste), rows: [
      { Prenom: 'Gus', Nom: 'Fictif', Email: 'gus@exemple.test', Profil: '', Post: 'Directeur commercial' },
      { Prenom: 'Hana', Nom: 'Fictive', Email: 'hana@exemple.test', Profil: '', Post: 'Responsable RH' },
    ] },
  });
  const nIns2 = (await q(`select count(*)::int n from enrollments where campaign_id = $1`, [c2])).rows[0].n;
  const nDem2 = (await q(`select count(*)::int n from ajouts_manuels where campaign_id = $1`, [c2])).rows[0].n;
  check('6d. colonne Post de intitules de poste : deux inscriptions, aucune demande, rapport habituel',
    nIns2 === 2 && nDem2 === 0 && poste.demandesEnAttente === 0 && poste.contactsNouveaux === 2 && poste.lignesLues === 2, JSON.stringify(poste));
  check('6c. une ligne avec post n est pas inscrite maintenant', pasInscrits === 0);
}

async function demandes() {
  console.log('7. lecture et retrait des demandes, budget de visites');
  const m = await monde();
  const op = avecRole(m.ctx);
  const viewer = { ...m.ctx, role: 'viewer' };
  const c = await m.campagne();
  const autreCampagne = await m.campagne();
  const ct = (await q(`insert into contacts (organization_id, email, first_name) values ($1, 'Mail.Demande@Exemple.Test', 'Ana') returning id`, [m.org])).rows[0].id;
  const ins = async (camp, { url = null, contact = null, status = 'en_attente', motif = null, tentatives = 0, post = null, at = 'now()' }) =>
    (await q(
      `insert into ajouts_manuels (organization_id, campaign_id, contact_id, linkedin_url, post_url, status, motif, tentatives, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, ${at}) returning id`,
      [m.org, camp, contact, url, post, status, motif, tentatives],
    )).rows[0].id;
  const idAttente = await ins(c, { url: 'https://www.linkedin.com/in/demande-a', status: 'en_attente', motif: 'session_absente', at: "now() - interval '3 minutes'" });
  const idEchec = await ins(c, { contact: ct, status: 'echec', motif: 'adresse_de_profil_absente', tentatives: 3, at: "now() - interval '2 minutes'" });
  const idRefuse = await ins(c, { url: 'https://www.linkedin.com/in/demande-r', status: 'refuse', motif: 'exclusion', post: 'https://www.linkedin.com/posts/exemple-9', at: "now() - interval '1 minute'" });
  await ins(c, { url: 'https://www.linkedin.com/in/demande-i', status: 'inscrit' });
  await ins(autreCampagne, { url: 'https://www.linkedin.com/in/demande-autre', status: 'echec' });
  const liste = await listerDemandesAjout(viewer, c);
  check('7a. la liste rend en_attente, echec, refuse (pas inscrit), de cette campagne, la plus recente d abord',
    liste.length === 3 && liste.map((d) => d.id).join() === [idRefuse, idEchec, idAttente].join(), JSON.stringify(liste.map((d) => d.status)));
  check('7b. cle = adresse de profil, sinon email du contact en minuscules ; motif, tentatives, post, date',
    liste[0].cle === 'https://www.linkedin.com/in/demande-r' && liste[0].postUrl === 'https://www.linkedin.com/posts/exemple-9'
      && liste[1].cle === 'mail.demande@exemple.test' && liste[1].tentatives === 3 && liste[1].motif === 'adresse_de_profil_absente'
      && liste[2].motif === 'session_absente' && typeof liste[2].createdAt === 'string' && !Number.isNaN(Date.parse(liste[2].createdAt)), JSON.stringify(liste));
  const etranger = await monde();
  const vide = await listerDemandesAjout({ ...etranger.ctx, role: 'viewer' }, c);
  check('7c. une autre organisation ne voit rien de cette campagne', vide.length === 0, String(vide.length));

  let refusRole = null;
  try { await retirerDemandeAjout(viewer, c, idEchec); } catch (e) { refusRole = e; }
  check('7d. un lecteur ne peut pas retirer (ForbiddenError)', refusRole?.name === 'ForbiddenError', refusRole?.name);
  const rAttente = await retirerDemandeAjout(op, c, idAttente);
  const encoreLa = (await q(`select count(*)::int n from ajouts_manuels where id = $1`, [idAttente])).rows[0].n;
  check('7e. une demande en attente n est pas retirable : refus type, ligne intacte', rAttente.retiree === false && rAttente.motif === 'en_attente' && encoreLa === 1, JSON.stringify(rAttente));
  const rEtranger = await retirerDemandeAjout(avecRole(etranger.ctx), c, idEchec);
  const echecLa = (await q(`select count(*)::int n from ajouts_manuels where id = $1`, [idEchec])).rows[0].n;
  check('7f. une demande d une autre organisation est introuvable, rien n est supprime', rEtranger.retiree === false && rEtranger.motif === 'introuvable' && echecLa === 1, JSON.stringify(rEtranger));
  const rAutreCamp = await retirerDemandeAjout(op, autreCampagne, idEchec);
  const echecToujours = (await q(`select count(*)::int n from ajouts_manuels where id = $1`, [idEchec])).rows[0].n;
  check('7f2. une demande retiree sous une autre campagne est introuvable, rien n est supprime', rAutreCamp.retiree === false && rAutreCamp.motif === 'introuvable' && echecToujours === 1, JSON.stringify(rAutreCamp));
  const rEchec = await retirerDemandeAjout(op, c, idEchec);
  const rRefuse = await retirerDemandeAjout(op, c, idRefuse);
  const contactGarde = (await q(`select count(*)::int n from contacts where id = $1`, [ct])).rows[0].n;
  const restantes = (await listerDemandesAjout(viewer, c)).map((d) => d.id);
  check('7g. echec et refuse se retirent, le contact est conserve, il ne reste que la demande en attente',
    rEchec.retiree === true && rRefuse.retiree === true && contactGarde === 1 && restantes.join() === idAttente, JSON.stringify(restantes));
  const rInconnu = await retirerDemandeAjout(op, c, '00000000-0000-4000-8000-000000000000');
  check('7h. un identifiant inconnu est introuvable', rInconnu.retiree === false && rInconnu.motif === 'introuvable');

  // Budget : plafond - visites de la fenetre de 7 jours - reserve, plancher 0.
  const b = await monde();
  const bv = { ...b.ctx, role: 'viewer' };
  const reg = (v) => q(`insert into organization_settings (organization_id, key, value) values ($1, 'linkedin_visites_profil_par_semaine', $2::jsonb)
                        on conflict (organization_id, key) do update set value = excluded.value`, [b.org, String(v)]);
  const src = (await q(`insert into sources (organization_id, provider_id, name, config, is_active) values ($1, 'test_provider', 'S', '{}'::jsonb, false) returning id`, [b.org])).rows[0].id;
  const run = (await q(`insert into source_runs (source_id) values ($1) returning id`, [src])).rows[0].id;
  const visites = (kind, age, n) => q(`insert into linkedin_requetes (organization_id, kind, source_run_id, requested_at)
    select $1, $2, case when $2 = 'profil' then $5::uuid end, now() - $3::interval from generate_series(1, $4)`, [b.org, kind, age, n, run]);
  await reg(100);
  const base = await lecturesProfilRestantes(bv);
  check('7i. sans visite : (plafond - reserve) / 2 visites par personne', RESERVE_VISITES_AJOUT_MANUEL === 20 && base === 40, String(base));
  await visites('profil', '1 day', 5);
  await visites('resolution_profil', '2 days', 3);
  await visites('messagerie', '1 day', 40);
  await visites('profil', '8 days', 50);
  const mid = await lecturesProfilRestantes(bv);
  check('7j. visites de la fenetre (profil + resolution) retranchees ; messagerie et hors fenetre ignorees', mid === 36, String(mid));
  await visites('profil', '1 hour', 90);
  const plancher = await lecturesProfilRestantes(bv);
  check('7k. jamais negatif : plancher 0', plancher === 0, String(plancher));
  await reg(10);
  check('7l. plafond sous la reserve : 0', (await lecturesProfilRestantes(bv)) === 0);
  const autreOrg = await lecturesProfilRestantes({ ...(await monde()).ctx, role: 'viewer' });
  check('7m. les visites d une autre organisation ne comptent pas (defaut (100 - 20) / 2)', autreOrg === 40, String(autreOrg));
}

async function statutsEntree() {
  console.log('8. statut d entree des adresses saisies ou importees (defaut #228, ou verification Reoon demandee)');
  const m = await monde();
  const op = { ...m.ctx, role: 'operator', utilisateurId: null };
  const c = await m.campagne();
  const statutDe = async (email) => (await q(`select email_status::text s from contacts where organization_id = $1 and lower(email) = lower($2)`, [m.org, email])).rows[0]?.s;
  const poser = (email, statut) => q(`insert into contacts (organization_id, email, first_name, email_status) values ($1, $2, 'Fictif', $3::email_status)`, [m.org, email, statut]);
  const mapping = { Prenom: 'first_name', Email: 'email', Profil: 'linkedin_url' };
  const fichier = (nom, rows, extra = {}) => importerCsv(op, { campagneId: c, nom, fileName: `${nom}.csv`, mapping, parsed: { headers: Object.keys(mapping), rows }, ...extra });
  const ligne = (email, profil = '') => ({ Prenom: 'Fictif', Email: email, Profil: profil });

  // (a) sans option, sans reglage : comportement de #228.
  await poser('connu-a@exemple.test', 'unknown');
  await poser('risque-a@exemple.test', 'risky');
  await q(`insert into contacts (organization_id, linkedin_url, first_name) values ($1, 'https://www.linkedin.com/in/fiche-a', 'Fictif')`, [m.org]);
  const ra = await fichier('a', [ligne('neuve-a@exemple.test'), ligne('connu-a@exemple.test'), ligne('risque-a@exemple.test'), ligne('lien-a@exemple.test', 'linkedin.com/in/fiche-a')]);
  check('8a. CSV sans option : adresse neuve valid, connue unknown -> valid, risky inchange, fiche retrouvee par profil -> valid',
    (await statutDe('neuve-a@exemple.test')) === 'valid' && (await statutDe('connu-a@exemple.test')) === 'valid'
      && (await statutDe('risque-a@exemple.test')) === 'risky' && (await statutDe('lien-a@exemple.test')) === 'valid'
      && !('adressesEnVerification' in ra), JSON.stringify(ra));

  // Verification demandee sans cle Reoon : refus net, rien d ecrit.
  const avant = (await q(`select count(*)::int n from contacts where organization_id = $1`, [m.org])).rows[0].n;
  let refus = null;
  try { await fichier('sans-cle', [ligne('sans-cle@exemple.test')], { verifierAdresses: true }); } catch (e) { refus = e; }
  const apres = (await q(`select count(*)::int n from contacts where organization_id = $1`, [m.org])).rows[0].n;
  check('8b. verification demandee sans cle Reoon : ErreurEntree, aucun contact ecrit', refus?.name === 'ErreurEntree' && avant === apres, `${refus?.name} ${avant}/${apres}`);

  await q(`insert into credentials (organization_id, provider_id, status, config) values ($1, 'reoon', 'configured', '{"daily_cap": 2}'::jsonb)`, [m.org]);

  // (c) option explicite a false malgre le reglage actif : comportement de #228.
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'verification_adresses_saisies', 'true'::jsonb)`, [m.org]);
  await fichier('c', [ligne('neuve-c@exemple.test')], { verifierAdresses: false });
  check('8c. verifierAdresses false malgre le reglage actif : adresse neuve valid', (await statutDe('neuve-c@exemple.test')) === 'valid');

  // (d) verification demandee (par le reglage, sans option) : tout reste unknown, sauf un verdict deja pose.
  await poser('connu-d@exemple.test', 'unknown');
  await poser('risque-d@exemple.test', 'risky');
  await poser('casse-d@exemple.test', 'unknown');
  await q(`insert into contacts (organization_id, linkedin_url, first_name) values ($1, 'https://www.linkedin.com/in/fiche-d', 'Fictif')`, [m.org]);
  const rd = await fichier('d', [ligne('neuve-d@exemple.test'), ligne('connu-d@exemple.test'), ligne('risque-d@exemple.test'), ligne('CASSE-D@Exemple.test'), ligne('lien-d@exemple.test', 'linkedin.com/in/fiche-d')]);
  check('8d. CSV avec verification : neuve unknown, connue unknown reste unknown, risky inchange, casse differente reste unknown, fiche par profil reste unknown',
    (await statutDe('neuve-d@exemple.test')) === 'unknown' && (await statutDe('connu-d@exemple.test')) === 'unknown'
      && (await statutDe('risque-d@exemple.test')) === 'risky' && (await statutDe('casse-d@exemple.test')) === 'unknown'
      && (await statutDe('lien-d@exemple.test')) === 'unknown', JSON.stringify(rd));
  check('8e. rapport : 4 adresses en verification (le contact risky ne compte pas), plafond 2 par jour -> 2 jours', rd.adressesEnVerification === 4 && rd.delaiVerificationJours === 2, JSON.stringify(rd));

  // Ajout manuel : meme regle, defaut puis verification.
  const lead = (email) => ({ prenom: 'Fictif', email });
  await poser('connu-m@exemple.test', 'unknown');
  await poser('risque-m@exemple.test', 'risky');
  await poser('casse-m@exemple.test', 'unknown');
  const rm = await ajouterManuellement(op, { campagneId: c, verifierAdresses: true, leads: [lead('neuve-m@exemple.test'), lead('connu-m@exemple.test'), lead('risque-m@exemple.test'), lead('CASSE-M@exemple.test')] });
  check('8f. ajout manuel avec verification : neuve unknown, connue unknown, risky inchange, casse differente unknown',
    (await statutDe('neuve-m@exemple.test')) === 'unknown' && (await statutDe('connu-m@exemple.test')) === 'unknown'
      && (await statutDe('risque-m@exemple.test')) === 'risky' && (await statutDe('casse-m@exemple.test')) === 'unknown'
      && rm.adressesEnVerification === 3 && rm.delaiVerificationJours === 2, JSON.stringify(rm));

  await poser('connu-n@exemple.test', 'unknown');
  await poser('risque-n@exemple.test', 'risky');
  const rn = await ajouterManuellement(op, { campagneId: c, verifierAdresses: false, leads: [lead('neuve-n@exemple.test'), lead('connu-n@exemple.test'), lead('risque-n@exemple.test')] });
  check('8g. ajout manuel sans verification : neuve valid, connue unknown -> valid, risky inchange, resultat sans champ de verification',
    (await statutDe('neuve-n@exemple.test')) === 'valid' && (await statutDe('connu-n@exemple.test')) === 'valid'
      && (await statutDe('risque-n@exemple.test')) === 'risky' && !('adressesEnVerification' in rn), JSON.stringify(rn));

  // (h) « en verification » affiche = ce que le balayage va reellement prendre (cle Reoon configuree, pas de verdict en cache).
  const enCours = async (email) => {
    const r = await listerContactsCampagne(op, { campagneId: c, filtre: 'tous' });
    return r.lignes.find((l) => l.email?.toLowerCase() === email)?.verificationEnCours;
  };
  check('8h. cle Reoon configuree, aucun cache : adresse unknown en cours de verification', (await enCours('neuve-d@exemple.test')) === true);
  await q(`insert into provider_cache (organization_id, cache_type, cache_key, data, expires_at) values ($1, 'reoon_verify', 'neuve-d@exemple.test', '{}'::jsonb, now() + interval '10 days')`, [m.org]);
  await q(`insert into provider_cache (organization_id, cache_type, cache_key, data, expires_at) values ($1, 'reoon_verify', 'connu-d@exemple.test', '{}'::jsonb, now() - interval '1 day')`, [m.org]);
  check('8i. verdict Reoon en cache valide : plus « en verification » ; cache perime : toujours en verification',
    (await enCours('neuve-d@exemple.test')) === false && (await enCours('connu-d@exemple.test')) === true);
  await q(`update credentials set status = 'unconfigured' where organization_id = $1 and provider_id = 'reoon'`, [m.org]);
  check('8j. sans cle Reoon configuree : jamais « en verification »', (await enCours('connu-d@exemple.test')) === false);
}

await jouer(concurrence, lanceurs, boutons, apercu, enregistrement, csv, demandes, statutsEntree);
await pool.end();
console.log(failures === 0 ? '\nTOUS LES CONTROLES PASSENT' : `\n${failures} CONTROLE(S) EN ECHEC`);
process.exit(failures === 0 ? 0 : 1);
