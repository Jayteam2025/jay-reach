# Retouche d'un envoi : note de conception (concurrence)

Préalable au point 3 de `2026-12-02-retouches-client-design.md`, à relire avant le code. Chemins relatifs à `v2/`.

## États retouchables par canal
Statuts : `action_status` (`supabase/migrations/20260817120000_init_schema.sql:24`). Aucun canal ne pose d'état intermédiaire
sur `actions` quand le texte est figé : le statut seul ne dit jamais « trop tard ».
- **Message LinkedIn.** Rendu au tick (`apps/worker/src/handlers/sequence.ts:1395-1399`), posé dans `payload.messageBody`
  (`:1551-1552`) ET dans le job pg-boss (`:1650-1660`), copié dans `linkedin_action_queue.message_body` depuis le JOB
  (`apps/worker/src/db.ts:313-341` via `handlers/dispatch.ts:61-75`) ; les rejeux re-rendent et réenfilent
  (`apps/worker/src/traitements.ts:693-745`, `:850-904`). **Figé à la réclamation** : `update … set status='processing' where
  status='pending' returning message_body` (`packages/core/src/linkedin/file.ts:527-535`). L'action reste `scheduled`/`approved`
  pendant `processing` et ne passe `dispatched` qu'à `enregistrerResultat` (`file.ts:615-640`). Une ligne redevient `pending`
  sans rien envoyer par `remettreActionEnAttente` (`file.ts:663-676`) et par l'attente d'acceptation (`file.ts:893-898`, N jours).
  Retouchable : `pending_approval|scheduled|approved` et corps non gelé. Une ligne `pending` déjà copiée RESTE retouchable.
- **Invitation LinkedIn.** Le serveur refuse toute note (`envoi-linkedin.ts:225`, `note_non_supportee`) : une note retouchée
  ferait échouer l'envoi. **Proposé : pas de retouche sur `linkedin_invite`** (question 1). Courrier, appel : refusés.
- **Email.** Rendu à l'envoi (`apps/worker/src/handlers/email-salesblink.ts:489-519`). Statut lu par un simple `select` (`:335`),
  puis quota, crédit (`:569`), appel réseau (`:580-617`), et seulement après `mark_action_dispatched` (`:630`) : toute la fenêtre
  est `scheduled`/`approved`. Retouchable : `pending_approval|scheduled|approved` et corps non gelé.

## Stockage
**Colonnes sur `actions`** : `body_override text`, `body_override_by uuid`, `body_override_at timestamptz`, `body_override_version int not null default 0`, `body_frozen_at timestamptz`.
Source unique : la file LinkedIn ne reçoit jamais la retouche, la réclamation la lit sur `actions`.
- Pas une clé de `payload` : les écritures existantes fusionnent (`email-salesblink.ts:163,648,701`, `traitements.ts:712,866,900`,
  `releve-salesblink.ts:164,185,276`) et garderaient la clé, mais `traitements.ts:900` réécrit `messageBody` : y stocker la
  retouche la perdrait au premier rejeu. Une colonne se contraint et ne dépend pas des futurs `payload = …`.
- `check (body_override is null or (channel in ('email','linkedin_message') and position('{{' in body_override) = 0
  and btrim(body_override, E' \t\r\n') <> '' and char_length(body_override) <= case channel when 'linkedin_message' then 8000 else 20000 end))`
  (relecture adverse : le canal dans la contrainte, car une retouche sur `linkedin_invite` partirait comme note et ferait
  `note_non_supportee` ; `btrim`, car un texte blanc fait `message_vide` sur LinkedIn et part VIDE par email). Le worker ne
  revérifie pas la retouche : cette contrainte est sa seule garantie, elle reste.
- Déclencheur de garde `before update of body_override` : RETIRÉ (relecture adverse). Il ne tient pas contre un `operator`
  (RLS `20260817120100_rls.sql:86-89`) qui peut déjà remettre `body_frozen_at` à null ou changer `status` en direct, et il
  bloquerait une future purge RGPD par `update`. La garantie de course est le `where` de l'app + le CTE `figee`.

## Écriture côté app (SQL)
`retoucherEnvoi(ctx, { actionId, texte | null, version })` dans `packages/core/src/fonctions/file-du-jour.ts`,
`exiger(ctx, 'operator')`, Zod, refus de `{{` et des longueurs avant tout SQL. UNE instruction, autocommit :
```sql
update actions a /* jr:retoucher_envoi */
   set body_override = $3, body_override_by = $4, body_override_at = now(), body_override_version = body_override_version + 1
 where a.id = $1 and a.organization_id = $2
   and a.channel in ('email', 'linkedin_message')
   and a.status in ('pending_approval', 'scheduled', 'approved')
   and a.body_frozen_at is null
   and a.body_override_version = $5                      -- version vue par le tiroir (deux opérateurs)
   and not exists (select 1 from linkedin_action_queue q  -- filet : lignes réclamées avant le déploiement
                    where q.action_id = a.id and q.organization_id = a.organization_id
                      and (q.status in ('processing','sent') or (q.status = 'failed' and q.error_code = 'resultat_indetermine')))
returning a.id
```

Version : colonne `body_override_version int not null default 0`, `+ 1` dans le `set`. PAS `body_override_at` : `now()` est
à la microseconde, node-postgres le rend en `Date` (milliseconde), la valeur renvoyée par le tiroir ne serait jamais égale et
toute seconde retouche finirait en `version_perimee` (relecture adverse).

0 ligne : relecture informative pour choisir `ErreurConflit('trop_tard')`, `version_perimee` ou `ErreurIntrouvable`, jamais une
seconde écriture. « Revenir au modèle » : même instruction, `$3 = null`. « Enregistrer et envoyer » : même instruction avec
`status = 'approved', approved_at = now(), approved_by = $4` et `a.status = 'pending_approval'` : retouche et accord atomiques.

Pourquoi c'est exact. Le moteur pose `body_frozen_at` et lit `body_override` dans UNE instruction qui met à jour la même ligne.
Les deux `update` se sérialisent sur le verrou de ligne ; en READ COMMITTED celui qui attend réévalue son `where` sur la version
commitée (EvalPlanQual). Moteur d'abord : `body_frozen_at is null` devient faux, 0 ligne, rien d'écrasé. App d'abord : le
`returning` du moteur rend la NOUVELLE version, donc la retouche. Le `not exists` sur la file est lu sur l'instantané de départ
et ne garantit rien seul ; l'aperçu lu avant non plus. L'app ne prend qu'un verrou : aucun interblocage possible.

## Lecture côté worker
**LinkedIn, réclamation** (`packages/core/src/linkedin/file.ts:527-535`), remplacée par :
```sql
with reclamee as (
  update linkedin_action_queue set status = 'processing', processing_started_at = $2, attempts = attempts + 1, updated_at = now()
   where id = $1 and organization_id = $3 and status = 'pending'
   returning id, kind, linkedin_url, message_body, contact_id, origine, action_id, organization_id),
figee as (
  update actions a set body_frozen_at = now() from reclamee r
   where a.id = r.action_id and a.organization_id = r.organization_id
   returning a.id, a.body_override)
select r.id, r.kind, r.linkedin_url as "linkedinUrl",
       case when r.kind = 'message' then coalesce(f.body_override, r.message_body) else r.message_body end as "messageBody",
       r.contact_id as "contactId", r.origine from reclamee r left join figee f on f.id = r.action_id
```

Verrous file puis action, comme `ecarterDuneCampagne` (`file-du-jour.ts:214-229`) et `enregistrerResultat`. Enfilage, tick et
rejeux inchangés : quel que soit le chemin qui crée la ligne, la retouche est lue au départ, et le fil enregistre le texte parti
(`envoi-linkedin.ts:272`). **Dégel** (`body_frozen_at = null`). Deux familles (relecture adverse : la liste d'origine oubliait `posts.ts:494` et son filtre
`status in ('scheduled','approved')` ratait les déblocages qui rendent `pending_approval` via `sqlEtatApresDeblocage`) :
- File LinkedIn `processing -> pending` sans envoi : `remettreActionEnAttente` (`file.ts:663-676`, en CTE, filtré `organization_id`
  et `status in ('scheduled','approved')`) et la replanification d'attente (`file.ts:893-898`, même transaction).
- Action `blocked|failed -> scheduled|approved|pending_approval` : ajouter `body_frozen_at = null` DANS LE `set` des quatre
  instructions, sans filtre de plus (elles ne touchent que des `blocked`/`failed`) : `relancerEnvoi` (`file-du-jour.ts:256`),
  `reprendre_action` (`packages/core/src/fonctions/sequence.ts:1215`), retour d'absence (`handlers/sequence.ts:1013`),
  `relacher_retenues_du_post` (`packages/core/src/fonctions/posts.ts:494`). Un `failed` LinkedIn `resultat_indetermine` dégelé
  reste protégé par le `not exists` sur la file. Volontairement NON dégelé : `releve-salesblink.ts:275` (`dispatched -> scheduled`,
  le corps est déjà chez SalesBlink). Un dégel oublié donne un « trop tard » abusif, jamais un mauvais texte.
- Règle d'ordre des verrous à garder : file puis action. Aucune transaction actuelle ne prend action puis file sur les mêmes
  lignes (vérifié : `annulerEnvoisEnFile`, `reglerMessagePasEncoreRelation`, `enregistrerResultat`) ; `ecarterDuneCampagne` prend
  action puis file mais en autocommit, une instruction par verrou.

**Email** (`email-salesblink.ts`), entre le crédit accordé (`:578`) et `try {` (`:580`) :
`update actions set body_frozen_at = coalesce(body_frozen_at, now()) where id = $1 and organization_id = $2 and status in
('scheduled','approved') returning body_override` ; 0 ligne : l'action a changé d'état, sortir sans envoyer. Déplacer après lui
la composition (`:518-519`) : `(body_override ?? renduCorps.text)` + mention d'origine, puis `corpsPourSalesBlink`. L'objet reste
celui du modèle. `coalesce` : un nouvel essai (`:697-703`) relit la même retouche, déjà gelée.

## Cas limites
- Message LinkedIn en attente d'acceptation (jours) ou `processing` remis `pending` : dégelé, retouchable, lu au passage suivant.
- Email en nouvel essai ou plantage après le gel : reste gelé (SalesBlink a peut-être reçu le corps), « trop tard » prudent.
- Approbation : `approuverEnvoi` ne touche pas la retouche ; le rejeu des `approved` l'envoie (`traitements.ts:665`). Reporter
  (`file-du-jour.ts:91-148`) : ne touche ni retouche ni gel. Écarter, rejeter : `skipped`/`cancelled`, retouche refusée ensuite.
- Rejeu d'un `failed` (`relancerEnvoi`) : retouche conservée, gel levé. `blocked` : non retouchable.
- Variables manquantes : une variable manquante dans l'OBJET bloque toujours ; dans le CORPS, elle ne bloque que si aucune retouche ne remplace le
  corps (email : lecture avant crédit, blocage conditionnel `body_override is null`, contrôle d'après gel ; LinkedIn : rejeux de `traitements.ts`).
- Aperçu (`file-du-jour.ts:415-480`) : `corps = body_override ?? rendu`, plus `texteModifie`, `retouchable` (même prédicat,
  informatif) et `version = body_override_version`.
- Lignes `method <> 'serveur'` (extension gelée, `apps/web/lib/linkedin/queue.ts:256`) : plus rien n'en crée, non concernées.

## Tests de preuve
Vitest pur : prédicat `peutRetoucher(statut, canal, figeLe)`, refus de `{{`, longueurs par canal, refus invitation/courrier/appel,
schéma Zod, choix du message d'erreur. Postgres réel (`test/pg-verify`, sections `jouer(...)`, jamais de pool factice ; ces
harnais ne tournent pas en CI, la preuve se lance à la main et se cite dans la PR) :
1. Retouche puis `reclamerProchaineAction` : `messageBody` = retouche, `body_frozen_at` posé.
2. Course app d'abord : A `begin; update …` sans commit ; B réclame (attente `Lock` dans `pg_stat_activity`) ; A commit ; B rend la retouche.
3. Course moteur d'abord : B `begin;` + CTE de réclamation ; A `retoucherEnvoi` bloquée ; B commit ; A obtient `trop_tard`,
   `body_override` inchangé. Idem « Revenir au modèle ».
4. Deux preuves distinctes (fonctions différentes) : `reglerMessagePasEncoreRelation` issue `en_attente`, puis
   `remettreActionEnAttente` (`rien_parti`) : gel levé, retouche acceptée et relue à la réclamation suivante.
4 bis. Déblocage : email gelé passé `failed` (erreur SalesBlink définitive), `relancerEnvoi`, retouche acceptée ; idem une action
   rendue `pending_approval` par `sqlEtatApresDeblocage`.
5. Email (client SalesBlink factice de `linkedin-envoi.mjs`) : retouche committée par une autre connexion ENTRE le rendu et le gel
   (pool enveloppé qui intercepte la requête de gel par sa balise `jr:` avant de la laisser passer), `jr_body` la porte ; lancée
   DEPUIS `pousserLeads` : `trop_tard`.
5 bis. Version : lire l'aperçu, retoucher avec la version rendue, relire, retoucher encore avec la nouvelle : succès (attrape la
   perte de précision d'un horodatage) ; avec l'ancienne version : `version_perimee`.
Les courses 2 et 3 rejouent la constante SQL EXPORTÉE par `file-du-jour.ts`, jamais une copie dans le test.
6. Contrainte : écriture directe refusée pour `{{`, texte blanc, longueur par canal, canal `linkedin_invite`.
7. « Enregistrer et envoyer » : `approved` + retouche, le rejeu enfile, la réclamation rend la retouche.
8. Email, variable manquante dans le corps : retouche + approuver part avec la retouche ; sans retouche, bloqué avant le crédit ;
   retouche retirée entre la lecture et le gel, bloqué sans appel SalesBlink ; retouche committée entre la lecture et le blocage, elle part.
9. LinkedIn, variable manquante dans le gabarit et retouche posée : le rejeu réel enfile un corps nul ; la réclamation rend la
   retouche, ou un corps vide si l'opérateur est revenu au modèle (l'envoi le refuse en `message_vide`) ; sans retouche, blocage.
Preuve par retrait, chacune contre SON correctif : 1-3 et 7 tombent sans le CTE `figee` ; 5 sans le gel email ou sans la
composition déplacée après lui ; 4 et 4 bis sans le dégel correspondant ; 5 bis avec une version par horodatage ; 6 sans la contrainte.

## Décisions (coordinateur, 02/12)
1. Pas de retouche sur `linkedin_invite` (le serveur n'envoie jamais de note) : retouche sur `linkedin_message` et `email` seulement.
2. Longueur maximale : 8000 caractères (message LinkedIn), 20000 (corps d'email).
3. Un seul message pour tout envoi gelé : « Trop tard : ce message part déjà. »
4. Pré-remplissage = ce qui partira : `body_override`, sinon pour LinkedIn `payload.messageBody` s'il existe, sinon le rendu du modèle.
5. Mention d'origine de l'email : affichée sous la zone d'édition, non modifiable.
6. Deux opérateurs : contrôle de version par `body_override_version` (voir Écriture côté app).
7. Hors périmètre, à ouvrir en issue : `reporterEnvoi` ne décale pas `linkedin_action_queue.scheduled_for` d'une ligne déjà en file ;
   `relancerEnvoi` sur une action LinkedIn `failed` ne réenfile jamais (`traitements.ts:673`) ; un gel email refusé après
   `consume_provider_credit` perd une unité de crédit (rare).
