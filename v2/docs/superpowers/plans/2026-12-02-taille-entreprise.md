# Taille d'entreprise (fiche et filtre du sourcing LinkedIn) — plan d'implémentation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Chaque engageur LinkedIn qualifié d'une source qui porte un réglage de taille est mesuré (employeur actuel, tranche d'effectif, nombre de membres en Ventes), écarté si hors cible, et la fiche du contact affiche la taille estimée.

**Architecture:** Deux lecteurs Voyager purs (`positionGroups` sans `queryId`, comptage Ventes avec un `queryId` périssable) dans `apps/worker/src/linkedin/taille-entreprise.ts`. Les règles (étiquette, décision, réglage Zod) vivent dans `packages/core/src/fonctions/taille-entreprise.ts`. Un traitement périodique du worker (`handlers/taille-linkedin.ts`, calqué sur `releve-linkedin`) mesure les signaux en attente sous les plafonds existants. Le producteur n'inscrit pas une personne en attente. Le web édite le réglage et affiche la mesure.

**Tech Stack:** TypeScript strict, Zod, node-postgres, pg-boss, Postgres, Next.js 15 (RSC, Server Actions), next-intl, Vitest, harnais `test/pg-verify`.

**Spec:** `v2/docs/superpowers/specs/2026-12-02-taille-entreprise-design.md` (lire en entier, en particulier §1 à §6 : ils fixent les valeurs).

## Global Constraints

- Lire `v2/CLAUDE.md` avant toute chose. TypeScript strict : pas de `any`, pas de `@ts-ignore`, pas de `as` dans les tests. Zod sur toute réponse LinkedIn et toute config.
- Règle 5 : toute requête SQL du worker filtre explicitement `organization_id`.
- Trois langues (fr, en, nl) dans `packages/i18n/src/messages/{fr,en,nl}.json` ; aucune chaîne en dur.
- Jamais 0 quand une réponse n'est pas comprise : erreur nommée. Une mesure manquante n'écarte jamais.
- Étiquette, par borne basse de la tranche : `min <= 10` → `tpe` ; `min <= 200` → `pme` ; `min <= 5000` → `eti` ; sinon `grand_compte`. Toujours affichée « (estimée) » avec la tranche.
- Cache entreprise : 90 jours. Abandon de mesure : 3 tentatives échouées OU 5 jours après `signals.scored_at` → taille inconnue (motif `mesure_impossible`), personne inscriptible.
- Fonction Ventes = `25`. `queryId` du comptage = `voyagerSearchDashClusters.e438ab99259203e9c1cd3f358e217282`, une seule constante.
- Aucune fixture écrite à la main ni avec une vraie personne / entreprise : les fixtures dérivent du relevé réel fourni par le coordinateur, anonymisé.
- Migration : jamais `db push`. Le coordinateur l'applique (MCP `execute_sql`, transaction, ligne dans `supabase_migrations.schema_migrations`). Les exécutants ne touchent pas la base distante.
- Tests : `pnpm vitest run <chemin>` depuis `v2/` ; typage `pnpm -r typecheck` ; lint `pnpm lint`. Corriger les erreurs de type des fichiers touchés.
- Commits Conventional Commits en anglais, sans aucune mention de Claude ni Co-Authored-By.

## Review Focus

1. `queryId` mort (LinkedIn répond 500) : `comptage_illisible`, nombre de commerciaux inconnu, aucune personne écartée sur ce critère, notification émise une fois par jour et par organisation (tâche 1 et tâche 4).
2. Source SANS réglage de taille : aucune mesure, aucune requête, inscription strictement inchangée (tâche 5, test de non-régression).
3. Profil sans poste en cours, avec deux postes en cours, ou dont le poste en cours n'a pas de `companyUrn` (tâche 1).
4. Entreprise mesurée il y a moins de 90 jours : zéro requête LinkedIn pour la personne suivante de la même entreprise, décision prise avec le réglage de SA source (tâche 4).
5. Plafond horaire atteint ou hors des heures de session : aucune requête, aucune tentative consommée ; et à 5 jours la personne devient inscriptible avec « taille inconnue » (tâche 4).

---

### Task 1: Lecteurs Voyager de la taille

**Files:**
- Create: `apps/worker/src/linkedin/taille-entreprise.ts`
- Create: `apps/worker/src/linkedin/taille-entreprise.test.ts`
- Create: `apps/worker/src/linkedin/fixtures/taille/` (fixtures JSON anonymisées)
- Source du relevé (hors dépôt, NE PAS committer tel quel) : `C:\Users\utilisateur\AppData\Local\Temp\claude\6dc232d6f9c6228e\7753356e-0db5-424a-8ad1-ee4323cafb14\scratchpad\releve-brut.json` (clés `positionGroups_step`, `positionGroups_math`, `search_ventes` {statut, corps}, `search_queryid_mort` {statut 500, corps})

**Interfaces:**
- Produces:
  - `export const FONCTION_VENTES = 25`, `export const QUERY_ID_COMPTAGE_VENTES = 'voyagerSearchDashClusters.e438ab99259203e9c1cd3f358e217282'`
  - `export interface Tranche { readonly min: number; readonly max: number | null }`
  - `export interface Employeur { readonly companyId: string; readonly universalName: string; readonly nom: string; readonly tranche: Tranche | null }`
  - `export type MotifTailleInconnue = 'sans_poste_en_cours' | 'entreprise_sans_page' | 'reponse_non_comprise' | 'comptage_illisible' | 'mesure_impossible'`
  - `export class ErreurTaille extends Error { readonly motif: 'reponse_non_comprise' | 'comptage_illisible' }`
  - `export function urlPositionGroups(nomPublic: string): string` → `https://www.linkedin.com/voyager/api/identity/profiles/<encodeURIComponent(nomPublic)>/positionGroups`
  - `export function urlComptageVentes(companyId: string): string` (forme exacte : spec §3)
  - `export const ENTETES_VOYAGER: Readonly<Record<string, string>>` (sans `csrf-token` si `pilote.requete` l'ajoute déjà : vérifier `navigateur.ts` l.444-453 et reprendre ce que font `posts.ts` / `engageurs.ts`)
  - `export function lireEmployeur(corps: unknown): Employeur | { inconnue: 'sans_poste_en_cours' | 'entreprise_sans_page' }` — lève `ErreurTaille('reponse_non_comprise')` si le schéma Zod échoue
  - `export function lireNombreVentes(statut: number, corps: unknown): number` — lève `ErreurTaille('comptage_illisible')` si statut hors 2xx ou `totalResultCount` absent / non entier ≥ 0
  - `export async function releverEmployeur(pilote: Pilote, nomPublic: string)` et `export async function compterVentes(pilote: Pilote, companyId: string): Promise<number>` : un `pilote.requete` chacun, puis les lecteurs ci-dessus. Les frictions HTTP (401/403/429/999) suivent `frictionDuStatut` comme `lireProfil` (`profils.ts` l.306-323).

- [ ] **Step 1: Fixtures.** Depuis le relevé brut, produire `positionGroups-deux-postes.json` (profil « step » : un poste en cours avec `company.employeeCountRange {201,500}`, des postes terminés dont un SANS `companyUrn`), `positionGroups-multi.json` (profil « math »), `comptage-ventes.json` (corps valide, premier `totalResultCount` = 95), `comptage-queryid-mort.json` (statut 500). Anonymiser : tout `firstName`, `lastName`, `title`, `companyName`, `name`, `universalName`, `entityUrn`, `companyUrn`, `publicIdentifier`, URL d'image, et tout texte libre → valeurs factices cohérentes entre elles (même id dans `Position.companyUrn` et `MiniCompany.entityUrn`). Conserver structure, `$type`, `timePeriod` et `employeeCountRange`. Dériver ensuite, PAR PROGRAMME dans le test (copie + suppression de champ), les variantes « aucun poste en cours », « poste en cours sans `companyUrn` », « deux postes en cours » (le plus récent par `startDate` gagne), « poste en cours sans `employeeCountRange` » (tranche `null`).
- [ ] **Step 2: Tests qui échouent** : `lireEmployeur` rend `{ companyId, universalName, nom, tranche: { min: 201, max: 500 } }` sur la fixture ; les quatre variantes ; un corps `{}` lève `ErreurTaille` motif `reponse_non_comprise` ; `lireNombreVentes(200, comptage)` = 95 ; `lireNombreVentes(500, mort)` lève `comptage_illisible` ; `lireNombreVentes(200, { data: {} })` lève `comptage_illisible` (jamais 0) ; `lireNombreVentes(200, corps où totalResultCount = 0)` = 0 (un vrai zéro reste un zéro) ; `urlComptageVentes('123')` contient `currentCompany,value:List(123)`, `currentFunction,value:List(25)` et le `queryId`. `max: null` pour une tranche sans `end`.
- [ ] **Step 3: Vérifier l'échec** : `pnpm vitest run apps/worker/src/linkedin/taille-entreprise.test.ts` → FAIL (module absent).
- [ ] **Step 4: Implémenter** `taille-entreprise.ts` (schémas Zod tolérants aux champs inconnus, `.passthrough()` sur `included`).
- [ ] **Step 5: Vérifier** : tests PASS ; `pnpm -r typecheck` OK.
- [ ] **Step 6: Commit** `feat(worker): read employer size and sales headcount from Voyager`

### Task 2: Règles de taille (étiquette, réglage, décision)

**Files:**
- Create: `packages/core/src/fonctions/taille-entreprise.ts`, `packages/core/src/fonctions/taille-entreprise.test.ts`
- Modify: `packages/core/src/fonctions/sources.ts` (schémas `configLinkedInPost` l.240, `configLinkedInConcurrent` l.263, `configLinkedInCreateur` l.279, `configLinkedInMotsCles` l.296, `configLinkedInChangementPoste` l.315 : ajouter `taille: reglageTaille.optional()`)
- Modify: l'index d'export de `packages/core` (là où `sources.ts` est réexporté)

**Interfaces:**
- Produces:
  - `export const CATEGORIES_TAILLE = ['tpe', 'pme', 'eti', 'grand_compte'] as const; export type CategorieTaille = (typeof CATEGORIES_TAILLE)[number]`
  - `export const reglageTaille = z.object({ categories: z.array(z.enum(CATEGORIES_TAILLE)).min(1).optional(), minCommerciaux: z.number().int().min(1).max(100000).optional() }).strict()`; `export type ReglageTaille = z.infer<typeof reglageTaille>`
  - `export function reglageTailleActif(r: ReglageTaille | undefined): boolean` (vrai si l'un des deux critères est posé)
  - `export function categorieDeTranche(t: { min: number; max: number | null }): CategorieTaille`
  - `export interface MesureTaille { readonly tranche: { min: number; max: number | null } | null; readonly commerciaux: number | null }`
  - `export type DecisionTaille = { garder: true } | { garder: false; critere: 'categorie' | 'commerciaux' }`
  - `export function deciderTaille(r: ReglageTaille | undefined, m: MesureTaille | null): DecisionTaille`
  - `export const DUREE_CACHE_TAILLE_JOURS = 90; export const TENTATIVES_MAX_TAILLE = 3; export const DELAI_MAX_TAILLE_JOURS = 5`
  - `export function lireReglageTaille(config: unknown): ReglageTaille | undefined` (lecture tolérante de `config.taille` par `safeParse`, comme `exclusionsSource` dans `lireConfigCollecte`)

- [ ] **Step 1: Tests qui échouent** : `categorieDeTranche` sur `{1,10}`→tpe, `{2,10}`→tpe, `{11,50}`→pme, `{51,200}`→pme, `{201,500}`→eti, `{1001,5000}`→eti, `{5001,10000}`→grand_compte, `{10001,null}`→grand_compte. `deciderTaille` : réglage absent → garder ; mesure `null` → garder ; catégories `['pme']` + tranche `{201,500}` → `{garder:false, critere:'categorie'}` ; catégories posées + tranche `null` → garder ; `minCommerciaux: 5` + commerciaux 4 → `critere:'commerciaux'` ; + commerciaux 5 → garder ; + commerciaux `null` → garder ; les deux critères posés, catégorie OK et commerciaux trop bas → `commerciaux`. `reglageTaille` refuse `categories: []`, `minCommerciaux: 0`, une clé inconnue. Les cinq schémas de config acceptent une config SANS `taille` (non-régression) et avec `taille`.
- [ ] **Step 2: Vérifier l'échec** : `pnpm vitest run packages/core/src/fonctions/taille-entreprise.test.ts` → FAIL.
- [ ] **Step 3: Implémenter.**
- [ ] **Step 4: Vérifier** : tests PASS, `pnpm vitest run packages/core/src/fonctions/sources` PASS, `pnpm -r typecheck` OK.
- [ ] **Step 5: Commit** `feat(core): company size rules and per-source size filter`

### Task 3: Migration

**Files:**
- Create: `supabase/migrations/20261203090000_taille_entreprise.sql`
- Modify: `packages/db/src/database.types.ts` (à la main, en suivant le format existant, puisqu'on ne régénère pas contre la base distante)
- Create: `test/pg-verify/taille-entreprise.mjs` (sur le modèle de `test/pg-verify/linkedin-plafonds.mjs`)

**Interfaces:**
- Produces (colonnes) :
  - `accounts` : `linkedin_company_id text`, `taille_tranche_min integer`, `taille_tranche_max integer`, `commerciaux_linkedin integer check (>= 0)`, `taille_statut text check (taille_statut in ('mesuree','inconnue'))`, `taille_motif text`, `taille_mesuree_le timestamptz` ; index unique PARTIEL `accounts_org_linkedin_company_uidx on accounts (organization_id, linkedin_company_id) where linkedin_company_id is not null`.
  - `signals` : `taille_tentatives smallint not null default 0`, `taille_resolue_le timestamptz` (nul = pas encore traité) ; index partiel sur `(organization_id) where status = 'qualified' and taille_resolue_le is null`.
  - `linkedin_requetes` : si la contrainte `linkedin_requetes_une_origine` (migration `20261016100000_linkedin_releve.sql` l.27-40) ou une autre restreint `kind`, l'étendre à `'taille'` ; sinon rien.
- La migration se vérifie elle-même en fin de fichier (bloc `do $$ … raise exception …`), comme `20261014140000_linkedin_requetes_kind.sql`. Additive : aucune ligne existante modifiée.

- [ ] **Step 1: Écrire la migration** et son auto-vérification.
- [ ] **Step 2: Harnais pg-verify** : applique la migration sur une base jetable, prouve l'index partiel (deux comptes même org + même `linkedin_company_id` → violation ; `null` deux fois → OK ; deux orgs différentes → OK) et qu'un `insert … on conflict (organization_id, linkedin_company_id) where linkedin_company_id is not null do update` fonctionne au PREMIER passage (mémoire « on conflict et index partiel » : le prédicat doit correspondre exactement).
- [ ] **Step 3: Lancer le harnais** (commande en tête du fichier `.mjs`) → PASS. Si Docker est indisponible sur le poste, le dire dans le rapport : ne pas prétendre l'avoir lancé.
- [ ] **Step 4: Types** dans `database.types.ts` ; `pnpm -r typecheck` OK.
- [ ] **Step 5: Commit** `feat(db): company size columns and pending size measurement on signals`

### Task 4: Traitement de mesure du worker

**Files:**
- Create: `apps/worker/src/handlers/taille-linkedin.ts`, `apps/worker/src/handlers/taille-linkedin.test.ts`
- Modify: `apps/worker/src/index.ts` (enfilage périodique, calqué sur `enqueueReleveLinkedIn` l.29 / l.94 / l.252-257)
- Modify: `packages/core/src/fonctions/plafonds.ts` (`KindRequeteLinkedIn` l.798 : ajouter `'taille'`)

**Interfaces:**
- Consumes: tâche 1 (`releverEmployeur`, `compterVentes`, `ErreurTaille`, `Employeur`), tâche 2 (`lireReglageTaille`, `reglageTailleActif`, `deciderTaille`, constantes), tâche 3 (colonnes), `ecarterSignalDePersonne(pool, org, signalId)` (`post-engagement.ts` l.628), `resoudreNomPublic` (`profils.ts`), `tracerRequeteLinkedIn(ctx, sourceRunId, 'taille')` (`plafonds.ts` l.806), `notifier(ex, org, event, title, body)` (`packages/core/src/inbox/record-reply.ts` l.133).
- Produces: `export async function enqueueTailleLinkedIn(boss: PgBoss, pool: Pool): Promise<void>` et `export async function traiterTailleLinkedIn(d: DependancesTaille, job: { organizationId: string }): Promise<BilanTaille>` avec `BilanTaille = { mesurees: number; depuisCache: number; ecartees: number; inconnues: number; reportees: number }`. `DependancesTaille` injecte `ouvrirNavigateur` comme `collecte-linkedin.ts` l.76.

Comportement (spec §1, §3, §4, §6) :
- Candidats, PAR organisation : `signals` `status = 'qualified'`, signal de personne (`sqlEstSignalDePersonne`), `taille_resolue_le is null`, source dont `lireReglageTaille(config)` est actif, contact avec `linkedin_url` ; plus anciens `scored_at` d'abord ; borne par passage.
- Fenêtre : même règle d'heures et de jours que `releve-linkedin.ts` (l.354-363) ; session LinkedIn active requise ; budget : ne lancer une requête que si le budget horaire de `linkedin_requetes` le permet (même lecture que `calculerBudget`, `collecte-linkedin.ts` l.524). Plafond atteint → `reportees++`, AUCUNE tentative consommée.
- Par candidat : résoudre le nom public si l'URL est un URN ; `releverEmployeur` (tracée `taille`) ; si l'entreprise (`organization_id`, `linkedin_company_id`) a `taille_mesuree_le` < 90 jours → `depuisCache++`, pas de comptage ; sinon `compterVentes` (tracée `taille`) puis upsert du compte (index partiel de la tâche 3) ; rattacher le contact selon spec §2 « Rattachement » ; `deciderTaille` avec le réglage de la source DU SIGNAL ; écart → `ecarterSignalDePersonne(pool, org, signalId)` (signal et contact effacés, mémoire d'écart posée, compteur `ecartes` du passage incrémenté par défaut), le critère (`categorie` ou `commerciaux`) va dans `BilanTaille.ecartees` et le journal du worker ; garder → `taille_resolue_le = now()`.
- `ErreurTaille('comptage_illisible')` : compte écrit avec `commerciaux_linkedin = null`, `taille_motif = 'comptage_illisible'`, décision prise sur la tranche seule ; plus aucun comptage pour le reste du passage ; `notifier(...)` au plus une fois par jour et par organisation (vérifier dans `notifications` qu'aucune de même `event` n'existe depuis minuit Europe/Paris) avec le texte i18n « Le comptage des commerciaux LinkedIn ne répond plus : le critère « minimum de commerciaux » est suspendu. »
- Autre échec (réponse non comprise, friction) : `taille_tentatives++` ; à `TENTATIVES_MAX_TAILLE` ou si `scored_at` < now() − `DELAI_MAX_TAILLE_JOURS` → compte (s'il est connu) / contact marqués `inconnue`, `mesure_impossible`, `taille_resolue_le = now()`. Une friction de session (401/403/999) arrête le passage sans consommer de tentative.
- Toutes les requêtes SQL filtrent `organization_id`.

- [ ] **Step 1: Tests qui échouent** (pool et pilote factices + tests SQL dans un harnais pg-verify `test/pg-verify/taille-linkedin.mjs` ; mémoire « les tests sur pool factice ne prouvent rien » : la sélection des candidats et l'upsert se prouvent en SQL réel) : source sans réglage → aucun candidat, zéro appel au pilote ; mesure fraîche → `taille_resolue_le` posé, compte écrit, contact rattaché ; deuxième personne même entreprise → un seul appel (`releverEmployeur`) ; hors cible → `ecarterSignalDePersonne` appelé ; `comptage_illisible` → aucun écart sur le critère commerciaux, une notification, deuxième passage le même jour → pas de seconde notification ; plafond atteint → `reportees`, `taille_tentatives` inchangé ; 3e échec → `inconnue` + résolu ; `scored_at` à J−6 → résolu inconnue sans requête.
- [ ] **Step 2: Vérifier l'échec**, **Step 3: Implémenter**, **Step 4: Vérifier** (`pnpm vitest run apps/worker/src/handlers/taille-linkedin.test.ts`, harnais, `pnpm -r typecheck`).
- [ ] **Step 5: Vérifier le bundle** : la suite `apps/worker/src/bundle.test.ts` passe (mémoire « un garde lancé directement ne survit pas au bundle »).
- [ ] **Step 6: Commit** `feat(worker): measure company size of qualified LinkedIn engagers`

### Task 5: Le producteur attend la mesure

**Files:**
- Modify: `apps/worker/src/producer.ts` (`sqlPairesEligibles` l.805 ; `enqueueEnrollments` l.969)
- Modify: `packages/core/src/linkedin/accroche-post.ts` (`RetenuesParPost` l.539, `retenuesAAfficher` l.573, `compterRetenuesParPost` l.609) — ou le compteur équivalent si la personne en attente doit apparaître ailleurs : suivre où l'écran de campagne explique « personnes retenues »
- Modify: le composant qui affiche ces raisons (trouver l'appelant de `retenuesAAfficher` dans `apps/web`) + i18n
- Test: `apps/worker/src/producer.test.ts` et un harnais pg-verify (SQL réel)

**Interfaces:**
- Consumes: tâche 2 (`lireReglageTaille` n'est pas utilisable en SQL : reproduire en SQL « la source porte `config->'taille'` avec `categories` non vide ou `minCommerciaux` posé ») ; tâche 3 (`signals.taille_resolue_le`).
- Produces: `export function sqlAttendLaMesureDeTaille(signal: string, source: string): string` (dans `packages/core/src/fonctions/taille-entreprise.ts`, à côté des règles) ; `RetenuesParPost.enAttenteDeTaille: number`.

- [ ] **Step 1: Tests qui échouent** (SQL réel) : personne qualifiée d'une source AVEC réglage et `taille_resolue_le is null` → non éligible ; même personne avec `taille_resolue_le` posé → éligible ; personne d'une source SANS réglage → éligible comme avant (non-régression, comparer au résultat de `sqlPairesEligibles` avant la modification sur le même jeu) ; le décompte affiché compte la personne en attente sous « en attente de la mesure de taille ».
- [ ] **Step 2–4:** échec, implémentation, PASS + `pnpm -r typecheck`.
- [ ] **Step 5: Commit** `feat(worker): hold enrollment until company size is measured`

### Task 6: Réglage « Taille d'entreprise » dans le tiroir de source LinkedIn

**Files:**
- Modify: `apps/web/components/sources/ChampsSourceLinkedIn.tsx` (`construireConfigLinkedIn` l.82 et l'état du formulaire)
- Modify: `apps/web/components/sources/TiroirSourceLinkedIn.tsx` (l.68, `enregistrer()` l.87)
- Modify: `packages/i18n/src/messages/{fr,en,nl}.json`
- Test: le test existant de `construireConfigLinkedIn` s'il existe, sinon `apps/web/components/sources/ChampsSourceLinkedIn.test.ts`

**Interfaces:**
- Consumes: tâche 2 (`CATEGORIES_TAILLE`, `reglageTaille`).
- Produces: `construireConfigLinkedIn` n'émet la clé `taille` que si au moins un critère est posé.

Écran : section « Taille d'entreprise » avec quatre cases (TPE, PME, ETI, Grand compte), un champ « Minimum de commerciaux » (entier, vide = aucun), et une ligne d'aide : « Mesurée sur LinkedIn pour chaque personne retenue. Une taille illisible ne fait jamais écarter. » Tout coché + minimum vide = pas de réglage. Libellés via next-intl.

- [ ] **Step 1: Tests qui échouent** : rien coché, minimum vide → pas de clé `taille` ; `['pme','eti']` + 3 → `{ categories: ['pme','eti'], minCommerciaux: 3 }` ; les quatre cochées + vide → pas de clé ; la config produite passe `schemaConfigDuType` pour chaque type LinkedIn ; relire une config existante pré-remplit les cases.
- [ ] **Step 2–4:** échec, implémentation, PASS, `pnpm -r typecheck`, `pnpm lint`.
- [ ] **Step 5: Commit** `feat(web): company size filter on LinkedIn sources`

### Task 7: Affichage de la taille sur la fiche et dans la liste

**Files:**
- Modify: `packages/core/src/fonctions/contacts.ts` (type `Fiche` l.161, `lireFiche` l.249)
- Modify: `packages/core/src/fonctions/campagnes.ts` (`ContactCampagne` l.635, `listerContactsCampagne` l.1470)
- Modify: `apps/web/components/contact/TiroirFiche.tsx`, `apps/web/components/campagne/TableContacts.tsx`
- Modify: `packages/i18n/src/messages/{fr,en,nl}.json`

**Interfaces:**
- Consumes: tâche 2 (`categorieDeTranche`), tâche 3 (colonnes).
- Produces: `Fiche.entreprise?: { nom: string; urlLinkedIn: string | null; categorie: CategorieTaille | null; tranche: { min: number; max: number | null } | null; commerciaux: number | null; mesureeLe: string | null; statut: 'mesuree' | 'inconnue' | null; motif: string | null }` ; `ContactCampagne.categorieTaille: CategorieTaille | null`.

Rendu (spec §7) : bloc Entreprise dans la fiche — nom (lien vers la page LinkedIn, nouvel onglet, `rel="noopener noreferrer"`), « PME (estimée) », « 51-200 employés » (« 10 001 employés et plus » si `max` nul), « 33 en Ventes sur LinkedIn », « relevé le 02/12/2026 » ; « Taille inconnue » + motif lisible ; aucune ligne pour une donnée nulle (jamais « 0 » ni « null »). Liste : l'étiquette courte à côté de l'entreprise. Contact sans entreprise : rien de neuf.

- [ ] **Step 1: Tests qui échouent** (fonctions de formatage pures + requêtes en SQL réel si le dépôt le fait pour ces fonctions) : catégorie calculée depuis la tranche ; `commerciaux: null` → pas de ligne Ventes ; `max: null` → libellé « et plus » ; compte d'une AUTRE organisation jamais lu.
- [ ] **Step 2–4:** échec, implémentation, PASS, `pnpm -r typecheck`, `pnpm lint`.
- [ ] **Step 5: Commit** `feat(web): show estimated company size on contact card and campaign list`

### Task 8: Commande de relevé pour la recette

**Files:**
- Modify: `apps/worker/src/linkedin/pilotage.ts` (`executerCommande` l.464, liste l.469, aiguillage l.485-495, usage l.71-79)
- Test: `apps/worker/src/linkedin/pilotage.test.ts`

**Interfaces:**
- Consumes: tâche 1.
- Produces: sous-commande `jay-reach linkedin taille <url-ou-nom-public>` : imprime employeur, tranche, étiquette, nombre en Ventes (ou le motif) ; n'écrit RIEN en base sauf la trace `linkedin_requetes` (`kind = 'taille'`) ; exige `JAY_REACH_LINKEDIN=1` comme les autres sous-commandes qui parlent à LinkedIn.

- [ ] **Step 1: Tests qui échouent** : sortie lisible sur pilote factice (fixtures de la tâche 1) ; `comptage_illisible` → motif imprimé, code de sortie non nul ; sans `JAY_REACH_LINKEDIN=1` → refus.
- [ ] **Step 2–4:** échec, implémentation, PASS, `pnpm -r typecheck`.
- [ ] **Step 5: Commit** `feat(worker): linkedin taille command for manual checks`

---

## Après les tâches (coordinateur)

1. Revue de toute la branche sur un modèle plus capable (`opus`).
2. Appliquer la migration en base (MCP, transaction, enregistrement de version, vérification des colonnes et de l'index).
3. Redéployer le worker sur le VPS (via `ssh poste-admin` puis `ssh hote-vps`), puis `jay-reach linkedin taille <profil>` sur trois prospects déjà contactés : comparer au relevé du 02/12.
4. PR, fusion (`gh pr merge <N> --squash --delete-branch --admin`), Vercel déploie l'app.
5. Recette : proposer à JB le réglage d'une source d'Alex AVANT de le poser ; puis vérifier en base mesures, rattachements, un écart et une « taille inconnue » ; puis la fiche et la liste à l'écran.
