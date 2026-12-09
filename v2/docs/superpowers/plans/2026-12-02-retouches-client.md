# Retouches demandées par le client — plan d'implémentation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Le nom d'une personne ouvre son profil LinkedIn dans les tableaux de campagne, et l'opérateur peut retoucher le texte d'un envoi (message LinkedIn ou email) avant qu'il parte, sans course possible avec le moteur.

**Architecture:** Point 1 = l'URL LinkedIn remonte dans trois requêtes de `packages/core` et trois tableaux de `apps/web`. Point 3 = la retouche vit dans des colonnes de `actions` ; l'app l'écrit par une seule instruction conditionnelle (`body_frozen_at is null` + version) ; le moteur gèle le texte et lit la retouche dans la même instruction qui le fige (CTE `figee` pour LinkedIn, `update … returning` avant l'appel SalesBlink pour l'email) ; les chemins qui remettent un envoi en route sans l'avoir envoyé lèvent le gel.

**Tech Stack:** Next.js 15 (RSC, Server Actions), TypeScript strict, Zod, node-postgres, pg-boss, Postgres 16, Vitest, harnais `test/pg-verify` (Docker).

**Spec:** `v2/docs/superpowers/specs/2026-12-02-retouches-client-design.md` et la note de conception relue `v2/docs/superpowers/specs/2026-12-02-retouche-envoi-concurrence.md` (elle fait foi pour tout le SQL, les fichier:ligne et les preuves). Chemins ci-dessous relatifs à `v2/`.

## Global Constraints

- Lire `v2/CLAUDE.md` avant toute chose. TypeScript strict : pas de `any`, pas de `@ts-ignore`, Zod sur toute entrée.
- Trois langues (fr, en, nl) pour toute chaîne visible, dans `packages/i18n/src/messages/{fr,en,nl}.json` ; aucune chaîne en dur dans un composant.
- Le worker filtre explicitement `organization_id` dans chaque requête.
- Retouche autorisée seulement sur `channel in ('email','linkedin_message')`, statuts `pending_approval|scheduled|approved`, `body_frozen_at is null`.
- Longueur max : 8000 caractères (`linkedin_message`), 20000 (`email`). Texte refusé s'il contient `{{` ou s'il est blanc.
- Message unique pour un envoi gelé : « Trop tard : ce message part déjà. »
- Commits Conventional Commits en anglais, sans aucune mention de Claude ni Co-Authored-By.
- Tests : `pnpm vitest run <chemin>` depuis `v2/` ; typage `pnpm -r typecheck` ; lint `pnpm lint`. Corriger les erreurs de type des fichiers touchés.
- Aucune fixture avec une vraie personne ou une vraie entreprise.

## Review Focus

1. Un envoi LinkedIn réclamé (ligne `processing`) pendant que l'opérateur enregistre : « trop tard », rien écrasé (preuve pg-verify 3, tâche 5).
2. Une retouche enregistrée juste avant la réclamation ou juste avant l'appel SalesBlink doit être celle qui part (preuves 2 et 5).
3. Un envoi remis en route sans être parti (attente d'acceptation, `rien_parti`, relance d'un `failed`, déblocage) doit redevenir retouchable : un gel oublié bloque le client à tort pour toujours (preuves 4 et 4 bis).
4. Deux retouches successives par le même opérateur dans le même tiroir doivent réussir (version entière, pas horodatage : preuve 5 bis).
5. Un contact sans `linkedin_url` : le nom reste du texte, aucun lien vide ni `href="null"` (test de la tâche 1).

---

### Task 1: Le nom ouvre le profil LinkedIn

**Files:**
- Modify: `packages/core/src/fonctions/campagnes.ts` (type `ContactCampagne` l.635, SELECT de `listerContactsCampagne` l.1549-1556, SELECT de la file l.1305-1310 utilisé par `listerFileDuJour` l.1622)
- Modify: `packages/core/src/fonctions/aujourdhui.ts` (type `EnvoiPrevu` l.63)
- Modify: `packages/core/src/linkedin/file.ts` (type `AttenteAcceptation` l.729, SELECT de `lireAttentesAcceptation` l.797-805)
- Modify: `apps/web/components/campagne/TableContacts.tsx`, `TableFileDuJour.tsx`, `TableAttentesAcceptation.tsx`
- Create: `apps/web/components/campagne/NomVersLinkedin.tsx`
- Modify: `apps/web/app/(app)/campaigns/[id]/contacts/page.tsx`, `.../queue/page.tsx` (libellés), `packages/i18n/src/messages/{fr,en,nl}.json`
- Test: `apps/web/components/campagne/contacts-file-du-jour.test.tsx`, `TableAttentesAcceptation.test.tsx`, tests core existants des trois fonctions

**Interfaces:**
- Produces: champ `linkedinUrl: string | null` sur `ContactCampagne`, `EnvoiPrevu`, `AttenteAcceptation` (lu depuis `contacts.linkedin_url`).
- Produces: `NomVersLinkedin({ nom, linkedinUrl, libelleLien }: { nom: string; linkedinUrl: string | null; libelleLien: string })` : avec URL, rend `<a className="lien-li" href={linkedinUrl} target="_blank" rel="noopener noreferrer" aria-label={libelleLien}><b>{nom}</b><IconeLinkedin className="jr-ico-li" /></a>` ; sans URL, `<b>{nom}</b>`. Modèle existant : `components/reception/ColonneContact.tsx:136-143`.

- [ ] **Step 1: Tests qui échouent.** Dans `contacts-file-du-jour.test.tsx` : `TableContacts` avec une ligne `linkedinUrl: 'https://www.linkedin.com/in/exemple-fictif'` → le HTML contient `href="https://www.linkedin.com/in/exemple-fictif"`, `target="_blank"`, `rel="noopener noreferrer"`, `jr-ico-li`, et un lien `?contact=<id>` portant le libellé « Fiche » ; avec `linkedinUrl: null` → aucun `linkedin.com`, aucun `href="null"`, le nom est présent. Mêmes deux cas pour `TableFileDuJour` et `TableAttentesAcceptation`. Côté core, dans les tests des trois fonctions, la ligne rendue porte `linkedinUrl`.
- [ ] **Step 2:** `pnpm vitest run apps/web/components/campagne packages/core/src/fonctions/campagnes.test.ts packages/core/src/linkedin` → FAIL.
- [ ] **Step 3:** Ajouter `c.linkedin_url as "linkedinUrl"` aux trois SELECT et le champ aux trois types ; créer `NomVersLinkedin` ; l'utiliser dans les trois tableaux. Dans `TableContacts`, la fiche (`?contact=<id>`) s'ouvre par l'avatar (enveloppé dans le `Link`) et par un bouton `jr-bouton petit` « Fiche » en tête de `jr-actions-en-ligne`. Classe `.lien-li` ajoutée à `app/styles/composants.css` : `display:inline-flex; align-items:center; gap:5px; color:inherit` et soulignement au survol. Libellés : `campagne.contacts.actions.openRecord` (« Fiche » / « Record » / « Fiche »), `campagne.common.linkedinProfile` (« Profil LinkedIn de {nom}, nouvel onglet » / « {nom}'s LinkedIn profile, new tab » / « LinkedIn-profiel van {nom}, nieuw tabblad »), passés par les props `libelles` des trois tableaux.
- [ ] **Step 4:** Relancer les tests du step 2 → PASS ; `pnpm -r typecheck` → 0 erreur.
- [ ] **Step 5: Commit** `feat(web): open the LinkedIn profile from a contact name`

### Task 2: Migration des colonnes de retouche

**Files:**
- Create: `supabase/migrations/20261202120000_action_body_override.sql`
- Modify: `packages/db/src/database.types.ts` (Row/Insert/Update de `actions`, à la main, dans la forme générée)

**Interfaces:**
- Produces: colonnes `actions.body_override text`, `body_override_by uuid references auth.users`, `body_override_at timestamptz`, `body_override_version int not null default 0`, `body_frozen_at timestamptz` ; contrainte `actions_body_override_check` exactement comme la note (section Stockage). Pas de déclencheur.

- [ ] **Step 1:** Écrire la migration (idempotente : `add column if not exists`, contrainte posée après `drop constraint if exists`), avec un commentaire SQL qui renvoie à la note.
- [ ] **Step 2:** Mettre à jour `database.types.ts` ; `pnpm -r typecheck` → 0 erreur.
- [ ] **Step 3: Commit** `feat(db): store a per-action body override and its freeze time`

La preuve en base de la contrainte (preuve 6) est dans la tâche 5.

### Task 3: Retouche côté cœur (écriture, aperçu, dégel)

**Files:**
- Create: `packages/core/src/fonctions/retouche-envoi.ts` (+ export dans `packages/core/src/fonctions/index.ts`)
- Modify: `packages/core/src/fonctions/file-du-jour.ts` (`apercuEnvoi` l.415-480 ; `relancerEnvoi` l.256)
- Modify: `packages/core/src/fonctions/sequence.ts:1215` (`reprendre_action`), `packages/core/src/fonctions/posts.ts:494` (`relacher_retenues_du_post`)
- Test: `packages/core/src/fonctions/retouche-envoi.test.ts`, `file-du-jour.test.ts`

**Interfaces:**
- Produces, dans `retouche-envoi.ts` :
  - `LONGUEUR_MAX_RETOUCHE = { linkedin_message: 8000, email: 20000 } as const`
  - `type CanalRetouchable = 'linkedin_message' | 'email'`
  - `peutRetoucher(e: { statut: EtatEnvoi; canal: string; figeLe: Date | null }): boolean`
  - `validerTexteRetouche(canal: string, texte: string): { ok: true } | { ok: false; motif: 'canal' | 'variable' | 'vide' | 'trop_long' }`
  - `SQL_RETOUCHER_ENVOI: string` et `SQL_RETOUCHER_ET_APPROUVER: string` (exportés, rejoués tels quels par les preuves ; texte = la note, section Écriture côté app, balises `jr:retoucher_envoi` / `jr:retoucher_et_approuver`)
  - `retoucherEnvoi(ctx: Contexte, entree: unknown): Promise<{ version: number }>` ; entrée Zod `{ actionId: uuid, texte: string | null, version: int >= 0, approuver: boolean = false }` ; `exiger(ctx, 'operator')` ; texte non nul validé par `validerTexteRetouche` (échec → `ErreurEntree` avec le motif) ; 0 ligne → relecture de la ligne pour lever `ErreurConflit('trop_tard')`, `ErreurConflit('version_perimee')` ou `ErreurIntrouvable` ; jamais de seconde écriture. `approuver: true` → `SQL_RETOUCHER_ET_APPROUVER` (exige `pending_approval`, pose `approved`). Événement d'activité `action_body_overridden` comme les événements de `approuverEnvoi`.
- Produces, sur `ApercuEnvoi` : `texteModifie: boolean`, `retouchable: boolean`, `version: number`, `mentionOrigine: string | null` (email seulement) ; `corps = body_override ?? (canal linkedin_message ? payload.messageBody : null) ?? rendu du modèle`.
- Consumes: `ErreurConflit` (`fonctions/campagnes.ts:1963`), `ErreurEntree`, `ErreurIntrouvable` (`fonctions/contexte.ts`), `EtatEnvoi` (`fonctions/aujourdhui.ts:52`).

- [ ] **Step 1: Tests qui échouent** (`retouche-envoi.test.ts`) : `peutRetoucher` vrai pour `scheduled`/`pending_approval`/`approved` × `email`/`linkedin_message` non gelés, faux si gelé, faux pour `dispatched`, `blocked`, `failed`, `linkedin_invite`, `letter`, `call` ; `validerTexteRetouche('email', 'Bonjour {{prenom}}')` → `variable` ; `'   \n'` → `vide` ; 8001 caractères en `linkedin_message` → `trop_long`, 8000 → ok ; 20001 en `email` → `trop_long` ; `linkedin_invite` → `canal` ; schéma Zod refuse une version négative. Dans `file-du-jour.test.ts` : `apercuEnvoi` rend `corps` = retouche et `texteModifie: true` quand `body_override` est posé (en respectant le style de test existant du fichier).
- [ ] **Step 2:** `pnpm vitest run packages/core/src/fonctions/retouche-envoi.test.ts packages/core/src/fonctions/file-du-jour.test.ts` → FAIL.
- [ ] **Step 3:** Implémenter `retouche-envoi.ts` et l'aperçu. Ajouter `body_frozen_at = null` dans le `set` des quatre déblocages (note, section Dégel, seconde famille), sans filtre de plus.
- [ ] **Step 4:** Tests du step 2 → PASS ; `pnpm vitest run packages/core` → PASS ; `pnpm -r typecheck` → 0 erreur.
- [ ] **Step 5: Commit** `feat(core): let an operator override one action's body before it leaves`

### Task 4: Le moteur gèle le texte et lit la retouche

**Files:**
- Modify: `packages/core/src/linkedin/file.ts` (réclamation l.527-535 ; `remettreActionEnAttente` l.663-676 ; replanification d'attente l.893-898)
- Modify: `apps/worker/src/handlers/email-salesblink.ts` (gel entre l.578 et l.580 ; composition l.518-519 déplacée après le gel)
- Test: tests Vitest existants de `linkedin/file.ts` et de `email-salesblink.ts` (mêmes fichiers `*.test.ts`)

**Interfaces:**
- Consumes: colonnes de la tâche 2.
- Produces: réclamation LinkedIn = l'instruction à deux CTE de la note (section Lecture côté worker), exportée sous `SQL_RECLAMER_ACTION` depuis `linkedin/file.ts` pour les preuves ; `messageBody` = retouche si `kind = 'message'`. Email : `SQL_GELER_CORPS_EMAIL` exporté depuis `email-salesblink.ts` (`update actions set body_frozen_at = coalesce(body_frozen_at, now()) where id = $1 and organization_id = $2 and status in ('scheduled','approved') returning body_override`) ; 0 ligne → sortie sans envoi ; corps envoyé = `(body_override ?? renduCorps.text)` + mention d'origine, puis `corpsPourSalesBlink`. Dégel `body_frozen_at = null` dans `remettreActionEnAttente` (CTE, filtré `organization_id`) et dans la replanification d'attente.

- [ ] **Step 1: Tests qui échouent** : la réclamation renvoie `messageBody` = colonne `body_override` de la ligne `figee` quand `kind = 'message'`, et `message_body` de la file sinon (une invitation garde `message_body`) ; l'email compose le corps APRÈS le gel et utilise `body_override` quand présent ; gel à 0 ligne → aucun appel au client SalesBlink. Ces tests vérifient la logique TypeScript ; le SQL lui-même est prouvé en tâche 5.
- [ ] **Step 2:** Lancer ces tests → FAIL.
- [ ] **Step 3:** Implémenter selon la note. Ordre des verrous : file puis action, jamais l'inverse.
- [ ] **Step 4:** Tests → PASS ; `pnpm vitest run packages/core apps/worker` → PASS ; `pnpm -r typecheck` → 0 erreur.
- [ ] **Step 5: Commit** `feat(worker): freeze the body when an action is claimed and send the override`

### Task 5: Preuves sur vrai Postgres

**Files:**
- Create: `test/pg-verify/retouche-envoi.sh`, `test/pg-verify/retouche-envoi.mjs`, `test/pg-verify/retouche-envoi-entree.ts` (calqués sur `linkedin-envoi.*`, helper `jouer(...)`, conteneur et port propres, `docker rm -f -v` en sortie)

**Interfaces:**
- Consumes: `SQL_RETOUCHER_ENVOI`, `SQL_RETOUCHER_ET_APPROUVER`, `retoucherEnvoi`, `apercuEnvoi` (tâche 3) ; `SQL_RECLAMER_ACTION`, `reclamerProchaineAction`, `SQL_GELER_CORPS_EMAIL`, `pousserLeads` (tâche 4) ; client SalesBlink factice de `linkedin-envoi.mjs`.

- [ ] **Step 1:** Écrire les sections 1, 2, 3, 4, 4 bis, 5, 5 bis, 6, 7 de la note (section Tests de preuve), chacune avec ses assertions sur la base relue après coup. Les courses 2 et 3 utilisent deux connexions et vérifient l'attente `Lock` dans `pg_stat_activity` avant de débloquer.
- [ ] **Step 2:** Démarrer Docker (sur le PC : `"C:\Program Files\Docker\Docker\Docker Desktop.exe"`), lancer `bash test/pg-verify/retouche-envoi.sh` → toutes les sections OK.
- [ ] **Step 3: Preuve par retrait**, chacune contre SON correctif (note, dernier paragraphe) : retirer le CTE `figee` → 1, 2, 3, 7 tombent ; retirer le gel email ou remettre la composition avant lui → 5 tombe ; retirer chaque dégel → 4 ou 4 bis tombe ; version par horodatage → 5 bis tombe ; sans contrainte → 6 tombe. Remettre le code, relancer → tout OK. Consigner la sortie (OK puis échecs attendus) dans le rapport.
- [ ] **Step 4: Commit** `test(pg-verify): prove body override races against the engine`

### Task 6: Le tiroir de relecture permet de retoucher

**Files:**
- Modify: `apps/web/components/campagne/TiroirRelecture.tsx` (bouton désactivé l.82-84, `PiedTiroirRelecture` l.58)
- Modify: `apps/web/components/campagne/TableFileDuJour.tsx` (lien « Relire » l.172-173 ; puce « Texte modifié »)
- Modify: `apps/web/app/(app)/campaigns/[id]/queue/page.tsx` (libellés ~l.99 et 221-239, `dejaTraite` l.102-104)
- Modify: `apps/web/app/actions/file-du-jour.ts` (nouvelle action)
- Modify: `apps/web/app/styles/composants.css:413` (`.jr-tiroir .entete` → `.jr-tiroir > .entete` et sélecteurs `h2`/`p` associés)
- Modify: `packages/i18n/src/messages/{fr,en,nl}.json`
- Test: `apps/web/components/campagne/TiroirRelecture.test.tsx`, `contacts-file-du-jour.test.tsx`, nouveau test CSS dans `apps/web/app/styles/`

**Interfaces:**
- Consumes: `retoucherEnvoi`, `ApercuEnvoi.{texteModifie, retouchable, version, mentionOrigine}` (tâche 3) ; `EnvoiPrevu` gagne `texteModifie: boolean` (ajouté par cette tâche dans la requête de la file, `body_override is not null`).
- Produces: `actionRetoucherEnvoi(actionId: string, campagneId: string, texte: string | null, version: number, approuver: boolean): Promise<{ ok: true; version: number } | { ok: false; error: string }>` dans `app/actions/file-du-jour.ts`, forme identique à `actionReporterEnvoi` ; `ErreurConflit('trop_tard')` → libellé `campagne.file.drawer.tooLate` (« Trop tard : ce message part déjà. »), `version_perimee` → `campagne.file.drawer.staleVersion` (« Ce texte a été modifié entre-temps. Rouvrez le tiroir. »).

Comportement (maquette validée) :
- « Relire » apparaît pour tout état de `ETATS_A_VENIR` dont le canal est `email` ou `linkedin_message` ; la puce `jr-puce accent` « Texte modifié » suit la puce d'état quand `texteModifie`.
- Lecture : « Modifier le texte » actif si `retouchable`, sinon absent. Édition : `textarea` pré-rempli avec `apercu.corps`, compteur `{n} caractères`, mention « Modifié pour {prénom} seulement », mention d'origine en `jr-aide` sous la zone pour l'email ; pied : « Annuler » (discret), « Enregistrer », et « Enregistrer et envoyer » (principal) si `statut === 'pending_approval'`. Après enregistrement : puce « Texte modifié », bouton discret « Revenir au texte du modèle » (`texte: null`), texte d'aide « Texte enregistré : c'est lui qui partira. ». Pied en lecture d'un `scheduled` ou `approved` : « Écarter » seul ; d'un `pending_approval` : « Écarter » et « Envoyer tel quel » (inchangé).
- Le libellé `drawer.soon` n'est plus utilisé : le retirer des trois langues.

- [ ] **Step 1: Tests qui échouent** (`renderToStaticMarkup`, style des tests existants) : tiroir `pending_approval` retouchable → bouton « Modifier le texte » non désactivé ; tiroir non retouchable → pas de bouton ; ligne `scheduled` email → lien `?relire=` présent ; ligne `scheduled` `linkedin_invite` → absent ; ligne `texteModifie` → « Texte modifié » ; état édition (prop initiale) → `textarea` avec le corps, « Enregistrer et envoyer » seulement en `pending_approval`. Test CSS : `composants.css` contient `.jr-tiroir > .entete` et plus `.jr-tiroir .entete {`.
- [ ] **Step 2:** `pnpm vitest run apps/web` → FAIL sur ces tests.
- [ ] **Step 3:** Implémenter (composant client, `useTransition`, comme `TiroirRelecture` actuel ; l'état d'édition est local au tiroir).
- [ ] **Step 4:** `pnpm vitest run apps/web` → PASS ; `pnpm -r typecheck` et `pnpm lint` → 0 erreur.
- [ ] **Step 5: Commit** `feat(web): edit one action's text from the review drawer`

### Fin de branche (coordinateur)

- Revue de toute la branche sur un modèle `opus`, puis `pnpm test`, `pnpm -r typecheck`, `pnpm lint` au vert.
- Ordre de déploiement : 1) migration appliquée sur la base (psql + enregistrement de la version, objet vérifié en base) ; 2) worker du VPS redéployé depuis la branche (il lit les colonnes, et sans retouche il se comporte comme avant) ; 3) fusion, donc déploiement Vercel de l'app. Jamais l'app avant le worker : une retouche acceptée par l'app et ignorée par un ancien worker partirait avec le texte du modèle.
- Issues à ouvrir (hors périmètre) : note, décision 7.
