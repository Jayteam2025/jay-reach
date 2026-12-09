# Accroche IA dans le ton de l'opérateur — plan d'implémentation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal :** une variable `{{accroche_ia}}`, écrite une fois par inscription par Sonnet dans le ton de l'opérateur, filtrée par une garde déterministe, et qui apprend des réponses (taux par angle × famille de source, exploration, exemples appris).

**Architecture :** le cœur pur (`packages/core/src/accroche/`) construit les entrées, la consigne, valide la sortie, garde et choisit l'angle. Le worker écrit l'accroche dans une file pg-boss `accroche.ecrire`, nourrie par un balayage de 5 min (création des lignes manquantes, rattrapage, garde de temps, exemples appris). Le tick bloque `accroche_en_attente` tant que l'accroche n'est pas écrite ; l'écriture relâche l'action. L'appel au modèle passe par le premier adaptateur `LLMProvider` de `packages/providers`.

**Tech Stack :** TypeScript strict, Postgres (Supabase OSS), pg-boss, `@anthropic-ai/sdk`, Zod, Next.js 15 (RSC + server actions), next-intl, Vitest, harnais `test/pg-verify`.

**Spec :** `docs/superpowers/specs/2026-12-03-accroche-ia-design.md` (sections « Précisions après relecture » et « Précisions du 04/12 » comprises : elles priment).

## Global Constraints

- Tout se lance depuis `v2/`. Tests : `pnpm test` (vitest sur TOUT `v2/`, i18n compris) ; typage : `pnpm typecheck`.
- Anthropic uniquement via `packages/providers` (CLAUDE.md règle 4). Ne pas toucher `apps/worker/src/sujet-post-anthropic.ts` ni `scorer-anthropic.ts`.
- `organization_id` et RLS sur chaque nouvelle table ; le worker filtre explicitement par organisation dans chaque requête.
- Zod sur la sortie du modèle. Pas de `any`, pas de `@ts-ignore`, pas de `as` dans les tests (dériver des types réels).
- Aucune vraie personne ni vraie entreprise dans les fixtures. Les exemples de ton du client ne vont jamais dans le dépôt.
- Trois langues (fr, en, nl) pour chaque libellé ; branche ICU `=0` d'au moins deux mots.
- Aucun changement de comportement pour une campagne dont aucune étape n'utilise `{{accroche_ia}}`.
- `zod` n'est pas une dépendance de `apps/web` ; un composant client n'importe jamais le baril `@jay-reach/core`.
- Valeurs fixées (spec + précisions) : familles `engageur` | `autre` ; seuil de mesure **30** envois par case angle × famille ; exploration **20 %** ; garde de temps **36 h** ; deux tentatives LLM au plus par écriture ; **5** exemples appris injectés au plus, **2** par angle × famille ; plafond invitation LinkedIn = 300 − longueur du modèle rendu sans l'accroche ; autres canaux : **280** caractères.
- Commits en anglais, Conventional Commits, sans mention de Claude.

## Review Focus

1. **Action LinkedIn relâchée avec un corps déjà rendu sans l'accroche.** Le tick stocke `payload.messageBody` ; une action bloquée `accroche_en_attente` puis relâchée doit être rendue à nouveau (corps avec l'accroche), jamais envoyée avec le corps gelé. Test dans la tâche 6.
2. **Accroche échouée après la relâche** (`refused`, `guard_failed`, `failed`) : l'action finit en `missing_variable` nommant `accroche_ia`, jamais envoyée avec un vide. Test dans la tâche 6.
3. **Plafond de crédit atteint tous les jours** : l'accroche reste `pending` avec `next_attempt_at` au lendemain, puis passe `failed` à 36 h. Personne ne reste coincé sans motif visible. Test dans la tâche 7.
4. **Inscription antérieure au lot ou modèle modifié après coup** : pas de ligne `accroches`. Le tick crée la ligne et bloque. Test dans la tâche 6.
5. **Post relu après l'inscription, accroche pas encore écrite** : l'action relâchée par le post ne doit pas tomber en `missing_variable` au départ. Test dans la tâche 6, cas (e).
6. **Phrase qui cite un nom propre absent des entrées** (ex. une entreprise inventée), ou un mot à majuscule en début de phrase qui n'est pas un nom propre : le premier est rejeté, le second non. Test dans la tâche 3.

---

### Task 1 : adaptateur Anthropic `LLMProvider`

**Files :**
- Create : `packages/providers/src/llm/anthropic.ts`, `packages/providers/src/llm/anthropic.test.ts`
- Modify : `packages/providers/package.json` (ajouter `@anthropic-ai/sdk` à la version de `apps/worker/package.json`), `packages/providers/src/index.ts` (exporter `LLMProvider`, `LLMRequest`, `LLMResponse`, `ResolvedProvider` et l'adaptateur)

**Interfaces :**
- Produces : `createAnthropicLLM(deps?: { client?: (apiKey: string) => ClientMessages }): LLMProvider` avec `type = 'anthropic'`, `supportsBatch = false`. `ClientMessages` = le sous-ensemble `messages.create` du SDK, injectable pour les tests.
- `complete(req, ctx)` : modèle = `resolveScoringModel(req.tier, ctx.config)` (`@jay-reach/core`), clé = `ctx.apiKey`, `thinking` désactivé comme `sujet-post-anthropic.ts`. Renvoie `{ text, usage }` (texte = concaténation des blocs `text`).

- [ ] **Step 1 : tests** `complete utilise model_smart de la config`, `complete renvoie le texte et l'usage`, `jsonMode ajoute la consigne JSON strict au system`, `une erreur du SDK se propage` (client factice injecté, jamais de réseau).
- [ ] **Step 2 :** `pnpm vitest run packages/providers/src/llm` → FAIL (module absent).
- [ ] **Step 3 :** implémenter.
- [ ] **Step 4 :** `pnpm vitest run packages/providers && pnpm --filter @jay-reach/providers typecheck` → PASS.
- [ ] **Step 5 :** commit `feat(providers): first LLMProvider adapter, Anthropic`.

### Task 2 : schéma

**Files :**
- Create : `supabase/migrations/20261204120000_accroches.sql`, `test/pg-verify/accroches-rls.sh` (+ son `.sql`, sur le modèle de `accroche-post.sh`)

Contenu de la migration :
- `accroches` : `id uuid pk`, `organization_id`, `enrollment_id` **unique** (fk cascade), `contact_id`, `campaign_id`, `status text check in ('pending','written','refused','guard_failed','failed')` défaut `pending`, `angle text check in ('post_reagi','titre','nomination','offre_emploi','entreprise','autre')` null, `famille text check in ('engageur','autre')` null, `text`, `sources jsonb`, `explored boolean default false`, `model`, `attempts int default 0`, `error text` (motif court : code de refus, de garde ou d'erreur), `next_attempt_at timestamptz`, `created_at`, `updated_at`, `written_at`. Index `(organization_id, status)`.
- `ton_exemples` : `id`, `organization_id`, `body text` (≤ 1000), `origin text check in ('operator','learned')`, `accroche_id uuid null` unique (fk set null), `active boolean default true`, `created_at`, `updated_at`.
- Règles de style : **pas de table** ; une clé `ton_regles` (texte ≤ 2000) dans `organization_settings`, via `ecrireReglage` (tâche 8 complète son schéma).
- RLS : lecture `viewer` de l'organisation ; écriture `ton_exemples` `admin` ; `accroches` écrite par le service seulement. `revoke ... from public, anon, authenticated` sur toute fonction créée (mémoire : EXECUTE est accordé à PUBLIC).
- `actions.block_reason` est un `text` : aucune contrainte à changer pour `accroche_en_attente` (le vérifier ; s'il y a un check, l'étendre).

- [ ] **Step 1 :** harnais : un membre d'une autre organisation ne lit aucune ligne ; un `viewer` ne peut pas écrire `ton_exemples` ; `enrollment_id` en double rejeté.
- [ ] **Step 2 :** `bash test/pg-verify/accroches-rls.sh` → FAIL (tables absentes).
- [ ] **Step 3 :** écrire la migration.
- [ ] **Step 4 :** harnais → PASS ; `pnpm test` → PASS.
- [ ] **Step 5 :** commit `feat(db): accroches and tone examples tables`.

La migration n'est **pas** appliquée sur la base OSS à cette étape : c'est le coordinateur qui l'applique avant la fusion (psql + version enregistrée, mémoire `migrations-v2-non-tracees`).

### Task 3 : cœur pur — entrées, sortie, garde

**Files :**
- Create : `packages/core/src/accroche/types.ts`, `entrees.ts`, `sortie.ts`, `garde.ts` (+ `*.test.ts` à côté), `index.ts` ; exporter depuis le baril de `@jay-reach/core`.

**Interfaces (Produces) :**
- `type Angle = 'post_reagi' | 'titre' | 'nomination' | 'offre_emploi' | 'entreprise' | 'autre'` ; `type Famille = 'engageur' | 'autre'`.
- `interface EntreesAccroche { prenom?: string; titre?: string; entreprise?: string; tailleEntreprise?: string; categorieEntreprise?: string; signal?: { kind: 'job_posting' | 'appointment' | 'tradeshow'; titre?: string; date?: string }; post?: { auteur?: string; sujet?: string; relu: boolean } }`
- `familleDe(e: EntreesAccroche): Famille` (`engageur` ssi `e.post` présent).
- `anglesPermis(e: EntreesAccroche): Angle[]` : `post_reagi` si post relu avec sujet ; `titre` si titre ; `nomination` si signal `appointment` ; `offre_emploi` si signal `job_posting` ; `entreprise` si entreprise ; jamais `autre` (réservé au choix libre de l'IA).
- `champsDisponibles(e): Record<string, string>` : les valeurs citables, clés plates (`titre`, `entreprise`, `post.sujet`, `post.auteur`, `signal.titre`…).
- `analyserSortie(texte: string): { ok: true; valeur: SortieAccroche } | { ok: false; erreur: string }` : retire les clôtures Markdown, `JSON.parse`, Zod. `SortieAccroche = { angle: Angle; phrase: string; faits: { champ: string; valeur: string }[] } | { refus: string }`. `erreur` est le message exact renvoyé au modèle à la nouvelle tentative.
- `garder(sortie, e, opts: { plafond: number; listeBlanche: string[]; listeNoire: string[] }): { ok: true } | { ok: false; motif: 'longueur' | 'fait_absent' | 'nom_propre' | 'liste_noire' }`. Ordre : longueur d'abord. Comparaisons normalisées (casse, accents, espaces).
- `LISTE_NOIRE_DEFAUT: readonly string[]` : au minimum `je me permets`, `sujet que je connais bien`, `n'hésitez pas`, `j'espère que vous allez bien`, `je serais ravi`, `—` (tiret long). Heuristique, à ajuster sur les premiers envois (spec précision 14).

Noms propres : mots à majuscule hors début de phrase, et sigles (≥ 2 majuscules) partout ; chacun doit apparaître dans `champsDisponibles` ou `listeBlanche`.

- [ ] **Step 1 : tests**, dont :
  - `analyserSortie accepte un JSON entouré de clôtures`, `refuse un angle inconnu avec un message qui le nomme`.
  - `garder rejette une phrase de 301 caractères pour un plafond de 300` → `longueur`.
  - `garder rejette un fait dont la valeur n'est pas dans le champ cité` → `fait_absent`.
  - `garder rejette « chez Orbitale » quand l'entreprise est « Néolia »` → `nom_propre` (Review Focus 6).
  - `garder accepte « Bravo pour… » en début de phrase` (majuscule de début ignorée) et `accepte un sigle présent dans le titre (« DRH »)`.
  - `garder rejette « je me permets »` → `liste_noire`.
  - `anglesPermis n'offre pas post_reagi sur un post non relu`.
- [ ] **Step 2 :** `pnpm vitest run packages/core/src/accroche` → FAIL.
- [ ] **Step 3 :** implémenter.
- [ ] **Step 4 :** → PASS ; typecheck core.
- [ ] **Step 5 :** commit `feat(core): opener inputs, output parsing and deterministic guard`.

### Task 4 : cœur pur — consigne et apprentissage

**Files :**
- Create : `packages/core/src/accroche/consigne.ts`, `apprentissage.ts` (+ tests)

**Interfaces (Produces) :**
- `interface CompteAngle { famille: Famille; angle: Angle; envois: number; reponses: number }`
- `SEUIL_MESURE = 30`, `PART_EXPLORATION = 0.2`.
- `tauxMesures(comptes: CompteAngle[], famille: Famille): { angle: Angle; taux: number; envois: number }[]` : seulement les cases ≥ seuil, triées par taux décroissant.
- `choisirAngleImpose(alea: () => number, permis: Angle[], comptes: CompteAngle[], famille: Famille): Angle | null` : `null` si `alea() >= 0.2` ou `permis` vide ; sinon l'angle permis le moins envoyé dans la famille (égalité : tirage par `alea`).
- `construireConsigne(p: { entrees: EntreesAccroche; corpsEtape: string; langue: 'fr' | 'en' | 'nl'; plafond: number; exemples: string[]; regles: string; taux: ReturnType<typeof tauxMesures>; angleImpose: Angle | null }): { system: string; user: string }`.
  Contenu fixé : 3 à 5 exemples balisés `<example>` (opérateur d'abord, puis appris) ; description positive du style (on parle de la personne d'abord, question ouverte concrète, le produit arrive tard ou pas, registre oral et court, tu/vous suit le corps de l'étape) ; « si rien de solide, renvoie {"refus": "<motif>"} plutôt qu'inventer » ; ne citer que les champs fournis, chacun dans `faits` ; ne pas répéter ce que dit déjà le corps de l'étape ; langue de sortie = `langue` ; longueur ≤ `plafond` ; si `angleImpose`, l'imposer ; sinon donner les taux mesurés comme préférence, l'IA gardant le choix au cas par cas.
- `selectionnerExemplesAppris(appris: { body: string; angle: Angle; famille: Famille }[]): string[]` : 2 par angle × famille au plus, 5 au total, plus récents d'abord (entrée déjà triée).

- [ ] **Step 1 : tests** : `tauxMesures ignore une case à 29 envois`, `choisirAngleImpose renvoie null quand alea = 0.2`, `choisit l'angle le moins envoyé`, `la consigne contient l'angle imposé`, `la consigne ne contient aucun taux quand rien n'est mesuré`, `selectionnerExemplesAppris plafonne à 2 par case et 5 au total`.
- [ ] **Step 2-4 :** FAIL → implémenter → PASS.
- [ ] **Step 5 :** commit `feat(core): opener prompt and learning rules`.

### Task 5 : variable `{{accroche_ia}}` et résolution

**Files :**
- Modify : `packages/core/src/messages/variables.ts` (`STANDARD_VARIABLES` : `accroche_ia: 'always'` ; `NO_FALLBACK_VARIABLES` ; `variablesProposees` la propose), `packages/core/src/messages/valeurs-contact.ts` (`lireValeursContact` : `left join accroches acc on acc.contact_id = c.id and acc.campaign_id = $campagne and acc.organization_id = $org and acc.status = 'written'` → `accroche_ia`), `packages/core/src/fonctions/sequence.ts` (`apercuEtape` accepte `libelleAccroche?: string` utilisé comme valeur d'aperçu ; `enregistrerEtape` refuse `accroche_ia` sur une étape `letter` avec une erreur codée `accroche_courrier`), tests existants de ces modules.

**Interfaces (Produces) :** `utiliseAccroche(corps: string): boolean` (exporté de `variables.ts`) ; nouveau code d'erreur `accroche_courrier`.

- [ ] **Step 1 : tests** : `accroche_ia sans repli est refusée` (`fallback_forbidden`), `lireValeursContact ne résout que l'accroche written de la campagne` (harnais pg-verify existant de valeurs-contact, ou nouveau, avec une ligne `pending` et une `written` d'une autre campagne), `une étape courrier avec accroche_ia est refusée`, `l'aperçu affiche le libellé fourni`.
- [ ] **Step 2-4 :** FAIL → implémenter → PASS.
- [ ] **Step 5 :** commit `feat(core): accroche_ia template variable`.

### Task 6 : tick — blocage `accroche_en_attente` et relâche

**Files :**
- Modify : `packages/core/src/sequencer/tick.ts` (`ComposeTickInput.accrocheEnAttente?: boolean`). Ordre des blocages : `missing_variable` (dont `accroche_ia` est **retirée** quand l'accroche est en attente : elle n'est pas manquante, elle arrive), puis `post_a_relire`, puis `accroche_en_attente`. Un post à relire se dit avant, car c'est un geste humain qui débloque l'écriture. Tests du tick.
- Modify : `apps/worker/src/handlers/sequence.ts` (dans `tickDueEnrollments`, si le corps de l'étape `utiliseAccroche` : lire la ligne `accroches` de l'inscription ; absente → l'insérer `pending` (`on conflict (enrollment_id) do nothing`) et bloquer ; `pending` → bloquer ; sinon rien de spécial).
- Modify : les rendus au départ, `apps/worker/src/traitements.ts:712` et `:873`, `apps/worker/src/handlers/email-salesblink.ts:527` et `:685`. Une action relâchée par la relecture d'un post peut partir alors que l'accroche est encore `pending`. Au départ, une accroche en attente doit bloquer `accroche_en_attente`, et non `missing_variable`, qui est un cul-de-sac. Factoriser le test dans une fonction unique `accrocheEnAttentePour(ex, organisationId, enrollmentId, corps): Promise<boolean>` (`packages/core/src/fonctions/accroches.ts`), appelée par le tick et par ces quatre chemins.
- Create : `packages/core/src/fonctions/accroches.ts` : `relacherActionsEnAttenteDAccroche(ex: Executeur, organisationId: string, enrollmentId: string): Promise<number>` sur le modèle exact de `relacherLesRetenuesDuPost` (`posts.ts:485`) : `status = sqlEtatApresDeblocage('a','camp')`, `block_reason = null`, `body_frozen_at = null`, filtres `status='blocked'`, `block_reason='accroche_en_attente'`, `dispatched_at is null`, inscription `active`, `organization_id`.

- [ ] **Step 1 : tests** : `composeTick bloque post_a_relire avant accroche_en_attente`, `composeTick ne nomme pas accroche_ia manquante quand elle est en attente` ; harnais : (e) post relu → relâche de `post_a_relire` alors que l'accroche est `pending` → au départ l'action repasse `accroche_en_attente`, jamais `missing_variable` ; harnais pg-verify `accroche-tick.sh` : (a) inscription sans ligne → ligne `pending` créée, action bloquée `accroche_en_attente` (Review Focus 4) ; (b) accroche passée `written` + relâche → l'action LinkedIn est rendue à nouveau et son corps contient l'accroche (Review Focus 1 : vérifier dans le code qui re-rend le corps après `body_frozen_at = null`, et le prouver par exécution réelle) ; (c) accroche `failed` + relâche → l'action finit `missing_variable` avec `accroche_ia` nommée (Review Focus 2) ; (d) une campagne sans la variable : aucune ligne créée, aucun blocage nouveau.
- [ ] **Step 2-4 :** FAIL → implémenter → PASS (`bash test/pg-verify/accroche-tick.sh` + `pnpm test`).
- [ ] **Step 5 :** commit `feat(sequencer): hold steps until their opener is written`.

### Task 7 : worker — écriture et balayage

**Files :**
- Modify : `packages/core/src/queues.ts` (file `accroche.ecrire`, `retry: { retryLimit: 2, retryBackoff: true }`, `policy: 'stately'`), `apps/worker/src/traitements.ts` (`FILES_BRANCHEES`, aiguillage), `apps/worker/src/index.ts` (`setInterval` 5 min → `balayerAccroches`).
- Create : `apps/worker/src/handlers/accroche.ts` (+ test), `packages/core/src/fonctions/accroches.ts` (lectures/écritures SQL de l'écriture).

**Interfaces :**
- Consumes : tâches 1, 3, 4, 5, 6 ; `prendreCreditAnthropic` (`fiche-post.ts:109`) ; `resolveProviderCredentials(pool, org, 'anthropic', { encryptionKey })`.
- Produces : `traiterEcritureAccroche(deps: DependancesAccroche, job: { organisationId: string; accrocheId: string }): Promise<IssueEcriture>` avec `DependancesAccroche` injectables (lire entrées, crédit, LLM, alea, horloge, écrire, relâcher) ; `balayerAccroches(pool, boss, now)`.

Comportement de `traiterEcritureAccroche` :
1. Ligne absente ou pas `pending` → rien. Post du lead non relu → rien (le balayage reviendra).
2. Pas de clé Anthropic → `failed`, `error = 'sans_cle'`, relâche.
3. Crédit refusé → `next_attempt_at` = début du lendemain dans le fuseau de l'organisation, rien d'autre (ni tentative ni échec, spec précision 13).
4. Corps de la **première** étape qui utilise la variable, dans la locale du contact ; plafond = le plus strict des étapes qui l'utilisent (invitation : 300 − longueur du modèle rendu sans l'accroche ; autres : 280).
5. `choisirAngleImpose` ; `construireConsigne` ; `complete` avec `tier: 'smart'`, `jsonMode: true`. JSON invalide → seconde tentative avec le message d'erreur exact ; deuxième échec → `failed`, `error = 'json_invalide'`.
6. `refus` → `refused`, `error` = motif. Garde KO → `guard_failed`, `error` = motif de garde. OK → `written`, `angle`, `famille`, `text`, `sources`, `explored`, `model`, `written_at`.
7. Dans tous les cas terminaux : `relacherActionsEnAttenteDAccroche`.

`balayerAccroches` (toutes les 5 min) :
- crée les lignes `pending` des inscriptions actives d'une campagne dont une étape utilise la variable, sans ligne ;
- enfile `accroche.ecrire` (clé de singleton = id de l'accroche) pour les `pending` dont `next_attempt_at` est passé ou nul ;
- passe en `failed` (`error = 'delai_depasse'`) les `pending` créées il y a plus de **36 h**, puis relâche ;
- matérialise les exemples appris (tâche 8, `apprendreExemples`).

- [ ] **Step 1 : tests unitaires** (dépendances factices) : `crédit refusé repousse au lendemain sans tentative` (Review Focus 3), `JSON invalide deux fois → failed`, `seconde tentative reçoit l'erreur exacte`, `refus du modèle → refused`, `garde KO → guard_failed avec le motif`, `post non relu → rien`, `chaque issue terminale relâche`. Harnais pg-verify `accroche-balayage.sh` : création des lignes manquantes, délai 36 h → `failed` + relâche, aucune ligne pour une campagne sans la variable.
- [ ] **Step 2-4 :** FAIL → implémenter → PASS.
- [ ] **Step 5 :** commit `feat(worker): write openers in the background`.

### Task 8 : apprentissage — mesure, exemples appris, réglages

**Files :**
- Modify : `packages/core/src/fonctions/accroches.ts`, `packages/core/src/fonctions/plafonds.ts` (schéma de `ecrireReglage` : clé `ton_regles`, texte ≤ 2000).
- Create : `packages/core/src/fonctions/ton.ts` (+ harnais `test/pg-verify/accroche-mesure.sh`).

**Interfaces (Produces) :**
- `lireComptesAngles(ex, organisationId): Promise<CompteAngle[]>` : une inscription compte quand une action dont le modèle utilise `{{accroche_ia}}` est partie (`dispatched_at` non nul), **sans `body_override`**, et que l'accroche est `written` ; réponse = `outcomes.type='replied'` sur une action de l'inscription postérieure au premier départ compté.
- `apprendreExemples(ex, organisationId): Promise<number>` : insère en `ton_exemples` (`origin='learned'`, `accroche_id`) chaque accroche comptée qui a obtenu une réponse, sans doublon.
- `lireExemplesPourConsigne(ex, organisationId, famille): Promise<{ operateur: string[]; appris: {...}[] }>` (actifs seulement).
- Pour l'écran (exiger `viewer` en lecture, `admin` en écriture) : `lireTon(ctx)`, `ajouterExemple(ctx, body)`, `modifierExemple(ctx, id, body)`, `basculerExemple(ctx, id, active)`.

- [ ] **Step 1 : tests** harnais : `une action avec body_override ne compte pas`, `une réponse antérieure au premier départ ne compte pas`, `un exemple appris n'est créé qu'une fois`, `un viewer ne peut pas ajouter d'exemple`.
- [ ] **Step 2-4 :** FAIL → implémenter → PASS.
- [ ] **Step 5 :** commit `feat(core): measure openers by angle and learn from replies`.

### Task 9 : passage à blanc (recette, précision 8)

**Files :**
- Create : une commande du CLI existant du worker (repérer le CLI `jay-reach` qui porte `linkedin connecter`) : `jay-reach accroche essai --organisation <id> --nombre 20`.

Écrit les accroches de N leads actifs de l'organisation en passant par `traiterEcritureAccroche` avec une dépendance `ecrire` qui **n'écrit rien en base** et imprime en JSON `{ contact_id, angle, phrase, explored, verdict }`. Aucune ligne `accroches`, aucune relâche, aucun envoi. Prend le crédit Anthropic normalement.

- [ ] **Step 1 :** test : `l'essai n'écrit aucune ligne accroches et ne relâche rien` (dépendances factices).
- [ ] **Step 2-4 :** FAIL → implémenter → PASS.
- [ ] **Step 5 :** commit `feat(worker): dry-run command for openers`.

### Task 10 : écran Réglages › Ton des messages

**Préalable, fait par le coordinateur et non délégué :** maquette (skills `anti-slop` puis `hallmark`), validée par JB avant l'intégration.

**Files :**
- Modify : `apps/web/components/reglages/nav-reglages.ts` (+ son test : entrée `tone` après `messages`), `packages/i18n/src/messages/{fr,en,nl}.json` (`reglages.nav.tone`, namespace `reglages.ton`).
- Create : `apps/web/app/(app)/settings/tone/page.tsx` (RSC, modèle `settings/limits/page.tsx`), `apps/web/app/actions/ton.ts` (server actions, modèle `actions/plafonds.ts`), composants client sous `apps/web/components/reglages/ton/` selon la maquette validée.

Contenu : exemples de l'opérateur (ajout, modification, désactivation) ; règles de style (`ton_regles`) ; exemples appris avec angle et bascule ; bloc « Ce qui marche » groupé par famille : envois et réponses par angle, « pas encore mesuré » sous 30 envois, et la mention que « a répondu » inclut les refus. Lecture seule pour un viewer.

- [ ] Steps : tests unitaires des composants (affichage sous seuil, mention des refus, viewer sans boutons) → FAIL → implémenter → PASS → `pnpm typecheck` → commit `feat(web): tone settings screen`.

### Task 11 : éditeur d'étape et fiche contact

**Files :**
- Modify : `apps/web/components/sequence/TiroirEtape.tsx` (puce proposée par `variablesProposees`), `apps/web/app/(app)/campaigns/[id]/sequence/page.tsx` (passe `libelleAccroche` traduit à `apercuEtape`), message d'erreur traduit pour `accroche_courrier` ; `packages/core/src/fonctions/contacts.ts` (`lireFiche` renvoie `accroche: { statut, angle, texte, motif } | null` pour la campagne), `apps/web/components/contact/SectionPourquoiLui.tsx` (l'afficher, motif traduit), i18n fr/en/nl.

- [ ] Steps : tests (`SectionPourquoiLui affiche l'accroche et son angle`, `affiche le motif d'une garde rejetée`, `aucune ligne → rien`) → FAIL → implémenter → PASS → commit `feat(web): opener in step editor and contact card`.

### Task 12 : documentation

- `QUESTIONS.md` : adaptateurs Anthropic hors providers (déjà noté), seuil de relecture des premiers envois à 0 (spec précision 6), limite de la garde sur les déductions reformulées.
- `CHANGELOG.md`, `docs/` du séquenceur (nouveau motif `accroche_en_attente`).
- Commit `docs(v2): AI opener`.

## Après les tâches (coordinateur)

1. `pnpm test` sur tout `v2/`, `pnpm typecheck`, tous les harnais pg-verify ajoutés.
2. Revue de toute la branche en `opus`.
3. Migration appliquée sur la base OSS avant la fusion, puis vérifiée en base.
4. PR, fusion avec l'accord de JB, redéploiement du worker.
5. JB saisit les exemples de ton du client dans l'écran ; passage à blanc sur 20 leads (tâche 9) ; résultats montrés à JB et le client (taux `guard_failed` ≤ 20 %, ton qui ne « fait pas IA »). Les sorties restent hors du dépôt.
6. Recette en prod avec le compte recette-e2e.
