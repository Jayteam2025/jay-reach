# Bugs d'envoi #196, #197, #198 : note de conception (concurrence)

À relire avant le code. Chemins relatifs à `v2/`. Suite de la décision 7 de `2026-12-02-retouche-envoi-concurrence.md`.

## Cause commune de #196 et #197
Pour LinkedIn, ce qui décide d'un départ est la ligne de `linkedin_action_queue` (son `status`, son `scheduled_for`,
sa marque `reprise_le`), pas l'action. `actions.scheduled_for` d'un LinkedIn vaut l'instant du tick (`sequencer/tick.ts:102`)
et ne gouverne rien ; la ligne est créée avec `scheduled_for default now()` (`enqueueLinkedInAction`, `apps/worker/src/db.ts`)
et réclamée dès `q.scheduled_for <= now` (`packages/core/src/linkedin/file.ts:337`). Les deux gestes de la File du jour
(`reporterEnvoi`, `relancerEnvoi`, `packages/core/src/fonctions/file-du-jour.ts`) n'écrivent que l'action.

### #196 : le report n'atteint pas la file
- Ligne déjà `pending` : elle garde son heure, le report ne change rien au départ.
- Pas encore de ligne (`pending_approval` reporté puis approuvé, ou rejeu) : `rejouerActionsLinkedInEnAttente`
  (`apps/worker/src/traitements.ts:641`) enfile sans lire `scheduled_for`, la ligne naît à `now()`.
- Le report part de `scheduled_for + 1 j` : pour une ligne LinkedIn née hier et retenue par les plafonds, l'instant
  calculé est déjà passé, le report est nul même une fois la file décalée.

### #197 : la relance est défaite à la minute suivante (constaté en base le 03/12 : 1 action dans cet état)
Un LinkedIn `failed` vient TOUJOURS de `arreterSequenceDeLaLigne` (`handlers/envoi-linkedin.ts:631`) : ligne de file
`failed` sans `reprise_le`, inscription `paused` motif `linkedin_refus:<code>` (ou laissée `completed` si c'était la
dernière étape, `mettreInscriptionEnPause` ne touche qu'une `active`). `relancerEnvoi` repasse l'action `scheduled` et
s'arrête là. Au tick suivant (`traiterTick`) : le rejeu des attentes l'exclut (une ligne existe, inscription en pause),
le rejeu des reprises l'exclut (`reprise_le` nul, `e.status = 'active'`), et `mettreEnPauseActionsLinkedInOrphelines`
la RETROUVE (`q failed`, `reprise_le` nul, action `scheduled`) et la remet `failed`. Le bon geste existe déjà :
`reprendreInscription` (`fonctions/sequence.ts:1092`) pose `reprise_le` et réactive l'inscription.

## #198 : le crédit pris avant le gel n'est pas rendu
`email-salesblink.ts` : `consume_provider_credit` (:634) puis `SQL_GELER_CORPS_EMAIL` (:650). Deux sorties SANS appel
SalesBlink après le crédit : gel à 0 ligne (:651), et variable manquante après gel quand la retouche a été retirée
(:656). Chacune garde l'unité. Prendre le crédit APRÈS le gel est écarté : un refus de crédit laisserait l'action gelée,
donc non retouchable (« trop tard ») jusqu'au lendemain.

## Correctifs

### R1. `reporterEnvoi` (#196), dans `dansUneTransaction`
1. Lecture existante, plus `a.channel`. Base du calcul : `max(scheduled_for ?? dispatch_after ?? now, now)` au lieu de
   `scheduled_for ?? …` (sinon report nul pour une ligne d'hier). S'applique à tous les canaux : un email retenu par le
   quota depuis hier partait aussi « reporté » dans le passé.
2. Canal `linkedin_invite|linkedin_message` uniquement, AVANT l'écriture de l'action (ordre des verrous file puis action) :
   ```sql
   update linkedin_action_queue /* jr:reporter_file */ set scheduled_for = greatest(scheduled_for, $3), updated_at = now()
    where action_id = $1 and organization_id = $2 and status = 'pending'
   ```
   puis, nouvelle instruction donc nouvel instantané :
   `exists (… action_id = $1 and organization_id = $2 and (status in ('processing','sent') or (status = 'failed' and
   error_code = 'resultat_indetermine')))` → `ErreurConflit('Trop tard : ce message part déjà.')` (décision 3 du 02/12),
   rollback. `greatest` : une ligne en attente d'acceptation (prochaine vérification lointaine) n'est jamais avancée.
3. Écriture de l'action, inchangée.

### R2. Réclamation : revérifier l'heure (`SQL_RECLAMER_ACTION`, `file.ts`)
Ajouter `and scheduled_for <= $2` au `where` de `reclamee`. Sans elle, une ligne sélectionnée (`:337`) puis décalée par
R1 avant le `update` est réclamée quand même. Avec elle, les deux `update` se sérialisent sur le verrou de ligne et le
perdant réévalue son `where` sur la version commitée : réclamation d'abord → R1 voit `processing` → « trop tard » ;
report d'abord → la réclamation rend 0 ligne (`race_retry`, déjà géré).

### R3. Enfilage (`enqueueLinkedInAction`, `apps/worker/src/db.ts`)
`scheduled_for = greatest(now(), coalesce((select a.scheduled_for from actions a where a.id = $8 and
a.organization_id = $1), now()))`. Une action jamais reportée a `scheduled_for` dans le passé : comportement inchangé.
Effet de bord voulu : une reprise d'absence LinkedIn (`scheduled_for` futur, règle F10 « rien ne part le jour du
retour ») attend enfin son heure au lieu de partir à l'enfilage. Limite acceptée : un enfilage qui lit l'action pendant
la transaction de R1 (quelques ms) voit l'ancienne heure ; le prendre en verrou inverserait l'ordre file puis action.

### R4. `relancerEnvoi` (#197), dans `dansUneTransaction`
Email, courrier : inchangé. LinkedIn :
1. `select … from linkedin_action_queue where action_id = $1 and organization_id = $2 for update` (file d'abord).
   Une ligne `pending|processing|sent` ou `failed resultat_indetermine` → `ErreurConflit('Cet envoi est peut-être déjà
   parti : il ne peut pas être relancé.')`.
2. `update actions` existant (garde `message_id` comprise).
3. Inscription : `update enrollments set status = 'active', stop_reason = null, resume_at = null, ended_at = null,
   next_action_at = null where id = … and organization_id = … and status = 'paused' and stop_reason like 'linkedin_refus:%'`.
   `next_action_at` nul : comme `reprendreInscription` quand un rejeu est attendu, le départ réel posera l'échéance
   (`cloreDepartReel`). Puis relire le statut : ni `active` ni `completed` (arrêtée, a répondu, en pause pour un autre
   motif) → `ErreurConflit('La séquence de ce contact est arrêtée : l’envoi ne peut pas repartir.')`, rollback.
4. `update linkedin_action_queue set reprise_le = now()` sur la ligne `failed` la plus récente (hors
   `resultat_indetermine`). Sans ligne du tout : rien à marquer, le rejeu des attentes la reprend.
5. Worker, `rejouerActionsLinkedInReprises` : `e.status = 'active'` → `e.status in ('active', 'completed')`, comme le
   rejeu des attentes (dernière étape en échec). Seuls `reprendreInscription` et R4 posent `reprise_le`.
Atomicité : action `scheduled` + marque + inscription active commitent ensemble ; le balayage des orphelines lit soit
l'état d'avant (action `failed`, non sélectionnée), soit celui d'après (`reprise_le` posé, exclue).

### R5. Rendre l'unité (#198, `email-salesblink.ts`)
`select current_date::text as jour, app.consume_provider_credit(…) as ok` : la fonction lit le même `current_date`
(stable dans la transaction). Constante exportée :
```sql
update provider_daily_usage /* jr:rendre_credit_email */ set used = used - 1, updated_at = now()
 where organization_id = $1 and provider_id = $2 and usage_date = $3::date and used >= 1
```
appelée sur les deux sorties sans appel réseau. Échec du rendu : journalisé, avalé (rien n'est parti, pas de nouvel
essai pg-boss pour un compteur). Aucune migration.

## Preuves (pg-verify, `test/pg-verify/retouche-envoi.mjs`, sections `jouer(...)`, SQL exporté de la prod)
- P1 report, ligne `pending` : `scheduled_for` de la ligne = nouvel instant ; `reclamerProchaineAction` ne la prend pas.
- P2 report, ligne `processing` (réclamée par le code réel) : « trop tard », action inchangée.
- P3 course : A `begin` + R2 (réclamation) sans commit ; B `reporterEnvoi` attend (`Lock`) ; A commit ; B « trop tard ».
  Puis l'inverse : B décale et commit avant ; la réclamation rend `race_retry`.
- P4 report sans ligne puis approbation puis `rejouerActionsLinkedInEnAttente` + `runLinkedInDispatch` : ligne née au
  nouvel instant.
- P5 relance : état réel produit par `arreterSequenceDeLaLigne`, `relancerEnvoi`, `mettreEnPauseActionsLinkedInOrphelines`
  (ne doit rien faire), `rejouerActionsLinkedInReprises` → nouvelle ligne `pending`. Variante inscription `completed`.
- P6 relance refusée : `resultat_indetermine` ; inscription `replied`.
- P7 email : gel à 0 ligne (action écartée entre crédit et gel, pool enveloppé) → `used` revenu à sa valeur d'avant.
Preuve par retrait, chacune contre son correctif : P1-P3 sans R1 (et P3 inverse sans R2), P4 sans R3, P5 sans R4.3/R4.4
ou sans R4.5 (variante `completed`), P7 sans R5. Vitest : chaînes d'erreur, choix du canal, sans pool factice pour le SQL.

## Relecture adverse du 03/12 : amendements retenus (ils priment sur ce qui précède)
- **R4, garde de rang (I1).** Rang de l'étape de l'action = `count(*) from sequence_steps o where o.campaign_id =
  s.campaign_id and o.position < s.position` (même formule que `rangDeLEtape`, worker). Accepté seulement si
  (a) l'inscription est `paused`, motif `linkedin_refus:%`, ET `current_step = rang` → réactivée ; ou (b) elle est
  `completed` ET `rang = current_step - 1` → laissée `completed`. Tout le reste (`active`, `paused_absence`, autre motif,
  autre rang, étape supprimée donc rang illisible, `replied`, `stopped`) → `ErreurConflit`, rollback. L'inscription est
  lue `for update` (M1) ; ordre des verrous : file, action, inscription (comme `enregistrerResultat` → `cloreDepartReel`).
- **R4, état de retour (M3).** LinkedIn : `status = sqlEtatApresDeblocage('a', 'camp')` (approbation re-exigée si la
  politique le veut), comme les trois autres chemins de déblocage. Email : inchangé.
- **R4, ligne (M4).** La ligne de file la PLUS RÉCENTE (tous statuts, `order by created_at desc, id desc`, comme le
  rejeu) doit être `failed` hors `resultat_indetermine` ; sinon conflit. Aucune ligne : pas de marque.
- **R4.5 (M5).** Compté en prod le 03/12 : 0 ligne `completed` + reprise ; l'élargissement n'ajoute rien à l'existant.
- **R1/R3, fenêtre (M2).** R3 lit l'action `for share` : un enfilage concurrent attend le commit de R1. R1, après
  l'écriture de l'action : `select exists` d'une ligne `pending` de l'action avec `scheduled_for < nouvel instant` →
  `ErreurConflit('Envoi en cours de mise en file : réessayez.')`, rollback (pas de second `update` de la file :
  il inverserait l'ordre des verrous).
- **R5 élargi (I3).** L'unité est rendue aussi : sur `ErreurSalesBlink` de code `limite` ou `client` (SalesBlink a
  refusé, rien n'est parti ; le 429 se rejoue et reconsommait à chaque essai), et sur toute exception levée entre le
  crédit et le premier appel réseau. Gardée sur `serveur`/`reseau` (SalesBlink a peut-être reçu). Jour : calculé une fois
  (`to_char(current_date, 'YYYY-MM-DD')`) et passé en `p_usage_date` à `consume_provider_credit` ET au rendu (M6).
- **Hors périmètre (I2), issue à ouvrir.** « Reporter » un EMAIL ne retarde rien non plus : aucun chemin email ne lit
  `actions.scheduled_for` (`rejouerActionsEmailEnAttente`, `envoyerEmailSalesBlink`). Le `max(…, now)` de R1 reste, il
  est nécessaire au LinkedIn et sans effet nocif ailleurs.
- **Preuves renforcées.** P1 : `maintenant` injecté dans la fenêtre, motif attendu `queue_empty`, témoin sans report où
  la ligne EST réclamée. P3 inverse : pool enveloppé qui intercepte `SQL_RECLAMER_ACTION` entre la sélection et
  l'`update`, report committé à ce moment, `race_retry` attendu. P4 : `created_at` antidaté (filtre des 2 min). P5 :
  jusqu'à la réclamation puis `enregistrerResultat(sent)` ; asserter `current_step = R + 1` et `next_action_at` posé
  (variante `paused`), `completed` inchangé (variante dernière étape). P5 bis : variante absence (I1) refusée. P7 : les
  deux sorties (gel à 0 ligne, retouche retirée après gel), un 429, et une exception avant l'appel réseau.

## Revue finale de la branche (03/12) : rectifications
- R3 : « une reprise d'absence LinkedIn attend enfin son heure » ne vaut que pour une action `blocked` sans ligne de file.
  Une action LinkedIn `failed` reprise par `reprendreAbsencesEchues` ne reçoit pas `reprise_le` et ne repart pas : défaut
  antérieur, issue #207.
- R4.5 : `reprendreInscription` et R4 ne sont pas les seuls chemins de déblocage ; le retour d'absence en est un troisième,
  qui ne pose pas la marque (même issue).
