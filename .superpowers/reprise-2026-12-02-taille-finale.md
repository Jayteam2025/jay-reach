# Reprise Jay Reach : lot « taille d'entreprise » (carte Trello #500), PC -> Mac

Pour l'agent Jay Reach qui reprendra (Mac ou PC). JB a arrêté le coordinateur le 02/12 à 16h47 sur le PC.
**Un exécutant tourne encore sur le PC** (vague de corrections finale, lot A) : il commite sur la branche locale.
Le registre détaillé (`.superpowers/sdd/2026-12-02-taille-entreprise/progress.md`) et les briefs sont **sur le PC
seulement**, car `.superpowers/` n'est pas versionné. Ce fichier en reprend l'essentiel.

## État au 02/12 16h47

- Branche `feat/taille-entreprise` dans le checkout principal du PC (`C:\Users\renar\dev\jay-reach`, sans worktree),
  partie de `main` = ca534dc. **NON POUSSÉE.** Sur le Mac, rien n'existe tant que le PC n'a pas poussé : la pousser
  depuis le PC une fois le lot A terminé (`git push -u origin feat/taille-entreprise`).
- Spec : `v2/docs/superpowers/specs/2026-12-02-taille-entreprise-design.md`. Plan :
  `v2/docs/superpowers/plans/2026-12-02-taille-entreprise.md`, 8 tâches. Les deux sont commités.
- Les 8 tâches sont faites, chacune relue (sonnet) et corrigée : commits 28932ef..ead77a1. À 16h47, la tête est
  4bed78e, premier commit du lot A.
- Suite complète à ead77a1 : 3 841 tests verts et 6 rouges.
  - 5 rouges sont préexistants et sans rapport : `entrypoint.test.ts` ×4 (script shell sous Windows) et
    `appelants-notifient.test.ts` ×1 (séparateurs de chemin Windows).
  - 1 rouge est un vrai défaut, traité par le lot B : `cles-utilisees.test.ts`.
  - Typage propre.
- Harnais pg-verify (Docker, Postgres 16, vraies migrations) : `taille-entreprise.sh`, `taille-linkedin.sh` et
  `taille-producteur.sh`, tous verts avant la vague finale.
- Migration `v2/supabase/migrations/20261203090000_taille_entreprise.sql` : **PAS ENCORE APPLIQUÉE** nulle part. On la
  modifie encore en place.
- Revue finale de la branche (opus) : « prête avec corrections ». 0 critique, 5 importants (I1 à I5 ci-dessous).

## Décisions prises par le coordinateur (à faire valider par JB)

1. `contacts.taille_statut` et `contacts.taille_motif` sont ajoutés. Raison : un contact sans entreprise connue affiche
   quand même « Taille inconnue » et son motif.
2. `notifications.event` et `linkedin_requetes.kind` sont du texte libre, aucune extension n'est nécessaire.
3. Le prédicat SQL « attend la mesure » (`sqlAttendLaMesureDeTaille`, dans le cœur) est unique. Le producteur, le job
   et le compteur à l'écran le partagent. Un réglage refusé par Zod est résolu par le job, sans requête.
4. La contrainte `linkedin_requetes_une_origine` est redéfinie dans la migration : le kind `taille` accepte AU PLUS une
   origine, comme `resolution_profil`. Raison : la commande `jay-reach linkedin taille` trace sans origine.
5. **Écart à la spec §2, à faire trancher par JB.** La mesure ne s'écrit sur le compte existant d'un contact que si son
   `linkedin_url` désigne la même page. Sinon, on fait un upsert sur le compte de l'entreprise mesurée, sans rattacher
   le contact. Un motif propre à la personne ne va jamais sur un compte. Pourquoi : un compte FullEnrich sans page est
   souvent l'ANCIEN employeur (signal `job_change`), et la spec l'aurait écrasé avec la taille du nouveau.
6. Le prédicat porte aussi `status = 'qualified'` et une coupure à 5 jours. Ainsi le producteur libère les personnes
   seul, même si le job LinkedIn ne tourne jamais, au lieu de les laisser purger à 14 jours.

## En cours : vague finale, lot A (exécutant sonnet sur le PC)

Le brief complet est dans `.superpowers/sdd/2026-12-02-taille-entreprise/final-fix-A.md` (PC). Contenu :

- **A1 (I2)** : la décision 5 ci-dessus.
- **A2 (I3)** : la décision 6. Le job garde sa propre résolution des signaux périmés.
- **A3 (I4)** : poser un réglage ne doit pas déclencher de rattrapage.
  - Les candidats excluent les contacts déjà inscrits ; leurs signaux sont résolus sans requête.
  - L'abandon à 5 jours sans aucune tentative n'écrit pas `mesure_impossible` sur le contact.
- **A4 (I5)** : la résolution d'URN du job respecte le plafond hebdomadaire de visites de profil. Elle est tracée en
  `resolution_profil`, comme `releve-linkedin.ts`.
- **A5** : l'auto-contrôle de la migration vérifie le prédicat `status = 'qualified'` de `signals_taille_a_traiter_idx`.
- **A6** : le verrou du job est renouvelé, ou passé à 10 minutes.
- **A7** : seule une `ErreurTaille` consomme une tentative. Une autre erreur (base, navigateur) arrête le passage.
- **A8** : l'enfilage du job joint le contact.
- **A9** : la CLI affiche clairement « plafond atteint » (commit 4bed78e, déjà fait).
- **A10** : plus de `as` dans `taille-linkedin.test.ts`.

Le rapport sera écrit dans `.superpowers/sdd/2026-12-02-taille-entreprise/final-fix-A-report.md` (PC).

## Étapes restantes

1. Attendre la fin du lot A. Lire son rapport, relire le diff (4bed78e^..HEAD), relancer les tests et les trois
   harnais.
2. Lancer le lot B avec un exécutant sonnet. Brief dans `.superpowers/sdd/2026-12-02-taille-entreprise/final-fix-B.md`
   (PC) ; résumé :
   - **B1** : `apps/web/app/(app)/contacts/page.tsx` lit `contacts.size.*`, des clés absentes (elles sont sous
     `campagne.contacts.size`). `cles-utilisees.test.ts` est rouge.
   - **B2** : la liste affiche « (estimée) » et la tranche, au moins en infobulle.
   - **B3** : le tiroir de source signale un minimum de commerciaux invalide (« 2,5 », « -3 ») au lieu de l'ignorer en
     silence.
   - **B4** : la note « commerciaux non mesurés » s'affiche aussi sans tranche.
   - **B5** : entrée dans `v2/CHANGELOG.md`.
3. Faire UNE re-revue ciblée (sonnet) de la vague finale, sur le diff ead77a1..HEAD.
4. Appliquer la migration en base, AVANT la fusion :
   - par le MCP `supabase-jay-reach` `execute_sql`, en une transaction ;
   - insérer la version dans `supabase_migrations.schema_migrations` ;
   - vérifier les colonnes, les deux index et la contrainte.
   (Mémoires « appliquer une migration v2 » et « le classifieur refuse les écritures en base OSS » : prévoir que JB
   l'exécute lui-même.)
5. Redéployer le worker sur le VPS (`ssh mac` puis `ssh jay-bot-1`). Lancer `jay-reach linkedin taille <profil>` sur
   trois prospects déjà contactés. Il faut `JAY_REACH_LINKEDIN=1` et `script -q -c "…" /dev/null`.
6. Ouvrir la PR, rédigée à la première personne. Fusionner avec
   `gh pr merge <N> --squash --delete-branch --admin`, puis Vercel déploie.
7. Recette :
   - PROPOSER à JB le réglage d'une source d'Alex avant de le poser ;
   - vérifier en base : les mesures, les rattachements, un écart, une « taille inconnue » ;
   - puis vérifier la fiche et la liste à l'écran.

## Pièges

- Le worker ne lit jamais le trafic d'une page. Toutes ses lectures LinkedIn sont des `pilote.requete` (fetch).
- `queryId` du comptage mort = statut 500 → `comptage_illisible`. Jamais 0.
- Le harnais `taille-producteur.sh` code en dur `BASE_AVANT=e4951d4`. Il cassera après le squash.
- Mineurs laissés pour plus tard (registre PC) :
  - pas de `role=group` sur les cases du tiroir ;
  - les doublons de comptes sont dédoublonnés par `linkedin_company_id` seulement ;
  - `enrollContact` ne revérifie pas la taille ;
  - la notification est rédigée en français en dur ;
  - harnais hors CI ;
  - un 0 rendu par LinkedIn quand le compte gratuit atteint sa limite mensuelle de recherche paraîtrait valide (piste :
    tenir pour suspect un 0 sur une tranche de 201 et plus).
- Le relevé LinkedIn brut est seulement dans le scratchpad du PC. Il n'est plus nécessaire, sauf pour comparer à la
  recette.
- La carte Trello https://trello.com/c/sZtuKRGT a trois points livrés le 02/12 et pas encore cochés : à cocher si JB
  le confirme.

## Mise à jour 02/12 : l'exécutant du lot A est arrêté aussi (demande de JB)

- Un seul commit du lot A est fait : 4bed78e (A9).
- Le travail du lot A est resté **non commité** dans le checkout du PC, à mi-chemin et non relu. Fichiers modifiés :
  - `v2/apps/worker/src/handlers/taille-linkedin.test.ts`
  - `v2/packages/core/src/fonctions/taille-entreprise.test.ts`
  - `v2/supabase/migrations/20261203090000_taille_entreprise.sql`
  - `v2/test/pg-verify/taille-linkedin.mjs`
- Ce sont surtout des tests écrits en premier (TDD), plus un début de correction de la migration (A5 probablement). Aucun
  code de production du handler n'a encore été modifié.
- À la reprise sur le PC : `git diff` pour juger, puis garder ces changements comme point de départ du lot A ou les
  jeter (`git restore`). Ne rien pousser avant d'avoir tranché.
- Le lot A est donc à relancer pour A1 à A8 et A10, avec un exécutant neuf qui part du brief `final-fix-A.md`.
