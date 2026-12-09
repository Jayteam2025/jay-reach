# Ajout manuel de leads — plan d'implémentation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** permettre à l'opérateur d'ajouter des personnes à une campagne en collant des URL de profil LinkedIn, par un formulaire, ou par CSV, avec un aperçu qui avertit et refuse avant l'inscription.

**Architecture:** une source `provider_id = 'manual'` par campagne porte les signaux des leads manuels. Une fonction core classe les leads (aperçu) puis les enregistre. Les leads complets sans post sont inscrits tout de suite. Les autres (profil à lire, post joint) deviennent des demandes traitées par une file worker `linkedin.ajout-manuel`, sur le modèle exact de `linkedin.taille`. Le worker inscrit en dernier.

**Tech Stack:** Next.js 15 (Server Actions), `packages/core` (Zod, SQL via `ctx.ex`), worker pg-boss + navigateur serveur, migrations Supabase, Vitest + harnais `test/pg-verify`.

**Spec:** `v2/docs/superpowers/specs/2026-12-03-ajout-manuel-leads-design.md`. Lire en entier, y compris la section « Précisions après relecture », qui prime.

## Global Constraints

- Rôle `operator` minimum pour toute écriture (`exiger(ctx, 'operator')`), `viewer` pour l'aperçu.
- Zod sur toute entrée (`valider(schema, entree)`), RLS et `organization_id` sur toute nouvelle table, filtre explicite par organisation dans chaque requête worker.
- Le scoring et le filtre de taille ne s'appliquent pas. Les gardes `do_not_contact` (dans l'INSERT, pas avant), suppressions et « une inscription par campagne, quel que soit le statut » s'appliquent, comme dans `importerCsv` (`packages/core/src/fonctions/sources.ts`, requête `jr:sources_csv_inscrire`).
- Le plafond du jour de la campagne ne s'applique pas.
- Les lectures LinkedIn comptent dans `linkedin_visites_profil_par_semaine` et laissent toujours **20** visites de la fenêtre libres (constante `RESERVE_VISITES_AJOUT_MANUEL = 20`).
- Une seule liste « Ajouts manuels » par campagne pour les URL et le formulaire (`lists.origin = 'manual'`). Le CSV garde une liste par fichier.
- Trois langues (fr, en, nl) pour tout libellé, aucune chaîne en dur.
- Aucune vraie personne ni entreprise dans les tests et fixtures.
- Migration appliquée sur la base OSS AVANT la fusion, par psql puis enregistrement de la version (mémoire « Appliquer une migration v2 »), et vérifiée en base.
- Commits en anglais, Conventional Commits, sans mention de Claude.

## Review Focus

1. Un post joint dont la campagne n'a aucune source reliée : la fiche doit être capturée et apparaître dans l'onglet Posts. Test dans la tâche 4 : la fiche manuelle est sélectionnée par `fichesARattraper` et listée par `listerPostsDeCampagne`.
2. Une URL de profil mal formée ou non LinkedIn (`linkedin.com/company/...`, `/in/` vide) : refusée dès l'aperçu, avec le motif. Test dans la tâche 2.
3. Un même profil collé deux fois, ou présent sous deux casses ou avec ou sans `/` final : une seule personne. Test dans la tâche 2.
4. Le budget de visites épuisé : la demande reste `en_attente`, sans erreur ni compteur d'échec, puis repart au passage suivant. Test dans la tâche 4.
5. Le profil introuvable (404) ou une session absente : la demande passe `echec` avec un motif lisible, et personne n'est inscrit à moitié. Test dans la tâche 4.

---

### Task 1 : source manuelle par campagne et table des demandes

**Files:**
- Create: `supabase/migrations/20261203150000_ajouts_manuels.sql`
- Create: `packages/core/src/fonctions/ajout-manuel-source.ts`
- Modify: `packages/core/src/fonctions/index.ts` (export)
- Modify: tous les lanceurs de sources qui sélectionnent des `sources` à faire tourner. Relever par `grep -rn "from sources\|join sources" apps/worker/src packages/core/src` et ajouter `provider_id is distinct from 'manual'`.
- Test: `packages/core/src/fonctions/ajout-manuel-source.test.ts`, `test/pg-verify/ajout-manuel.sh` + `.mjs` (modèle : `test/pg-verify/taille-linkedin.sh`)

**Interfaces:**
- Produces: `sourceManuelleDeCampagne(ctx: Contexte, campagneId: string): Promise<{ sourceId: string; listId: string }>`. Elle crée ou retrouve, de façon idempotente et sûre en concurrence, la source `provider_id='manual'`, `name='Ajouts manuels'`, `is_active=false`, reliée par `campaign_sources`, ainsi que la liste `origin='manual'` de la campagne.
- Produces: la table `ajouts_manuels` : `id`, `organization_id`, `campaign_id`, `contact_id` (nullable), `linkedin_url` (normalisée, nullable), `post_url` (nullable), `lire_profil boolean`, `status text check in ('en_attente','inscrit','echec','refuse')`, `motif text`, `created_by uuid`, `created_at`, `updated_at`. RLS sur l'organisation. Index unique partiel sur `(campaign_id, linkedin_url) where status = 'en_attente'`.

- [ ] Step 1 : test harnais `sourceManuelleDeCampagne` appelée deux fois en parallèle. On attend une seule source, une seule liste, et une ligne `campaign_sources`.
- [ ] Step 2 : test harnais : une source `manual` active, programmée ou avec `run_requested_at` posé, n'est jamais prise par le producteur de collecte ou de découverte.
- [ ] Step 3 : lancer, vérifier l'échec.
- [ ] Step 4 : écrire la migration (elle se vérifie elle-même par un bloc `do $$ ... raise exception` comme `20261015092540_linkedin_posts.sql`) et la fonction. Ajouter le filtre `manual` aux lanceurs.
- [ ] Step 5 : `pnpm -w vitest run packages/core/src/fonctions/ajout-manuel-source.test.ts` puis `bash test/pg-verify/ajout-manuel.sh`, tout vert.
- [ ] Step 6 : commit `feat(core): manual-entry source per campaign and request table`.

### Task 2 : aperçu (classement des leads)

**Files:**
- Create: `packages/core/src/fonctions/ajout-manuel.ts`
- Test: `packages/core/src/fonctions/ajout-manuel.test.ts`, contrôles ajoutés à `test/pg-verify/ajout-manuel.mjs`

**Interfaces:**
- Consumes: `identifiantDeProfil` n'est pas importable depuis core. Écrire `normaliserUrlProfil(url: string): string | null` dans core (même règle : segment après `/in/`, minuscules, sans `/` final ni paramètres, rend `https://www.linkedin.com/in/<id>`). `apps/worker/src/linkedin/profils.ts` la réutilise si c'est trivial, sinon un test compare les deux sur les mêmes cas.
- Produces:
  ```ts
  export type LeadManuel = {
    linkedinUrl?: string; postUrl?: string; email?: string;
    prenom?: string; nom?: string; entreprise?: string; titre?: string;
  };
  export type ClasseApercu =
    | { etat: 'ajoutable' }
    | { etat: 'deja_ici' }
    | { etat: 'deja_ailleurs'; campagne: string; depuis: string; contacte: boolean }
    | { etat: 'refuse'; motif: 'ne_plus_contacter' | 'exclusion' | 'a_repondu' | 'url_invalide' | 'sans_identite'; date?: string };
  export const schemaApercuAjout: z.ZodType<{ campagneId: string; leads: LeadManuel[] }>; // 1 à 200 leads
  export async function apercuAjoutManuel(ctx: Contexte, entree: unknown): Promise<{
    lignes: { cle: string; lead: LeadManuel; classe: ClasseApercu }[];
    campagneNommeUnPost: boolean; // sqlCampagneNommeUnPost : l'écran prévient que les leads sans post seront bloqués
  }>;
  ```
  `cle` = l'URL normalisée, sinon l'email en minuscules. Les doublons de la saisie sont fusionnés sur `cle`.

- [ ] Step 1 : tests unitaires de `normaliserUrlProfil` : `https://LinkedIn.com/in/Jean-Test/` et `linkedin.com/in/jean-test?utm=x` donnent la même URL ; `/company/x`, `/in/` et `https://exemple.fr` donnent `null`.
- [ ] Step 2 : contrôles harnais avec des données de test inventées. Contact `do_not_contact` : `refuse/ne_plus_contacter`. Suppression LinkedIn active : `refuse/exclusion`. Inscription `replied` ailleurs : `refuse/a_repondu` avec la date. Inscription active ailleurs sans départ : `deja_ailleurs` avec `contacte=false`. Action `dispatched` ailleurs : `deja_ailleurs` avec `contacte=true` et `depuis` égal au dernier départ. Inscription dans cette campagne : `deja_ici`. Ni email ni URL : `refuse/sans_identite`. Deux saisies du même profil : une seule ligne.
- [ ] Step 3 : lancer, vérifier l'échec.
- [ ] Step 4 : implémenter, avec une requête de lecture unique pour tous les leads (pas une par lead).
- [ ] Step 5 : tests et harnais verts.
- [ ] Step 6 : commit `feat(core): manual-entry preview classifies leads`.

### Task 3 : enregistrement (inscription directe ou demande)

**Files:**
- Modify: `packages/core/src/fonctions/ajout-manuel.ts`
- Modify: `packages/core/src/fonctions/sources.ts` (`importerCsv` : colonne facultative `post_url`, et les lignes avec post passent par `ajouterManuellement`)
- Test: mêmes fichiers que la tâche 2

**Interfaces:**
- Consumes: `sourceManuelleDeCampagne` (tâche 1), `apercuAjoutManuel` (tâche 2).
- Produces:
  ```ts
  export const schemaAjout: z.ZodType<{ campagneId: string; leads: LeadManuel[]; forcer: string[] }>; // forcer = clés deja_ailleurs acceptées
  export async function ajouterManuellement(ctx: Contexte, entree: unknown):
    Promise<{ inscrits: number; enAttente: number; ignores: { cle: string; classe: ClasseApercu }[] }>;
  ```
  La fonction refait le classement côté serveur, sans se fier à l'aperçu du client. Elle ignore `refuse`, `deja_ici`, et les `deja_ailleurs` absents de `forcer`. Lead complet (prénom, et email ou URL) sans post : contact créé ou rattaché (dédoublonnage URL puis email, `on conflict` sur `contacts_org_linkedin_url_uidx` avec son prédicat exact), membre de la liste manuelle, inscription par le même INSERT gardé que `jr:sources_csv_inscrire`. Sinon : contact créé si l'URL est connue, et ligne `ajouts_manuels` en `en_attente`, avec `lire_profil = (prénom absent)`.

- [ ] Step 1 : contrôles harnais. Lead complet sans post : inscription `active`, `list_id` = liste manuelle. URL seule : demande `en_attente` avec `lire_profil=true`, aucune inscription. Lead complet avec post : demande avec `lire_profil=false`. `deja_ailleurs` non forcé : rien. Forcé : inscrit. Un contact passé `do_not_contact` entre l'aperçu et l'ajout : non inscrit.
- [ ] Step 2 : contrôle harnais CSV : une ligne avec `post_url` donne une demande, une ligne sans post est inscrite comme avant. Le rapport existant (`lignesLues`, `contactsNouveaux`, `dejaConnus`, `sansEmailValide`) est inchangé pour un fichier sans `post_url`.
- [ ] Step 3 : lancer, vérifier l'échec.
- [ ] Step 4 : implémenter.
- [ ] Step 5 : `pnpm -w vitest run packages/core` puis le harnais, tout vert.
- [ ] Step 6 : commit `feat(core): manual-entry enrolls or queues leads`.

### Task 4 : file worker `linkedin.ajout-manuel`

**Files:**
- Create: `apps/worker/src/handlers/ajout-manuel-linkedin.ts`. Modèle à suivre ligne à ligne : `apps/worker/src/handlers/taille-linkedin.ts` (dépendances injectées, verrou, `stately`, enfilage périodique, bilan).
- Modify: `packages/core/src/queues.ts` (`{ name: 'linkedin.ajout-manuel', retry: { retryLimit: 0, retryBackoff: false }, policy: 'stately' }`, clé i18n `jobs.q.linkedinAjoutManuel`), `apps/worker/src/traitements.ts` (`FILES_AVEC_NAVIGATEUR` et `case`), `apps/worker/src/index.ts` (enfilage périodique sous `JAY_REACH_LINKEDIN === '1'`, comme la taille).
- Modify: `apps/worker/src/linkedin/posts-fiches.ts` (`SQL_POST_ATTENDU` voit une fiche dont le signal porte une source `manual` reliée à une campagne qui nomme un post). Ce cas est couvert gratuitement si la source est reliée par `campaign_sources`, ce que la tâche 1 fait. Vérifier par un test, ne modifier que si le test échoue.
- Test: `apps/worker/src/handlers/ajout-manuel-linkedin.test.ts`, `test/pg-verify/ajout-manuel-linkedin.sh` + `-entree.ts` + `.mjs` (modèle `taille-linkedin`).

**Interfaces:**
- Consumes: `resoudreNomPublic`, `lireProfil` (`apps/worker/src/linkedin/profils.ts`), `releverEmployeur` (`taille-entreprise.ts`), `enregistrerFichePost`, `rattacherSignalAuPost` (`posts-fiches.ts`), `compterVisitesProfilLinkedIn`, `lirePlafondLinkedIn('linkedin_visites_profil_par_semaine')`, `tracerResolutionProfil`, `sourceManuelleDeCampagne`.
- Produces: `traiterAjoutManuelLinkedIn(d: DependancesAjoutManuel, job: { organizationId: string }): Promise<BilanAjoutManuel>`, `enqueueAjoutManuelLinkedIn(boss, pool)`, `RESERVE_VISITES_AJOUT_MANUEL = 20`, `DEMANDES_PAR_PASSAGE = 10`.

Pour chaque demande `en_attente` de l'organisation, par ordre de création :
1. si `lire_profil` : s'arrêter sans erreur quand `visites + 2 > plafond - 20`. Sinon `resoudreNomPublic`, `lireProfil`, `releverEmployeur`. Le prénom est le premier mot du nom public et le nom le reste. On complète le contact sans écraser un champ déjà rempli, et on crée ou rattache le compte entreprise ;
2. si `post_url` : `enregistrerFichePost` avec une fiche vide (aucune capture ici : c'est `linkedin.fiche-post` qui la fera), puis un signal `post_engagement` (`source_id` = source manuelle, `external_id = 'manual:' || demande.id`, `occurred_at = now()`), `rattacherSignalAuPost`, et `contacts.source_signal_id` ;
3. inscription par l'INSERT gardé (avec `signal_id` si un post est joint), puis la demande passe `inscrit`. Si la garde refuse (exclu entre-temps), la demande passe `refuse` avec son motif.
Un profil introuvable donne `echec/profil_introuvable`. Une session absente arrête le passage, et la demande reste `en_attente` (motif `session_absente` affiché). Toute autre erreur propre à une personne donne `echec` avec le message, et le passage continue (`erreurPropreAUnePersonne`).

- [ ] Step 1 : tests unitaires avec dépendances factices. Budget épuisé : 0 lecture, demande intacte. Profil 404 : `echec`. Nom « Jean Test Exemple » : prénom « Jean », nom « Test Exemple ». Post joint : l'ordre des appels est fiche, signal, rattachement, inscription. Session absente : arrêt sans `echec`.
- [ ] Step 2 : harnais (SQL réel) : la demande avec post produit une inscription avec `signal_id`. La fiche est sélectionnée par `fichesARattraper` et listée par `listerPostsDeCampagne` pour cette campagne. Le tick bloque `post_a_relire` tant que le post n'est pas relu, et `validerPost` relâche l'inscription.
- [ ] Step 3 : lancer, vérifier l'échec.
- [ ] Step 4 : implémenter.
- [ ] Step 5 : `pnpm -w vitest run apps/worker` puis le harnais, tout vert. Faire un build worker (esbuild) et lancer `test/pg-verify/worker-boot.sh` : le garde de lancement survit au bundle (mémoire « garde lancé directement »).
- [ ] Step 6 : commit `feat(worker): manual-entry queue reads profiles and enrolls`.

### Task 5 : actions web et lecture des demandes

**Files:**
- Create: `apps/web/app/actions/ajout-manuel.ts`
- Modify: `packages/core/src/fonctions/ajout-manuel.ts` (lecture)
- Modify: `apps/web/messages/{fr,en,nl}.json` (ou l'emplacement réel des messages next-intl), clés `ajoutManuel.*`
- Test: `apps/web/app/actions/ajout-manuel.test.ts`

**Interfaces:**
- Produces: `actionApercuAjout(campagneId, leads)`, `actionAjouterPersonnes(campagneId, leads, forcer)`, sur le modèle de `actionImporterCsvDansCampagne` (`apps/web/app/actions/import.ts`), mêmes erreurs et mêmes `revalidatePath`. Core : `listerDemandesAjout(ctx, campagneId): Promise<{ id; cle; status; motif; createdAt }[]>` et `visitesProfilRestantes(ctx): Promise<number>` (plafond − visites de la fenêtre − 20, plancher 0).

- [ ] Step 1 : tests : `ForbiddenError` donne `Droit opérateur requis.`, une entrée invalide donne `issues`, un succès revalide `/campaigns/<id>/contacts`.
- [ ] Step 2 : implémenter, tests verts, `pnpm -w tsc --noEmit -p apps/web` sans erreur.
- [ ] Step 3 : commit `feat(web): manual-entry server actions`.

### Task 6 : écran (coordinateur, jamais délégué)

Maquette HTML d'abord dans `v2/maquettes/` (skills `anti-slop` puis `hallmark`), validée par JB, puis intégration :
- un bouton « Ajouter des personnes » dans l'en-tête de `apps/web/app/(app)/campaigns/[id]/contacts/page.tsx` ;
- un tiroir à trois onglets : Profils LinkedIn (une ligne par profil, post facultatif), Formulaire, Fichier CSV. Le dernier réutilise `TiroirSourceCsv` et ajoute la colonne `post_url` au mappage ;
- l'aperçu à quatre états, avec la case « ajouter quand même » sur `deja_ailleurs`, puis la confirmation ;
- les demandes en cours ou en échec, avec leur motif, en tête de l'onglet Contacts ;
- le compteur « N profils peuvent encore être lus cette semaine ».
Vérification dans le navigateur (skill `piloter-navigateur`), dans les trois langues.

### Task 7 : livraison

- [ ] Appliquer la migration sur la base OSS, puis vérifier la table, la RLS et l'index en base.
- [ ] Revue de toute la branche sur un modèle plus capable (mémoire « revue finale »).
- [ ] PR en français à la première personne, avec `Closes` seulement si une issue existe.
- [ ] Après accord de JB : fusion, redéploiement du worker, recette en prod (une URL réelle choisie par le client, un post joint, un doublon), puis carte Trello mise à jour.
