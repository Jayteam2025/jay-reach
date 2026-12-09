// Lot réponses LinkedIn, tâche 4 : exécution RÉELLE, sur Postgres, du SQL de la relève. Aucune requête
// de production n'est recopiée ici : seules les fixtures sont en SQL (et deux requêtes témoins, marquées
// « témoin », qui prouvent que la fixture SAURAIT attraper la faute que le contrôle écarte).
//
// Mutations qui font rougir (à rejouer à la main). ATTENTION : une mutation peut faire rougir PLUSIEURS contrôles, et
// c'est normal quand ils dépendent de la même garde (ex. retirer `jr:linkedin_garde_contact_exclu` : 119, 119b ET 122, les
// trois lisent cette garde). Trois rouges pour une seule mutation ne sont pas une régression de plus : lire la liste de
// la mutation avant de chercher ailleurs. Le contrôle 192 à 203 (parcours enchaîné) rougit, lui, dès qu'UN maillon casse,
// et son numéro dit lequel.
//
//   0. sources.ts : retirer le `not exists (select 1 from enrollments where contact_id = $3 and campaign_id = $2)` de
//      `jr:sources_csv_inscrire` (242 rougit) ou de `jr:sources_liste_inscrire` (243 rougit), chacun seul ;
//   1. releve-linkedin.ts : retirer le `normaliserUrlProfil` du repli par URL — 20 (URL dégénérée) rougit ;
//   2. retirer `if (res.rows.length > 1) return 'url_ambigue'` — 21 rougit ;
//   3. retirer `and organization_id = $1` d'une des deux recherches — 25 rougit ;
//   4. ecrireEtat : remplacer `coalesce($3::timestamptz, releve_curseur_at)` par `$3` — 30 rougit ;
//   5. retirer une des trois formes d'URN de la liste — 11 à 13 rougissent ;
//   7. contactsSansUrn : retirer `c.linkedin_provider_id is null` — 60, 61, 63, 66 rougissent ;
//      retirer `q.organization_id = c.organization_id` — 60 et 62 ; retirer `q.status = 'sent'` — 60 et 61
//      (l'action en echec porte un sent_at : sans lui `dernier is not null` ne l'ecarterait pas) ;
//   7b. retirer `and (c.urn_tentee_le is null or ...)` — 73 rougit (109 revient) ; passer 7 jours a 5 — 75 ; a 9 — 74 ;
//      ne plus dater les adresses ecartees (marquerIrresolus avant le filtre) — 76 ;
//   8. (tests unitaires) `.slice(0, nombre)`, le budget, la trace avant l'appel, le filtre `normaliserUrlProfil`,
//      l'arret sur refus de session, la capture d'un echec individuel : chacun fait rougir au moins un test.
//   9. (tache 6) enregistrer-message-sortant : retirer `assurerFil` au profit d'un insert direct dans
//      threads — 80 (reutilisation) ou 85 rougit ; poser `is_read = false`/`classification` a la mise a jour
//      du fil — 83 et 84 rougissent ; retirer `update threads set last_message_at` — 82 ; `etat: 'en_cours'`
//      qui pose sent_at — 87 ; retirer `and organization_id = $2` de `toucherDernierMessage` — 89.
//  10. (tache 7) exclusion-sur-reponse : retirer le `if (cls.classification === 'human_reply')` autour de
//      `exclureApresReponse` (exclure toujours) — 95 rougit (la paire : l'absence est alors exclue) ; ne plus l'appeler
//      du tout — 92 a 94 rougissent ; la sortir de la transaction n'est prouve que par le test unitaire (rollback) ;
//      lire `linkedin_provider_id` et deduire l'adresse — 98 rougit (l'adresse fabriquee apparait) ; retirer
//      `where not exists` d'une des deux insertions — 101 et 102 rougissent ; retirer le `and organization_id = $2` de la
//      lecture du contact — 104 rougit ; de la mise a jour du statut dans `poserExclusion` — 107 rougit ; `enrollContact` sans le `not exists (... do_not_contact)` — 96 rougit (la
//      paire : l'inscription du contact exclu aboutit) ; `poserExclusion` qui pose toujours 'manual' — 93 rougit.
//  11. (tache 8) annulerEnvoisEnFile : retirer l'appel dans exclureApresReponse — 113 a 118 rougissent ; retirer `status = 'pending'`
//      — 114 rougit ; retirer `origine <> 'reponse'` — 118 rougit ; retirer le `update actions` — 115 ; retirer la branche
//      d'adresse (`contact_id is null and cardinality($3) > 0 and ... = any(...)`, par ex. `false and`) — 116 ; passer `contact.linkedin_url` brut au lieu de `reelle` (retirer la validation) — 117 SEUL rougit ;
//      GARDE de reclamerProchaineAction : retirer le bloc `jr:linkedin_garde_contact_exclu` — 119, 119b et 122 rougissent (120 et 121 restent verts) ;
//      retirer `q.origine <> 'reponse'` DE LA GARDE — 121 seul ; retirer son `exists (... do_not_contact)` — 120 et 122 (tout est refuse) ; retirer son `update actions` — 119b ;
//      retirer `organization_id = $1` de l'annulation — 123 ; du `update actions` de l'annulation — 128 ;
//      retirer `c.organization_id = q.organization_id` de la garde — 132 ; la branche suppressions de la garde — 129 ;
//      sa regex de profil — 131 seul ; `annulerEnvoisEnFile` sans la forme deduite — 124 ; sans validation de `normaliserUrnLinkedIn` — 125 et 127 ;
//      `nePlusContacter` sans l'annulation — 126.
//      `su.organization_id = q.organization_id` de la garde — 133 ; `su.expires_at is null or ...` de la garde — 134 (opposition expiree) ;
//      sa paire a date future — 135.
//      NON PROUVES, par construction (exactement ces deux, et aucun autre) : `q.organization_id = $2` de la garde et le filtre
//      `organization_id` du `update actions` de la garde (l'id vient de `prochainesCandidates`, deja filtre par organisation).
//  12. (tache 9) repondre depuis Jay Reach : tri interne `(q.origine = 'reponse') desc` — 148 seul ; tri externe — 149 seul ; ne plus
//      court-circuiter le rythme d'une reponse — 150 seul ; retirer `origine = 'sequence'` du comptage hebdomadaire — 151 seul, de la lecture du
//      dernier envoi — 152 seul ; `origine` du `returning` de la reclamation — 138 seul ; `q.origine <> 'reponse'` de la garde — 121, 138, 138b ;
//      `- 'etat'` de marquerReponseEnvoyee — 140 et 141 ; son `sent_at = now()` — 140 ; son filtre d'organisation — 139 et 140 ; `etat = 'en_cours'`
//      de signalerEchecReponse — 142 et 144 ; sa notification — 143, 144, 146, 147 ; son filtre d'organisation — 145 ; celui de enfilerReponseLinkedIn — 153 ;
//      son controle de canal — 154 ; son `update threads set is_read` — 137 ; `etat: 'en_cours'` du sortant — 137 et la suite ; la boucle de
//      reparerLignesCoincees — 147 ; le signalement de arreterSequence du worker — 146 ; le routage de repondreAuFil — fait tomber la section
//      entiere (exception, jamais un controle nomme) ; `scheduled_for = now()` — 136 ; l'adresse du contact — 136.
//  13. (tache 9, tour 1) `dernier envoi` de chargerStatsRythme : y remettre `origine = 'sequence'` — 152 seul (la reponse DOIT compter, sans attendre : 152c) ;
//      signaler sans transaction — 156, 156b, 157a, 157b, 157, 157c (la notification qui leve laisse un message en echec sans notification) ; `a_verifier` toujours
//      `echec` — 147, 159, 160 ; balayage des lignes `sent` — 158 ; des lignes `failed` — 147, 157, 157c, 157d, 160, 161 ; la sonde du producteur — 157b ; le balayage dans
//      reparerLignesCoincees — 147, 157, 158, 160, 161 ; le signalement direct de arreterSequence — 146, 159 ; l'enfilement sans transaction — 155 ; la deduction de
//      l'adresse — 162, sa reconnaissance de membre — 163.
//  14. (tache 9, tour 2) balayage : le `try/catch` par ligne (le catch relance) — 170 seul ; `q.origine = 'reponse'` de la branche sent — 164 seul, de la branche
//      failed — 165 seul ; `q.status = 'sent'` — 166 (et la suite, car le balayage date des messages echoues) ; `'cancelled'` — 167 ; le repli `error_code ?? 'echec'` — 168 ;
//      les DEUX filtres d'organisation de la branche sent ensemble — 169 ; la migration 20261016120000 : sans l'index ou sans son predicat, son propre controle
//      echoue (MIGRATION_FAIL), et 172 lit l'index.
//      NON PROUVES (declares) : `q.organization_id = $1` et `t.organization_id = $1` de la branche sent, CHACUN SEUL (ils se couvrent : seuls les deux retires font rougir 169) ;
//      les filtres d'organisation de la branche failed (le signalement refiltre par `t.organization_id`, defense en profondeur) ; le `order by q.created_at` du balayage (il
//      ne fait que rendre le poison de 170 deterministe : retire, le controle reste vert) ; le PLAN du balayage (l'index existe, on ne prouve pas que le planificateur le choisit).
//      NON PROUVE au harnais (declare, tache 9) : le mot `method` explicite de l'insertion de enfilerReponseLinkedIn (la valeur par defaut de la
//      colonne est deja 'serveur', retirer la ligne ne change rien) ; l'appel de marquerReponseEnvoyee dans `executer` du worker (`executer` n'est
//      pas exporte : prouve par envoi-linkedin.test.ts, pas ici, et son echec par le balayage 158).
//  15. (tache 10) reclassement tardif et rejeu : `!message?.corps_vide` de completerCorps — 175 (puis 179, 187, 188 par cascade : 802 serait reclasse) ;
//      `!message.est_dernier` — 178 (idem cascade) ; `CLASSES_RECLASSABLES` de reclasserFil — 177 seul ; `cls.classification === fil.classification` — 174b seul ;
//      le garde `reply.body.trim() !== ''` — 174 seul ; l'appel d'exclusion de appliquerConsequences — 176, 177, 181, 182, 184, 188 (et les controles 93 a 136a de la tache 7) ;
//      rejouerClassement : `if (appliquer)` — 179b et 180 (180 par cascade : le mode a blanc a ecrit) ; `contactsVus` — 179, 180 ; le filtre d'organisation de la
//      lecture des fils — 179, 187, 188 (185 reste vert : la mise a jour de reclasserFil refiltre par organisation) ; le filtre de corps non vide — 179, 187, 188 ;
//      `exclu` de apercuExclusion (toujours vrai) — 179, 188 ; son compte d'envois (0) — 179.
//      NON PROUVES (declares) : `and organization_id = $2` de la mise a jour de reclasserFil et `t.organization_id = $3` de la lecture de completerCorps : l'identifiant du fil
//      vient d'une lecture deja filtree par organisation, chacun retire laisse tout vert ; la transaction par fil du rejeu (le rollback d'un fil qui echoue en cours de route
//      n'est pas joue : un echec reel laisse les fils precedents appliques, ce qui est voulu mais non prouve ici).
//  16. (tache 10, tour 1) `try/catch` par fil du rejeu — 189 (nomme : l'exception est capturee par `erreur`, la section continue) ; ne compter qu'apres succes (`continue` du catch) — 189 ; le `select` sans verrou du corps stocke
//      (ouvrir toujours la transaction) — 191 seul ; le `.catch` de completerCorps — 190 seul ; `reclasse` de recordInboundReply — 173, 176c, 190b ;
//      notification du rejeu — 186, 189 ; compte des sequences — 179, 180 ; son dedoublonnage par contact — 179.
//  17. (tache 12) parcours enchaîné d'une réponse, 192 à 203, sur UN contact : retirer l'appel d'exclusion de recordInboundReply — 194 à 196 ;
//      l'annulation des envois en file — 198 ; le `origine <> 'reponse'` de l'annulation — 199 ; la garde d'envoi — 200 ; le `q.origine <> 'reponse'`
//      de la garde — 200 et 201 ; `marquerReponseEnvoyee` — 202 ; un second insert dans thread_messages à l'envoi — 203.
//  18. (revue finale) la relève hors jours d'envoi : réimposer `send_days` dans le handler — 204 (et 205b par cascade) ; retirer la plage HORAIRE — 205b seul ;
//      filet des notifications : balayage inerte — 208, 209, 210, 211, 212, 214 ; sortir la marque et la notification de leur transaction commune — 210 à 214 (213 seul
//      pour l'atomicité) ; retirer `raw ->> 'notifiee' = 'false'` de la prise de marque — 214 seul ; ne plus poser `notifiee: false` à l'insertion — 197, 207, 208a, 208 à 212, 214 ;
//      retirer les DEUX filtres d'organisation du balayage (sélection ET prise de marque) — 215 ; `enregistrerCompteLinkedIn` de la relève — 206 ;
//      tri de l'aperçu de la Réception : `nulls first` sans distinguer `en_cours` — 216, 216b ; `nePlusContacter` sans la valeur saisie — 219, 219b ;
//      garde `do_not_contact` de l'import CSV — 222 ; de l'inscription depuis une liste — 223, 223b ; contrôle de pré-remplissage de la migration 20261016100000
//      non conditionnel — 224.
//  19. (reprise des trois non-prouvés) reclassement : `completerCorps` sans la remise de la marque `notifiee: false`, ou le handler qui notifie sans `.catch` — 225, 226, 227 ;
//      filtre d'organisation de la prise de marque, SEUL (`notifierReponseEntrante`) — 228 ; filtre d'organisation de la sélection du balayage, SEUL — 229 (les 55 réponses
//      étrangères plus anciennes affament le `limit 50`) ; index 20261016130000 rendu inutilisable pour la requête (prédicat `and sent_at is null`) — 230 (EXPLAIN avec
//      `enable_seqscan = off`, la table de test étant minuscule : prouve l'USAGE POSSIBLE de l'index, pas le choix du planificateur à volume réel).
//      NON PROUVES (déclarés) : le choix de l'appelant
//      de ne pas compter une notification échouée comme échec du passage (unitaire seulement) ; la garde `do_not_contact` de `enrollContact` / `inscrireContact` reste prouvée par 96 ;
//      `sequence.ts:947` (inscription de TEST de l'opérateur sur sa propre adresse) n'a volontairement AUCUNE garde : elle lève même `do_not_contact` pour ce contact-là ;
//   6 (rappel) : migration 20261016100000 : revenir à `num_nonnulls(...) = 1` pour tout kind — 40 rougit.
//   6b (sens inverse, tache 12) : même migration, assouplir en `num_nonnulls(...) <= 1` pour TOUS les kinds (la relève sans origine passe, mais
//      aussi la collecte) : la migration se verifie elle-meme et echoue d'abord (MIGRATION_FAIL, constate le 16/10) ; en relachant AUSSI son
//      controle final (les deux `raise` kind nul / kind fiche), 42 et 43 (profil ET fiche) rougissent : OBSERVE le 16/10 : 42, 43 profil, 43 fiche (trois lignes rouges).
import { readFileSync } from 'node:fs';
import pg from 'pg';
import {
  compterRequetesLinkedIn,
  compterVisitesProfilLinkedIn,
  tracerResolutionProfil,
  contactsSansUrn,
  enregistrerMessageSortant,
  toucherDernierMessage,
  ecrireEtat,
  lirePlafondLinkedIn,
  enqueueReleveLinkedIn,
  lireEtat,
  rattacher,
  REQUETES_PAR_RELEVE,
  tracerRequeteMessagerie,
  traiterReleveLinkedIn,
  urlConversations,
  recordInboundReply,
  exclureApresReponse,
  nePlusContacter,
  poserExclusion,
  enrollContact,
  inscrireContact,
  reclamerProchaineAction,
  enfilerReponseLinkedIn,
  marquerReponseEnvoyee,
  signalerEchecReponse,
  repondreAuFil,
  ErreurReponseImpossible,
  reparerLignesCoincees,
  regler,
  prochainEnvoiLinkedIn,
  rejouerClassement,
  notifierReponseEntrante,
  balayerReponsesNonNotifiees,
  listerFils,
  importerCsv,
  ajouterDepuisListe,
} from './_releve-linkedin-bundle.mjs';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pool.query(sql, params);

let failures = 0;
function check(label, cond, extra = '') {
  console.log(`  ${cond ? 'OK  ' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
}

// Chaque section tourne dans son propre `try` : une exception dans l'une n'emporte pas les suivantes.
async function jouer(...sections) {
  for (const section of sections) {
    try {
      await section();
    } catch (e) {
      check(`section ${section.name} : exception, ses contrôles n'ont PAS été joués`, false, String(e?.message ?? e));
    }
  }
}
const erreur = async (promesse) => {
  try {
    await promesse;
    return null;
  } catch (e) {
    return e;
  }
};

const ORG_A = '00000000-0000-0000-0000-0000000000a1';
const ORG_B = '00000000-0000-0000-0000-0000000000b1';
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const msg = (expediteurUrn, expediteurUrl) => ({
  conversationUrn: 'urn:li:msg_conversation:c',
  messageUrn: 'urn:li:msg_message:m',
  expediteurUrn,
  expediteurUrl,
  texte: 'bonjour',
  recuLe: new Date(),
});

async function fixtures() {
  await q(`insert into organizations (id, name, slug) values ($1, 'Org A', 'org-a'), ($2, 'Org B', 'org-b')`, [ORG_A, ORG_B]);
  // `created_at` explicite : « le plus ancien » doit se lire, pas dépendre de l'ordre d'insertion.
  const c = (n, org, email, provider, url, jour) =>
    q(
      `insert into contacts (id, organization_id, email, linkedin_provider_id, linkedin_url, created_at)
       values ($1, $2, $3, $4, $5, now() - make_interval(days => $6))`,
      [id(n), org, email, provider, url, jour],
    );
  await c(1, ORG_A, 'nu@example.test', 'ACoAAurnnu', null, 1);
  await c(2, ORG_A, 'pref@example.test', 'urn:li:fsd_profile:ACoAAurnpref', null, 1);
  await c(3, ORG_A, 'mini@example.test', 'urn:li:fs_miniProfile:ACoAAurnmini', null, 1);
  await c(4, ORG_A, 'url@example.test', null, 'https://www.linkedin.com/in/jeanne-dupont/', 1);
  await c(5, ORG_A, 'trunc1@example.test', null, 'https://www.linkedin.com/in/', 1);
  await c(6, ORG_A, 'trunc2@example.test', null, 'https://www.linkedin.com/in', 1);
  await c(7, ORG_A, 'double-recent@example.test', 'ACoAAdouble', null, 1);
  await c(8, ORG_A, 'double-ancien@example.test', 'ACoAAdouble', null, 30);
  await c(9, ORG_A, 'paul1@example.test', null, 'https://www.linkedin.com/in/paul-martin', 1);
  await c(10, ORG_A, 'paul2@example.test', null, 'https://www.linkedin.com/in/paul-martin/', 1);
  await c(11, ORG_A, 'mixte@example.test', 'ACoAAmixte', 'https://www.linkedin.com/in/autre-personne', 1);
  await c(12, ORG_A, 'autre@example.test', null, 'https://www.linkedin.com/in/mixte-url', 1);
  // Même identifiant et même URL dans une AUTRE organisation : jamais rattachés depuis A.
  await c(21, ORG_B, 'b-nu@example.test', 'ACoAAurnnu', null, 1);
  await c(22, ORG_B, 'b-url@example.test', null, 'https://www.linkedin.com/in/seulement-b', 1);
  // Plage d'envoi ouverte en permanence pour l'organisation du passage complet : posée ICI, avant toute section, pour que
  // le verdict ne dépende ni de l'heure du poste ni de l'ordre des sections (le harnais a déjà été rouge à 8 h 35 et vert
  // à 14 h sans changement de code). Le contrôle 150a pose sa propre fenêtre restreinte, sur son organisation.
  await q(
    `insert into linkedin_settings (organization_id, send_from_hour, send_to_hour, send_days, timezone)
     values ($1, 0, 24, '{1,2,3,4,5,6,7}', 'Europe/Paris')`,
    [ORG_A],
  );
}

async function rattachementParUrn() {
  const a = await rattacher(pool, ORG_A, msg('ACoAAurnnu', null));
  check('10 URN nu rattache le contact', a?.contactId === id(1) && a.par === 'urn' && a.ambigu === false, JSON.stringify(a));
  const b = await rattacher(pool, ORG_A, msg('ACoAAurnpref', null));
  check('11 un contact dont l identifiant est stocke prefixe fsd_profile est retrouve', b?.contactId === id(2), JSON.stringify(b));
  const c = await rattacher(pool, ORG_A, msg('ACoAAurnmini', null));
  check('12 un contact dont l identifiant est stocke prefixe fs_miniProfile est retrouve', c?.contactId === id(3), JSON.stringify(c));
  const d = await rattacher(pool, ORG_A, msg('ACoAAdouble', null));
  check('13 deux contacts pour le meme URN : le plus ancien, et le cas est signale', d?.contactId === id(8) && d.ambigu === true, JSON.stringify(d));
  const e = await rattacher(pool, ORG_A, msg('ACoAAinconnu', null));
  check('14 URN inconnu et aucune URL : rien', e === null, JSON.stringify(e));
}

async function rattachementParUrl() {
  const a = await rattacher(pool, ORG_A, msg('ACoAAinconnu', 'https://www.linkedin.com/in/jeanne-dupont'));
  check('15 repli par URL : l URL stockee avec une barre finale est retrouvee', a?.contactId === id(4) && a.par === 'url', JSON.stringify(a));
  const b = await rattacher(pool, ORG_A, msg('ACoAAinconnu', 'linkedin.com/in/Jeanne-Dupont/?trk=x'));
  check('16 la meme adresse sous une autre graphie (sans schema, casse, parametre) est retrouvee', b?.contactId === id(4), JSON.stringify(b));

  // Témoin : la requête naïve (sans `normaliserUrlProfil`) attraperait DEUX contacts pour une URL dégénérée.
  // Sans lui, le contrôle 20 ne prouverait rien : la fixture doit pouvoir faire échouer la faute.
  const temoin = await q(
    `select count(*)::int n from contacts where organization_id = $1
        and app.url_linkedin_normalisee(linkedin_url) = app.url_linkedin_normalisee($2)`,
    [ORG_A, 'https://www.linkedin.com/in/'],
  );
  check('19 témoin : la comparaison brute rattacherait les deux URL tronquees a un inconnu', temoin.rows[0].n === 2, `n=${temoin.rows[0].n}`);
  for (const url of ['https://www.linkedin.com/in/', 'https://www.linkedin.com/in', 'https://example.com/in/jeanne-dupont', 'https://www.linkedin.com/company/acme', '   ']) {
    const r = await rattacher(pool, ORG_A, msg('ACoAAinconnu', url));
    check(`20 une URL qui ne designe pas un profil ne rattache rien : ${JSON.stringify(url)}`, r === null, JSON.stringify(r));
  }
  const amb = await rattacher(pool, ORG_A, msg('ACoAAinconnu', 'https://www.linkedin.com/in/paul-martin'));
  check('21 une URL portee par deux contacts est refusee (pas « le plus ancien »)', amb === 'url_ambigue', JSON.stringify(amb));
}

async function prioriteEtOrganisation() {
  const a = await rattacher(pool, ORG_A, msg('ACoAAmixte', 'https://www.linkedin.com/in/mixte-url'));
  check('22 l URN prime sur l URL quand ils designent deux contacts', a?.contactId === id(11) && a.par === 'urn', JSON.stringify(a));
  const b = await rattacher(pool, ORG_B, msg('ACoAAurnnu', null));
  check('25a l URN est cherche dans l organisation du passage seulement (B)', b?.contactId === id(21), JSON.stringify(b));
  const c = await rattacher(pool, ORG_A, msg('ACoAAinconnu', 'https://www.linkedin.com/in/seulement-b'));
  check('25b une URL d un contact d une autre organisation ne rattache rien', c === null, JSON.stringify(c));
  const d = await rattacher(pool, ORG_B, msg('ACoAAinconnu', 'https://www.linkedin.com/in/seulement-b'));
  check('25c la meme URL est retrouvee dans SA organisation', d?.contactId === id(22), JSON.stringify(d));
}

async function etat() {
  await q(`insert into linkedin_server_sessions (organization_id, status) values ($1, 'active')`, [ORG_A]);
  const vide = await lireEtat(pool, ORG_A);
  check('29 la session neuve a un curseur et un compte nuls', vide.curseur === null && vide.compteUrn === null, JSON.stringify(vide));
  const t = new Date('2026-10-13T08:00:00Z');
  await ecrireEtat(pool, ORG_A, 'urn:li:fsd_profile:ACoAAmoi', t);
  const e1 = await lireEtat(pool, ORG_A);
  check('30a ecrire un curseur le pose, avec le compte', e1.curseur?.getTime() === t.getTime() && e1.compteUrn === 'urn:li:fsd_profile:ACoAAmoi', JSON.stringify(e1));
  await ecrireEtat(pool, ORG_A, 'urn:li:fsd_profile:ACoAAautre', null);
  const e2 = await lireEtat(pool, ORG_A);
  check('30b un curseur nul ne touche PAS le curseur (changement de compte), le compte change', e2.curseur?.getTime() === t.getTime() && e2.compteUrn === 'urn:li:fsd_profile:ACoAAautre', JSON.stringify(e2));
  const org = await erreur(ecrireEtat(pool, ORG_B, 'x', new Date()));
  const autre = await q(`select count(*)::int n from linkedin_server_sessions where organization_id = $1`, [ORG_B]);
  check('31 ecrire l etat d une organisation sans session ne cree rien ET leve : le passage ne se croit pas reussi',
    org !== null && org.name === 'SessionDisparue' && autre.rows[0].n === 0, String(org?.message));
  await q(`update linkedin_server_sessions set releve_curseur_at = null, releve_compte_urn = null where organization_id = $1`, [ORG_A]);
}

async function trace() {
  const avant = await compterRequetesLinkedIn({ ex: pool, organisationId: ORG_A }, new Date(Date.now() - 3_600_000));
  await tracerRequeteMessagerie({ ex: pool, organisationId: ORG_A });
  const l = (await q(`select kind, source_run_id, action_queue_id, post_id from linkedin_requetes where organization_id = $1 and kind = 'messagerie'`, [ORG_A])).rows;
  check('40 la trace de messagerie passe la contrainte d origine : kind messagerie, aucune origine',
    l.length === 1 && l[0].source_run_id === null && l[0].action_queue_id === null && l[0].post_id === null, JSON.stringify(l));
  const apres = await compterRequetesLinkedIn({ ex: pool, organisationId: ORG_A }, new Date(Date.now() - 3_600_000));
  check('41 elle compte dans le budget de l heure des autres canaux', apres === avant + 1, `${avant} -> ${apres}`);
  const sans = await erreur(q(`insert into linkedin_requetes (organization_id) values ($1)`, [ORG_A]));
  check('42 sens inverse : une trace sans nature ET sans origine reste refusee par la contrainte', sans !== null && /une_origine/.test(String(sans.message)), String(sans?.message));
  // Chaque nature de collecte exige UNE origine ; le refus doit venir de la contrainte d'origine, pas d'ailleurs.
  for (const kind of ['profil', 'fiche']) {
    const nommee = await erreur(q(`insert into linkedin_requetes (organization_id, kind) values ($1, $2)`, [ORG_A, kind]));
    check(`43 sens inverse : une trace de ${kind} sans origine reste refusee, par linkedin_requetes_une_origine`,
      nommee !== null && /linkedin_requetes_une_origine/.test(String(nommee.message)), String(nommee?.message));
  }
}

async function passageComplet() {
  const MOI = 'urn:li:fsd_profile:ACoAAmoi';
  const maintenant = Date.now();
  const recu = maintenant + 1000; // après le curseur « maintenant » du premier passage
  const conv = (idm, de, url, quand) => ({
    entityUrn: `urn:li:msg_conversation:c-${idm}`,
    lastActivityAt: quand,
    groupChat: false,
    conversationParticipants: [
      { hostIdentityUrn: MOI, participantType: { member: { profileUrl: 'https://www.linkedin.com/in/moi' } } },
      { hostIdentityUrn: `urn:li:fsd_profile:${de}`, participantType: { member: { profileUrl: url } } },
    ],
    messages: { elements: [{ entityUrn: `urn:li:msg_message:${idm}`, deliveredAt: quand, sender: { hostIdentityUrn: `urn:li:fsd_profile:${de}` }, body: { text: `message ${idm}` } }] },
  });
  let corps = { data: { messengerConversationsX: { elements: [] } } };
  const pilote = {
    aller: async () => undefined,
    url: async () => 'https://www.linkedin.com/feed/',
    saisir: async () => undefined,
    presserEntree: async () => undefined,
    texte: async () => '',
    attendre: async () => true,
    effacerCookies: async () => undefined,
    fermer: async () => undefined,
    requete: async (u) => {
      if (u === 'https://www.linkedin.com/voyager/api/me') {
        return { statut: 200, corps: JSON.stringify({ data: { '*miniProfile': 'urn:li:fs_miniProfile:ACoAAmoi' }, included: [{ entityUrn: 'urn:li:fs_miniProfile:ACoAAmoi', publicIdentifier: 'moi' }] }) };
      }
      if (u === urlConversations(MOI, 20)) return { statut: 200, corps: JSON.stringify(corps) };
      throw new Error(`requete non prevue : ${u}`);
    },
  };
  const deps = { pool, env: { JAY_REACH_LINKEDIN: '1' }, ouvrirNavigateur: async () => pilote, releverSortie: async () => ({ ip: '203.0.113.7' }) };

  // Passage 1 : curseur nul = maintenant, boîte vide. Pose le curseur et le compte.
  await traiterReleveLinkedIn(deps, { organizationId: ORG_A });
  const e1 = await lireEtat(pool, ORG_A);
  check('50 premier passage : le compte est pose, le curseur vaut maintenant', e1.compteUrn === MOI && e1.curseur !== null && Math.abs(e1.curseur.getTime() - maintenant) < 60_000, JSON.stringify(e1));
  // Comparé par la base : l'horloge de la VM Docker peut différer de celle du poste.
  const libre = (await q(`select (lock_until is null or lock_until <= now()) as libre from linkedin_server_sessions where organization_id = $1`, [ORG_A])).rows[0].libre;
  check('51 le verrou est rendu en fin de passage', libre === true);

  // Passage 2 : deux réponses, l'une rattachée par URN, l'autre par URL seulement.
  corps = { data: { messengerConversationsX: { elements: [conv('m1', 'ACoAAurnnu', 'https://www.linkedin.com/in/x', recu), conv('m2', 'ACoAAnouveau', 'https://www.linkedin.com/in/jeanne-dupont', recu + 1), conv('m3', 'ACoAAinconnu', 'https://www.linkedin.com/in/personne', recu + 2), conv('m4', 'ACoAAinconnu2', 'https://www.linkedin.com/in/', recu + 3)] } } };
  await traiterReleveLinkedIn(deps, { organizationId: ORG_A });
  const msgs = (await q(`select m.provider_message_id, t.contact_id, t.channel from thread_messages m join threads t on t.id = m.thread_id where t.organization_id = $1 order by m.provider_message_id`, [ORG_A])).rows;
  check('52 les deux réponses rattachées sont enregistrées sur le canal linkedin_message, les inconnues et la dégénérée NON',
    msgs.length === 2 && msgs[0].contact_id === id(1) && msgs[1].contact_id === id(4) && msgs.every((m) => m.channel === 'linkedin_message'), JSON.stringify(msgs));
  const urn = (await q(`select linkedin_provider_id from contacts where id = $1`, [id(4)])).rows[0].linkedin_provider_id;
  check('53 le contact rattaché par URL a désormais son URN (chemin principal)', urn === 'ACoAAnouveau', String(urn));
  const notifs = (await q(`select count(*)::int n from notifications where organization_id = $1`, [ORG_A])).rows[0].n;
  const orphelins = (await q(`select count(*)::int n from threads where organization_id = $1 and contact_id is null`, [ORG_A])).rows[0].n;
  check('54 aucun fil sans contact : un message inconnu n est jamais stocké', orphelins === 0);
  const e2 = await lireEtat(pool, ORG_A);
  check('55 le curseur n a pas reculé et a avancé après le succès', e2.curseur.getTime() >= e1.curseur.getTime(), JSON.stringify(e2));

  // Passage 3 : même charge utile (la marge fait relire) — aucun doublon.
  await q(`update linkedin_server_sessions set releve_curseur_at = $2 where organization_id = $1`, [ORG_A, new Date(maintenant)]);
  await traiterReleveLinkedIn(deps, { organizationId: ORG_A });
  const n = (await q(`select count(*)::int n from thread_messages m join threads t on t.id = m.thread_id where t.organization_id = $1`, [ORG_A])).rows[0].n;
  check('56 rejouer les mêmes messages n en crée aucun de plus', n === 2, `n=${n}`);
  void notifs;

  // Le producteur, sur la vraie base : une session active, un job, la cadence réglée.
  const envois = [];
  const boss = { send: async (...a) => (envois.push(a), 'job') };
  const deposes = await enqueueReleveLinkedIn(boss, pool);
  check('57 le producteur depose un job par organisation a session active, cadence par defaut 30 min',
    deposes === 1 && envois[0][2].singletonKey === ORG_A && envois[0][2].singletonSeconds === 1800, JSON.stringify(envois));
}

// Tâche 5 : résolution des URN manquants. Fixtures propres à la section, posées APRÈS le passage complet :
// avant, le passage aurait tenté de les résoudre sur un pilote qui n'a pas de profils à rendre.
async function resolutionDesUrn() {
  const jour = (n) => `now() - make_interval(days => ${n})`;
  const contact = (n, org, provider, url) =>
    q(`insert into contacts (id, organization_id, email, linkedin_provider_id, linkedin_url) values ($1, $2, $3, $4, $5)`, [id(n), org, `r${n}@example.test`, provider, url]);
  const profil = (slug) => `https://www.linkedin.com/in/${slug}`;
  // `quand` est une expression SQL : l'ancienneté se lit dans la base, pas dans l'horloge du poste.
  const action = (n, org, contactId, kind, statut, quand) =>
    q(
      `insert into linkedin_action_queue (id, organization_id, contact_id, linkedin_url, kind, status, sent_at)
       values ($1, $2, $3, 'https://www.linkedin.com/in/x', $4, $5, ${quand})`,
      [id(n), org, id(contactId), kind, statut],
    );
  await contact(100, ORG_A, null, profil('recent'));        // envoi parti il y a 1 jour
  await contact(101, ORG_A, null, profil('ancien'));        // deux envois partis : invitation il y a 9 j, message il y a 5 j
  await contact(102, ORG_A, 'ACoAAdejaposee', profil('urn-deja-posee')); // a deja son URN
  await contact(103, ORG_A, null, profil('jamais-ecrit'));  // aucun envoi
  await contact(104, ORG_A, null, profil('en-attente'));    // seul envoi : statut failed, malgré un sent_at
  await contact(105, ORG_A, null, '   ');                   // pas d adresse
  await contact(106, ORG_A, '', profil('valeur-vide'));     // valeur non nulle : hors critere
  await contact(107, ORG_A, null, profil('envoi-autre-org'));// la seule action qui le vise appartient a l organisation B
  await contact(108, ORG_B, null, profil('chez-b'));        // envoi parti, mais dans B
  await contact(109, ORG_A, null, profil('introuvable'));   // envoi parti il y a 12 h, profil inexistant (404)
  await contact(110, ORG_A, null, profil('dix-jours'));     // envoi parti il y a 10 j
  await action(100, ORG_A, 100, 'message', 'sent', jour(1));
  await action(101, ORG_A, 101, 'invite', 'sent', jour(9));
  await action(102, ORG_A, 101, 'message', 'sent', jour(5));
  await action(103, ORG_A, 102, 'message', 'sent', jour(1));
  // `sent_at` renseigné malgré le statut : seul le statut peut l'écarter (sans lui, `sent_at is not null` suffirait).
  await action(104, ORG_A, 104, 'message', 'failed', jour(1));
  await action(105, ORG_A, 105, 'message', 'sent', jour(1));
  await action(106, ORG_A, 106, 'message', 'sent', jour(1));
  await action(107, ORG_B, 107, 'message', 'sent', jour(1));
  await action(108, ORG_B, 108, 'message', 'sent', jour(1));
  await action(109, ORG_A, 109, 'message', 'sent', `now() - interval '12 hours'`);
  await action(110, ORG_A, 110, 'message', 'sent', jour(10));

  const lus = await contactsSansUrn(pool, ORG_A, 20);
  check('60 candidats : sans URN, avec un envoi parti, le dernier envoi d abord, chacun UNE fois (deux envois = une ligne)',
    JSON.stringify(lus.map((l) => l.id)) === JSON.stringify([id(109), id(100), id(101), id(110)]), JSON.stringify(lus.map((l) => l.id.slice(-3))));
  const exclus = new Set(lus.map((l) => l.id));
  check('61 exclus : URN deja pose, valeur vide non nulle, aucun envoi, seul envoi en echec',
    ![id(102), id(106), id(103), id(104)].some((x) => exclus.has(x)));
  check('62 exclus : l action qui vise le contact appartient a une AUTRE organisation ; et le contact d une autre organisation',
    !exclus.has(id(107)) && !exclus.has(id(108)));
  const deB = await contactsSansUrn(pool, ORG_B, 20);
  check('62b depuis B : seulement SES contacts', JSON.stringify(deB.map((l) => l.id)) === JSON.stringify([id(108)]), JSON.stringify(deB));
  const borne = await contactsSansUrn(pool, ORG_A, 2);
  check('63 la limite borne la lecture, les plus recents restent', JSON.stringify(borne.map((l) => l.id)) === JSON.stringify([id(109), id(100)]));
  // 64 est le temoin de 61 : sans le critere `is null`, la fixture ramenerait bien 102 et 106.
  const temoin = await q(`select count(*)::int n from contacts where organization_id = $1 and id = any($2::uuid[]) and linkedin_provider_id is not null`, [ORG_A, [id(102), id(106)]]);
  check('64 temoin : les deux contacts exclus ont bien une valeur non nulle (la fixture saurait les ramener)', temoin.rows[0].n === 2);

  // Un passage sur la vraie base.
  const MOI = 'urn:li:fsd_profile:ACoAAmoi';
  const demandes = [];
  const profils = {
    recent: 'ACoAAurnrecent',
    ancien: 'ACoAAurnancien',
    'dix-jours': 'ACoAAurndix',
  };
  const pilote = {
    aller: async () => undefined,
    url: async () => 'https://www.linkedin.com/feed/',
    saisir: async () => undefined,
    presserEntree: async () => undefined,
    texte: async () => '',
    attendre: async () => true,
    effacerCookies: async () => undefined,
    fermer: async () => undefined,
    requete: async (u) => {
      if (u === 'https://www.linkedin.com/voyager/api/me') {
        return { statut: 200, corps: JSON.stringify({ data: { '*miniProfile': 'urn:li:fs_miniProfile:ACoAAmoi' }, included: [{ entityUrn: 'urn:li:fs_miniProfile:ACoAAmoi', publicIdentifier: 'moi' }] }) };
      }
      if (u === urlConversations(MOI, 20)) return { statut: 200, corps: JSON.stringify({ data: { messengerConversationsX: { elements: [] } } }) };
      const slug = /memberIdentity=(.+)$/.exec(u)?.[1];
      if (slug === undefined) throw new Error(`requete non prevue : ${u}`);
      demandes.push(slug);
      if (!(slug in profils)) return { statut: 404, corps: '{}' };
      return { statut: 200, corps: JSON.stringify({ elements: [{ entityUrn: `urn:li:fsd_profile:${profils[slug]}`, publicIdentifier: slug }] }) };
    },
  };
  const deps = { pool, env: { JAY_REACH_LINKEDIN: '1' }, ouvrirNavigateur: async () => pilote, releverSortie: async () => ({ ip: '203.0.113.7' }) };
  const urnDe = async (n) => (await q(`select linkedin_provider_id from contacts where id = $1`, [id(n)])).rows[0].linkedin_provider_id;
  const unJourAvant = async () => {
    await q(`update linkedin_server_sessions set releve_curseur_at = now() - interval '2 days', releve_compte_urn = $2 where organization_id = $1`, [ORG_A, MOI]);
  };
  const curseurAvance = async () => (await q(`select releve_curseur_at > now() - interval '1 hour' as ok from linkedin_server_sessions where organization_id = $1`, [ORG_A])).rows[0].ok;
  const traces = async () => (await q(`select count(*)::int n from linkedin_requetes where organization_id = $1`, [ORG_A])).rows[0].n;

  // Budget épuisé : exactement les deux requêtes de la relève restent. Aucune résolution, aucune erreur.
  const plafond = await lirePlafondLinkedIn({ ex: pool, organisationId: ORG_A }, 'linkedin_requetes_par_heure');
  const deja = await compterRequetesLinkedIn({ ex: pool, organisationId: ORG_A }, new Date(Date.now() - 3_600_000));
  await q(`insert into linkedin_requetes (organization_id, kind) select $1, 'messagerie' from generate_series(1, $2::int)`, [ORG_A, plafond - REQUETES_PAR_RELEVE - deja]);
  await unJourAvant();
  const avantBudget = await traces();
  const sansBudget = await erreur(traiterReleveLinkedIn(deps, { organizationId: ORG_A }));
  check('65 budget epuise apres la releve : le passage REUSSIT, le curseur avance, aucune resolution',
    sansBudget === null && demandes.length === 0 && (await curseurAvance()) && (await urnDe(100)) === null && (await traces()) === avantBudget + REQUETES_PAR_RELEVE,
    `${sansBudget?.message ?? ''} demandes=${demandes.length}`);
  await q(`delete from linkedin_requetes where organization_id = $1`, [ORG_A]);

  // Premier passage libre : quatre candidats, trois résolutions (109 d abord, introuvable, puis 100 et 101).
  await unJourAvant();
  const avant = await traces();
  const e1 = await erreur(traiterReleveLinkedIn(deps, { organizationId: ORG_A }));
  check('66 trois resolutions au plus : 109 (404), 100 et 101 ; 110 n est pas touche',
    JSON.stringify(demandes) === JSON.stringify(['introuvable', 'recent', 'ancien']) && (await urnDe(110)) === null, JSON.stringify(demandes));
  check('67 une resolution qui echoue (404) n emporte pas le passage : il reussit et son curseur avance',
    e1 === null && (await curseurAvance()), String(e1?.message));
  check('68 les URN resolus sont memorises sous leur forme nue, sur les bons contacts ; l echec ne laisse rien',
    (await urnDe(100)) === 'ACoAAurnrecent' && (await urnDe(101)) === 'ACoAAurnancien' && (await urnDe(109)) === null,
    `${await urnDe(100)} ${await urnDe(101)} ${await urnDe(109)}`);
  check('69 chaque resolution est tracee : les requetes de la releve + 3 resolutions', (await traces()) === avant + REQUETES_PAR_RELEVE + 3, `${avant} -> ${await traces()}`);
  const autres = await q(`select count(*)::int n from contacts where organization_id = $1 and id = any($2::uuid[]) and linkedin_provider_id is distinct from $3`, [ORG_A, [id(102)], 'ACoAAdejaposee']);
  check('70 un contact qui avait deja un URN n est ni resolu ni modifie', autres.rows[0].n === 0 && !demandes.includes('urn-deja-posee'));
  const bB = await urnDe(108);
  check('71 le contact de l autre organisation n est pas touche', bB === null);

  // La mémoire de l'échec définitif : 109 (404) est daté, un échec passager ne date rien.
  const tentee = async (n) => (await q(`select urn_tentee_le is not null as d from contacts where id = $1`, [id(n)])).rows[0].d;
  check('72 le profil introuvable est DATE ; les contacts resolus et le contact non tente ne le sont pas',
    (await tentee(109)) === true && (await tentee(100)) === false && (await tentee(101)) === false && (await tentee(110)) === false);

  // Second passage : 109 ne revient PAS (c'est le contrôle qui prouve la fin de la famine), 110 se résout.
  demandes.length = 0;
  await unJourAvant();
  const e2 = await erreur(traiterReleveLinkedIn(deps, { organizationId: ORG_A }));
  check('73 un contact introuvable ne revient pas au passage suivant ; un contact resolu non plus ; le suivant passe',
    e2 === null && JSON.stringify(demandes) === JSON.stringify(['dix-jours']) && (await urnDe(110)) === 'ACoAAurndix', JSON.stringify(demandes));

  // Passé sept jours, il peut revenir (le profil a pu réapparaître).
  await q(`update contacts set urn_tentee_le = now() - interval '8 days' where id = $1`, [id(109)]);
  const revenus = await contactsSansUrn(pool, ORG_A, 20);
  check('74 sept jours apres, le contact introuvable redevient candidat', JSON.stringify(revenus.map((l) => l.id)) === JSON.stringify([id(109)]), JSON.stringify(revenus.map((l) => l.id.slice(-3))));
  await q(`update contacts set urn_tentee_le = now() - interval '6 days' where id = $1`, [id(109)]);
  const encore = await contactsSansUrn(pool, ORG_A, 20);
  check('75 six jours apres, non', encore.length === 0, JSON.stringify(encore.map((l) => l.id.slice(-3))));

  // Une adresse qui n'est pas une page de profil est datée par le passage, sans requête vers LinkedIn.
  await contact(111, ORG_A, null, 'https://www.linkedin.com/company/page-entreprise');
  await action(111, ORG_A, 111, 'message', 'sent', `now() - interval '1 hour'`);
  await q(`update contacts set urn_tentee_le = null where id = $1`, [id(109)]);
  demandes.length = 0;
  await unJourAvant();
  await traiterReleveLinkedIn(deps, { organizationId: ORG_A });
  check('76 une adresse qui n est pas une page de profil est datee et jamais interrogee',
    (await tentee(111)) === true && !demandes.includes('') && demandes.length === 1 && demandes[0] === 'introuvable', JSON.stringify(demandes));
  check('77 isolement : la date ne touche aucun contact de l autre organisation', (await tentee(108)) === false);

  // Le plafond hebdomadaire de visites de profil (decision produit, 27/10) : les resolutions de ce passage SONT des visites.
  const ctxA = { ex: pool, organisationId: ORG_A };
  const septJours = () => new Date(Date.now() - 7 * 24 * 3_600_000);
  const resolutionsTracees = async () => (await q(`select count(*)::int n from linkedin_requetes where organization_id = $1 and kind = 'resolution_profil'`, [ORG_A])).rows[0].n;
  const reglerPlafond = (n) => q(`insert into organization_settings (organization_id, key, value) values ($1, 'linkedin_visites_profil_par_semaine', to_jsonb($2::int))
                                  on conflict (organization_id, key) do update set value = excluded.value`, [ORG_A, n]);
  const dejaResolues = await resolutionsTracees();
  const visites0 = await compterVisitesProfilLinkedIn(ctxA, septJours());
  check('231 les resolutions deja faites par la releve sont tracees en resolution_profil (et non en messagerie) et comptees comme visites de profil',
    dejaResolues >= 4 && visites0 === dejaResolues, `resolutions=${dejaResolues} visites=${visites0}`);

  await contact(112, ORG_A, null, profil('plafond-a'));
  await contact(113, ORG_A, null, profil('plafond-b'));
  await contact(114, ORG_A, null, profil('plafond-c'));
  // Dernier envoi d'abord : 112, puis 113, puis 114 (l'ordre des candidats se lit, il ne depend pas du hasard).
  for (const n of [112, 113, 114]) await action(n, ORG_A, n, 'message', 'sent', jour(n - 111));
  profils['plafond-a'] = 'ACoAAplafa';
  profils['plafond-b'] = 'ACoAAplafb';
  profils['plafond-c'] = 'ACoAAplafc';

  // Plafond atteint : le passage a lieu (les messages sont releves), aucune resolution ne part.
  await reglerPlafond(visites0);
  demandes.length = 0;
  await unJourAvant();
  const avantPlafond = await traces();
  const ePlafond = await erreur(traiterReleveLinkedIn(deps, { organizationId: ORG_A }));
  check('232 plafond hebdomadaire atteint : aucune resolution ne part, la releve des messages se fait quand meme (curseur avance, aucune erreur)',
    ePlafond === null && demandes.length === 0 && (await curseurAvance()) && (await traces()) === avantPlafond + REQUETES_PAR_RELEVE && (await urnDe(112)) === null,
    `${ePlafond?.message ?? ''} demandes=${JSON.stringify(demandes)}`);

  // Il reste deux visites : deux resolutions sur trois candidats, le compte monte d'autant.
  await reglerPlafond(visites0 + 2);
  await unJourAvant();
  const ePartiel = await erreur(traiterReleveLinkedIn(deps, { organizationId: ORG_A }));
  const visites1 = await compterVisitesProfilLinkedIn(ctxA, septJours());
  check('233 il reste deux visites : exactement deux resolutions partent (sur trois candidats), le compte de la semaine atteint alors le plafond',
    ePartiel === null && demandes.length === 2 && visites1 === visites0 + 2 && (await urnDe(112)) !== null && (await urnDe(113)) !== null && (await urnDe(114)) === null,
    `demandes=${JSON.stringify(demandes)} visites=${visites1}`);

  // Le troisieme candidat attend : seul le plafond le retient (il est toujours candidat).
  demandes.length = 0;
  await unJourAvant();
  await traiterReleveLinkedIn(deps, { organizationId: ORG_A });
  check('234 plafond de nouveau atteint : le troisieme candidat, toujours sans URN, n est pas interroge', demandes.length === 0 && (await urnDe(114)) === null, JSON.stringify(demandes));

  // Fenetre glissante : des visites vieilles de huit jours ne comptent plus, la resolution reprend.
  await q(`update linkedin_requetes set requested_at = now() - interval '8 days' where organization_id = $1 and kind = 'resolution_profil'`, [ORG_A]);
  await unJourAvant();
  await traiterReleveLinkedIn(deps, { organizationId: ORG_A });
  check('235 les visites de plus de sept jours ne comptent plus : le troisieme candidat est resolu', JSON.stringify(demandes) === JSON.stringify(['plafond-c']) && (await urnDe(114)) === 'ACoAAplafc', JSON.stringify(demandes));
  await q(`delete from organization_settings where organization_id = $1 and key = 'linkedin_visites_profil_par_semaine'`, [ORG_A]);
  check('235b chaque resolution partie a laisse UNE trace resolution_profil (les trois du bloc, rien de plus)', (await resolutionsTracees()) === dejaResolues + 3, `${await resolutionsTracees()} vs ${dejaResolues + 3}`);
}

async function visitesDeProfil() {
  // La contrainte d'origine, le compte et l'index du plafond de visites, sur la vraie base.
  const ORG_V = '00000000-0000-0000-0000-0000000000f8';
  await q(`insert into organizations (id, name, slug) values ($1, 'Org V', 'org-v')`, [ORG_V]);
  const ctx = { ex: pool, organisationId: ORG_V };
  const septJours = () => new Date(Date.now() - 7 * 24 * 3_600_000);
  const visites = () => compterVisitesProfilLinkedIn(ctx, septJours());
  const heure = () => compterRequetesLinkedIn(ctx, new Date(Date.now() - 3_600_000));

  await tracerResolutionProfil(ctx);
  const l = (await q(`select kind, source_run_id, action_queue_id, post_id from linkedin_requetes where organization_id = $1`, [ORG_V])).rows;
  check('236 la trace d une resolution de la releve passe la contrainte d origine : kind resolution_profil, aucune origine',
    l.length === 1 && l[0].kind === 'resolution_profil' && l[0].source_run_id === null && l[0].action_queue_id === null && l[0].post_id === null, JSON.stringify(l));
  check('237 elle compte dans le budget de requetes de l heure ET dans le plafond de visites de profil', (await heure()) === 1 && (await visites()) === 1, `${await heure()} / ${await visites()}`);

  // Une visite de COLLECTE (kind profil, une origine : une action de la file sert d'origine valide) compte aussi.
  await q(`insert into contacts (id, organization_id, email) values ($1, $2, 'v@example.test')`, [id(990), ORG_V]);
  await q(`insert into linkedin_action_queue (id, organization_id, contact_id, linkedin_url, kind, status) values ($1, $2, $3, 'https://www.linkedin.com/in/x', 'message', 'pending')`, [id(990), ORG_V, id(990)]);
  await q(`insert into linkedin_requetes (organization_id, action_queue_id, kind) values ($1, $2, 'profil')`, [ORG_V, id(990)]);
  check('238 le compte est la collecte (profil) PLUS les resolutions de la releve', (await visites()) === 2, String(await visites()));
  // Les autres natures ne sont pas des visites.
  await tracerRequeteMessagerie(ctx);
  await q(`insert into linkedin_requetes (organization_id, action_queue_id) values ($1, $2)`, [ORG_V, id(990)]);
  check('238b paire : une requete de messagerie ou d envoi n est pas une visite de profil', (await visites()) === 2 && (await heure()) === 4, `${await visites()} / ${await heure()}`);

  // Sens inverse : la nature sans origine n'ouvre pas la porte a n'importe quelle trace.
  const deux = await erreur(q(`insert into linkedin_requetes (organization_id, kind, action_queue_id, post_id) values ($1, 'resolution_profil', $2, gen_random_uuid())`, [ORG_V, id(990)]));
  check('239 sens inverse : une resolution_profil a DEUX origines reste refusee par linkedin_requetes_une_origine',
    deux !== null && /linkedin_requetes_une_origine/.test(String(deux.message)), String(deux?.message));

  // Fenetre et isolement.
  await q(`update linkedin_requetes set requested_at = now() - interval '8 days' where organization_id = $1 and kind = 'resolution_profil'`, [ORG_V]);
  check('240 une resolution vieille de huit jours ne compte plus dans la semaine glissante', (await visites()) === 1, String(await visites()));
  await q(`insert into linkedin_requetes (organization_id, kind) select $1, 'resolution_profil' from generate_series(1, 5)`, [ORG_B]);
  check('240b isolement : les resolutions d une autre organisation ne comptent pas dans la sienne', (await visites()) === 1, String(await visites()));

  // 241. Le planificateur : la requete de compte doit pouvoir s'appuyer sur un index partiel. Meme reserve que 230 (table minuscule,
  // `enable_seqscan = off` : l'index est UTILISABLE, pas forcement choisi a volume reel). Le temoin montre POURQUOI l'index a ete ajoute :
  // sans lui, l'ancien index `linkedin_requetes_profil_idx` (kind = 'profil' seul) ne sert pas cette requete.
  const sqlCompte = `explain select count(*)::int as n from linkedin_requetes where organization_id = $1 and kind in ('profil', 'resolution_profil') and requested_at >= $2`;
  const plan = await pool.connect();
  try {
    await plan.query('begin');
    await plan.query('set local enable_seqscan = off');
    const avec = (await plan.query(sqlCompte, [ORG_V, septJours()])).rows.map((r) => r['QUERY PLAN']).join('\n');
    check('241 le plan du compte de visites utilise linkedin_requetes_visites_idx (enable_seqscan = off, table minuscule)', avec.includes('linkedin_requetes_visites_idx'), avec);
    await plan.query('drop index if exists linkedin_requetes_visites_idx');
    const sans = (await plan.query(sqlCompte, [ORG_V, septJours()])).rows.map((r) => r['QUERY PLAN']).join('\n');
    await plan.query('rollback');
    check('241b temoin : sans cet index, l ancien linkedin_requetes_profil_idx (kind = profil seul) ne sert pas la requete', !sans.includes('linkedin_requetes_profil_idx'), sans);
  } finally {
    await plan.query('rollback').catch(() => undefined);
    plan.release();
  }
}

// Tâche 6 : le message sortant entre dans le fil. Le SQL est celui de production (`assurerFil` + insertion).
async function messageSortant() {
  const ex = pool;
  const contact = (n, org) =>
    q(`insert into contacts (id, organization_id, email) values ($1, $2, $3)`, [id(n), org, `sortant${n}@example.test`]);
  await contact(200, ORG_A); // aucun fil
  await contact(201, ORG_A); // fil portant deja une reponse classee, non lue
  await contact(202, ORG_A); // fil email : ne doit pas etre confondu avec le fil LinkedIn
  await contact(203, ORG_B);
  const fils = (n, org) =>
    q(`select id, channel, is_read, classification, handled_at, last_message_at from threads where contact_id = $1 and organization_id = $2 order by channel`, [id(n), org]);
  const base = { organizationId: ORG_A, channel: 'linkedin_message', etat: 'envoye' };

  const f1 = await enregistrerMessageSortant(ex, { ...base, contactId: id(200), body: 'Bonjour 200', raw: { queue_id: 'q-200' } });
  const t1 = await fils(200, ORG_A);
  const m1 = await q(`select direction, body, provider_message_id, sent_at, raw from thread_messages where thread_id = $1`, [f1]);
  check('78 un message sortant cree le fil LinkedIn du contact, lu, sans classification',
    t1.rows.length === 1 && t1.rows[0].id === f1 && t1.rows[0].channel === 'linkedin_message' && t1.rows[0].is_read === true && t1.rows[0].classification === 'unclassified', JSON.stringify(t1.rows));
  check('79 le message est stocke en sortant, avec son corps, sa date d envoi et ses metadonnees',
    m1.rows.length === 1 && m1.rows[0].direction === 'out' && m1.rows[0].body === 'Bonjour 200' && m1.rows[0].sent_at !== null && m1.rows[0].raw.queue_id === 'q-200', JSON.stringify(m1.rows));

  const f2 = await enregistrerMessageSortant(ex, { ...base, contactId: id(200), body: 'Relance 200' });
  const t2 = await fils(200, ORG_A);
  check('80 un second message reutilise le meme fil, il n en cree pas un deuxieme', f2 === f1 && t2.rows.length === 1, JSON.stringify(t2.rows));
  const m2 = await q(`select count(*)::int as n from thread_messages where thread_id = $1`, [f1]);
  check('81 les deux messages sont dans le fil', m2.rows[0].n === 2);

  // Fil existant portant une reponse : classee human_reply, non lue, traitee.
  const fil = (await q(
    `insert into threads (organization_id, contact_id, channel, classification, is_read, handled_at, last_message_at)
     values ($1, $2, 'linkedin_message', 'human_reply', false, now() - interval '2 days', now() - interval '3 days') returning id`,
    [ORG_A, id(201)],
  )).rows[0].id;
  await q(`insert into thread_messages (thread_id, direction, body, sent_at) values ($1, 'in', 'Oui, interessé', now() - interval '3 days')`, [fil]);
  const avant = (await fils(201, ORG_A)).rows[0];
  const f3 = await enregistrerMessageSortant(ex, { ...base, contactId: id(201), body: 'Merci, je vous appelle' });
  const apres = (await fils(201, ORG_A)).rows[0];
  check('82 le dernier message du fil existant est mis a jour', f3 === fil && new Date(apres.last_message_at) > new Date(avant.last_message_at), JSON.stringify([avant.last_message_at, apres.last_message_at]));
  check('83 la classification du fil existant n est pas ecrasee', apres.classification === 'human_reply', apres.classification);
  check('84 l etat de lecture et le traitement du fil existant ne bougent pas : la reponse attend toujours l operateur',
    apres.is_read === false && String(apres.handled_at) === String(avant.handled_at) && apres.handled_at !== null, JSON.stringify(apres));

  // Le canal compte : un fil email du meme contact n est ni reutilise ni touche.
  const email = (await q(`insert into threads (organization_id, contact_id, channel, is_read) values ($1, $2, 'email', false) returning id`, [ORG_A, id(202)])).rows[0].id;
  const f4 = await enregistrerMessageSortant(ex, { ...base, contactId: id(202), body: 'Bonjour 202' });
  const t4 = await fils(202, ORG_A);
  check('85 un fil email du meme contact n est pas reutilise : un fil LinkedIn distinct est cree',
    f4 !== email && t4.rows.length === 2 && t4.rows.find((r) => r.id === email).is_read === false, JSON.stringify(t4.rows));

  // « en cours d envoi » : la meme ecriture, sans date d envoi, marquee.
  const f5 = await enregistrerMessageSortant(ex, { ...base, contactId: id(200), body: 'Reponse saisie', etat: 'en_cours', raw: { queue_id: 'q-x' } });
  const m5 = (await q(`select sent_at, raw, direction from thread_messages where thread_id = $1 and body = 'Reponse saisie'`, [f5])).rows[0];
  check('87 un message en cours d envoi n a pas de date d envoi et porte son etat, en sortant',
    f5 === f1 && m5.sent_at === null && m5.raw.etat === 'en_cours' && m5.raw.queue_id === 'q-x' && m5.direction === 'out', JSON.stringify(m5));
  const m6 = (await q(`select raw from thread_messages where thread_id = $1 and body = 'Bonjour 200'`, [f1])).rows[0];
  check('88 un message envoye ne porte pas l etat en_cours', m6.raw.etat === undefined, JSON.stringify(m6.raw));

  // Le filtre d'organisation de la mise a jour du dernier message : le SQL de production, appele avec
  // le fil d'ORG_A et l'organisation ORG_B. Aucune ligne touchee, date inchangee ; avec la bonne organisation, une.
  const avantB = (await q(`select last_message_at from threads where id = $1`, [fil])).rows[0].last_message_at;
  await q(`select pg_sleep(0.01)`);
  const autre = await toucherDernierMessage(ex, ORG_B, fil);
  const apresB = (await q(`select last_message_at from threads where id = $1`, [fil])).rows[0].last_message_at;
  check('89 la mise a jour du dernier message d un fil ne touche rien pour une autre organisation', autre === 0 && String(avantB) === String(apresB), `${autre} ligne(s)`);
  const propre = await toucherDernierMessage(ex, ORG_A, fil);
  const apresA = (await q(`select last_message_at from threads where id = $1`, [fil])).rows[0].last_message_at;
  check('90 pour la bonne organisation elle touche exactement le fil', propre === 1 && new Date(apresA) > new Date(avantB), `${propre} ligne(s)`);

  // Le chemin email SalesBlink passe par la meme fonction : sa forme d'appel (canal email, raw avec l'objet),
  // relue en base. Le fil email du contact 202 existe deja : il est reutilise, jamais duplique.
  const fe = await enregistrerMessageSortant(ex, {
    organizationId: ORG_A, contactId: id(202), channel: 'email', body: 'Corps email', etat: 'envoye',
    raw: { action_id: 'act-1', mode: 'sequence', subject: 'Objet email' },
  });
  const me = (await q(`select direction, body, raw ->> 'subject' as objet, raw ->> 'action_id' as action, sent_at from thread_messages where thread_id = $1 and body = 'Corps email'`, [fe])).rows[0];
  check('91 chemin email : meme fil email reutilise, message sortant avec son objet et son action relus en base',
    fe === email && me.direction === 'out' && me.objet === 'Objet email' && me.action === 'act-1' && me.sent_at !== null, JSON.stringify(me));
}

// Tâche 7 : le SQL de production de l'exclusion automatique, exécuté. La paire différentielle (92 a 96) joue
// DEUX contacts identiques (meme email, meme profil, aucune inscription) que seule la reponse distingue :
// « human_reply » exclut, « auto_absence » non. Sans elle, un controle vert prouverait seulement que le code
// ecrit quelque chose.
async function exclusionSurReponse() {
  const org = ORG_A;
  const contact = async (n, email, url, provider = null) =>
    q(`insert into contacts (id, organization_id, email, linkedin_url, linkedin_provider_id) values ($1, $2, $3, $4, $5)`, [id(n), org, email, url, provider]);
  const etat = async (n) => (await q(`select status from contacts where id = $1`, [id(n)])).rows[0].status;
  const supp = async (scope, valeur) =>
    (await q(`select reason, origin::text as origin, value from suppressions where organization_id = $1 and scope = $2::suppression_scope and lower(value) = lower($3)`, [org, scope, valeur])).rows;

  const humaine = 'Bonjour, merci pour votre message, on se rappelle la semaine prochaine.';
  const absence = 'Je suis actuellement en conges, de retour le 20.';

  // La paire : meme etat de depart, une seule difference, la reponse.
  await contact(300, 'paire-humain@example.test', 'https://www.linkedin.com/in/paire-humain/');
  await contact(301, 'paire-absent@example.test', 'https://www.linkedin.com/in/paire-absent/');
  const rh = await recordInboundReply(pool, org, { contactId: id(300), channel: 'linkedin_message', body: humaine });
  const ra = await recordInboundReply(pool, org, { contactId: id(301), channel: 'linkedin_message', body: absence });
  check('92 la paire : les deux reponses sont enregistrees, classees differemment',
    rh.isNew && ra.isNew && rh.classification === 'human_reply' && ra.classification === 'auto_absence', JSON.stringify([rh.classification, ra.classification]));

  check('93 human_reply : contact do_not_contact, suppression email reconnaissable (reponse_recue, api)',
    (await etat(300)) === 'do_not_contact' && JSON.stringify(await supp('email', 'paire-humain@example.test')) ===
      JSON.stringify([{ reason: 'reponse_recue', origin: 'api', value: 'paire-humain@example.test' }]),
    JSON.stringify(await supp('email', 'paire-humain@example.test')));
  const sl = await supp('linkedin', 'https://www.linkedin.com/in/paire-humain');
  check('94 human_reply : une suppression linkedin sur l adresse REELLE du contact, forme normalisee, reponse_recue / api',
    sl.length === 1 && sl[0].reason === 'reponse_recue' && sl[0].origin === 'api' && sl[0].value === 'https://www.linkedin.com/in/paire-humain', JSON.stringify(sl));
  const aucune = (await q(`select count(*)::int as n from suppressions where organization_id = $1 and lower(value) in ('paire-absent@example.test', 'https://www.linkedin.com/in/paire-absent', 'https://www.linkedin.com/in/paire-absent/')`, [org])).rows[0].n;
  check('95 auto_absence, meme etat de depart : contact reste actif et AUCUNE suppression', (await etat(301)) === 'active' && aucune === 0, `${await etat(301)}, ${aucune} suppression(s)`);

  // Le contrat de bout en bout : une autre campagne, la meme personne. Le contact exclu ne s'inscrit pas,
  // son jumeau non exclu s'inscrit (sans quoi le refus pourrait venir d'ailleurs : campagne, plafond).
  const campB = (await q(`insert into campaigns (organization_id, name, status) values ($1, 'Autre campagne', 'active') returning id`, [org])).rows[0].id;
  const refus = await enrollContact(pool, { organizationId: org, campaignId: campB, contactId: id(300), signalId: null });
  const accepte = await enrollContact(pool, { organizationId: org, campaignId: campB, contactId: id(301), signalId: null });
  check('96 une reponse humaine sur un canal empeche l inscription dans une autre campagne ; le jumeau, lui, s inscrit',
    refus === null && typeof accepte === 'string', JSON.stringify([refus, accepte]));
  const enrExclu = (await q(`select count(*)::int as n from enrollments where contact_id = $1`, [id(300)])).rows[0].n;
  check('97 aucune inscription n a ete creee pour le contact exclu', enrExclu === 0, String(enrExclu));

  // Le piege : un identifiant qui n'est pas un URN LinkedIn, et aucune adresse de profil.
  await contact(302, 'sans-url@example.test', null, 'fullenrich-id-0042');
  await recordInboundReply(pool, org, { contactId: id(302), channel: 'email', body: humaine });
  const fausse = (await q(`select value from suppressions where organization_id = $1 and scope = 'linkedin' and (value ilike '%fullenrich%' or value ilike '%0042%')`, [org])).rows;
  const toutes302 = (await q(`select scope::text as scope from suppressions where organization_id = $1 and (value ilike '%fullenrich%' or value ilike '%0042%' or value = 'sans-url@example.test')`, [org])).rows;
  check('98 sans adresse de profil, une reponse humaine pose l email et AUCUNE adresse LinkedIn fabriquee a partir de l identifiant',
    fausse.length === 0 && toutes302.length === 1 && toutes302[0].scope === 'email' && (await etat(302)) === 'do_not_contact', JSON.stringify([fausse, toutes302]));

  // Cas nominal d'un engageur collecte : un identifiant de membre valide, une adresse publique absente ou douteuse
  // (ici une adresse qui n'est pas un profil). L'URL non profil n'est jamais opposee, la graphie deduite l'est :
  // sans elle l'engageur resterait joignable par LinkedIn alors qu'il vient de repondre.
  await contact(303, null, 'https://exemple.test/in/quelquun', 'ACoAAfaux303');
  await recordInboundReply(pool, org, { contactId: id(303), channel: 'linkedin_message', body: humaine });
  const s303 = (await q(`select value from suppressions where organization_id = $1 and scope = 'linkedin' and (value ilike '%quelquun%' or value ilike '%acoaafaux303%')`, [org])).rows.map((r) => r.value);
  check('99 URL non profil + identifiant valide : aucune opposition sur l URL, UNE sur la graphie deduite, contact exclu',
    s303.length === 1 && s303[0] === 'https://www.linkedin.com/in/ACoAAfaux303' && (await etat(303)) === 'do_not_contact', JSON.stringify(s303));

  // auto_left_company : arrete, n'exclut pas.
  await contact(304, 'parti@example.test', 'https://www.linkedin.com/in/parti');
  const campC = (await q(`insert into campaigns (organization_id, name, status) values ($1, 'Campagne C', 'active') returning id`, [org])).rows[0].id;
  await q(`insert into enrollments (organization_id, campaign_id, contact_id, status) values ($1, $2, $3, 'active')`, [org, campC, id(304)]);
  const rp = await recordInboundReply(pool, org, { contactId: id(304), channel: 'email', body: 'Je ne suis plus en poste dans cette entreprise.' });
  const insc304 = (await q(`select status::text as s from enrollments where contact_id = $1`, [id(304)])).rows[0].s;
  check('100 auto_left_company : l inscription s arrete, le contact n est PAS exclu',
    rp.classification === 'auto_left_company' && insc304 === 'stopped' && (await etat(304)) === 'active' && (await supp('email', 'parti@example.test')).length === 0, `${insc304}, ${await etat(304)}`);

  // Rejeu : meme message deux fois (garde isNew), puis exclusion rappelee a la main.
  await contact(305, 'rejeu@example.test', 'https://www.linkedin.com/in/rejeu');
  const r1 = await recordInboundReply(pool, org, { contactId: id(305), channel: 'linkedin_message', body: humaine, providerMessageId: 'urn:li:msg_message:rejeu' });
  const r2 = await recordInboundReply(pool, org, { contactId: id(305), channel: 'linkedin_message', body: humaine, providerMessageId: 'urn:li:msg_message:rejeu' });
  const p1 = await exclureApresReponse(pool, org, id(305));
  const p2 = await exclureApresReponse(pool, org, id(305));
  const nbEmail = (await supp('email', 'rejeu@example.test')).length;
  const nbLi = (await supp('linkedin', 'https://www.linkedin.com/in/rejeu')).length;
  check('101 rejouee (deux messages identiques, puis deux appels directs) : une seule suppression par canal, et les appels suivants ne posent rien',
    r1.isNew && !r2.isNew && nbEmail === 1 && nbLi === 1 && p1.email === 0 && p1.linkedin === 0 && p2.email === 0 && p2.linkedin === 0, JSON.stringify([nbEmail, nbLi, p1, p2]));

  // Une opposition deja posee (autre graphie, par l'operateur) : pas de doublon, l'existante reste telle quelle.
  await contact(306, 'deja@example.test', 'https://www.linkedin.com/in/deja');
  await q(`insert into suppressions (organization_id, scope, value, reason, origin) values ($1, 'email', 'deja@example.test', 'operator_do_not_contact', 'manual'), ($1, 'linkedin', 'https://www.linkedin.com/in/DEJA', 'operator_do_not_contact', 'manual')`, [org]);
  const pd = await exclureApresReponse(pool, org, id(306));
  const e306 = await supp('email', 'deja@example.test');
  const l306 = await supp('linkedin', 'https://www.linkedin.com/in/deja');
  check('102 une opposition deja posee n est pas doublee ni rereciee en api',
    pd.email === 0 && pd.linkedin === 0 && e306.length === 1 && l306.length === 1 && e306[0].origin === 'manual' && l306[0].origin === 'manual', JSON.stringify([pd, e306, l306]));

  // Un contact sans email ni profil : le statut change, rien d'autre.
  await contact(307, null, null);
  const p307 = await exclureApresReponse(pool, org, id(307));
  check('103 un contact sans email ni profil : exclu, aucune suppression posee', (await etat(307)) === 'do_not_contact' && p307.email === 0 && p307.linkedin === 0, JSON.stringify(p307));

  // Le filtre d'organisation : le contact d'ORG_A, vu depuis ORG_B, n'est ni lu ni exclu.
  await contact(308, 'cloison@example.test', 'https://www.linkedin.com/in/cloison');
  const pb = await exclureApresReponse(pool, ORG_B, id(308));
  const touche = (await q(`select count(*)::int as n from suppressions where value in ('cloison@example.test', 'https://www.linkedin.com/in/cloison')`)).rows[0].n;
  check('104 vu depuis une autre organisation, le contact n est ni lu, ni exclu, aucune suppression n est posee',
    pb.email === 0 && pb.linkedin === 0 && (await etat(308)) === 'active' && touche === 0, JSON.stringify([pb, touche]));

  // Defense en profondeur : la meme ecriture, appelee directement avec le MAUVAIS identifiant d'organisation
  // (la lecture du contact, filtree plus haut, ne peut pas la proteger quand l'appelant la saute).
  const pp = await poserExclusion(pool, ORG_B, id(308), { email: null, adressesLinkedin: [], motif: 'test', origine: 'api' });
  check('107 poserExclusion appelee avec une autre organisation ne change pas le statut du contact', (await etat(308)) === 'active', `${pp.email}/${pp.linkedin}`);

  // Les inscriptions vivantes de TOUTES les campagnes : la reponse humaine ferme celle qui existe (une seule par contact).
  await contact(309, 'inscrit@example.test', null);
  await q(`insert into enrollments (organization_id, campaign_id, contact_id, status) values ($1, $2, $3, 'active')`, [org, campC, id(309)]);
  await recordInboundReply(pool, org, { contactId: id(309), channel: 'email', body: humaine });
  const insc309 = (await q(`select status::text as s from enrollments where contact_id = $1`, [id(309)])).rows[0].s;
  check('105 la reponse humaine ferme l inscription vivante ET exclut', insc309 === 'replied' && (await etat(309)) === 'do_not_contact', insc309);


  // Les deux graphies : un identifiant de membre reconnu ajoute l'adresse deduite ; un identifiant FullEnrich non.
  await contact(311, 'membre@example.test', 'https://www.linkedin.com/in/membre-reel', 'ACoAAmembre311');
  await contact(312, 'fullenrich@example.test', 'https://www.linkedin.com/in/fullenrich-reel', '3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b');
  await recordInboundReply(pool, org, { contactId: id(311), channel: 'linkedin_message', body: humaine });
  await recordInboundReply(pool, org, { contactId: id(312), channel: 'linkedin_message', body: humaine });
  const l311 = (await q(`select value from suppressions where organization_id = $1 and scope = 'linkedin' and (value ilike '%membre-reel%' or value ilike '%acoaamembre311%') order by value`, [org])).rows.map((r) => r.value);
  const l312 = (await q(`select value from suppressions where organization_id = $1 and scope = 'linkedin' and (value ilike '%fullenrich-reel%' or value ilike '%3f2b8c1e%') order by value`, [org])).rows.map((r) => r.value);
  check('108 identifiant de membre reconnu : DEUX oppositions LinkedIn distinctes (adresse reelle et forme deduite)',
    l311.length === 2 && l311.includes('https://www.linkedin.com/in/membre-reel') && l311.includes('https://www.linkedin.com/in/ACoAAmembre311'), JSON.stringify(l311));
  check('109 identifiant FullEnrich : UNE seule opposition, celle de l adresse reelle, rien de fabrique',
    JSON.stringify(l312) === JSON.stringify(['https://www.linkedin.com/in/fullenrich-reel']), JSON.stringify(l312));

  // La trace : un evenement automatique, distinct de l'action manuelle, sans acteur ; pas de second sur un rejeu.
  const ev = (await q(`select action, actor_id, diff from audit_events where organization_id = $1 and entity_id = $2 and action like 'contact.%'`, [org, id(305)])).rows;
  check('110 la reponse humaine laisse UN evenement contact.excluded_after_reply, sans acteur, marque automatique (et pas celui de l operateur) apres le rejeu 101',
    ev.length === 1 && ev[0].action === 'contact.excluded_after_reply' && ev[0].actor_id === null && ev[0].diff.automatique === true, JSON.stringify(ev));
  const evAbsent = (await q(`select count(*)::int as n from audit_events where organization_id = $1 and entity_id = $2 and action = 'contact.excluded_after_reply'`, [org, id(301)])).rows[0].n;
  check('110b auto_absence (la paire) : aucun evenement d exclusion', evAbsent === 0, String(evAbsent));

  // Non-regression : une absence AVEC inscription vivante la met toujours en pause avec sa date de reprise.
  await contact(313, 'absent-inscrit@example.test', 'https://www.linkedin.com/in/absent-inscrit');
  await q(`insert into enrollments (organization_id, campaign_id, contact_id, status) values ($1, $2, $3, 'active')`, [org, campC, id(313)]);
  const ra2 = await recordInboundReply(pool, org, { contactId: id(313), channel: 'email', body: absence });
  const e313 = (await q(`select status::text as s, resume_at, next_action_at from enrollments where contact_id = $1`, [id(313)])).rows[0];
  check('111 auto_absence avec inscription vivante : paused_absence avec date de reprise future, contact actif, aucune suppression',
    ra2.classification === 'auto_absence' && e313.s === 'paused_absence' && e313.resume_at !== null && new Date(e313.resume_at) > new Date()
      && String(e313.resume_at) === String(e313.next_action_at) && (await etat(313)) === 'active' && (await supp('email', 'absent-inscrit@example.test')).length === 0,
    JSON.stringify(e313));

  // Le motif du refus d'inscription : exclu, deja inscrit, accepte.
  const campD = (await q(`insert into campaigns (organization_id, name, status) values ($1, 'Campagne D', 'active') returning id`, [org])).rows[0].id;
  const job = (n) => ({ organizationId: org, campaignId: campD, contactId: id(n), signalId: null });
  const mExclu = await inscrireContact(pool, job(311));
  const mAccepte = await inscrireContact(pool, job(304));
  const mDeja = await inscrireContact(pool, job(304));
  check('112 inscrireContact dit pourquoi : contact_exclu, puis un id, puis deja_inscrit',
    mExclu.refus === 'contact_exclu' && typeof mAccepte.id === 'string' && mDeja.refus === 'deja_inscrit', JSON.stringify([mExclu, mAccepte, mDeja]));

  // Non-regression de nePlusContacter apres le partage du corps SQL : toujours manual / operator_do_not_contact,
  // et toujours les DEUX graphies (adresse du contact + forme deduite de l'URN).
  await contact(310, 'operateur@example.test', 'https://www.linkedin.com/in/operateur', 'ACoAAoperateur310');
  await nePlusContacter({ ex: pool, organisationId: org, utilisateurId: null, role: 'operator' }, { contactId: id(310) });
  const e310 = await supp('email', 'operateur@example.test');
  const l310 = (await q(`select value, reason, origin::text as origin from suppressions where organization_id = $1 and scope = 'linkedin' and (value ilike '%/in/operateur' or value ilike '%acoaaoperateur310%') order by value`, [org])).rows;
  check('106 nePlusContacter : toujours manual / operator_do_not_contact, email et deux graphies LinkedIn',
    e310.length === 1 && e310[0].origin === 'manual' && e310[0].reason === 'operator_do_not_contact' &&
      l310.length === 2 && l310.every((r) => r.origin === 'manual' && r.reason === 'operator_do_not_contact') && (await etat(310)) === 'do_not_contact', JSON.stringify([e310, l310]));
}

// Tâche 8 : une exclusion annule les envois LinkedIn EN FILE, et la réclamation refuse un contact exclu.
async function exclusionEtFile() {
  const org = ORG_A;
  const contact = async (n, url, orgId = org, provider = null) =>
    q(`insert into contacts (id, organization_id, email, linkedin_url, linkedin_provider_id) values ($1, $2, $3, $4, $5)`, [id(n), orgId, `c${n}@example.test`, url, provider]);
  const ligne = async (contactN, kind, { status = 'pending', url = null, origine = 'sequence', actionId = null, orgId = org, quand = null } = {}) =>
    (await q(
      `insert into linkedin_action_queue (organization_id, contact_id, linkedin_url, kind, message_body, method, status, origine, action_id, scheduled_for)
       values ($1, $2, $3, $4, $5, 'serveur', $6, $7, $8, coalesce($9::timestamptz, now() - interval '1 hour')) returning id`,
      [orgId, contactN === null ? null : id(contactN), url ?? `https://www.linkedin.com/in/ligne-${contactN}`, kind, kind === 'message' ? 'bonjour' : null, status, origine, actionId, quand],
    )).rows[0].id;
  const st = async (ligneId) => (await q(`select status, error_code from linkedin_action_queue where id = $1`, [ligneId])).rows[0];
  const humaine = 'Bonjour, merci pour votre message, on se rappelle la semaine prochaine.';

  // 113. Bout en bout par une vraie reponse : le message ET l'invitation en file sont annules.
  await contact(400, 'https://www.linkedin.com/in/annul-400');
  const m400 = await ligne(400, 'message');
  const i400 = await ligne(400, 'invite');
  await recordInboundReply(pool, org, { contactId: id(400), channel: 'linkedin_message', body: humaine });
  const [sm, si] = [await st(m400), await st(i400)];
  check('113 une reponse humaine annule le message ET l invitation en file (cancelled / contact_exclu)',
    sm.status === 'cancelled' && si.status === 'cancelled' && sm.error_code === 'contact_exclu' && si.error_code === 'contact_exclu', JSON.stringify([sm, si]));

  // 114. Une ligne processing est partie : on ne la rattrape pas, et rien ne casse.
  await contact(401, 'https://www.linkedin.com/in/annul-401');
  const p401 = await ligne(401, 'message', { status: 'processing' });
  const e401 = await erreur(exclureApresReponse(pool, org, id(401)));
  const s401 = await st(p401);
  check('114 une ligne processing survit a l exclusion, sans erreur', e401 === null && s401.status === 'processing' && s401.error_code === null && (await q(`select status from contacts where id = $1`, [id(401)])).rows[0].status === 'do_not_contact', JSON.stringify([s401, e401?.message]));

  // 115. L'action du sequenceur liee (scheduled ou approved) est ecartee, sinon le tick la ressort.
  await contact(402, 'https://www.linkedin.com/in/annul-402');
  const camp = (await q(`insert into campaigns (organization_id, name, status) values ($1, 'Camp T8', 'active') returning id`, [org])).rows[0].id;
  const enr = (await q(`insert into enrollments (organization_id, campaign_id, contact_id, status) values ($1, $2, $3, 'active') returning id`, [org, camp, id(402)])).rows[0].id;
  const act = async (canal, statut, cle) =>
    (await q(`insert into actions (organization_id, enrollment_id, channel, status, idempotency_key) values ($1, $2, $3::channel_kind, $4::action_status, $5) returning id`, [org, enr, canal, statut, `t8-${cle}`])).rows[0].id;
  const aMsg = await act('linkedin_message', 'scheduled', 'msg');
  const aInv = await act('linkedin_invite', 'approved', 'inv');
  await ligne(402, 'message', { actionId: aMsg });
  await ligne(402, 'invite', { actionId: aInv });
  await exclureApresReponse(pool, org, id(402));
  const as = (await q(`select status::text as s, error from actions where id = any($1::uuid[]) order by channel`, [[aMsg, aInv]])).rows;
  check('115 les actions liees (scheduled et approved) passent en skipped / enrollment_inactive',
    as.length === 2 && as.every((a) => a.s === 'skipped' && a.error === 'enrollment_inactive'), JSON.stringify(as));

  // 116. Ligne sans contact_id : rattachee par adresse, meme ecrite dans une autre casse.
  await contact(403, 'https://www.linkedin.com/in/Annul-403');
  const sans = await ligne(null, 'message', { url: 'HTTPS://WWW.LinkedIn.com/in/annul-403/' });
  await exclureApresReponse(pool, org, id(403));
  check('116 une ligne sans contact_id portant la meme adresse (autre casse) est annulee', (await st(sans)).status === 'cancelled', JSON.stringify(await st(sans)));

  // 117. Adresse degeneree : aucune ligne d'un tiers n'est annulee. Le contact lui-meme l'est, par son id.
  await contact(404, 'https://linkedin.com/in/');
  await contact(405, 'https://www.linkedin.com/in/tiers-405');
  const propre = await ligne(404, 'message');
  const orpheline = await ligne(null, 'message', { url: 'https://www.linkedin.com/in' });
  const tiers = await ligne(405, 'message');
  await exclureApresReponse(pool, org, id(404));
  check('117 adresse degeneree (/in/) : la ligne du contact part par son id, les lignes de tiers (sans contact_id ou d un autre contact) restent pending',
    (await st(propre)).status === 'cancelled' && (await st(orpheline)).status === 'pending' && (await st(tiers)).status === 'pending',
    JSON.stringify([await st(propre), await st(orpheline), await st(tiers)]));

  // 118. Une reponse d'operateur en file survit ; l'invitation de sequence du meme contact, non.
  await contact(406, 'https://www.linkedin.com/in/annul-406');
  const rep = await ligne(406, 'message', { origine: 'reponse' });
  const seqInv = await ligne(406, 'invite');
  await exclureApresReponse(pool, org, id(406));
  check('118 origine=reponse reste pending, l invitation de sequence du meme contact est annulee',
    (await st(rep)).status === 'pending' && (await st(seqInv)).status === 'cancelled', JSON.stringify([await st(rep), await st(seqInv)]));

  // 123. Le filtre d'organisation de l'annulation : une ligne d'une AUTRE organisation, meme rattachee par
  // erreur a ce contact, n'est pas touchee.
  await contact(407, 'https://www.linkedin.com/in/annul-407');
  const etrangere = await ligne(407, 'message', { orgId: ORG_B });
  await exclureApresReponse(pool, org, id(407));
  check('123 une ligne en file d une autre organisation, rattachee au meme contact_id, n est pas annulee', (await st(etrangere)).status === 'pending', JSON.stringify(await st(etrangere)));

  // 124 / 125. Ligne ORPHELINE ecrite sous la graphie deduite de l'URN (celle que la collecte fabrique faute
  // d'adresse publique). Le contact a aussi une adresse vanity : l'egalite avec la seule adresse reelle ne
  // rapprocherait jamais les deux. Sa paire : un identifiant FullEnrich, qui ne designe aucun membre.
  await contact(500, 'https://www.linkedin.com/in/vanity-500', org, 'ACoAAorph500');
  const orph = await ligne(null, 'message', { url: 'https://www.linkedin.com/in/ACoAAorph500' });
  await contact(501, 'https://www.linkedin.com/in/vanity-501', org, '3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6c');
  const orphFe = await ligne(null, 'message', { url: 'https://www.linkedin.com/in/3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6c' });
  await exclureApresReponse(pool, org, id(500));
  await exclureApresReponse(pool, org, id(501));
  check('124 une ligne orpheline sur la graphie deduite de l URN de membre est annulee, meme quand le contact a une adresse vanity',
    (await st(orph)).status === 'cancelled', JSON.stringify(await st(orph)));
  check('125 la paire : une ligne sur la forme fabriquee d un identifiant FullEnrich n est PAS annulee (aucun membre ne s y trouve)',
    (await st(orphFe)).status === 'pending', JSON.stringify(await st(orphFe)));

  // 126. Le clic de l'operateur (nePlusContacter) arrete lui aussi la file : ligne du contact et ligne orpheline.
  await contact(502, 'https://www.linkedin.com/in/operateur-502', org, 'ACoAAoper502');
  const op1 = await ligne(502, 'message');
  const op2 = await ligne(null, 'invite', { url: 'https://www.linkedin.com/in/ACoAAoper502' });
  await nePlusContacter({ ex: pool, organisationId: org, utilisateurId: null, role: 'operator' }, { contactId: id(502) });
  check('126 nePlusContacter annule la ligne du contact ET la ligne orpheline rattachee par adresse',
    (await st(op1)).status === 'cancelled' && (await st(op2)).status === 'cancelled', JSON.stringify([await st(op1), await st(op2)]));

  // 127. nePlusContacter n'oppose plus une adresse fabriquee d'un identifiant FullEnrich.
  await contact(503, 'https://www.linkedin.com/in/operateur-503', org, '3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6d');
  await nePlusContacter({ ex: pool, organisationId: org, utilisateurId: null, role: 'operator' }, { contactId: id(503) });
  const l503 = (await q(`select value from suppressions where organization_id = $1 and scope = 'linkedin' and (value ilike '%operateur-503%' or value ilike '%3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6d%')`, [org])).rows.map((r) => r.value);
  check('127 nePlusContacter, identifiant FullEnrich : UNE opposition (l adresse reelle, normalisee), aucune fabriquee',
    JSON.stringify(l503) === JSON.stringify(['https://www.linkedin.com/in/operateur-503']), JSON.stringify(l503));

  // 128. Filtre d'organisation de l'update actions : une ligne de CETTE organisation dont l'action_id pointe
  // une action d'une AUTRE ne la fait pas passer en skipped.
  await contact(520, 'https://www.linkedin.com/in/etr-520', ORG_B);
  const campB = (await q(`insert into campaigns (organization_id, name, status) values ($1, 'Camp B8', 'active') returning id`, [ORG_B])).rows[0].id;
  const enrB = (await q(`insert into enrollments (organization_id, campaign_id, contact_id, status) values ($1, $2, $3, 'active') returning id`, [ORG_B, campB, id(520)])).rows[0].id;
  const actB = (await q(`insert into actions (organization_id, enrollment_id, channel, status, idempotency_key) values ($1, $2, 'linkedin_message', 'scheduled', 't8-etrangere') returning id`, [ORG_B, enrB])).rows[0].id;
  await contact(521, 'https://www.linkedin.com/in/annul-521');
  await ligne(521, 'message', { actionId: actB });
  await exclureApresReponse(pool, org, id(521));
  const aB = (await q(`select status::text as s from actions where id = $1`, [actB])).rows[0].s;
  check('128 l action d une autre organisation, referencee par une ligne de file, reste scheduled', aB === 'scheduled', aB);

  // 119 a 122. La garde de la reclamation, dans une organisation a part : session active, rien d'autre en file.
  const ORG_G = '00000000-0000-0000-0000-0000000000c1';
  await q(`insert into organizations (id, name, slug) values ($1, 'Org G', 'org-g')`, [ORG_G]);
  await q(`insert into linkedin_server_sessions (organization_id, status) values ($1, 'active')`, [ORG_G]);
  const NOW = new Date('2026-09-15T10:00:00.000Z'); // mardi 12h Paris : dans la fenetre, quelle que soit l'heure reelle
  const AVANT_G = '2026-09-15T08:00:00.000Z';
  const vider = () => q(`delete from linkedin_action_queue where organization_id = $1`, [ORG_G]);

  await contact(410, 'https://www.linkedin.com/in/garde-410', ORG_G);
  await poserExclusion(pool, ORG_G, id(410), { email: null, adressesLinkedin: [], motif: 'test', origine: 'api' });
  const campG = (await q(`insert into campaigns (organization_id, name, status) values ($1, 'Camp G', 'active') returning id`, [ORG_G])).rows[0].id;
  const enrG = (await q(`insert into enrollments (organization_id, campaign_id, contact_id, status) values ($1, $2, $3, 'active') returning id`, [ORG_G, campG, id(410)])).rows[0].id;
  const actG = (await q(`insert into actions (organization_id, enrollment_id, channel, status, idempotency_key) values ($1, $2, 'linkedin_message', 'scheduled', 't8-garde') returning id`, [ORG_G, enrG])).rows[0].id;
  const exclu = await ligne(410, 'message', { orgId: ORG_G, quand: AVANT_G, actionId: actG });
  const refus = await reclamerProchaineAction(pool, ORG_G, NOW);
  const sx = await st(exclu);
  check('119 la reclamation refuse une ligne dont le contact est exclu : motif contact_exclu, aucune action rendue, ligne jamais en processing',
    refus.action === null && refus.motif === 'contact_exclu' && sx.status === 'cancelled', JSON.stringify([refus, sx]));
  const aG = (await q(`select status::text as s, error from actions where id = $1`, [actG])).rows[0];
  check('119b la garde ecarte aussi l action du sequenceur liee (skipped / enrollment_inactive), sinon le tick la ressort',
    aG.s === 'skipped' && aG.error === 'enrollment_inactive', JSON.stringify(aG));
  await vider();

  await contact(411, 'https://www.linkedin.com/in/garde-411', ORG_G);
  const vivant = await ligne(411, 'message', { orgId: ORG_G, quand: AVANT_G });
  const ok = await reclamerProchaineAction(pool, ORG_G, NOW);
  check('120 la paire : meme file, contact non exclu, la ligne est reclamee', ok.action?.id === vivant && ok.motif === null, JSON.stringify(ok));
  await vider();

  await contact(412, 'https://www.linkedin.com/in/garde-412', ORG_G);
  await poserExclusion(pool, ORG_G, id(412), { email: null, adressesLinkedin: [], motif: 'test', origine: 'api' });
  const reponse = await ligne(412, 'message', { orgId: ORG_G, origine: 'reponse', quand: AVANT_G });
  const part = await reclamerProchaineAction(pool, ORG_G, NOW);
  check('121 une reponse d operateur vers un contact REELLEMENT do_not_contact est reclamee : l exclusion ne la bloque jamais',
    part.action?.id === reponse && part.motif === null, JSON.stringify(part));
  await vider();

  // 122. Le premier de la file est exclu : il est ecarte, et le suivant (non exclu) part au tick suivant.
  await contact(413, 'https://www.linkedin.com/in/garde-413', ORG_G);
  await contact(414, 'https://www.linkedin.com/in/garde-414', ORG_G);
  await poserExclusion(pool, ORG_G, id(413), { email: null, adressesLinkedin: [], motif: 'test', origine: 'api' });
  const tete = await ligne(413, 'message', { orgId: ORG_G, quand: AVANT_G });
  await q(`update linkedin_action_queue set scheduled_for = '2026-09-15T07:00:00.000Z' where id = $1`, [tete]);
  const suivant = await ligne(414, 'message', { orgId: ORG_G, quand: AVANT_G });
  const t1 = await reclamerProchaineAction(pool, ORG_G, NOW);
  const t2 = await reclamerProchaineAction(pool, ORG_G, NOW);
  check('122 une tete de file exclue n affame pas la suivante : premier tick refuse, second reclame la suivante',
    t1.motif === 'contact_exclu' && t2.action?.id === suivant, JSON.stringify([t1.motif, t2.action?.id ?? t2.motif]));

  // 129 a 131. La garde par adresse : une ligne ORPHELINE enfilee apres l'exclusion (ni enqueueAction ni
  // enqueueLinkedInAction ne consultent `suppressions`).
  await contact(430, 'https://www.linkedin.com/in/garde-430', ORG_G, 'ACoAAgarde430');
  await poserExclusion(pool, ORG_G, id(430), { email: null, adressesLinkedin: ['https://www.linkedin.com/in/ACoAAgarde430'], motif: 'test', origine: 'api' });
  const apres = await ligne(null, 'message', { orgId: ORG_G, quand: AVANT_G, url: 'https://www.linkedin.com/in/ACoAAgarde430/' });
  const o1 = await reclamerProchaineAction(pool, ORG_G, NOW);
  check('129 une ligne orpheline enfilee APRES l exclusion, sur une adresse opposee, est refusee et annulee (contact_exclu)',
    o1.motif === 'contact_exclu' && (await st(apres)).status === 'cancelled', JSON.stringify([o1.motif, await st(apres)]));
  await vider();
  const autre = await ligne(null, 'message', { orgId: ORG_G, quand: AVANT_G, url: 'https://www.linkedin.com/in/ACoAAautre430' });
  const o2 = await reclamerProchaineAction(pool, ORG_G, NOW);
  check('130 la paire : une ligne orpheline sur une autre adresse est reclamee', o2.action?.id === autre, JSON.stringify(o2));
  await vider();

  // 131. Une opposition degeneree (saisie a la main) ne vaut pas pour une ligne a l'adresse degeneree.
  await q(`insert into suppressions (organization_id, scope, value, reason, origin) values ($1, 'linkedin', 'https://www.linkedin.com/in/', 'test', 'manual')`, [ORG_G]);
  const degen = await ligne(null, 'message', { orgId: ORG_G, quand: AVANT_G, url: 'https://www.linkedin.com/in' });
  const o3 = await reclamerProchaineAction(pool, ORG_G, NOW);
  check('131 une ligne a l adresse degeneree (/in) n est pas refusee par une opposition degeneree : l egalite ne designe personne',
    o3.action?.id === degen, JSON.stringify(o3));
  await vider();

  // 132. Filtre d'organisation de la garde : un contact do_not_contact d'une AUTRE organisation, rattache
  // par contact_id, ne bloque pas la ligne.
  await contact(440, 'https://www.linkedin.com/in/etr-440', ORG_B);
  await poserExclusion(pool, ORG_B, id(440), { email: null, adressesLinkedin: [], motif: 'test', origine: 'api' });
  const rat = await ligne(440, 'message', { orgId: ORG_G, quand: AVANT_G });
  const o4 = await reclamerProchaineAction(pool, ORG_G, NOW);
  check('132 un contact exclu d une autre organisation, rattache par contact_id, ne bloque pas la ligne', o4.action?.id === rat, JSON.stringify(o4));
  await vider();

  // 133. Isolation : l'opposition d'une AUTRE organisation, meme adresse, ne bloque pas la ligne.
  await q(`insert into suppressions (organization_id, scope, value, reason, origin) values ($1, 'linkedin', 'https://www.linkedin.com/in/ACoAAisol450', 'test', 'manual')`, [ORG_B]);
  const isol = await ligne(null, 'message', { orgId: ORG_G, quand: AVANT_G, url: 'https://www.linkedin.com/in/ACoAAisol450' });
  const o5 = await reclamerProchaineAction(pool, ORG_G, NOW);
  check('133 l opposition d une autre organisation sur la meme adresse ne bloque pas la ligne', o5.action?.id === isol, JSON.stringify(o5));
  await vider();

  // 134 / 135. Expiration : une opposition expiree ne bloque pas ; la meme, a date future, bloque.
  await q(`insert into suppressions (organization_id, scope, value, reason, origin, expires_at) values ($1, 'linkedin', 'https://www.linkedin.com/in/ACoAAexp451', 'test', 'manual', now() - interval '1 day')`, [ORG_G]);
  const expiree = await ligne(null, 'message', { orgId: ORG_G, quand: AVANT_G, url: 'https://www.linkedin.com/in/ACoAAexp451' });
  const o6 = await reclamerProchaineAction(pool, ORG_G, NOW);
  check('134 une opposition expiree ne bloque pas la ligne', o6.action?.id === expiree, JSON.stringify(o6));
  await vider();
  await q(`insert into suppressions (organization_id, scope, value, reason, origin, expires_at) values ($1, 'linkedin', 'https://www.linkedin.com/in/ACoAAfut452', 'test', 'manual', now() + interval '1 day')`, [ORG_G]);
  const future = await ligne(null, 'message', { orgId: ORG_G, quand: AVANT_G, url: 'https://www.linkedin.com/in/ACoAAfut452' });
  const o7 = await reclamerProchaineAction(pool, ORG_G, NOW);
  check('135 la meme opposition, a date future, bloque la ligne', o7.motif === 'contact_exclu' && (await st(future)).status === 'cancelled', JSON.stringify([o7.motif, await st(future)]));
  await vider();
}

// Tache 9 : repondre depuis Jay Reach. Organisation a part (session active, un membre a notifier), horloge de la
// reclamation FIXE : le verdict ne depend jamais de l'heure a laquelle on lance le harnais.
async function reponseManuelle() {
  const ORG_R = '00000000-0000-0000-0000-0000000000d1';
  await q(`insert into organizations (id, name, slug) values ($1, 'Org R', 'org-r')`, [ORG_R]);
  await q(`insert into linkedin_server_sessions (organization_id, status) values ($1, 'active')`, [ORG_R]);
  const admin = id(9000);
  await q(`insert into auth.users (id, email) values ($1, 'admin-r@example.test')`, [admin]);
  await q(`insert into memberships (organization_id, user_id, role) values ($1, $2, 'admin')`, [ORG_R, admin]);
  const MARDI = new Date('2026-09-15T10:00:00.000Z'); // mardi 12h Paris : dans la fenetre
  const DIMANCHE = new Date('2026-09-13T01:00:00.000Z'); // dimanche 3h Paris : hors fenetre
  const AVANT = '2026-09-10T08:00:00.000Z';
  const contact = (n, url) =>
    q(`insert into contacts (id, organization_id, email, linkedin_url) values ($1, $2, $3, $4)`, [id(n), ORG_R, `r${n}@example.test`, url ?? `https://www.linkedin.com/in/rep-${n}`]);
  const ligne = async (n, kind, { origine = 'sequence', status = 'pending', quand = AVANT, sentAt = null } = {}) =>
    (await q(
      `insert into linkedin_action_queue (organization_id, contact_id, linkedin_url, kind, message_body, method, status, origine, scheduled_for, sent_at)
       values ($1, $2, $3, $4, $5, 'serveur', $6, $7, $8::timestamptz, $9::timestamptz) returning id`,
      [ORG_R, id(n), `https://www.linkedin.com/in/rep-${n}`, kind, kind === 'message' ? 'bonjour' : null, status, origine, quand, sentAt],
    )).rows[0].id;
  const vider = () => q(`delete from linkedin_action_queue where organization_id = $1`, [ORG_R]);
  const sortants = async (filId) => (await q(`select body, sent_at, raw from thread_messages where thread_id = $1 and direction = 'out' order by sent_at nulls last`, [filId])).rows;
  const notifs = async () => Number((await q(`select count(*) as n from notifications where organization_id = $1 and event = 'linkedin.reponse_echouee'`, [ORG_R])).rows[0].n);
  const transports = { graph: async () => { throw new Error('graph appele'); }, salesblink: async () => { throw new Error('salesblink appele'); } };
  const humaine = 'Bonjour, merci pour votre message, on se rappelle la semaine prochaine.';

  // 136 a 138. Le cas central : le contact vient de repondre, donc il est REELLEMENT do_not_contact.
  await contact(600);
  await recordInboundReply(pool, ORG_R, { contactId: id(600), channel: 'linkedin_message', body: humaine });
  const statut = (await q(`select status from contacts where id = $1`, [id(600)])).rows[0].status;
  const fil = (await q(`select id, is_read from threads where organization_id = $1 and contact_id = $2 and channel = 'linkedin_message'`, [ORG_R, id(600)])).rows[0];
  check('136a fixture : le contact qui a repondu est do_not_contact et son fil LinkedIn est non lu', statut === 'do_not_contact' && fil.is_read === false, JSON.stringify([statut, fil]));
  let r;
  const e136 = await erreur((async () => { r = await repondreAuFil(pool, ORG_R, { threadId: fil.id, corps: 'Merci pour votre retour !' }, transports); })());
  check('136 pre : repondreAuFil ne leve pas', e136 === null, e136?.message);
  if (e136) return;
  const l = (await q(`select id, kind, status, origine, message_body, method, contact_id, linkedin_url, scheduled_for <= now() as due from linkedin_action_queue where id = $1`, [r.messageId])).rows[0];
  check('136 repondreAuFil sur un fil LinkedIn enfile une ligne message, origine reponse, pending, serveur, due, vers le contact (aucun transport appele)',
    r.transport === 'linkedin' && l.kind === 'message' && l.status === 'pending' && l.origine === 'reponse' && l.method === 'serveur'
      && l.message_body === 'Merci pour votre retour !' && l.contact_id === id(600) && l.linkedin_url === 'https://www.linkedin.com/in/rep-600' && l.due === true, JSON.stringify([r, l]));
  const s1 = await sortants(fil.id);
  const lu = (await q(`select is_read from threads where id = $1`, [fil.id])).rows[0].is_read;
  check('137 le message est dans le fil des la saisie : une ligne, sans date, etat en_cours, reliee a la ligne ; le fil est lu',
    s1.length === 1 && s1[0].sent_at === null && s1[0].raw.etat === 'en_cours' && s1[0].raw.queue_id === r.messageId && lu === true, JSON.stringify([s1, lu]));
  await q(`update linkedin_action_queue set scheduled_for = $2 where id = $1`, [r.messageId, AVANT]);
  const part = await reclamerProchaineAction(pool, ORG_R, MARDI);
  check('138 LE CAS CENTRAL : une reponse de l operateur vers un contact reellement do_not_contact est reclamee (origine reponse), pas annulee',
    part.action?.id === r.messageId && part.action?.origine === 'reponse' && part.motif === null, JSON.stringify(part));
  const sCtrl = await q(`select status from linkedin_action_queue where id = $1`, [r.messageId]);
  check('138b la ligne est processing, jamais cancelled', sCtrl.rows[0].status === 'processing', sCtrl.rows[0].status);

  // 139 a 143. Etat du message du fil, au depart reel : UNE ligne, datee, sans cle etat.
  const o1 = await erreur(marquerReponseEnvoyee(pool, ORG_A, r.messageId));
  const dejaAutre = await marquerReponseEnvoyee(pool, ORG_A, r.messageId);
  check('139 une autre organisation ne date pas le message', o1 === null && dejaAutre === false && (await sortants(fil.id))[0].sent_at === null, JSON.stringify(await sortants(fil.id)));
  const ok1 = await marquerReponseEnvoyee(pool, ORG_R, r.messageId);
  const s2 = await sortants(fil.id);
  check('140 une reponse enfilee puis envoyee laisse UNE ligne dans thread_messages, datee, sans cle etat (queue_id gardee)',
    ok1 === true && s2.length === 1 && s2[0].sent_at !== null && !('etat' in s2[0].raw) && s2[0].raw.queue_id === r.messageId, JSON.stringify([ok1, s2]));
  const ok2 = await marquerReponseEnvoyee(pool, ORG_R, r.messageId);
  const s2b = await sortants(fil.id);
  check('141 le rejeu ne change rien : false, une ligne, meme date', ok2 === false && s2b.length === 1 && String(s2b[0].sent_at) === String(s2[0].sent_at), JSON.stringify([ok2, s2b]));
  await vider();

  // 142. Un message de SEQUENCE (jamais en_cours) n'est pas touche par la fonction de depart des reponses.
  await contact(601);
  const f601 = await q(`insert into threads (organization_id, contact_id, channel, is_read) values ($1, $2, 'linkedin_message', true) returning id`, [ORG_R, id(601)]);
  await q(`insert into thread_messages (thread_id, direction, body, raw, sent_at) values ($1, 'out', 'sequence', $2::jsonb, now())`, [f601.rows[0].id, JSON.stringify({ queue_id: 'q-seq' })]);
  const touche = await marquerReponseEnvoyee(pool, ORG_R, 'q-seq');
  const notifie = await signalerEchecReponse(pool, ORG_R, 'q-seq', 'x', 'refus');
  check('142 un message de sequence (sans etat en_cours) n est ni date ni signale en echec, aucune notification', touche === false && notifie === false && (await notifs()) === 0, JSON.stringify([touche, notifie, await notifs()]));

  // 143 a 145. Echec definitif : le message ne reste pas en_cours, les membres sont prevenus, une seule fois.
  await contact(602);
  const f602 = (await q(`insert into threads (organization_id, contact_id, channel, is_read) values ($1, $2, 'linkedin_message', false) returning id`, [ORG_R, id(602)])).rows[0].id;
  const e602 = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f602, corps: 'Bonjour' });
  const n0 = await notifs();
  const sig1 = await signalerEchecReponse(pool, ORG_R, e602.ligneId, 'cannot_message', 'LinkedIn refuse le message');
  const s602 = await sortants(f602);
  check('143 un echec passe le message du fil a etat echec (avec le code), sans date, et notifie les membres',
    sig1 === true && s602.length === 1 && s602[0].raw.etat === 'echec' && s602[0].raw.code === 'cannot_message' && s602[0].sent_at === null && (await notifs()) === n0 + 1, JSON.stringify([sig1, s602, await notifs()]));
  const sig2 = await signalerEchecReponse(pool, ORG_R, e602.ligneId, 'cannot_message', 'LinkedIn refuse le message');
  check('144 le signalement est idempotent : second appel false, aucune seconde notification', sig2 === false && (await notifs()) === n0 + 1, JSON.stringify([sig2, await notifs()]));
  const horsOrg = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f602, corps: 'Autre' });
  const sigAutre = await signalerEchecReponse(pool, ORG_A, horsOrg.ligneId, 'x', 'refus');
  check('145 l echec d une autre organisation ne touche pas le message', sigAutre === false && (await sortants(f602)).filter((m) => m.raw.etat === 'en_cours').length === 1, JSON.stringify(await sortants(f602)));
  await vider();

  // 146. Par le vrai `regler` du worker : un refus definitif sur une reponse la signale (aucune action ni inscription a arreter).
  await contact(603);
  const f603 = (await q(`insert into threads (organization_id, contact_id, channel, is_read) values ($1, $2, 'linkedin_message', false) returning id`, [ORG_R, id(603)])).rows[0].id;
  const e603 = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f603, corps: 'Bonjour 603' });
  await q(`update linkedin_action_queue set scheduled_for = $2 where id = $1`, [e603.ligneId, AVANT]);
  const rec603 = await reclamerProchaineAction(pool, ORG_R, MARDI);
  const n1 = await notifs();
  const d = { pool, env: {}, ouvrirNavigateur: async () => { throw new Error('navigateur'); }, releverSortie: async () => { throw new Error('releve'); }, pause: async () => undefined };
  await regler(d, { ex: pool, organisationId: ORG_R, utilisateurId: null, role: null }, rec603.action, { type: 'refus', code: 'cannot_message' });
  const l603 = (await q(`select status, error_code from linkedin_action_queue where id = $1`, [e603.ligneId])).rows[0];
  const s603 = await sortants(f603);
  check('146 le refus definitif d une reponse (regler du worker) : ligne failed, message du fil en echec, membres notifies',
    l603.status === 'failed' && s603[0].raw.etat === 'echec' && (await notifs()) === n1 + 1, JSON.stringify([l603, s603, await notifs()]));
  await vider();

  // 147. Une ligne coincee (worker mort pendant l'envoi) : resultat indetermine, signale comme un echec.
  await contact(604);
  const f604 = (await q(`insert into threads (organization_id, contact_id, channel, is_read) values ($1, $2, 'linkedin_message', false) returning id`, [ORG_R, id(604)])).rows[0].id;
  const e604 = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f604, corps: 'Bonjour 604' });
  await q(`update linkedin_action_queue set status = 'processing', processing_started_at = $2 where id = $1`, [e604.ligneId, '2026-09-10T08:00:00.000Z']);
  const n2 = await notifs();
  await reparerLignesCoincees(pool, ORG_R, MARDI);
  const s604 = await sortants(f604);
  check('147 une reponse coincee en processing passe failed / resultat_indetermine, son message a_verifier (pas echec : peut-etre livre), membres notifies',
    (await q(`select status from linkedin_action_queue where id = $1`, [e604.ligneId])).rows[0].status === 'failed' && s604[0].raw.etat === 'a_verifier' && (await notifs()) === n2 + 1, JSON.stringify([s604, await notifs()]));
  await vider();

  // 148 a 150. Passe devant, hors fenetre, hors plafond : chaque propriete a sa paire (la fixture SAURAIT attraper la faute).
  await contact(610); await contact(611); await contact(612);
  await ligne(610, 'message', { quand: '2026-09-10T07:00:00.000Z' });
  const rep = await ligne(611, 'message', { origine: 'reponse', quand: '2026-09-10T09:00:00.000Z' });
  const p1 = await reclamerProchaineAction(pool, ORG_R, MARDI);
  check('148 une reponse passe DEVANT une ligne de sequence plus ancienne du meme type', p1.action?.id === rep, JSON.stringify(p1));
  await vider();
  await ligne(610, 'invite', { quand: '2026-09-10T07:00:00.000Z' });
  const rep2 = await ligne(611, 'message', { origine: 'reponse', quand: '2026-09-10T09:00:00.000Z' });
  const p2 = await reclamerProchaineAction(pool, ORG_R, MARDI);
  check('149 elle passe aussi devant une invitation plus ancienne (types differents)', p2.action?.id === rep2, JSON.stringify(p2));
  await vider();

  // Fenetre propre a cette paire, posee ici : la refus du dimanche ne depend ni des defauts ni d'une autre section.
  await q(
    `insert into linkedin_settings (organization_id, send_from_hour, send_to_hour, send_days, timezone)
     values ($1, 9, 18, '{1,2,3,4,5}', 'Europe/Paris')
     on conflict (organization_id) do update set send_from_hour = 9, send_to_hour = 18, send_days = '{1,2,3,4,5}', timezone = 'Europe/Paris'`,
    [ORG_R],
  );
  await ligne(610, 'message', { quand: AVANT });
  const horsSeq = await reclamerProchaineAction(pool, ORG_R, DIMANCHE);
  check('150a paire : hors fenetre horaire (dimanche 3h), une ligne de sequence est refusee', horsSeq.action === null && horsSeq.motif !== null, JSON.stringify(horsSeq));
  await vider();
  const repH = await ligne(611, 'message', { origine: 'reponse', quand: AVANT });
  const horsRep = await reclamerProchaineAction(pool, ORG_R, DIMANCHE);
  check('150 hors fenetre horaire, une reponse de l operateur part', horsRep.action?.id === repH, JSON.stringify(horsRep));
  await vider();

  // 151 / 152. Une reponse envoyee ne compte ni dans le plafond hebdomadaire ni dans l'intervalle de la sequence.
  await q(`insert into organization_settings (organization_id, key, value) values ($1, 'linkedin_messages_par_semaine', '1'::jsonb) on conflict (organization_id, key) do update set value = excluded.value`, [ORG_R]);
  await ligne(611, 'message', { origine: 'reponse', status: 'sent', sentAt: '2026-09-15T07:00:00.000Z' });
  const suivante = await ligne(612, 'message', { quand: AVANT });
  const c1 = await reclamerProchaineAction(pool, ORG_R, MARDI);
  check('151 plafond hebdomadaire a 1 : une reponse DEJA envoyee ne le consomme pas, la sequence part', c1.action?.id === suivante, JSON.stringify(c1));
  await vider();
  await ligne(610, 'message', { status: 'sent', sentAt: '2026-09-15T07:00:00.000Z' });
  await ligne(612, 'message', { quand: AVANT });
  const c1b = await reclamerProchaineAction(pool, ORG_R, MARDI);
  check('151b paire : le meme plafond, rempli par une ligne de SEQUENCE, retient la suivante', c1b.action === null && c1b.motif !== null, JSON.stringify(c1b));
  await vider();
  await q(`delete from organization_settings where organization_id = $1 and key = 'linkedin_messages_par_semaine'`, [ORG_R]);
  await ligne(611, 'message', { origine: 'reponse', status: 'sent', sentAt: '2026-09-15T09:59:30.000Z' });
  const suiv2 = await ligne(612, 'message', { quand: AVANT });
  const c2 = await reclamerProchaineAction(pool, ORG_R, MARDI);
  check('152 une reponse partie 30 s plus tot COMPTE comme dernier envoi : la sequence suivante est retenue (too_soon), sinon une rafale part derriere elle', c2.action === null && c2.motif === 'too_soon', JSON.stringify([c2, suiv2]));
  await vider();
  await ligne(610, 'message', { origine: 'reponse', quand: AVANT });
  await ligne(611, 'message', { origine: 'sequence', status: 'sent', sentAt: '2026-09-15T09:59:30.000Z' });
  const c2c = await reclamerProchaineAction(pool, ORG_R, MARDI);
  check('152c et la reponse, elle, n attend pas l intervalle : envoi de sequence 30 s plus tot, la reponse est reclamee', c2c.action?.origine === 'reponse', JSON.stringify(c2c));
  await vider();
  await ligne(611, 'message', { origine: 'reponse', status: 'sent', sentAt: '2026-09-15T08:00:00.000Z' });
  const sansAttente = await ligne(612, 'message', { quand: AVANT });
  const c2d = await reclamerProchaineAction(pool, ORG_R, MARDI);
  check('152d paire : la meme reponse envoyee 2 h plus tot (hors intervalle) ne retient plus la sequence', c2d.action?.id === sansAttente, JSON.stringify(c2d));
  await vider();
  await ligne(610, 'message', { status: 'sent', sentAt: '2026-09-15T09:59:30.000Z' });
  await ligne(612, 'message', { quand: AVANT });
  const c2b = await reclamerProchaineAction(pool, ORG_R, MARDI);
  check('152b paire : le meme envoi, de SEQUENCE, 30 s plus tot, retient la suivante (too_soon)', c2b.action === null && c2b.motif === 'too_soon', JSON.stringify(c2b));
  await vider();

  // 153 / 154. Refus d'entree : rien n'est enfile.
  const nB = async () => (await q(`select count(*) as n from linkedin_action_queue where organization_id in ($1, $2)`, [ORG_R, ORG_B])).rows[0].n;
  const avantB = await nB();
  const e1 = await erreur(enfilerReponseLinkedIn(pool, ORG_B, { threadId: f602, corps: 'Bonjour' }));
  check('153 le fil d une autre organisation : ErreurReponseImpossible, rien enfile', e1 instanceof ErreurReponseImpossible && (await nB()) === avantB, e1?.message);
  const fMail = (await q(`insert into threads (organization_id, contact_id, channel, is_read) values ($1, $2, 'email', false) returning id`, [ORG_R, id(602)])).rows[0].id;
  const e2 = await erreur(enfilerReponseLinkedIn(pool, ORG_R, { threadId: fMail, corps: 'Bonjour' }));
  check('154 un fil email n est jamais enfile cote LinkedIn', e2 instanceof ErreurReponseImpossible && (await q(`select count(*) as n from linkedin_action_queue where organization_id = $1`, [ORG_R])).rows[0].n === '0', e2?.message);

  // 155 a 163. Une reponse ne se perd jamais en silence.
  const declencheur = async (table, nom) => {
    await q(`create or replace function jr_t9_refuse() returns trigger language plpgsql as $f$ begin raise exception 'panne injectee'; end $f$`);
    await q(`create trigger ${nom} before insert on ${table} for each row execute function jr_t9_refuse()`);
    return () => q(`drop trigger ${nom} on ${table}`);
  };
  const nFile = async () => Number((await q(`select count(*) as n from linkedin_action_queue where organization_id = $1`, [ORG_R])).rows[0].n);
  await vider();

  // 155. Atomicite : si le message ne peut pas etre ecrit dans le fil, AUCUNE ligne ne reste en file.
  const leve = await declencheur('thread_messages', 'jr_t9_tm');
  const eAtomique = await erreur(enfilerReponseLinkedIn(pool, ORG_R, { threadId: f602, corps: 'Bonjour atomique' }));
  await leve();
  check('155 le message du fil ne s ecrit pas (panne injectee) : l enfilement leve et AUCUNE ligne ne subsiste en file', eAtomique !== null && (await nFile()) === 0, JSON.stringify([eAtomique?.message, await nFile()]));

  // 156. Atomicite du signalement : si la notification leve, le message reste en_cours (il pourra etre rattrape), pas echec.
  const e156 = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f602, corps: 'Bonjour 156' });
  const n156 = await notifs();
  const leve156 = await declencheur('notifications', 'jr_t9_nt');
  const eSig = await erreur(signalerEchecReponse(pool, ORG_R, e156.ligneId, 'cannot_message', 'refus'));
  await leve156();
  const apres156 = (await sortants(f602)).filter((m) => m.raw.queue_id === e156.ligneId);
  check('156 la notification leve : le signalement leve, le message reste en_cours (jamais echec sans notification)', eSig !== null && apres156[0].raw.etat === 'en_cours' && (await notifs()) === n156, JSON.stringify([eSig?.message, apres156]));
  const retente = await signalerEchecReponse(pool, ORG_R, e156.ligneId, 'cannot_message', 'refus');
  check('156b la retentative aboutit : message en echec ET membres notifies', retente === true && (await notifs()) === n156 + 1, JSON.stringify([retente, await notifs()]));
  await vider();

  // 157. L'echec du signalement direct est avale par le worker : le filet (balayage) doit regler le message, et le producteur le voir.
  const e157 = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f603, corps: 'Bonjour 157' });
  await q(`update linkedin_action_queue set scheduled_for = $2 where id = $1`, [e157.ligneId, AVANT]);
  const rec157 = await reclamerProchaineAction(pool, ORG_R, MARDI);
  const leve157 = await declencheur('notifications', 'jr_t9_nt2');
  await regler(d, { ex: pool, organisationId: ORG_R, utilisateurId: null, role: null }, rec157.action, { type: 'refus', code: 'cannot_message' });
  await leve157();
  const m157 = (await sortants(f603)).filter((m) => m.raw.queue_id === e157.ligneId);
  const l157 = (await q(`select status from linkedin_action_queue where id = $1`, [e157.ligneId])).rows[0].status;
  check('157a pre : signalement direct en panne : ligne failed, message resteen_cours'.replace('resteen_cours', 'reste en_cours'), l157 === 'failed' && m157[0].raw.etat === 'en_cours', JSON.stringify([l157, m157]));
  const prod = await prochainEnvoiLinkedIn(pool, ORG_R, MARDI);
  check('157b le producteur voit ce message sans sort : un job est planifie (raison reparation) meme file vide', prod.quand !== null && prod.raison === 'reparation', JSON.stringify(prod));
  const n157 = await notifs();
  await reparerLignesCoincees(pool, ORG_R, MARDI);
  const m157b = (await sortants(f603)).filter((m) => m.raw.queue_id === e157.ligneId);
  check('157 le filet regle le message : etat echec, membres notifies, une seule fois (le rejeu ne notifie plus)',
    m157b[0].raw.etat === 'echec' && (await notifs()) === n157 + 1, JSON.stringify([m157b, await notifs()]));
  await reparerLignesCoincees(pool, ORG_R, MARDI);
  check('157c le rejeu du filet est sans effet', (await notifs()) === n157 + 1, String(await notifs()));
  const prod2 = await prochainEnvoiLinkedIn(pool, ORG_R, MARDI);
  check('157d une fois regle, le producteur ne voit plus de reparation', prod2.raison !== 'reparation', JSON.stringify(prod2));
  await vider();

  // 158. La reponse EST partie (ligne sent) mais la datation directe a echoue : le filet date le message, UNE seule ligne.
  const e158 = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f604, corps: 'Bonjour 158' });
  await q(`update linkedin_action_queue set status = 'sent', sent_at = '2026-09-15T09:00:00.000Z' where id = $1`, [e158.ligneId]);
  await reparerLignesCoincees(pool, ORG_R, MARDI);
  const m158 = (await sortants(f604)).filter((m) => m.raw.queue_id === e158.ligneId);
  check('158 ligne sent et message en_cours : le filet date le message (date de l envoi), sans cle etat, une seule ligne',
    m158.length === 1 && new Date(m158[0].sent_at).toISOString() === '2026-09-15T09:00:00.000Z' && !('etat' in m158[0].raw), JSON.stringify(m158));
  await vider();

  // 159. Resultat indetermine : le message est « a_verifier », JAMAIS « echec » (il est peut-etre livre).
  const e159 = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f602, corps: 'Bonjour 159' });
  await q(`update linkedin_action_queue set scheduled_for = $2 where id = $1`, [e159.ligneId, AVANT]);
  const rec159 = await reclamerProchaineAction(pool, ORG_R, MARDI);
  const n159 = await notifs();
  await regler(d, { ex: pool, organisationId: ORG_R, utilisateurId: null, role: null }, rec159.action, { type: 'indetermine' });
  const m159 = (await sortants(f602)).filter((m) => m.raw.queue_id === e159.ligneId);
  check('159 un resultat indetermine (regler du worker) : message a_verifier (pas echec), notification emise',
    m159[0].raw.etat === 'a_verifier' && m159[0].raw.code === 'resultat_indetermine' && (await notifs()) === n159 + 1, JSON.stringify([m159, await notifs()]));
  await vider();

  // 160. Meme distinction par le filet : une ligne failed / resultat_indetermine dont le signalement n'a pas eu lieu.
  const e160 = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f603, corps: 'Bonjour 160' });
  await q(`update linkedin_action_queue set status = 'failed', error_code = 'resultat_indetermine' where id = $1`, [e160.ligneId]);
  await reparerLignesCoincees(pool, ORG_R, MARDI);
  const m160 = (await sortants(f603)).filter((m) => m.raw.queue_id === e160.ligneId);
  check('160 le filet distingue aussi : failed / resultat_indetermine -> a_verifier', m160[0].raw.etat === 'a_verifier', JSON.stringify(m160));
  await vider();

  // 161. Un refus ordinaire reste « echec » (la paire de 159 et 160).
  const e161 = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f604, corps: 'Bonjour 161' });
  await q(`update linkedin_action_queue set status = 'failed', error_code = 'cannot_message' where id = $1`, [e161.ligneId]);
  await reparerLignesCoincees(pool, ORG_R, MARDI);
  const m161 = (await sortants(f604)).filter((m) => m.raw.queue_id === e161.ligneId);
  check('161 paire : failed / cannot_message -> echec', m161[0].raw.etat === 'echec', JSON.stringify(m161));
  await vider();

  // 164 a 170. Les gardes du balayage : chacune a sa paire, sa fixture SAURAIT attraper la faute.
  const messageLie = async (filId, queueId) =>
    q(`insert into thread_messages (thread_id, direction, body, raw, sent_at) values ($1, 'out', 'lie', $2::jsonb, null)`, [filId, JSON.stringify({ queue_id: queueId, etat: 'en_cours' })]);
  const dernier = async (filId, queueId) => (await sortants(filId)).filter((m) => m.raw.queue_id === queueId)[0];
  await contact(710);
  const f710 = (await q(`insert into threads (organization_id, contact_id, channel, is_read) values ($1, $2, 'linkedin_message', false) returning id`, [ORG_R, id(710)])).rows[0].id;
  // 164 / 165. Une ligne de SEQUENCE (origine) liee a un message en_cours : ni datee (sent) ni signalee (failed).
  const seqSent = await ligne(710, 'message', { origine: 'sequence', status: 'sent', sentAt: '2026-09-15T09:00:00.000Z' });
  const seqFailed = await ligne(710, 'invite', { origine: 'sequence', status: 'failed' });
  await messageLie(f710, seqSent);
  await messageLie(f710, seqFailed);
  const nSeq = await notifs();
  await reparerLignesCoincees(pool, ORG_R, MARDI);
  const dSent = await dernier(f710, seqSent);
  const dFailed = await dernier(f710, seqFailed);
  check('164 le balayage ne date pas un message lie a une ligne de SEQUENCE sent (garde q.origine = reponse, branche sent)', dSent.sent_at === null && dSent.raw.etat === 'en_cours', JSON.stringify(dSent));
  check('165 ni ne signale celui d une ligne de SEQUENCE failed (garde q.origine = reponse, branche failed), aucune notification', dFailed.raw.etat === 'en_cours' && (await notifs()) === nSeq, JSON.stringify([dFailed, await notifs()]));
  await vider();
  // 166. Un message dont la ligne a ECHOUE n'est jamais date (garde q.status = 'sent') : paire de 158.
  const repEchouee = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f602, corps: 'Bonjour 166' });
  await q(`update linkedin_action_queue set status = 'failed', error_code = 'cannot_message', sent_at = '2026-09-15T09:00:00.000Z' where id = $1`, [repEchouee.ligneId]);
  await reparerLignesCoincees(pool, ORG_R, MARDI);
  const d166 = await dernier(f602, repEchouee.ligneId);
  check('166 une ligne failed qui porte meme un sent_at ne fait JAMAIS dater le message : il passe echec, sans date (garde q.status = sent)', d166.raw.etat === 'echec' && d166.sent_at === null, JSON.stringify(d166));
  await vider();
  // 167. Branche cancelled.
  const repAnnulee = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f603, corps: 'Bonjour 167' });
  await q(`update linkedin_action_queue set status = 'cancelled', error_code = 'contact_exclu' where id = $1`, [repAnnulee.ligneId]);
  await reparerLignesCoincees(pool, ORG_R, MARDI);
  const d167 = await dernier(f603, repAnnulee.ligneId);
  check('167 une reponse annulee (cancelled) ne reste pas en_cours : echec', d167.raw.etat === 'echec', JSON.stringify(d167));
  await vider();
  // 168. Repli : sans error_code, le code est `echec` (et l'etat echec, jamais a_verifier).
  const repSansCode = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f604, corps: 'Bonjour 168' });
  await q(`update linkedin_action_queue set status = 'failed', error_code = null, error_message = null where id = $1`, [repSansCode.ligneId]);
  await reparerLignesCoincees(pool, ORG_R, MARDI);
  const d168 = await dernier(f604, repSansCode.ligneId);
  check('168 une ligne failed sans code : le message passe echec avec le code de repli echec', d168.raw.etat === 'echec' && d168.raw.code === 'echec', JSON.stringify(d168));
  await vider();
  // 169. Isolation : le balayage de l'organisation R ne touche pas le message d'une AUTRE organisation (les filtres q.organization_id
  // et t.organization_id du balayage des lignes sent se couvrent l'un l'autre : prouves ensemble, jamais l'un sans l'autre).
  await q(`insert into contacts (id, organization_id, email, linkedin_url) values ($1, $2, 'b711@example.test', 'https://www.linkedin.com/in/b-711')`, [id(711), ORG_B]);
  const fB = (await q(`insert into threads (organization_id, contact_id, channel, is_read) values ($1, $2, 'linkedin_message', false) returning id`, [ORG_B, id(711)])).rows[0].id;
  const ligneB = (await q(`insert into linkedin_action_queue (organization_id, contact_id, linkedin_url, kind, message_body, method, status, origine, sent_at) values ($1, $2, 'https://www.linkedin.com/in/b-711', 'message', 'x', 'serveur', 'sent', 'reponse', now()) returning id`, [ORG_B, id(711)])).rows[0].id;
  await messageLie(fB, ligneB);
  await reparerLignesCoincees(pool, ORG_R, MARDI);
  const dB = await dernier(fB, ligneB);
  check('169 le balayage de l organisation R ne date pas le message d une autre organisation', dB.sent_at === null && dB.raw.etat === 'en_cours', JSON.stringify(dB));
  const nBavant = await sortants(fB);
  await reparerLignesCoincees(pool, ORG_B, MARDI);
  check('169b paire : le balayage de SA propre organisation le date', (await dernier(fB, ligneB)).sent_at !== null && nBavant.length === 1, JSON.stringify(await dernier(fB, ligneB)));
  await vider();
  // 170 / 171. Une ligne empoisonnee (notification qui leve toujours pour elle) ne bloque pas celles qui la suivent.
  await q(`create or replace function jr_t9_poison() returns trigger language plpgsql as $f$ begin if new.payload ->> 'body' = 'poison' then raise exception 'notification empoisonnee'; end if; return new; end $f$`);
  await q(`create trigger jr_t9_poison before insert on notifications for each row execute function jr_t9_poison()`);
  const poison = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f602, corps: 'Bonjour poison' });
  const sain1 = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f603, corps: 'Bonjour sain 1' });
  const sain2 = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f604, corps: 'Bonjour sain 2' });
  await q(`update linkedin_action_queue set status = 'failed', error_code = 'cannot_message', error_message = 'poison', created_at = now() - interval '3 hours' where id = $1`, [poison.ligneId]);
  await q(`update linkedin_action_queue set status = 'failed', error_code = 'cannot_message', error_message = 'sain', created_at = now() - interval '2 hours' where id = $1`, [sain1.ligneId]);
  await q(`update linkedin_action_queue set status = 'failed', error_code = 'cannot_message', error_message = 'sain', created_at = now() - interval '1 hour' where id = $1`, [sain2.ligneId]);
  const nP = await notifs();
  const e170 = await erreur(reparerLignesCoincees(pool, ORG_R, MARDI));
  const [dp, d1, d2] = [await dernier(f602, poison.ligneId), await dernier(f603, sain1.ligneId), await dernier(f604, sain2.ligneId)];
  check('170 une ligne empoisonnee (en tete de file) ne fige pas les suivantes : les deux autres passent echec et notifient, la boucle ne leve pas',
    e170 === null && d1.raw.etat === 'echec' && d2.raw.etat === 'echec' && (await notifs()) === nP + 2, JSON.stringify([e170?.message, d1.raw.etat, d2.raw.etat, await notifs()]));
  check('170b la ligne empoisonnee reste en_cours (retentee au tick suivant), jamais echec sans notification', dp.raw.etat === 'en_cours', JSON.stringify(dp));
  await q(`drop trigger jr_t9_poison on notifications`);
  await reparerLignesCoincees(pool, ORG_R, MARDI);
  check('170c le poison levé, le tick suivant la regle : echec et une notification de plus', (await dernier(f602, poison.ligneId)).raw.etat === 'echec' && (await notifs()) === nP + 3, String(await notifs()));
  await vider();
  // 172. L'index partiel de la migration existe, partiel sur en_cours, pour l'expression queue_id.
  const idx = (await q(`select indexdef from pg_indexes where indexname = 'thread_messages_reponse_en_cours_idx'`)).rows[0]?.indexdef ?? '';
  check('172 l index partiel du balayage existe : expression queue_id, predicat etat = en_cours', idx.includes("raw ->> 'queue_id'") && idx.includes("'en_cours'") && idx.includes('WHERE'), idx);

  // 162 / 163. Contact sans adresse : deduite de l'identifiant de membre RECONNU, refusee sinon.
  const sansUrl = async (n, provider) => {
    await q(`insert into contacts (id, organization_id, email, linkedin_url, linkedin_provider_id) values ($1, $2, $3, null, $4)`, [id(n), ORG_R, `r${n}@example.test`, provider]);
    return (await q(`insert into threads (organization_id, contact_id, channel, is_read) values ($1, $2, 'linkedin_message', false) returning id`, [ORG_R, id(n)])).rows[0].id;
  };
  const f700 = await sansUrl(700, 'ACoAAreplid700');
  let e162;
  const x162 = await erreur((async () => { e162 = await enfilerReponseLinkedIn(pool, ORG_R, { threadId: f700, corps: 'Bonjour 700' }); })());
  const u162 = e162 ? (await q(`select linkedin_url from linkedin_action_queue where id = $1`, [e162.ligneId])).rows[0].linkedin_url : x162?.message;
  check('162 contact sans adresse mais avec un identifiant de membre reconnu : l adresse est deduite', u162 === 'https://www.linkedin.com/in/ACoAAreplid700', u162);
  const f701 = await sansUrl(701, 'pas un membre');
  const avant163 = await nFile();
  const e163 = await erreur(enfilerReponseLinkedIn(pool, ORG_R, { threadId: f701, corps: 'Bonjour 701' }));
  check('163 identifiant non reconnu : refus, aucune adresse fabriquee, rien enfile', e163 instanceof ErreurReponseImpossible && (await nFile()) === avant163, e163?.message);
  await vider();
}

// Tâche 10 : une réponse classée sans son corps est reclassée quand le corps arrive, et le rejeu sur l'existant
// (sur commande, à blanc par défaut). Org dédiée : le rejeu balaie toute une organisation, les sections
// précédentes y laisseraient des fils qui ne sont pas les siens.
async function reclassementTardif() {
  const ORG_R10 = '00000000-0000-0000-0000-0000000000e1';
  await q(`insert into organizations (id, name, slug) values ($1, 'Org R10', 'org-r10')`, [ORG_R10]);
  const org = ORG_R10;
  // Un membre : sans lui une notification n'insère aucune ligne et rien ne se compte.
  await q(`insert into auth.users (id, email) values ($1, 'membre-r10@example.test')`, [id(830)]);
  await q(`insert into memberships (organization_id, user_id, role) values ($1, $2, 'admin')`, [org, id(830)]);
  const camp = (await q(`insert into campaigns (organization_id, name, status) values ($1, 'Camp R10', 'active') returning id`, [org])).rows[0].id;
  const AUTO = { 'auto-submitted': 'auto-replied' };
  const contact = (n, email, url = null) => q(`insert into contacts (id, organization_id, email, linkedin_url) values ($1, $2, $3, $4)`, [id(n), org, email, url]);
  const inscrire = (n, statut = 'active') => q(`insert into enrollments (organization_id, campaign_id, contact_id, status) values ($1, $2, $3, $4)`, [org, camp, id(n), statut]);
  const insc = async (n) => (await q(`select status::text as s, stop_reason from enrollments where contact_id = $1`, [id(n)])).rows[0];
  const fil = async (n, canal = 'email') => (await q(`select classification::text as c from threads where organization_id = $1 and contact_id = $2 and channel = $3::channel_kind`, [org, id(n), canal])).rows[0]?.c;
  const etat = async (n) => (await q(`select status::text as s from contacts where id = $1`, [id(n)])).rows[0].s;
  const nMessages = async (n) => (await q(`select count(*)::int as n from thread_messages m join threads t on t.id = m.thread_id where t.contact_id = $1`, [id(n)])).rows[0].n;
  const corps = async (n) => (await q(`select m.body from thread_messages m join threads t on t.id = m.thread_id where t.contact_id = $1 and m.direction = 'in' order by m.sent_at desc limit 1`, [id(n)])).rows[0]?.body;
  const nSupp = async (n) => (await q(`select count(*)::int as n from suppressions where organization_id = $1 and value ilike $2`, [org, `%${n}%`])).rows[0].n;
  const nEvt = async (n) => (await q(`select count(*)::int as n from audit_events where entity_id = $1 and action = 'contact.excluded_after_reply'`, [id(n)])).rows[0].n;
  const nNotifs = async () => (await q(`select count(*)::int as n from notifications where organization_id = $1`, [org])).rows[0].n;
  // Empreinte de TOUTE la base publique : chaque ligne de chaque table, sans en nommer aucune.
  const empreinte = async () => {
    const tables = (await q(`select tablename from pg_tables where schemaname = 'public' order by tablename`)).rows;
    const parts = [];
    for (const { tablename } of tables) {
      parts.push(`${tablename}:${(await q(`select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as h from public."${tablename}" x`)).rows[0].h}`);
    }
    return parts.join(',');
  };

  // 173. Le cas réel : classée sans corps (en-têtes automatiques seuls), la séquence reprend, puis le corps arrive.
  await contact(800, 'exemplecorp@example.test');
  await inscrire(800);
  const p1 = await recordInboundReply(pool, org, { contactId: id(800), channel: 'email', body: '', headers: AUTO, providerMessageId: 'urn:li:msg_message:p800' });
  check('173a départ : sans corps, classée auto_absence, séquence en pause (le défaut tel qu il est arrivé)', p1.classification === 'auto_absence' && (await insc(800)).s === 'paused_absence', JSON.stringify([p1.classification, await insc(800)]));
  await q(`update enrollments set status = 'active', resume_at = null where contact_id = $1`, [id(800)]);
  const p2 = await recordInboundReply(pool, org, { contactId: id(800), channel: 'email', body: 'I have left Exemple Corp and this mailbox is not monitored.', headers: AUTO, providerMessageId: 'urn:li:msg_message:p800' });
  const i800 = await insc(800);
  check('173 le corps arrive après coup : le fil devient auto_left_company et la séquence reprise est ARRETEE (contact_left), pas reprise',
    !p2.isNew && p2.reclasse === true && p2.classification === 'auto_left_company' && (await fil(800)) === 'auto_left_company' && i800.s === 'stopped' && i800.stop_reason === 'contact_left', JSON.stringify([p2, await fil(800), i800]));
  check('173b le corps est stocké sur le message existant, sans second message', (await corps(800)) === 'I have left Exemple Corp and this mailbox is not monitored.' && (await nMessages(800)) === 1, `${await corps(800)} / ${await nMessages(800)}`);
  check('173c un départ n exclut pas', (await etat(800)) === 'active' && (await nSupp('exemplecorp')) === 0, await etat(800));

  // 174. Corps vide apporté : rien. Corps déjà stocké : rien (même un corps différent).
  await contact(801, 'vide@example.test');
  await inscrire(801);
  await recordInboundReply(pool, org, { contactId: id(801), channel: 'email', body: '', headers: AUTO, providerMessageId: 'urn:li:msg_message:p801' });
  await q(`update enrollments set status = 'active', resume_at = null where contact_id = $1`, [id(801)]);
  const avant = await empreinte();
  await recordInboundReply(pool, org, { contactId: id(801), channel: 'email', body: '   ', headers: AUTO, providerMessageId: 'urn:li:msg_message:p801' });
  check('174 un corps toujours vide : rien ne change dans toute la base', (await empreinte()) === avant && (await fil(801)) === 'auto_absence');
  // 174b. Corps tardif qui confirme la classification (absence datée) : le corps est complété, la séquence reprise n est pas re-pausée.
  await contact(806, 'confirme@example.test');
  await inscrire(806);
  await recordInboundReply(pool, org, { contactId: id(806), channel: 'email', body: '', headers: AUTO, providerMessageId: 'urn:li:msg_message:p806' });
  await q(`update enrollments set status = 'active', resume_at = null where contact_id = $1`, [id(806)]);
  await recordInboundReply(pool, org, { contactId: id(806), channel: 'email', body: 'Out of office until 12/11.', headers: AUTO, providerMessageId: 'urn:li:msg_message:p806' });
  check('174b un corps tardif qui confirme auto_absence : corps complété, aucune conséquence rejouée (la séquence reste active)',
    (await corps(806)) === 'Out of office until 12/11.' && (await fil(806)) === 'auto_absence' && (await insc(806)).s === 'active', JSON.stringify([await corps(806), await insc(806)]));
  await contact(802, 'plein@example.test');
  await inscrire(802);
  await recordInboundReply(pool, org, { contactId: id(802), channel: 'email', body: 'Je suis en conges, de retour le 20.', headers: AUTO, providerMessageId: 'urn:li:msg_message:p802' });
  const avant2 = await empreinte();
  await recordInboundReply(pool, org, { contactId: id(802), channel: 'email', body: 'I have left Exemple Corp and this mailbox is not monitored.', headers: AUTO, providerMessageId: 'urn:li:msg_message:p802' });
  check('175 un corps déjà stocké n est jamais réécrit ni reclassé, même si le corps apporté diffère', (await empreinte()) === avant2 && (await fil(802)) === 'auto_absence');

  // 176. human_reply retrouvée : exclusion posée, séquence en replied. Rejouée, rien de plus.
  await contact(803, 'humain@example.test', 'https://www.linkedin.com/in/humain-803');
  await inscrire(803);
  await recordInboundReply(pool, org, { contactId: id(803), channel: 'email', body: '', headers: AUTO, providerMessageId: 'urn:li:msg_message:p803' });
  await q(`update enrollments set status = 'active', resume_at = null where contact_id = $1`, [id(803)]);
  const n0 = await nNotifs();
  const h2 = await recordInboundReply(pool, org, { contactId: id(803), channel: 'email', body: 'Oui, rappelez-moi demain.', providerMessageId: 'urn:li:msg_message:p803' });
  check('176 le corps arrivé dit une vraie réponse : human_reply, contact exclu, suppression posée, séquence replied',
    !h2.isNew && (await fil(803)) === 'human_reply' && (await etat(803)) === 'do_not_contact' && (await nSupp('humain')) >= 2 && (await insc(803)).s === 'replied', JSON.stringify([await fil(803), await etat(803), await nSupp('humain'), await insc(803)]));
  const s803 = await nSupp('humain');
  const e803 = await nEvt(803);
  const h3 = await recordInboundReply(pool, org, { contactId: id(803), channel: 'email', body: 'Oui, rappelez-moi demain.', providerMessageId: 'urn:li:msg_message:p803' });
  check('176b la même livraison rejouée : reclasse false, aucun doublon de suppression, aucun second événement', !h3.reclasse && (await nSupp('humain')) === s803 && (await nEvt(803)) === e803 && e803 === 1, `${await nSupp('humain')} / ${await nEvt(803)}`);
  check('176c le corps tardif qui révèle une réponse humaine : reclasse true (les appelants notifient, l opérateur n avait vu qu une absence) ; recordInboundReply lui-même ne notifie pas', h2.reclasse === true && (await nNotifs()) === n0, `${h2.reclasse} / ${n0} -> ${await nNotifs()}`);

  // 177. Une human_reply n est jamais déclassée par un corps tardif.
  await contact(804, 'jamais@example.test');
  await recordInboundReply(pool, org, { contactId: id(804), channel: 'email', body: '', providerMessageId: 'urn:li:msg_message:p804' });
  const r804 = await recordInboundReply(pool, org, { contactId: id(804), channel: 'email', body: 'I have left Exemple Corp and this mailbox is not monitored.', providerMessageId: 'urn:li:msg_message:p804' });
  check('177 une human_reply (déjà exclue) n est pas déclassée par un corps tardif, et n alerte pas', r804.reclasse === false && (await fil(804)) === 'human_reply' && (await etat(804)) === 'do_not_contact', `${await fil(804)} / ${await etat(804)}`);

  // 178. Un message qui n est pas le dernier du fil porte son corps, mais pas la classification du fil.
  await contact(805, 'ancien@example.test');
  await recordInboundReply(pool, org, { contactId: id(805), channel: 'email', body: '', headers: AUTO, providerMessageId: 'urn:li:msg_message:p805a' });
  await q(`update thread_messages set sent_at = now() - interval '2 days' where provider_message_id = 'urn:li:msg_message:p805a'`);
  await q(`insert into thread_messages (thread_id, direction, body, provider_message_id, headers, sent_at) select thread_id, 'in', 'Je suis en conges.', 'urn:li:msg_message:p805b', '{"auto-submitted":"auto-replied"}'::jsonb, now() from thread_messages where provider_message_id = 'urn:li:msg_message:p805a'`);
  await recordInboundReply(pool, org, { contactId: id(805), channel: 'email', body: 'I have left Exemple Corp and this mailbox is not monitored.', headers: AUTO, providerMessageId: 'urn:li:msg_message:p805a' });
  const b805 = (await q(`select body from thread_messages where provider_message_id = 'urn:li:msg_message:p805a'`)).rows[0].body;
  check('178 un message plus ancien que le dernier du fil : son corps est complété, la classification du fil (portée par le dernier) ne bouge pas', b805 === 'I have left Exemple Corp and this mailbox is not monitored.' && (await fil(805)) === 'auto_absence', `${b805} / ${await fil(805)}`);

  // Rejeu sur l existant. Fixtures posées en SQL : ce sont des états hérités, sans passer par le correctif.
  const poser = async (n, email, classification, corpsMsg, headers, { statutContact = 'active', canal = 'email', url = null } = {}) => {
    await q(`insert into contacts (id, organization_id, email, linkedin_url, status) values ($1, $2, $3, $4, $5::contact_status)`, [id(n), org, email, url, statutContact]);
    const f = (await q(`insert into threads (organization_id, contact_id, channel, classification, is_read) values ($1, $2, $3::channel_kind, $4::thread_classification, false) returning id`, [org, id(n), canal, classification])).rows[0].id;
    await q(`insert into thread_messages (thread_id, direction, body, headers, sent_at) values ($1, 'in', $2, $3::jsonb, now() - interval '1 hour')`, [f, corpsMsg, headers ? JSON.stringify(headers) : null]);
    return f;
  };
  await poser(810, 'r-parti@example.test', 'auto_absence', 'I have left Exemple Corp and this mailbox is not monitored.', AUTO);
  await inscrire(810);
  await poser(811, 'r-humain@example.test', 'auto_absence', 'Oui, rappelez-moi demain.', null, { url: 'https://www.linkedin.com/in/r-humain-811' });
  await inscrire(811);
  await poser(812, 'r-absent@example.test', 'auto_absence', 'Je suis en conges, de retour le 20.', AUTO);
  await poser(813, 'r-vide@example.test', 'auto_absence', '', AUTO);
  await poser(814, 'r-deja@example.test', 'auto_absence', 'Non merci.', null, { statutContact: 'do_not_contact' });
  await q(`insert into suppressions (organization_id, scope, value, reason, origin) values ($1, 'email', 'r-deja@example.test', 'operator_do_not_contact', 'manual')`, [org]);
  await poser(815, 'r-humain-deja@example.test', 'human_reply', 'I have left Exemple Corp and this mailbox is not monitored.', null);
  // Deux fils, un seul contact : exclu une fois.
  await poser(816, 'r-deux@example.test', 'auto_absence', 'Bonjour, ça m intéresse.', null);
  await inscrire(816);
  await q(`insert into threads (organization_id, contact_id, channel, classification, is_read) values ($1, $2, 'linkedin_message', 'auto_absence', false)`, [org, id(816)]);
  await q(`insert into thread_messages (thread_id, direction, body, sent_at) select id, 'in', 'Oui, avec plaisir.', now() - interval '1 hour' from threads where contact_id = $1 and channel = 'linkedin_message'`, [id(816)]);
  // Deux envois en file pour 811 (un message, une réponse d opérateur qui ne s annule jamais) : un seul sera annulé.
  await q(`insert into linkedin_action_queue (organization_id, contact_id, linkedin_url, kind, message_body, method, status, origine) values ($1, $2, 'https://www.linkedin.com/in/r-humain-811', 'message', 'x', 'serveur', 'pending', 'sequence'), ($1, $2, 'https://www.linkedin.com/in/r-humain-811', 'message', 'y', 'serveur', 'pending', 'reponse')`, [org, id(811)]);
  // Même situation dans une AUTRE organisation : le rejeu de R10 n y touche pas.
  await q(`insert into contacts (id, organization_id, email) values ($1, $2, 'a-autre-org@example.test')`, [id(820), ORG_A]);
  const fA = (await q(`insert into threads (organization_id, contact_id, channel, classification, is_read) values ($1, $2, 'email', 'auto_absence', false) returning id`, [ORG_A, id(820)])).rows[0].id;
  await q(`insert into thread_messages (thread_id, direction, body, sent_at) values ($1, 'in', 'Oui, rappelez-moi demain.', now())`, [fA]);

  const base = await empreinte();
  const notifs0 = await nNotifs();
  const blanc = await rejouerClassement(pool, org);
  check('179 à blanc (défaut) : le compte-rendu annonce ce qui serait fait', JSON.stringify(blanc) === JSON.stringify({ relus: 9, reclasses: 5, exclus: 2, envoisAnnules: 1, sequencesArretees: 3, notifications: 5, echecs: 0 }), JSON.stringify(blanc));
  check('179b à blanc : l état COMPLET de la base (toutes les tables) est identique avant et après', (await empreinte()) === base);
  const reel = await rejouerClassement(pool, org, { appliquer: true });
  check('180 appliqué : le même compte-rendu que le mode à blanc', JSON.stringify(reel) === JSON.stringify(blanc), JSON.stringify(reel));
  check('181 appliqué : départ arrêté, réponses humaines exclues, absence légitime et corps vide intacts',
    (await fil(810)) === 'auto_left_company' && (await insc(810)).s === 'stopped' && (await etat(810)) === 'active' &&
    (await fil(811)) === 'human_reply' && (await etat(811)) === 'do_not_contact' && (await insc(811)).s === 'replied' &&
    (await fil(812)) === 'auto_absence' && (await etat(812)) === 'active' && (await fil(813)) === 'auto_absence' && (await fil(815)) === 'human_reply',
    JSON.stringify([await fil(810), await insc(810), await fil(811), await etat(811), await insc(811), await fil(812), await fil(813)]));
  const file = (await q(`select origine, status::text as s from linkedin_action_queue where organization_id = $1 and contact_id = $2 order by origine`, [org, id(811)])).rows;
  check('182 les envois en file de l exclu : celui de la séquence annulé, la réponse de l opérateur intacte', JSON.stringify(file) === JSON.stringify([{ origine: 'reponse', s: 'pending' }, { origine: 'sequence', s: 'cancelled' }]), JSON.stringify(file));
  check('183 contact déjà do_not_contact : reclassé, mais pas réécrit (aucune suppression de plus, aucun événement)', (await fil(814)) === 'human_reply' && (await nSupp('r-deja')) === 1 && (await nEvt(814)) === 0, `${await nSupp('r-deja')} / ${await nEvt(814)}`);
  check('184 contact à deux fils : exclu une fois (un événement, une suppression email)', (await fil(816)) === 'human_reply' && (await fil(816, 'linkedin_message')) === 'human_reply' && (await nEvt(816)) === 1 && (await nSupp('r-deux')) === 1, `${await nEvt(816)} / ${await nSupp('r-deux')}`);
  check('185 l autre organisation n est pas touchée', (await q(`select classification::text as c from threads where id = $1`, [fA])).rows[0].c === 'auto_absence' && (await etat(820)) === 'active');
  check('186 appliqué : exactement les 5 notifications annoncées (un membre), et le mode à blanc n en avait posé aucune (179b)', (await nNotifs()) === notifs0 + 5, `${notifs0} -> ${await nNotifs()}`);

  // Rejeu rejoué : plus rien à faire, et l état ne bouge pas.
  const apres = await empreinte();
  const second = await rejouerClassement(pool, org, { appliquer: true });
  check('187 le rejeu joué deux fois : le second ne relit que les absences légitimes, ne reclasse rien, ne change rien', JSON.stringify(second) === JSON.stringify({ relus: 4, reclasses: 0, exclus: 0, envoisAnnules: 0, sequencesArretees: 0, notifications: 0, echecs: 0 }) && (await empreinte()) === apres, JSON.stringify(second));
  // Cas d un rejeu interrompu : le fil est resté auto_absence alors que le contact est déjà exclu.
  await q(`update threads set classification = 'auto_absence' where organization_id = $1 and contact_id = $2`, [org, id(811)]);
  const s811 = await nSupp('r-humain'), e811 = await nEvt(811);
  const tiers = await rejouerClassement(pool, org, { appliquer: true });
  check('188 contact déjà exclu par un passage précédent : reclassé, jamais exclu une seconde fois (suppressions et événements inchangés)',
    JSON.stringify(tiers) === JSON.stringify({ relus: 5, reclasses: 1, exclus: 0, envoisAnnules: 0, sequencesArretees: 0, notifications: 1, echecs: 0 }) && (await nSupp('r-humain')) === s811 && (await nEvt(811)) === e811, JSON.stringify([tiers, await nSupp('r-humain'), await nEvt(811)]));
  // 189. Un fil empoisonné (le plus ancien) n'emporte ni les compteurs ni les fils suivants.
  const poseAncien = async (n, email, corpsMsg) => {
    const f = await poser(n, email, 'auto_absence', corpsMsg, null);
    await q(`update threads set created_at = $2::timestamptz where id = $1`, [f, n === 840 ? '2000-01-01' : '2000-01-02']);
    return f;
  };
  const fPoison = await poseAncien(840, 'poison@example.test', 'Oui merci.');
  await poseAncien(841, 'suivant@example.test', 'Oui, volontiers.');
  await q(`create or replace function jr_t10_poison_fil() returns trigger language plpgsql as $f$ begin if new.id = '${fPoison}' then raise exception 'fil empoisonne'; end if; return new; end $f$`);
  await q(`create trigger jr_t10_poison_fil before update on threads for each row execute function jr_t10_poison_fil()`);
  const nN = await nNotifs();
  let pz = null;
  const ePz = await erreur((async () => { pz = await rejouerClassement(pool, org, { appliquer: true }); })());
  check('189 un fil empoisonné en tête : un échec compté, le suivant aboutit (reclassé, exclu, notifié), les compteurs ne sont pas perdus',
    ePz === null && pz?.echecs === 1 && pz?.reclasses === 1 && pz?.exclus === 1 && pz?.notifications === 1 && (await fil(841)) === 'human_reply' && (await etat(841)) === 'do_not_contact' && (await nNotifs()) === nN + 1,
    JSON.stringify([ePz?.message, pz]));
  check('189b le fil empoisonné est intact (sa transaction est défaite : classe, contact, aucune notification)', (await fil(840)) === 'auto_absence' && (await etat(840)) === 'active' && (await nSupp('poison@')) === 0);
  await q(`drop trigger jr_t10_poison_fil on threads`);
  const pz2 = await rejouerClassement(pool, org, { appliquer: true });
  check('189c le poison levé, le passage suivant rattrape le fil resté en arrière', pz2.echecs === 0 && pz2.reclasses === 1 && (await fil(840)) === 'human_reply', JSON.stringify(pz2));

  // 190. Panne sur le chemin du corps tardif : la relève (recordInboundReply) ne lève pas, le corps reste à rattraper.
  await contact(842, 'panne@example.test');
  await inscrire(842);
  await recordInboundReply(pool, org, { contactId: id(842), channel: 'email', body: '', headers: AUTO, providerMessageId: 'urn:li:msg_message:p842' });
  await q(`create or replace function jr_t10_poison_corps() returns trigger language plpgsql as $f$ begin if new.body = 'corps empoisonne' then raise exception 'ecriture refusee'; end if; return new; end $f$`);
  await q(`create trigger jr_t10_poison_corps before update on thread_messages for each row execute function jr_t10_poison_corps()`);
  let r842 = null;
  const e842 = await erreur((async () => { r842 = await recordInboundReply(pool, org, { contactId: id(842), channel: 'email', body: 'corps empoisonne', headers: AUTO, providerMessageId: 'urn:li:msg_message:p842' }); })());
  check('190 une panne à l écriture du corps tardif ne fait pas lever la relève : isNew false, reclasse false, corps toujours vide', e842 === null && r842?.isNew === false && r842?.reclasse === false && (await corps(842)) === '', JSON.stringify([e842?.message, r842, await corps(842)]));
  await q(`drop trigger jr_t10_poison_corps on thread_messages`);
  const r842b = await recordInboundReply(pool, org, { contactId: id(842), channel: 'email', body: 'I have left Exemple Corp and this mailbox is not monitored.', headers: AUTO, providerMessageId: 'urn:li:msg_message:p842' });
  check('190b la panne passée, le passage suivant rattrape le corps et reclasse', r842b.reclasse === true && (await fil(842)) === 'auto_left_company', JSON.stringify(r842b));

  // 191. Un message connu au corps déjà stocké (99 % des relèves) n ouvre AUCUNE transaction ; le témoin : un corps vide en ouvre une.
  let connexions = 0;
  const compte = { query: (...a) => pool.query(...a), connect: () => { connexions += 1; return pool.connect(); } };
  await recordInboundReply(compte, org, { contactId: id(802), channel: 'email', body: 'Je suis en conges, de retour le 20.', headers: AUTO, providerMessageId: 'urn:li:msg_message:p802' });
  check('191 message connu, corps déjà stocké : aucune connexion louée, aucune transaction', connexions === 0, String(connexions));
  await contact(843, 'temoin@example.test');
  await recordInboundReply(pool, org, { contactId: id(843), channel: 'email', body: '', headers: AUTO, providerMessageId: 'urn:li:msg_message:p843' });
  await recordInboundReply(compte, org, { contactId: id(843), channel: 'email', body: 'Out of office until 12/11.', headers: AUTO, providerMessageId: 'urn:li:msg_message:p843' });
  check('191b témoin : un corps stocké vide, lui, ouvre bien sa transaction (le compteur sait voir)', connexions === 1, String(connexions));
}

// Tâche 12 : le parcours ENCHAÎNÉ, sur un seul contact. Chaque maillon est prouvé ailleurs ; seul ce parcours dit si
// l'opérateur peut travailler : une réponse exclut, annule ce qui part tout seul, et laisse malgré tout répondre.
// Le vrai chemin (recordInboundReply, repondreAuFil, reclamerProchaineAction, regler) : aucun état posé à la main après le départ.
async function parcoursComplet() {
  const ORG_S = '00000000-0000-0000-0000-0000000000f1';
  const org = ORG_S;
  await q(`insert into organizations (id, name, slug) values ($1, 'Org S', 'org-s')`, [org]);
  await q(`insert into linkedin_server_sessions (organization_id, status) values ($1, 'active')`, [org]);
  await q(`insert into auth.users (id, email) values ($1, 'membre-s@example.test')`, [id(9100)]);
  await q(`insert into memberships (organization_id, user_id, role) values ($1, $2, 'admin')`, [org, id(9100)]);
  const MARDI = new Date('2026-09-15T10:00:00.000Z');
  const AVANT = '2026-09-10T08:00:00.000Z';
  const URL = 'https://www.linkedin.com/in/parcours-900';
  const transports = { graph: async () => { throw new Error('graph appele'); }, salesblink: async () => { throw new Error('salesblink appele'); } };

  // 192. Le départ : inscrit, séquence active, un envoi LinkedIn pending en file avec son action liée.
  await q(`insert into contacts (id, organization_id, email, linkedin_url) values ($1, $2, 'parcours@example.test', $3)`, [id(900), org, URL]);
  const camp = (await q(`insert into campaigns (organization_id, name, status) values ($1, 'Camp S', 'active') returning id`, [org])).rows[0].id;
  const enr = (await q(`insert into enrollments (organization_id, campaign_id, contact_id, status) values ($1, $2, $3, 'active') returning id`, [org, camp, id(900)])).rows[0].id;
  const action = (await q(`insert into actions (organization_id, enrollment_id, channel, status, idempotency_key) values ($1, $2, 'linkedin_message', 'scheduled', 't12-parcours') returning id`, [org, enr])).rows[0].id;
  const envoi = (await q(
    `insert into linkedin_action_queue (organization_id, contact_id, linkedin_url, kind, message_body, method, status, origine, action_id, scheduled_for)
     values ($1, $2, $3, 'message', 'relance', 'serveur', 'pending', 'sequence', $4, $5::timestamptz) returning id`,
    [org, id(900), URL, action, AVANT],
  )).rows[0].id;
  const lireEnvoi = async (i) => (await q(`select status, error_code, origine from linkedin_action_queue where id = $1`, [i])).rows[0];
  const depart = { c: (await q(`select status::text as s from contacts where id = $1`, [id(900)])).rows[0].s, e: (await q(`select status::text as s from enrollments where id = $1`, [enr])).rows[0].s,
    a: (await q(`select status::text as s from actions where id = $1`, [action])).rows[0].s, q: (await lireEnvoi(envoi)).status };
  check('192 depart : contact actif, inscription active, action scheduled, envoi pending',
    depart.c === 'active' && depart.e === 'active' && depart.a === 'scheduled' && depart.q === 'pending', JSON.stringify(depart));

  // 193. La réponse entre par le VRAI chemin de production : le handler de relève (recordInboundReply PUIS notifyReply, que
  // recordInboundReply n'appelle pas : la notification est le fait de l'appelant). Un pilote qui rend une boîte de réception.
  const MOI = 'urn:li:fsd_profile:ACoAAmoi-s';
  const recu = Date.now() + 1000;
  const conversation = { elements: [] };
  const pilote = {
    aller: async () => undefined, url: async () => 'https://www.linkedin.com/feed/', saisir: async () => undefined, presserEntree: async () => undefined,
    texte: async () => '', attendre: async () => true, effacerCookies: async () => undefined, fermer: async () => undefined,
    requete: async (u) => {
      if (u === 'https://www.linkedin.com/voyager/api/me') {
        return { statut: 200, corps: JSON.stringify({ data: { '*miniProfile': 'urn:li:fs_miniProfile:ACoAAmoi-s' }, included: [{ entityUrn: 'urn:li:fs_miniProfile:ACoAAmoi-s', publicIdentifier: 'moi-s' }] }) };
      }
      if (u === urlConversations(MOI, 20)) return { statut: 200, corps: JSON.stringify({ data: { messengerConversationsX: conversation } }) };
      throw new Error(`requete non prevue : ${u}`);
    },
  };
  const deps = { pool, env: { JAY_REACH_LINKEDIN: '1' }, ouvrirNavigateur: async () => pilote, releverSortie: async () => ({ ip: '203.0.113.7' }) };
  await traiterReleveLinkedIn(deps, { organizationId: org }); // boite vide : pose le compte et le curseur
  conversation.elements = [{
    entityUrn: 'urn:li:msg_conversation:c-parcours', lastActivityAt: recu, groupChat: false,
    conversationParticipants: [
      { hostIdentityUrn: MOI, participantType: { member: { profileUrl: 'https://www.linkedin.com/in/moi-s' } } },
      { hostIdentityUrn: 'urn:li:fsd_profile:ACoAAparcours', participantType: { member: { profileUrl: URL } } },
    ],
    messages: { elements: [{ entityUrn: 'urn:li:msg_message:parcours', deliveredAt: recu, sender: { hostIdentityUrn: 'urn:li:fsd_profile:ACoAAparcours' }, body: { text: 'Bonjour, merci pour votre message, on se rappelle la semaine prochaine.' } }] },
  }];
  await traiterReleveLinkedIn(deps, { organizationId: org });
  const entrants = (await q(`select t.classification::text as c, m.direction from thread_messages m join threads t on t.id = m.thread_id where t.contact_id = $1`, [id(900)])).rows;
  check('193 la reponse humaine entre par la releve (rattachee par URL, classee human_reply, un seul message entrant)',
    entrants.length === 1 && entrants[0].c === 'human_reply' && entrants[0].direction === 'in', JSON.stringify(entrants));

  // 194 a 197. Les consequences, une a une.
  check('194 le contact est do_not_contact', (await q(`select status::text as s from contacts where id = $1`, [id(900)])).rows[0].s === 'do_not_contact');
  const opp = (await q(`select scope::text as scope, reason from suppressions where organization_id = $1 and (lower(value) = 'parcours@example.test' or value = 'https://www.linkedin.com/in/parcours-900')`, [org])).rows;
  check('195 ses oppositions sont posees : email ET linkedin, reponse_recue',
    opp.length === 2 && opp.some((o) => o.scope === 'email') && opp.some((o) => o.scope === 'linkedin') && opp.every((o) => o.reason === 'reponse_recue'), JSON.stringify(opp));
  const insc = (await q(`select status::text as s from enrollments where id = $1`, [enr])).rows[0].s;
  check('196 sa sequence est arretee (inscription replied : plus jamais relancee)', insc === 'replied', insc);
  const nb = (await q(`select count(*)::int as n from notifications where organization_id = $1 and event = 'contact.replied'`, [org])).rows[0].n;
  check('197 l operateur est notifie (contact.replied, une fois : par la releve, pas par recordInboundReply)', nb === 1, String(nb));

  // 198. Rien ne partira plus tout seul.
  const ap = await lireEnvoi(envoi);
  const aa = (await q(`select status::text as s from actions where id = $1`, [action])).rows[0].s;
  check('198 l envoi pending est cancelled (contact_exclu) et son action skipped', ap.status === 'cancelled' && ap.error_code === 'contact_exclu' && aa === 'skipped', JSON.stringify([ap, aa]));

  // 199. L'operateur repond depuis l'application.
  const fil = (await q(`select id from threads where organization_id = $1 and contact_id = $2 and channel = 'linkedin_message'`, [org, id(900)])).rows[0].id;
  let rep;
  const err = await erreur((async () => { rep = await repondreAuFil(pool, org, { threadId: fil, corps: 'Merci pour votre retour !' }, transports); })());
  if (err) { check('199 pre : repondreAuFil ne leve pas', false, err.message); return; }
  const ligneRep = await lireEnvoi(rep.messageId);
  const sortant = (await q(`select sent_at, raw from thread_messages where thread_id = $1 and direction = 'out'`, [fil])).rows;
  check('199 la reponse s enfile (pending, origine reponse) et apparait en_cours dans le fil, sans date',
    rep.transport === 'linkedin' && ligneRep.status === 'pending' && ligneRep.origine === 'reponse'
      && sortant.length === 1 && sortant[0].raw.etat === 'en_cours' && sortant[0].sent_at === null, JSON.stringify([rep, ligneRep, sortant]));

  // 200, 201. La reclamation rend cette ligne malgre l'exclusion.
  await q(`update linkedin_action_queue set scheduled_for = $2 where id = $1`, [rep.messageId, AVANT]);
  const rec = await reclamerProchaineAction(pool, org, MARDI);
  check('200 la reclamation rend la reponse malgre le contact exclu (et non l envoi annule)', rec.action?.id === rep.messageId && rec.action?.origine === 'reponse' && rec.motif === null, JSON.stringify(rec));
  check('201 la ligne est passee processing', (await lireEnvoi(rep.messageId)).status === 'processing', JSON.stringify(await lireEnvoi(rep.messageId)));
  if (!rec.action) return;

  // 202, 203. L'envoi aboutit, par le vrai `regler` du worker puis la datation du fil.
  const d = { pool, env: {}, ouvrirNavigateur: async () => { throw new Error('navigateur'); }, releverSortie: async () => { throw new Error('releve'); }, pause: async () => undefined };
  await regler(d, { ex: pool, organisationId: org, utilisateurId: null, role: null }, rec.action, { type: 'envoye' });
  const date = await marquerReponseEnvoyee(pool, org, rep.messageId);
  const apres = (await q(`select sent_at, raw from thread_messages where thread_id = $1 and direction = 'out'`, [fil])).rows;
  check('202 la ligne est sent et le message du fil est date, sans etat en_cours',
    (await lireEnvoi(rep.messageId)).status === 'sent' && date === true && apres.length === 1 && apres[0].sent_at !== null && !('etat' in apres[0].raw), JSON.stringify([await lireEnvoi(rep.messageId), date, apres]));
  const toutes = (await q(`select count(*)::int as n from thread_messages where raw->>'queue_id' = $1`, [rep.messageId])).rows[0].n;
  const total = (await q(`select count(*)::int as n from thread_messages where thread_id = $1`, [fil])).rows[0].n;
  check('203 UNE seule ligne dans thread_messages pour cette reponse (et le fil ne compte que l entrante et elle)', toutes === 1 && total === 2, `${toutes} / ${total}`);
}

// Revue finale (16/10), 204 a 224 : ce qu'aucune tache ne portait isolement. Organisations propres a la section (W : jours et
// heures de la releve ; N : filet des notifications ; G : gardes d'inscription ; L : liste de la Reception).
const piloteDeLaReleve = (moi, conversation, publicId) => ({
  aller: async () => undefined, url: async () => 'https://www.linkedin.com/feed/', saisir: async () => undefined, presserEntree: async () => undefined,
  texte: async () => '', attendre: async () => true, effacerCookies: async () => undefined, fermer: async () => undefined,
  requete: async (u) => {
    const nu = moi.replace('urn:li:fsd_profile:', '');
    if (u === 'https://www.linkedin.com/voyager/api/me') {
      return { statut: 200, corps: JSON.stringify({ data: { '*miniProfile': `urn:li:fs_miniProfile:${nu}` }, included: [{ entityUrn: `urn:li:fs_miniProfile:${nu}`, publicIdentifier: publicId }] }) };
    }
    if (u === urlConversations(moi, 20)) return { statut: 200, corps: JSON.stringify({ data: { messengerConversationsX: conversation } }) };
    throw new Error(`requete non prevue : ${u}`);
  },
});
const conversationDe = (moi, idm, de, url, quand, texte) => ({
  entityUrn: `urn:li:msg_conversation:c-${idm}`, lastActivityAt: quand, groupChat: false,
  conversationParticipants: [
    { hostIdentityUrn: moi, participantType: { member: { profileUrl: 'https://www.linkedin.com/in/moi-section' } } },
    { hostIdentityUrn: `urn:li:fsd_profile:${de}`, participantType: { member: { profileUrl: url } } },
  ],
  messages: { elements: [{ entityUrn: `urn:li:msg_message:${idm}`, deliveredAt: quand, sender: { hostIdentityUrn: `urn:li:fsd_profile:${de}` }, body: { text: texte } }] },
});

async function releveHorsJoursEtHoraires() {
  const ORG_W = '00000000-0000-0000-0000-0000000000f2';
  await q(`insert into organizations (id, name, slug) values ($1, 'Org W', 'org-w')`, [ORG_W]);
  await q(`insert into linkedin_server_sessions (organization_id, status) values ($1, 'active')`, [ORG_W]);
  const MOI = 'urn:li:fsd_profile:ACoAAmoi-w';
  const heureParis = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Europe/Paris' }).format(new Date())) % 24;
  const jourParis = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'Europe/Paris' }).format(new Date())];
  const sansAujourdhui = [1, 2, 3, 4, 5, 6, 7].filter((j) => j !== jourParis);
  // Plage HORAIRE ouverte toute la journee, mais le jour d'aujourd'hui ABSENT de send_days : c'est le « samedi » de la revue.
  await q(
    `insert into linkedin_settings (organization_id, send_from_hour, send_to_hour, send_days, timezone) values ($1, 0, 24, $2::int[], 'Europe/Paris')`,
    [ORG_W, sansAujourdhui],
  );
  let ouvertures = 0;
  const pilote = piloteDeLaReleve(MOI, { elements: [] }, 'moi-w');
  const deps = { pool, env: { JAY_REACH_LINKEDIN: '1' }, ouvrirNavigateur: async () => { ouvertures += 1; return pilote; }, releverSortie: async () => ({ ip: '203.0.113.7' }) };
  await traiterReleveLinkedIn(deps, { organizationId: ORG_W });
  const etatW = await lireEtat(pool, ORG_W);
  check('204 la releve tourne un jour absent de send_days (les jours ne la bornent pas) : navigateur ouvert, curseur pose', ouvertures === 1 && etatW.curseur !== null, JSON.stringify({ ouvertures, etatW, jourParis }));

  // Paire : au MEME instant, un envoi de sequence est refuse par les memes reglages (la garde de jours existe bel et bien pour lui).
  const c = id(950);
  await q(`insert into contacts (id, organization_id, email, linkedin_url) values ($1, $2, 'w@example.test', 'https://www.linkedin.com/in/w-950')`, [c, ORG_W]);
  await q(
    `insert into linkedin_action_queue (organization_id, contact_id, linkedin_url, kind, message_body, method, status, origine, scheduled_for)
     values ($1, $2, 'https://www.linkedin.com/in/w-950', 'message', 'relance', 'serveur', 'pending', 'sequence', now() - interval '1 day')`,
    [ORG_W, c],
  );
  const envoi = await reclamerProchaineAction(pool, ORG_W, new Date());
  check('205 paire : au meme instant, une ligne de sequence est refusee (hors jours d envoi) alors que la releve a tourne', envoi.action === null && envoi.motif !== null, JSON.stringify(envoi));

  // Hors plage HORAIRE : la releve ne s'ouvre pas (le critere de nuit reste).
  const [de, a] = heureParis <= 20 ? [heureParis + 2, heureParis + 3] : [heureParis - 3, heureParis - 2];
  await q(`update linkedin_settings set send_from_hour = $2, send_to_hour = $3 where organization_id = $1`, [ORG_W, de, a]);
  await traiterReleveLinkedIn(deps, { organizationId: ORG_W });
  check('205b la plage horaire reste respectee : hors des heures reglees, la releve ne s ouvre pas', ouvertures === 1, `${ouvertures} (heure ${heureParis}, plage ${de}-${a})`);
}

async function filetDesNotifications() {
  const ORG_N = '00000000-0000-0000-0000-0000000000f3';
  const ORG_X = '00000000-0000-0000-0000-0000000000f4';
  await q(`insert into organizations (id, name, slug) values ($1, 'Org N', 'org-n'), ($2, 'Org X', 'org-x')`, [ORG_N, ORG_X]);
  await q(`insert into linkedin_server_sessions (organization_id, status) values ($1, 'active')`, [ORG_N]);
  await q(`insert into auth.users (id, email) values ($1, 'membre-n@example.test')`, [id(9300)]);
  await q(`insert into memberships (organization_id, user_id, role) values ($1, $2, 'admin'), ($3, $2, 'admin')`, [ORG_N, id(9300), ORG_X]);
  await q(`insert into linkedin_settings (organization_id, send_from_hour, send_to_hour, send_days, timezone) values ($1, 0, 24, '{1,2,3,4,5,6,7}', 'Europe/Paris')`, [ORG_N]);
  const contact = (n, org) => q(`insert into contacts (id, organization_id, email, linkedin_provider_id) values ($1, $2, $3, $4)`, [id(n), org, `n${n}@example.test`, `ACoAAnotif${n}`]);
  await contact(951, ORG_N); await contact(952, ORG_N); await contact(953, ORG_N); await contact(954, ORG_X);
  const MOI = 'urn:li:fsd_profile:ACoAAmoi-n';
  const conversation = { elements: [] };
  const pilote = piloteDeLaReleve(MOI, conversation, 'moi-n');
  const deps = { pool, env: { JAY_REACH_LINKEDIN: '1' }, ouvrirNavigateur: async () => pilote, releverSortie: async () => ({ ip: '203.0.113.7' }) };
  const releve = () => traiterReleveLinkedIn(deps, { organizationId: ORG_N });
  const notifs = async (org = ORG_N) => Number((await q(`select count(*) as n from notifications where organization_id = $1 and event = 'contact.replied'`, [org])).rows[0].n);
  const marque = async (pm) => (await q(`select m.raw ->> 'notifiee' as n from thread_messages m where m.provider_message_id = $1`, [pm])).rows[0]?.n ?? null;
  const recu = () => Date.now() + 1000;

  await releve(); // boite vide : pose le compte et le curseur
  const vu = (await q(`select account_urn, account_seen_at > now() - interval '5 minutes' as recent from linkedin_server_sessions where organization_id = $1`, [ORG_N])).rows[0];
  check('206 la releve renseigne le compte vu (account_urn, account_seen_at) : l ecran Reglages > LinkedIn dit vrai', vu.account_urn === MOI && vu.recent === true, JSON.stringify(vu));

  // 207. Le chemin nominal : le message est enregistre, notifie, et marque.
  conversation.elements = [conversationDe(MOI, 'n1', 'ACoAAnotif951', 'https://www.linkedin.com/in/n951', recu(), 'Oui, appelez-moi')];
  await releve();
  check('207 une reponse relevee est notifiee une fois ET marquee notifiee (marque ecrite avec la notification)', (await notifs()) === 1 && (await marque('urn:li:msg_message:n1')) === 'true', `${await notifs()} / ${await marque('urn:li:msg_message:n1')}`);

  // 208. Le filet : un message enregistre sans notification (marque false), comme apres un echec definitif d'autrefois.
  await recordInboundReply(pool, ORG_N, { contactId: id(952), channel: 'linkedin_message', body: 'Perdue, jamais notifiee', providerMessageId: 'urn:li:msg_message:perdue', receivedAt: new Date(), raw: { source: 'releve_serveur', notifiee: false } });
  check('208a pre : le message est en base, marque non notifiee, aucune notification de plus', (await marque('urn:li:msg_message:perdue')) === 'false' && (await notifs()) === 1);
  conversation.elements = [];
  await releve();
  const corps = (await q(`select payload ->> 'body' as b from notifications where organization_id = $1 and event = 'contact.replied' order by sent_at desc limit 1`, [ORG_N])).rows[0]?.b;
  check('208 le balayage notifie la reponse restee sans notification, meme quand la boite est vide, et leve la marque', (await notifs()) === 2 && (await marque('urn:li:msg_message:perdue')) === 'true' && corps === 'Perdue, jamais notifiee', `${await notifs()} / ${await marque('urn:li:msg_message:perdue')} / ${corps}`);
  await releve();
  check('209 le balayage est idempotent : un passage de plus ne notifie plus rien', (await notifs()) === 2, String(await notifs()));

  // 210. LE scenario de la revue : la base refuse la notification APRES l'enregistrement du message.
  await q(`create or replace function jr_test_refuse_notifs() returns trigger language plpgsql as $$ begin raise exception 'notifications indisponibles'; end $$`);
  await q(`create trigger jr_test_refuse before insert on notifications for each row execute function jr_test_refuse_notifs()`);
  const ancien = new Date(Date.now() - 2 * 3_600_000);
  await q(`update linkedin_server_sessions set releve_curseur_at = $2 where organization_id = $1`, [ORG_N, ancien]);
  conversation.elements = [conversationDe(MOI, 'n2', 'ACoAAnotif953', 'https://www.linkedin.com/in/n953', recu(), 'Je suis interesse')];
  const panne = await erreur(releve());
  const curseurApres = (await lireEtat(pool, ORG_N)).curseur;
  check('210 une notification que la base refuse ne fige pas le curseur et ne leve pas : le message reste a notifier', panne === null && curseurApres.getTime() > ancien.getTime() + 60_000 && (await marque('urn:li:msg_message:n2')) === 'false' && (await notifs()) === 2,
    JSON.stringify({ panne: panne?.message, curseurApres, marque: await marque('urn:li:msg_message:n2'), notifs: await notifs() }));
  await releve(); // le message est maintenant CONNU (isNew false) : sans filet, il ne serait jamais notifie
  check('211 toujours en panne : toujours en attente, jamais perdu, jamais de doublon', (await marque('urn:li:msg_message:n2')) === 'false' && (await notifs()) === 2);
  await q(`drop trigger jr_test_refuse on notifications`);
  await releve();
  check('212 la base revient : la reponse est notifiee au passage suivant, alors que le message etait deja connu (isNew false)', (await notifs()) === 3 && (await marque('urn:li:msg_message:n2')) === 'true', `${await notifs()} / ${await marque('urn:li:msg_message:n2')}`);

  // 213. Atomicite : la marque et la notification partent ensemble ou pas du tout.
  await recordInboundReply(pool, ORG_N, { contactId: id(951), channel: 'linkedin_message', body: 'Atomique', providerMessageId: 'urn:li:msg_message:atome', receivedAt: new Date(), raw: { source: 'releve_serveur', notifiee: false } });
  await q(`create trigger jr_test_refuse before insert on notifications for each row execute function jr_test_refuse_notifs()`);
  const refus = await erreur(notifierReponseEntrante(pool, ORG_N, 'urn:li:msg_message:atome', 'x'));
  await q(`drop trigger jr_test_refuse on notifications`);
  check('213 une notification qui echoue defait la marque (une seule transaction) : le message reste a notifier', refus !== null && (await marque('urn:li:msg_message:atome')) === 'false', String(refus?.message));
  const deux = await Promise.all([notifierReponseEntrante(pool, ORG_N, 'urn:li:msg_message:atome', 'x'), notifierReponseEntrante(pool, ORG_N, 'urn:li:msg_message:atome', 'x')]);
  check('214 deux balayages concurrents : UNE seule notification (le second attend le verrou puis ne trouve plus la marque)', deux.filter(Boolean).length === 1 && (await notifs()) === 4, JSON.stringify([deux, await notifs()]));

  // 215. Le balayage reste dans son organisation.
  await recordInboundReply(pool, ORG_X, { contactId: id(954), channel: 'linkedin_message', body: 'Autre org', providerMessageId: 'urn:li:msg_message:autre', receivedAt: new Date(), raw: { source: 'releve_serveur', notifiee: false } });
  const faites = await balayerReponsesNonNotifiees(pool, ORG_N);
  check('215 le balayage d une organisation ne notifie pas, et ne marque pas, les reponses d une autre', faites === 0 && (await marque('urn:li:msg_message:autre')) === 'false' && (await notifs(ORG_X)) === 0, `${faites} / ${await marque('urn:li:msg_message:autre')} / ${await notifs(ORG_X)}`);

  // 225 a 227. La notification d'un RECLASSEMENT (corps tardif d'un message deja notifie) passe par le meme filet.
  await contact(955, ORG_N);
  await recordInboundReply(pool, ORG_N, { contactId: id(955), channel: 'linkedin_message', body: '', headers: { 'auto-submitted': 'auto-replied' }, providerMessageId: 'urn:li:msg_message:reclasse', receivedAt: new Date(), raw: { source: 'releve_serveur', notifiee: false } });
  await q(`update thread_messages set raw = raw || '{"notifiee": true}'::jsonb where provider_message_id = 'urn:li:msg_message:reclasse'`);
  const avant = await notifs();
  const ancienR = new Date(Date.now() - 2 * 3_600_000);
  await q(`update linkedin_server_sessions set releve_curseur_at = $2 where organization_id = $1`, [ORG_N, ancienR]);
  await q(`create trigger jr_test_refuse before insert on notifications for each row execute function jr_test_refuse_notifs()`);
  conversation.elements = [conversationDe(MOI, 'reclasse', 'ACoAAnotif955', 'https://www.linkedin.com/in/n955', recu(), 'I am no longer with Acme.')];
  const panneR = await erreur(releve());
  const curseurR = (await lireEtat(pool, ORG_N)).curseur;
  check('225 notification de reclassement refusee par la base : le passage ne leve pas, le curseur avance, le message est rendu a notifier (marque false)',
    panneR === null && curseurR.getTime() > ancienR.getTime() + 60_000 && (await marque('urn:li:msg_message:reclasse')) === 'false' && (await notifs()) === avant,
    JSON.stringify({ panne: panneR?.message, curseurR, marque: await marque('urn:li:msg_message:reclasse'), notifs: await notifs(), avant }));
  await q(`drop trigger jr_test_refuse on notifications`);
  conversation.elements = [];
  await releve();
  check('226 la base revient : le filet notifie le reclassement au passage suivant (le message est connu, le curseur est passe)', (await notifs()) === avant + 1 && (await marque('urn:li:msg_message:reclasse')) === 'true', `${await notifs()} / ${avant} / ${await marque('urn:li:msg_message:reclasse')}`);
  await releve();
  check('227 idempotent : pas de doublon au passage de plus', (await notifs()) === avant + 1, String(await notifs()));

  // 228. Prise de marque : le filtre d'organisation de `notifierReponseEntrante`, SEUL (la selection du balayage ne le couvre pas : on
  // appelle la fonction directement avec l'identifiant d'une AUTRE organisation).
  const refusX = await notifierReponseEntrante(pool, ORG_N, 'urn:li:msg_message:autre', 'x');
  check('228 la prise de marque est bornee a l organisation : un identifiant d une autre organisation ne notifie ni ne marque rien', refusX === false && (await marque('urn:li:msg_message:autre')) === 'false' && (await notifs(ORG_X)) === 0 && (await notifs()) === avant + 1,
    JSON.stringify([refusX, await marque('urn:li:msg_message:autre'), await notifs(ORG_X)]));

  // 229. Selection du balayage : le filtre d'organisation, SEUL. Sans lui les reponses en attente des AUTRES organisations (plus
  // anciennes) occupent les 50 places du `limit` et affament l'organisation : la sienne n'est jamais reprise.
  const filX = (await q(`select thread_id from thread_messages where provider_message_id = 'urn:li:msg_message:autre'`)).rows[0].thread_id;
  await q(`insert into thread_messages (thread_id, direction, body, provider_message_id, raw, sent_at)
           select $1, 'in', 'etranger', 'urn:li:msg_message:etranger-' || g, '{"notifiee": false}'::jsonb, now() - interval '3 days' - g * interval '1 minute' from generate_series(1, 55) g`, [filX]);
  await recordInboundReply(pool, ORG_N, { contactId: id(951), channel: 'linkedin_message', body: 'Ma reponse a moi', providerMessageId: 'urn:li:msg_message:affamee', receivedAt: new Date(), raw: { source: 'releve_serveur', notifiee: false } });
  const reprise = await balayerReponsesNonNotifiees(pool, ORG_N);
  check('229 le balayage ne laisse pas les reponses en attente d une autre organisation (55, plus anciennes) occuper son limit : la sienne est reprise', reprise === 1 && (await marque('urn:li:msg_message:affamee')) === 'true' && (await notifs(ORG_X)) === 0,
    JSON.stringify([reprise, await marque('urn:li:msg_message:affamee'), await notifs(ORG_X)]));
  await q(`delete from thread_messages where provider_message_id like 'urn:li:msg_message:etranger-%'`);

  // 230. Le planificateur et l'index 20261016130000 : la requete du filet (texte de production, a l'identique) doit pouvoir s'appuyer
  // sur l'index partiel. La table de test est minuscule : le planificateur prefererait un parcours sequentiel quel que soit l'index, donc
  // `enable_seqscan = off` (dit ici : cela prouve que l'index est UTILISABLE par cette requete, pas que le planificateur le choisit a
  // volume reel).
  const plan = await pool.connect();
  try {
    await plan.query('begin');
    await plan.query('set local enable_seqscan = off');
    const ex = (await plan.query(`explain select m.provider_message_id, m.body
         from thread_messages m join threads t on t.id = m.thread_id
        where t.organization_id = $1 and m.direction = 'in' and m.raw ->> 'notifiee' = 'false'
          and m.provider_message_id is not null
        order by m.sent_at nulls last, m.id
        limit $2`, [ORG_N, 50])).rows.map((r) => r['QUERY PLAN']).join('\n');
    await plan.query('rollback');
    check('230 le plan de la requete du filet utilise l index partiel thread_messages_reponse_non_notifiee_idx (enable_seqscan = off, table minuscule)', ex.includes('thread_messages_reponse_non_notifiee_idx'), ex);
  } finally {
    plan.release();
  }
}

async function receptionEtOppositions() {
  // 216 a 218 : l'apercu de la liste ne remonte que le message EN COURS d'envoi, pas un echec fige.
  const ORG_L = '00000000-0000-0000-0000-0000000000f5';
  await q(`insert into organizations (id, name, slug) values ($1, 'Org L', 'org-l')`, [ORG_L]);
  const ctx = { ex: pool, organisationId: ORG_L, utilisateurId: null, role: 'viewer' };
  const fil = async (n, messages) => {
    await q(`insert into contacts (id, organization_id, email) values ($1, $2, $3)`, [id(n), ORG_L, `l${n}@example.test`]);
    const t = (await q(`insert into threads (organization_id, contact_id, channel, classification, last_message_at, is_read) values ($1, $2, 'linkedin_message', 'human_reply', now(), false) returning id`, [ORG_L, id(n)])).rows[0].id;
    for (const [dir, corps, sent, raw] of messages) {
      await q(`insert into thread_messages (thread_id, direction, body, sent_at, raw) values ($1, $2, $3, $4::timestamptz, $5::jsonb)`, [t, dir, corps, sent, JSON.stringify(raw)]);
    }
    return t;
  };
  const apercu = async (t) => (await listerFils(ctx, {})).fils.find((f) => f.id === t)?.apercu;
  const echoue = await fil(960, [['out', 'Ma reponse echouee', null, { etat: 'echec', code: 'x' }], ['in', 'La nouvelle reponse du prospect', '2026-10-16T10:00:00Z', {}]]);
  check('216 un message ECHOUE (sent_at nul pour toujours) ne remonte plus devant une reponse plus recente du prospect', (await apercu(echoue)) === 'La nouvelle reponse du prospect', String(await apercu(echoue)));
  const aVerifier = await fil(961, [['out', 'Ma reponse a verifier', null, { etat: 'a_verifier', code: 'x' }], ['in', 'La reponse recente', '2026-10-16T10:00:00Z', {}]]);
  check('216b meme chose pour un message a verifier', (await apercu(aVerifier)) === 'La reponse recente', String(await apercu(aVerifier)));
  const enCours = await fil(962, [['in', 'Une reponse du prospect', '2026-10-16T10:00:00Z', {}], ['out', 'Ma reponse en cours d envoi', null, { etat: 'en_cours', queue_id: 'q' }]]);
  check('217 paire : un message EN COURS d envoi reste l apercu du fil (il vient d etre ecrit)', (await apercu(enCours)) === 'Ma reponse en cours d envoi', String(await apercu(enCours)));
  const dates = await fil(963, [['in', 'Plus ancien', '2026-10-15T10:00:00Z', {}], ['out', 'Plus recent', '2026-10-16T10:00:00Z', {}]]);
  check('218 les messages dates gardent l ordre chronologique', (await apercu(dates)) === 'Plus recent', String(await apercu(dates)));
}

async function nePlusContacterAdresseSaisie() {
  const ORG_P = '00000000-0000-0000-0000-0000000000f6';
  await q(`insert into organizations (id, name, slug) values ($1, 'Org P', 'org-p')`, [ORG_P]);
  const ctx = { ex: pool, organisationId: ORG_P, utilisateurId: null, role: 'operator' };
  const adresses = async (n) => (await q(`select value from suppressions where organization_id = $1 and scope = 'linkedin' and reason = 'operator_do_not_contact' and value ilike $2`, [ORG_P, `%${n}%`])).rows.map((r) => r.value);
  const nouveau = (n, url, provider) => q(`insert into contacts (id, organization_id, email, linkedin_url, linkedin_provider_id) values ($1, $2, $3, $4, $5)`, [id(n), ORG_P, `p${n}@example.test`, url, provider ?? null]);
  await nouveau(970, 'https://www.linkedin.com/pub/jean-dupont970/1/2/3');
  await nePlusContacter(ctx, { contactId: id(970) });
  check('219 une adresse SAISIE que normaliserUrlProfil refuse (/pub/) est quand meme opposee, telle que saisie', (await adresses('dupont970')).length === 1, JSON.stringify(await adresses('dupont970')));
  await nouveau(971, 'https://www.linkedin.com/company/acme971');
  await nePlusContacter(ctx, { contactId: id(971) });
  check('219b une page societe saisie est opposee aussi', (await adresses('acme971')).length === 1, JSON.stringify(await adresses('acme971')));
  await nouveau(972, 'https://fr.linkedin.com/in/Paul-Martin972/?trk=x');
  await nePlusContacter(ctx, { contactId: id(972) });
  const v = await adresses('martin972');
  check('220 paire : une adresse valide reste opposee sous sa forme normalisee, sans doublon brut', v.length === 1 && v[0] === 'https://www.linkedin.com/in/Paul-Martin972', JSON.stringify(v));
  await nouveau(973, null, 'ACoAAfabrique973');
  await nePlusContacter(ctx, { contactId: id(973) });
  check('221 une adresse DEDUITE d un identifiant reste validee : jamais fabriquee pour un identifiant non reconnu (FullEnrich)', (await adresses('973')).length === 0 || (await adresses('973')).every((x) => x.includes('ACoAAfabrique973')), JSON.stringify(await adresses('973')));
  await nouveau(974, '   ');
  await nePlusContacter(ctx, { contactId: id(974) });
  check('221b une adresse blanche ne pose rien', (await q(`select count(*)::int as n from suppressions where organization_id = $1 and scope = 'linkedin' and value = '   '`, [ORG_P])).rows[0].n === 0);
}

async function gardesDInscription() {
  const ORG_G = '00000000-0000-0000-0000-0000000000f7';
  await q(`insert into organizations (id, name, slug) values ($1, 'Org GI', 'org-gi')`, [ORG_G]);
  const ctx = { ex: pool, organisationId: ORG_G, utilisateurId: null, role: 'operator' };
  const camp = (await q(`insert into campaigns (organization_id, name, status) values ($1, 'Camp G', 'active') returning id`, [ORG_G])).rows[0].id;
  const statut = async (n) => (await q(`select count(*)::int as n from enrollments where organization_id = $1 and contact_id = $2`, [ORG_G, id(n)])).rows[0].n;
  // Import CSV : l'adresse du fichier est celle d'un contact EXCLU (le `do update` de l'import ne touche pas son statut).
  await q(`insert into contacts (id, organization_id, email, first_name, status) values ($1, $2, 'exclu-csv@example.test', 'Exclu', 'do_not_contact'), ($3, $2, 'ok-csv@example.test', 'Ok', 'active')`, [id(980), ORG_G, id(981)]);
  await importerCsv(ctx, {
    campagneId: camp, nom: 'Import G', fileName: 'g.csv',
    parsed: { headers: ['Prenom', 'Email'], rows: [{ Prenom: 'Exclu', Email: 'exclu-csv@example.test' }, { Prenom: 'Ok', Email: 'ok-csv@example.test' }] },
    mapping: { Prenom: 'first_name', Email: 'email' },
  });
  check('222 import CSV : un contact exclu que le fichier reimporte n entre dans aucune campagne', (await statut(980)) === 0, String(await statut(980)));
  check('222b paire : le contact actif du meme fichier est bien inscrit', (await statut(981)) === 1, String(await statut(981)));

  // Inscription depuis une liste : la reponse arrive ENTRE la lecture des candidats et l'insertion (course simulee sur le vrai SQL).
  const liste = (await q(`insert into lists (organization_id, name, context_note, origin) values ($1, 'Liste G', 'Liste G', 'import') returning id`, [ORG_G])).rows[0].id;
  await q(`insert into contacts (id, organization_id, email, status) values ($1, $2, 'course@example.test', 'active'), ($3, $2, 'calme@example.test', 'active')`, [id(982), ORG_G, id(983)]);
  await q(`insert into list_members (list_id, contact_id) values ($1, $2), ($1, $3)`, [liste, id(982), id(983)]);
  const exCourse = { query: async (sql, params) => {
    const r = await pool.query(sql, params);
    if (String(sql).includes('jr:sources_liste_candidats')) await pool.query(`update contacts set status = 'do_not_contact' where id = $1`, [id(982)]);
    return r;
  } };
  const res = await ajouterDepuisListe({ ...ctx, ex: exCourse }, { campagneId: camp, listId: liste });
  check('223 inscription depuis une liste : un contact devenu exclu entre la lecture et l insertion n est pas inscrit', (await statut(982)) === 0, JSON.stringify([res, await statut(982)]));
  check('223b paire : l autre contact de la liste est inscrit', (await statut(983)) === 1 && res.ajoutes === 1, JSON.stringify([res, await statut(983)]));

  // Une inscription par campagne, quel qu'en soit le statut (tache 8 du lot « utilisateur final ») : l'index partiel et son `on conflict` ne voient
  // que les inscriptions VIVANTES, donc reimporter le fichier ou rajouter la liste reinscrivait une personne dont la sequence etait terminee.
  const csvDeuxFois = { campagneId: camp, nom: 'Import G2', fileName: 'g2.csv',
    parsed: { headers: ['Prenom', 'Email'], rows: [{ Prenom: 'Deja', Email: 'deja-csv@example.test' }, { Prenom: 'Neuf', Email: 'neuf-csv@example.test' }] },
    mapping: { Prenom: 'first_name', Email: 'email' } };
  await q(`insert into contacts (id, organization_id, email, first_name, status) values ($1, $2, 'deja-csv@example.test', 'Deja', 'active')`, [id(984), ORG_G]);
  await q(`insert into enrollments (organization_id, campaign_id, contact_id, status, ended_at) values ($1, $2, $3, 'completed', now())`, [ORG_G, camp, id(984)]);
  await importerCsv(ctx, csvDeuxFois);
  check('242 import CSV : un contact dont la sequence est `completed` n est pas reinscrit a la meme campagne', (await statut(984)) === 1, String(await statut(984)));
  const neufs = (await q(`select count(*)::int as n from enrollments e join contacts c on c.id = e.contact_id where e.campaign_id = $1 and c.email = 'neuf-csv@example.test'`, [camp])).rows[0].n;
  check('242b paire : le contact neuf du meme fichier est inscrit', neufs === 1, String(neufs));

  const liste2 = (await q(`insert into lists (organization_id, name, context_note, origin) values ($1, 'Liste G2', 'Liste G2', 'import') returning id`, [ORG_G])).rows[0].id;
  await q(`insert into contacts (id, organization_id, email, status) values ($1, $2, 'deja-liste@example.test', 'active'), ($3, $2, 'neuf-liste@example.test', 'active')`, [id(986), ORG_G, id(987)]);
  await q(`insert into list_members (list_id, contact_id) values ($1, $2), ($1, $3)`, [liste2, id(986), id(987)]);
  await q(`insert into enrollments (organization_id, campaign_id, contact_id, status, ended_at) values ($1, $2, $3, 'replied', now())`, [ORG_G, camp, id(986)]);
  const res2 = await ajouterDepuisListe(ctx, { campagneId: camp, listId: liste2 });
  check('243 inscription depuis une liste : un contact dont l inscription est `replied` n est pas reinscrit a la meme campagne', (await statut(986)) === 1, JSON.stringify([res2, await statut(986)]));
  check('243b paire : l autre contact de la liste est inscrit et seul compte comme ajoute', (await statut(987)) === 1 && res2.ajoutes === 1, JSON.stringify(res2));
}

async function migrationRejouable() {
  // 224 : la migration du lot se rejoue sur une base ou la releve a deja pose des curseurs (elle l'a fait, ci-dessus). Le controle de
  // pre-remplissage ne vaut que pour une colonne creee par CETTE execution.
  const curseurs = (await q(`select count(*)::int as n from linkedin_server_sessions where releve_curseur_at is not null`)).rows[0].n;
  const sql = readFileSync(new URL('../../supabase/migrations/20261016100000_linkedin_releve.sql', import.meta.url), 'utf8');
  const e = await erreur(pool.query(sql));
  check('224 la migration 20261016100000 se rejoue sans erreur alors que des curseurs de releve existent', curseurs > 0 && e === null, `${curseurs} curseurs ; ${e?.message}`);
}

try {
  await fixtures();
  await jouer(rattachementParUrn, rattachementParUrl, prioriteEtOrganisation, etat, trace, passageComplet, resolutionDesUrn, visitesDeProfil, messageSortant, exclusionSurReponse, exclusionEtFile, reponseManuelle, reclassementTardif, parcoursComplet, releveHorsJoursEtHoraires, filetDesNotifications, receptionEtOppositions, nePlusContacterAdresseSaisie, gardesDInscription, migrationRejouable);
} catch (e) {
  console.error('ERREUR', e);
  failures += 1;
} finally {
  await pool.end();
}
console.log(failures === 0 ? 'TOUT VERT' : `${failures} ÉCHEC(S)`);
process.exit(failures === 0 ? 0 : 1);
