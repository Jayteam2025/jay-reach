# Vérification optionnelle des adresses saisies ou importées : plan d'implémentation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pouvoir faire vérifier par Jay Reach (Reoon, via le balayage existant) les adresses saisies à l'ajout manuel ou importées en CSV, au lieu de leur faire confiance d'office ; éteint par défaut.

**Architecture:** Un réglage d'organisation (`organization_settings`, clé `verification_adresses_saisies`) et un champ optionnel `verifierAdresses` dans les entrées d'import et d'ajout décident du statut d'entrée : `valid` (comportement #228, défaut) ou `unknown`. Une adresse `unknown` est prise par le balayage de #227 (`apps/worker/src/verification-emails.ts`) ; une nouvelle reprise du worker relance les inscriptions en pause sur `email_gate:email_non_verifie` dont l'adresse est devenue `valid`.

**Tech Stack:** TypeScript strict, pnpm, Next.js 15 (Server Actions), `pg`, zod, Vitest, harnais `test/pg-verify` (Docker, Postgres 16).

**Spec:** `v2/docs/superpowers/specs/2026-12-09-verification-adresses-saisies-design.md` (à lire en entier avant toute tâche).

Toutes les commandes se lancent depuis `v2/`.

## Global Constraints

- Défaut = comportement exact de #228 (commit c7ffde7) : sans réglage ni `verifierAdresses`, aucune requête ne change de résultat.
- Un verdict déjà posé (`valid`, `risky`, `invalid`, `role`, `disposable`) n'est jamais écrasé ; seul `unknown` peut passer à `valid`.
- Aucun appel Reoon dans une requête d'import ou d'ajout ; aucun second chemin de vérification à côté de `balayerVerificationsEmail`.
- Clé de réglage : `verification_adresses_saisies`, valeur booléenne ; absente = `false`. Pas de migration.
- Écriture du réglage au rôle `operator` ; lecture au rôle `viewer`.
- Vérification demandée sans clé Reoon (`credentials.provider_id = 'reoon'`) : erreur sèche, message « Ajoutez une clé Reoon pour faire vérifier les adresses, ou décochez la vérification. »
- Domaine à motif fort (`fullenrich_risky_pattern_high`) : le gate n'est PAS modifié (décision JB du 09/12).
- Interface en français seulement : nouvelles chaînes dans `packages/i18n/src/messages/fr.json` uniquement (pratique de #222), aucune chaîne en dur dans un composant.
- Conventional Commits en anglais ; aucune mention de Claude dans les commits.
- Worker : filtrage explicite par `organization_id` sur chaque jointure ; jamais d'adresse e-mail dans un journal.
- Tout fichier touché doit passer `pnpm typecheck` sans erreur.

## Review Focus

1. Organisation dont la clé Reoon est supprimée après activation du réglage : l'import doit refuser clairement, pas laisser des adresses `unknown` à vie (test en tâche 1).
2. CSV où la même adresse figure deux fois, ou contact déjà connu avec la même adresse en casse différente : la vérification demandée ne doit pas relever `unknown` → `valid` par la voie du rattrapage `on conflict` (test en tâche 2).
3. Inscription en pause `email_gate:email_non_verifie` dont le contact a répondu, ou dont la campagne est en pause, au moment où l'adresse devient `valid` : ne repart pas (tests en tâche 3).
4. Contact à adresse `risky` après vérification : reste en pause, libellé « Adresse jugée risquée » (tests en tâches 3 et 4).
5. Un `viewer` qui tente d'activer le réglage : refus `ForbiddenError` (test en tâche 1).

---

### Task 1: Réglage d'organisation et résolution du choix

**Files:**
- Create: `packages/core/src/fonctions/verification-adresses.ts`
- Create: `packages/core/src/fonctions/verification-adresses.test.ts`
- Modify: `packages/core/src/index.ts` (export, sur le modèle de la ligne 20 `export * from './plafonds.js'`)

**Interfaces:**
- Produces :
  - `export const CLE_VERIFICATION_ADRESSES = 'verification_adresses_saisies';`
  - `export interface EtatVerificationAdresses { active: boolean; cleReoon: boolean; plafondJour: number }`
  - `export async function lireVerificationAdresses(ctx: Contexte): Promise<EtatVerificationAdresses>` (`exiger(ctx, 'viewer')`)
  - `export async function ecrireVerificationAdresses(ctx: Contexte, entree: unknown): Promise<void>` (zod `{ active: boolean }`, `exiger(ctx, 'operator')`, upsert `organization_settings` comme `ecrireReglage` dans `plafonds.ts:488-500` ; refuse `active: true` sans clé Reoon)
  - `export async function resoudreVerificationAdresses(ex: Executeur, organisationId: string, demande: boolean | undefined): Promise<boolean>` : `demande` si défini, sinon le réglage, sinon `false` ; si le résultat est `true` et qu'il n'y a pas de clé Reoon, lève l'erreur du § Global Constraints (classe d'erreur de validation déjà utilisée par `valider` dans `contexte.ts`).
  - `export function delaiVerificationJours(adresses: number, plafondJour: number): number | null` : `null` si `adresses <= plafondJour`, sinon `Math.ceil(adresses / plafondJour)`.
- `plafondJour` : même lecture que le worker pour le plafond Reoon (`apps/worker/src/email-verification.ts`, `PLAFOND_REOON_PAR_DEFAUT = 20`, relevable par `credentials.config`) ; reproduire sa règle de lecture, défaut 20.

- [ ] **Step 1: Écrire les tests (faux `Executeur`, comme `sources.test.ts:42`)**
  - `resoudreVerificationAdresses` : `(undefined, réglage absent)` → `false` ; `(undefined, réglage 'true', clé)` → `true` ; `(false, réglage 'true', clé)` → `false` ; `(true, réglage absent, clé)` → `true` ; `(true, sans clé)` → rejette avec le message exact ; `(undefined, réglage 'true', sans clé)` → rejette.
  - `ecrireVerificationAdresses` : rôle `viewer` → `ForbiddenError` ; `operator` + `{active:true}` + clé → une requête d'upsert avec la clé `verification_adresses_saisies` ; `{active:true}` sans clé → rejette ; `{active:false}` sans clé → accepte.
  - `delaiVerificationJours(20, 20)` → `null` ; `(1000, 20)` → `50` ; `(21, 20)` → `2`.
- [ ] **Step 2: Lancer, constater l'échec** : `pnpm vitest run packages/core/src/fonctions/verification-adresses.test.ts` → FAIL (module absent).
- [ ] **Step 3: Implémenter les fonctions ci-dessus.**
- [ ] **Step 4: Lancer les tests et le typage** : même commande → PASS ; `pnpm typecheck` → 0 erreur.
- [ ] **Step 5: Commit** : `feat(core): organization setting to have entered addresses verified`

### Task 2: Statut d'entrée à l'import CSV et à l'ajout manuel

**Files:**
- Modify: `packages/core/src/fonctions/sources.ts` (`schemaImporterCsv` l.1307-1313, `ResultatImportCsv` l.1315-1322, `importerCsv` l.1405 : `rattacher` l.1459-1477, insertion `jr:sources_csv_contact_email` l.1549-1560)
- Modify: `packages/core/src/fonctions/ajout-manuel.ts` (`schemaAjout` ~l.264, `ResultatAjout` l.266-272, `contactDuLead` l.279, insertions l.337-342, relèvement `email_status` dans l'update de `contactDuLead`, `ajouterManuellement` l.379)
- Test: `packages/core/src/fonctions/sources.test.ts`, `packages/core/src/fonctions/ajout-manuel.test.ts`
- Test réel: `test/pg-verify/ajout-manuel.mjs` (et son `-entree.ts` si l'entrée y est construite)

**Interfaces:**
- Consumes: `resoudreVerificationAdresses`, `lireVerificationAdresses`, `delaiVerificationJours` (tâche 1).
- Produces :
  - `schemaImporterCsv` et `schemaAjout` : champ `verifierAdresses: z.boolean().optional()`.
  - `ResultatImportCsv` et `ResultatAjout` : champs `adressesEnVerification: number` (contacts laissés ou créés en `unknown` avec une adresse, pour ce lot) et `delaiVerificationJours: number | null`.
  - `contactDuLead(ex, ctx, lead, url, listId, confiance = true)` : nouveau paramètre final `confiance: boolean`, défaut `true` (l'appel du worker `ajout-manuel-linkedin.ts:413-419` ne change pas : ce lead n'a jamais d'adresse saisie, il vient de la lecture du profil).
- Règle SQL unique : un paramètre booléen `confiance = !verifier` remplace la décision codée en dur. Insertion : `case when <email> is not null and $confiance then 'valid' else 'unknown' end`. Relèvement : la condition existante `email_status = 'unknown' and (...)` reçoit `and $confiance`. Ne rien changer d'autre dans ces requêtes.
- `ajouterManuellement` et `importerCsv` résolvent `verifier = await resoudreVerificationAdresses(ctx.ex, ctx.organisationId, entree.verifierAdresses)` une fois, avant la boucle.

- [ ] **Step 1: Écrire les tests**
  - **Verrou du défaut** (`sources.test.ts` et `ajout-manuel.test.ts`) : entrée sans `verifierAdresses`, réglage absent → les paramètres SQL portent `confiance = true` et le résultat est celui de #228 ; les tests de #228 existants passent **sans modification**.
  - `verifierAdresses: false` avec réglage `'true'` → `confiance = true`.
  - `verifierAdresses: true` (clé Reoon présente) → `confiance = false` sur l'insertion, sur `rattacher(true)` et sur le rattrapage `on conflict` ; `adressesEnVerification` compte les lignes à adresse ; `delaiVerificationJours` = `delaiVerificationJours(n, plafondJour)`.
  - `verifierAdresses: true` sans clé → rejette avant toute écriture (aucune requête `insert`).
- [ ] **Step 2: Lancer, constater l'échec** : `pnpm vitest run packages/core/src/fonctions/sources.test.ts packages/core/src/fonctions/ajout-manuel.test.ts` → FAIL sur les nouveaux tests.
- [ ] **Step 3: Implémenter.**
- [ ] **Step 4: Étendre le harnais réel** `test/pg-verify/ajout-manuel.mjs` : sur un vrai Postgres, (a) sans option, adresse neuve → `valid`, contact connu `unknown` → `valid`, contact `risky` → `risky` ; (b) `verifierAdresses: true` → adresse neuve `unknown`, contact connu `unknown` → reste `unknown`, contact `risky` → `risky`, même adresse en casse différente → reste `unknown`. Lancer `bash test/pg-verify/ajout-manuel.sh` → toutes les sections OK (Docker Desktop est installé sur le PC ; s'il ne démarre pas, le dire, ne pas conclure).
- [ ] **Step 5: Tests + typage** : vitest → PASS ; `pnpm typecheck` → 0 erreur.
- [ ] **Step 6: Commit** : `feat(core): imported and manually added addresses can be queued for verification`

### Task 3: Reprise automatique après un verdict valid

**Files:**
- Modify: `apps/worker/src/handlers/sequence.ts` (nouvelle fonction à côté de `reprendreInscriptionsSansCoordonnee`, l.1195)
- Modify: `apps/worker/src/verification-emails.ts` (`balayerVerificationsEmail` l.146 ; écriture du verdict l.85-90 et l.244)
- Test: `apps/worker/src/verification-emails.test.ts`, harnais réel : celui qui couvre `reprendreInscriptionsSansCoordonnee` (`test/pg-verify/sequence-supprimer-entree.ts` / `.mjs` / `.sh`), ou un nouveau `test/pg-verify/reprise-verifiee.{sh,mjs}` copié de sa structure.

**Interfaces:**
- Produces: `export async function reprendreInscriptionsVerifiees(pool: Pool, limit = 200): Promise<number>`.
- Sélection : `e.status = 'paused'` et `e.stop_reason = 'email_gate:email_non_verifie'`, `ct.email_status = 'valid'`, plus **toutes** les gardes de `reprendreInscriptionsSansCoordonnee` (campagne `active`, contact `active`, aucune autre inscription vivante, aucune inscription `replied`, aucun signal `discarded`, aucune suppression active), filtrage par organisation sur chaque jointure.
- Reprise, en UNE instruction (CTE) : supprimer l'action `blocked` de l'étape courante dont `block_reason = 'email_gate:email_non_verifie'` (même raison que le CTE `supprimee`, l.1253-1256 : sa clé d'idempotence est prise), puis `status = 'active'`, `stop_reason = null`, `next_action_at = now()`. Vérifier dans `pauserInscription` (l.658-670) comment `current_step` est posé à la pause, et rétablir l'étape comme le fait la reprise manuelle `reprendreInscription` (`packages/core/src/fonctions/sequence.ts:1368`) : une seule action part, une seule fois.
- `balayerVerificationsEmail` appelle `reprendreInscriptionsVerifiees(pool)` à la fin d'un passage qui a écrit au moins un `valid`, dans un `try/catch` qui n'interrompt pas le balayage ; le nombre repris va dans `BilanVerifications` (`reprises: number`).

- [ ] **Step 1: Écrire les tests unitaires** (`verification-emails.test.ts`) : passage qui écrit un `valid` → `reprendreInscriptionsVerifiees` appelée une fois ; passage sans `valid` (seulement `risky`) → non appelée ; reprise qui lève → le bilan est rendu sans exception.
- [ ] **Step 2: Lancer, constater l'échec** : `pnpm vitest run apps/worker/src/verification-emails.test.ts` → FAIL.
- [ ] **Step 3: Implémenter.**
- [ ] **Step 4: Harnais réel** (les tests sur pool factice ne prouvent pas le SQL) : reprend une inscription `paused` + `email_gate:email_non_verifie` + contact `valid`, et son action bloquée disparaît ; le tick suivant crée UNE action neuve pour l'étape. Ne reprend pas : contact encore `unknown` ; contact `risky` ; motif `email_gate:fullenrich_risky_no_pattern` ; campagne `paused` ; contact avec une inscription `replied` ; contact avec une autre inscription `active`. Lancer le `.sh` → OK.
- [ ] **Step 5: Tests + typage** → PASS, 0 erreur.
- [ ] **Step 6: Commit** : `feat(worker): resume enrollments paused on unverified email once verified`

### Task 4: Affichage de l'attente (état de campagne et motif de pause)

**Files:**
- Modify: `packages/core/src/fonctions/campagnes.ts` (type `StatutContactCampagne` l.42-53, calcul l.104)
- Modify: `apps/web/components/campagne/TableContacts.tsx` (~l.113)
- Modify: `apps/web/lib/motif-pause.ts` (`libelleMotifPause` l.36-43) et ses appelants (grep `libelleMotifPause`)
- Modify: `packages/i18n/src/messages/fr.json` (`motifsPause` l.2473 ; libellés d'état l.497 et l.2234)
- Test: tests existants de `campagnes.ts` et de `motif-pause.ts` (créer `apps/web/lib/motif-pause.test.ts` s'il n'existe pas)

**Interfaces:**
- `StatutContactCampagne` gagne `'en_verification'` ; calcul : avant la branche `sans_email`, `when c.email is not null and c.email_status = 'unknown' then 'en_verification'`. `sans_email` garde le reste.
- `libelleMotifPause(motif, repriseLe, t, fuseau, locale = 'fr-FR', emailStatus?: string | null)` : pour `email_gate:email_non_verifie`, `emailStatus === 'unknown'` ou absent → `t('emailEnVerification')` ; `'risky'` → `t('emailRisque')` ; `'invalid'` → `t('emailInvalide')` ; autres `email_gate:*` → `t('emailGate')` inchangé. Les appelants qui ont le contact passent son `email_status` ; les autres ne changent pas.
- Chaînes fr exactes : `emailEnVerification` : « Adresse en cours de vérification » ; `emailRisque` : « Adresse jugée risquée » ; `emailInvalide` : « Adresse jugée invalide » ; état `en_verification` : « Adresse en vérification » (ton `attention`, comme `sans_email`).

- [ ] **Step 1: Tests** : `libelleMotifPause('email_gate:email_non_verifie', null, t, 'Europe/Paris', 'fr-FR', 'unknown')` → « Adresse en cours de vérification » ; idem `'risky'` → « Adresse jugée risquée » ; `'email_gate:fullenrich_risky_no_pattern'` → « Email jugé non délivrable » ; et le calcul SQL de l'état (test existant de `campagnes.ts`, ou assertion sur le texte de la requête) contient `en_verification` avant `sans_email`.
- [ ] **Step 2: Lancer, constater l'échec.**
- [ ] **Step 3: Implémenter.**
- [ ] **Step 4: Tests + typage + lint** : `pnpm vitest run` sur les fichiers touchés → PASS ; `pnpm typecheck` → 0 erreur ; `pnpm lint` → 0 erreur sur les fichiers touchés.
- [ ] **Step 5: Commit** : `feat(web): show addresses waiting for verification`

### Task 5: Interrupteur dans Réglages et case à l'import et à l'ajout

**Files:**
- Create: `apps/web/app/actions/verification-adresses.ts` (actions `actionLireVerificationAdresses`, `actionEcrireVerificationAdresses`, sur le modèle de `apps/web/app/actions/plafonds.ts`)
- Modify: `apps/web/app/(app)/settings/providers/page.tsx` (interrupteur, sous le fournisseur Reoon)
- Modify: `apps/web/app/actions/import.ts` (`actionImporterCsvDansCampagne`), `apps/web/app/actions/ajout-manuel.ts` (`actionAjouterPersonnes`) : transmettre `verifierAdresses`
- Modify: `apps/web/components/contact/ImportContacts.tsx` (appel l.84), `apps/web/components/sources/TiroirSourceCsv.tsx` (appel l.74), `apps/web/components/campagne/TiroirAjoutPersonnes.tsx` (appel l.123) : `CaseACocher` (`apps/web/components/sources/CaseACocher.tsx`)
- Modify: `packages/i18n/src/messages/fr.json`

**Interfaces:**
- Consumes: `lireVerificationAdresses`, `ecrireVerificationAdresses` (tâche 1) ; champs `verifierAdresses`, `adressesEnVerification`, `delaiVerificationJours` (tâche 2).
- Interrupteur : libellé « Jay Reach vérifie les adresses que j'ajoute ou j'importe » ; aide « Chaque adresse vérifiée consomme un crédit Reoon. Plafond actuel : {plafond} vérifications par jour. » ; sans clé Reoon : désactivé, aide « Ajoutez une clé Reoon pour activer la vérification. ». Écriture au rôle `operator` (le bouton est désactivé pour un `viewer`).
- Case : « Faire vérifier ces adresses par Jay Reach », cochée par défaut si `active`, désactivée sans clé Reoon (alors `verifierAdresses: false` est envoyé explicitement). Toujours envoyer la valeur de la case.
- Résultat d'import et d'ajout : si `adressesEnVerification > 0`, « {n} adresses en cours de vérification » ; si `delaiVerificationJours` non nul, ajouter « environ {j} jours au plafond actuel ».

- [ ] **Step 1: Tests** : action d'écriture appelle `ecrireVerificationAdresses` avec `{ active }` ; actions d'import et d'ajout transmettent `verifierAdresses` reçu du formulaire (tests d'actions existants comme modèle, s'il y en a ; sinon test du composant n'est pas exigé, la recette le couvre).
- [ ] **Step 2: Implémenter.**
- [ ] **Step 3: Tests + typage + lint** → PASS, 0 erreur.
- [ ] **Step 4: Commit** : `feat(web): toggle and per-import choice for address verification`

### Task 6: Changelog, revue d'ensemble, PR

**Files:**
- Modify: `v2/CHANGELOG.md` (entrée en tête, à la suite de celle de #228, en français)

- [ ] **Step 1:** Entrée CHANGELOG : réglage éteint par défaut, case à l'import et à l'ajout, attente et reprise automatique, exception des domaines à motif fort, coût Reoon et plafond quotidien.
- [ ] **Step 2:** `pnpm test`, `pnpm typecheck`, `pnpm lint` à la racine de `v2/` → tout vert ; harnais des tâches 2 et 3 relancés → OK.
- [ ] **Step 3:** Revue de toute la branche par un relecteur `opus` (règle du dépôt : revue finale sur un modèle plus capable).
- [ ] **Step 4:** Commit `docs: changelog for optional address verification`, push, PR (corps en français à la première personne).
