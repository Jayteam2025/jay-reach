# Taille d'entreprise : fiche et filtre du sourcing LinkedIn

Carte Trello #500 (demandes d'Alexandre), deux points traités ensemble :
- par profil, une fiche entreprise avec le nombre d'employés, le nombre de commerciaux et une étiquette TPE / PME / ETI / Grand compte ;
- filtrer le sourcing sur la taille de l'entreprise.

## Intention

Alexandre veut **écarter** les entreprises hors de sa cible avant de les contacter, et voir sur chaque profil retenu la taille de l'entreprise et la taille de son équipe commerciale. Le nombre de commerciaux est son vrai critère : Jay s'adresse à des directions commerciales, une entreprise sans équipe de vente n'a rien à acheter.

## Constat de départ (mesuré le 02/12/2026)

- Les contacts LinkedIn des 30 derniers jours (109) n'ont **aucune entreprise rattachée** (`contacts.account_id` nul) : seulement leur intitulé, parfois « … chez X », parfois sans nom d'entreprise. `enrichment.entreprise` est nul sur les 8 derniers.
- `accounts.headcount` n'est rempli que pour 162 entreprises sur 10 806 (FullEnrich, sources email).
- Aucun lecteur LinkedIn ne lit aujourd'hui la taille d'une entreprise.
- Un nom d'entreprise seul est ambigu : une recherche d’entreprise par nom a rendu six pages homonymes. Deviner l’adresse depuis le nom rend `/company/unavailable/` (la vraie portait un suffixe `_2`).
- **L'onglet « Personnes » d'une page entreprise donne tout en un chargement** (relevé dans un vrai navigateur, compte connecté) :
  - l'en-tête porte la tranche d'effectif déclarée (« 51-200 employés », « Plus de 10 K employés ») ;
  - la ligne « N membres associés » donne le nombre de membres LinkedIn rattachés ;
  - le bloc « Occupation » ne montre que les **cinq premières fonctions** : il ne suffit pas ;
  - charger `/company/<nom>/people/?facetCurrentFunction=25` (25 = Ventes) fait émettre à la page une requête `voyagerSearchDashClusters` (`flagshipSearchIntent:ORGANIZATIONS_PEOPLE_ALUMNI`, `currentCompany`, `currentFunction:List(25)`) dont la réponse porte `totalResultCount` = **le nombre de membres en Ventes**. Vérifié sur un grand groupe : 432, identique au bloc Occupation. L'affichage ne change pas, la requête si.
- Trafic LinkedIn actuel : ≈ 100 requêtes par jour (hors messagerie). Notation : ≈ 35 engageurs par jour, dont 3 à 4 retenus.

## Objectifs

1. Pour chaque engageur LinkedIn **qui passe la notation**, sur une source qui porte un réglage de taille : identifier son employeur actuel, mesurer l'entreprise, écarter si hors cible.
2. Stocker la mesure sur l'entreprise (`accounts`), réutilisée par toute personne de la même entreprise pendant 90 jours.
3. Afficher sur la fiche du contact et dans la liste des contacts de campagne : étiquette estimée, tranche, « N en Ventes sur LinkedIn », date du relevé.
4. Réglage par source LinkedIn : catégories acceptées et minimum de commerciaux.

## Non-objectifs

- Les sources d'offres d'emploi et l'annuaire (canal email) : hors périmètre de ce lot.
- Mesurer les engageurs écartés par la notation (doublerait le trafic LinkedIn pour rien).
- La catégorie légale exacte (décret 2008-1354) : elle exige chiffre d'affaires ou bilan, qu'on n'a pas.
- Rattraper les contacts existants : seuls les engageurs notés après le déploiement sont mesurés. (Un rattrapage pourra venir ensuite, sous les mêmes plafonds.)

## Anti-objectifs (échec même si « ça marche »)

- Écarter un lead parce que la mesure a échoué. Une mesure illisible n'est jamais un « hors cible ».
- Afficher un chiffre comme certain : la tranche est déclarative, le nombre de commerciaux compte les membres LinkedIn qui se déclarent en Ventes. Règle du dépôt : ne jamais afficher un chiffre que Jay Reach ne mesure pas réellement.
- Une mesure qui rend 0 quand elle n'a pas compris la réponse (piège du `queryId` périssable) : un « 0 commercial » faux écarterait en silence.
- Inscrire un engageur dont la mesure est encore attendue alors que sa source a un réglage de taille.

## Approches considérées

| Approche | Pour | Contre |
|---|---|---|
| **A. Tout depuis LinkedIn : profil → page entreprise → onglet Personnes** (retenue) | Une source, couvre tous les contacts LinkedIn, seul endroit où le nombre de commerciaux existe | 2 requêtes LinkedIn par personne retenue (1 si l'entreprise est en cache), pièges de la page entreprise |
| B. Effectif SIRENE + recherche de personnes LinkedIn par fonction | Effectif gratuit | Il faut d'abord le SIREN (absent des contacts LinkedIn) ; la recherche de personnes consomme le quota mensuel de recherche et sous-estime |
| C. Filtrer sur l'effectif seul, commerciaux à la demande | Le moins cher | Ne répond pas au critère d'Alexandre |

JB a retenu A le 02/12/2026, après mesure.

## Conception

### 1. Ordre du pipeline

Collecte → notation → **taille** → inscription.

Une personne qualifiée (`signals.status = 'qualified'`) d'une source qui porte un réglage de taille n'est **pas inscrite** tant que la mesure de son entreprise n'existe pas (ou n'a pas été déclarée impossible). La garde d'inscription des signaux de personne doit le faire respecter. Sans réglage sur la source, rien ne change : pas de mesure, pas d'attente.

Contrainte : une personne qualifiée non inscrite est effacée au bout de `SIGNAL_MAX_AGE_DAYS` jours après `occurred_at` (14 par défaut ; `ecarterSignauxTropAnciens` dans `producer.ts`, appelée par `traitements.ts`). La mesure n'a donc que quelques jours. **Abandon (choix du coordinateur)** : après 3 tentatives échouées, ou 5 jours après la qualification, la taille est déclarée **inconnue** (motif « mesure impossible ») et la personne devient inscriptible. Un plafond saturé ne bloque jamais les inscriptions jusqu'à la purge. Pas de nouvelle épargne dans la purge.

La garde vit dans `producer.ts` (garde d'entrée des signaux de personne et `sqlPairesEligibles`). La même condition entre dans le décompte des personnes retenues et dans les raisons affichées à l'écran, avec le libellé « en attente de la mesure de taille » : une personne en attente ne doit pas déclencher d'alerte « rien à inscrire » (choix du coordinateur, cf. mémoire « une alerte fausse en éteint une vraie »).

La **décision** (écarter ou garder) se calcule par signal, avec le réglage de SA source, au moment où la mesure est disponible (fraîche ou en cache). Elle n'est jamais figée sur l'entreprise : une même entreprise peut être gardée par une source et écartée par une autre.

### 2. Identifier l'employeur et sa tranche : une requête

`GET /voyager/api/identity/profiles/<nom-public>/positionGroups` par `pilote.requete` (le `fetch` depuis la page que le worker utilise partout ; en-têtes `csrf-token`, `x-restli-protocol-version: 2.0.0`, `accept: application/vnd.linkedin.normalized+json+2.1`). Point d'accès REST, **sans `queryId`**. Mesuré le 02/12/2026 sur trois profils tiers (statut 200, ~11 ko) :
- `included[]` porte des `com.linkedin.voyager.identity.profile.Position` (`title`, `companyName`, `companyUrn` = `urn:li:fs_miniCompany:<id>`, `timePeriod.startDate`, `timePeriod.endDate` absent pour un poste en cours, `company.employeeCountRange` = `{ start, end }`) et des `com.linkedin.voyager.entities.shared.MiniCompany` (`entityUrn`, `universalName`, `name`) ;
- **le poste actuel** = la `Position` sans `timePeriod.endDate`. S'il y en a plusieurs, la plus récente par `startDate`. Mesuré : exactement un poste en cours sur chacun des trois profils ;
- l'entreprise = sa `MiniCompany` (même identifiant) : `universalName` donne l'adresse `/company/<universalName>/`, l'identifiant numérique sert au comptage du §3 ;
- la tranche = `company.employeeCountRange` du poste actuel (mesuré : `{ start: 201, end: 500 }`).

Les profils d'engageurs n'ont parfois qu'un URN (`ACoA…`) : résoudre d'abord le nom public par `resoudreNomPublic` (`profils.ts`, existant), comme le fait déjà la collecte.

Taille **inconnue**, motif nommé, quand : aucun poste en cours ; poste en cours sans `companyUrn` (entreprise sans page, indépendant) ; tranche absente (la tranche seule manque : le comptage du §3 se fait quand même) ; réponse non comprise (schéma Zod en échec) → erreur nommée, jamais une liste vide.

On ne résout **jamais** l'entreprise par son nom texte (ambiguïté mesurée). Le HTML du profil ne porte PAS le lien de l'employeur : le seul `viewCompany` qu'il contient est l'entreprise de l'OPÉRATEUR (menu de navigation), identique sur tous les profils — erreur faite puis corrigée le 02/12, ne pas la refaire.

Rattachement (choix du coordinateur) :
- un contact qui a déjà un `account_id` le garde ; la mesure s'écrit sur cette entreprise seulement si elle n'a pas de `linkedin_url` ou si c'est la même page, sinon on mesure sans rattacher et la décision se prend quand même ;
- un contact sans `account_id` est rattaché à l'entreprise de même `linkedin_url` dans l'organisation, créée si absente. Jamais de rapprochement par nom avec les 10 806 comptes existants (doublons acceptés plutôt que fusion fausse) ;
- un changement d'employeur ultérieur n'est pas suivi dans ce lot.

### 3. Compter les commerciaux : une requête par entreprise

`GET /voyager/api/graphql?includeWebMetadata=true&variables=(start:0,origin:FACETED_SEARCH,query:(flagshipSearchIntent:ORGANIZATIONS_PEOPLE_ALUMNI,queryParameters:List((key:currentCompany,value:List(<id>)),(key:currentFunction,value:List(25)),(key:resultType,value:List(ORGANIZATION_ALUMNI))),includeFiltersInResponse:false),count:1)&queryId=voyagerSearchDashClusters.e438ab99259203e9c1cd3f358e217282`, mêmes en-têtes. 25 = fonction Ventes. Le premier `totalResultCount` de la réponse = membres LinkedIn de l'entreprise déclarés en Ventes. Mesuré : 95 pour une entreprise 201-500 ; 432 pour un grand groupe, identique au bloc « Occupation » de l'onglet Personnes. La variante REST sans `queryId` (`/voyager/api/search/dash/clusters`) répond 400 : il n'y a pas d'alternative stable connue.

**Le `queryId` est périssable** (mémoire « page entreprise LinkedIn : trois pièges », piège 3) : même traitement que `posts.ts`, qui vit déjà avec un `queryId`. Constante nommée unique, et toute réponse non comprise (statut ≠ 2xx, `totalResultCount` absent ou non entier) est une **erreur nommée** `comptage_illisible`, jamais 0. Elle donne « nombre de commerciaux inconnu » (donc pas d'écart sur ce critère, §6) ET elle doit se voir : compteur dans le compte rendu du passage, et journal du worker au niveau erreur. Sans cela, un `queryId` mort désactiverait le critère « minimum de commerciaux » en silence.

Pas d'appel pour une entreprise mesurée depuis moins de 90 jours.

Plafonds : chaque requête (§2 et §3) est tracée dans `linkedin_requetes` (`tracerRequeteLinkedIn`, avec un `kind` nouveau, p. ex. `taille`) et comptée dans le budget horaire existant. ≈ 3 à 4 personnes retenues par jour : 6 à 8 requêtes. La recherche de personnes peut compter dans la limite mensuelle de recherche d'un compte gratuit : à ce volume (~100 par mois), sans effet attendu ; à surveiller.

### 4. Ce qu'on stocke

Sur `accounts` (migration) :
- `linkedin_url` (existe déjà) : la page entreprise mesurée ;
- tranche LinkedIn déclarée (bornes basse et haute, haute nulle pour « 10 001 et plus ») ;
- nombre de membres en Ventes ;
- date du relevé ;
- statut de mesure (`mesuree`, `inconnue` avec motif).

`accounts.headcount` n'est pas écrasé par la tranche (c'est un effectif FullEnrich d'une autre nature). Le contact est rattaché à l'entreprise (`contacts.account_id`), créée si besoin, dédoublonnée par l'URL de page entreprise **dans l'organisation** (règle 5 : chaque requête filtre `organization_id`).

Une entreprise mesurée depuis moins de 90 jours n'est pas remesurée.

### 5. Étiquette (estimée)

Dérivée de la tranche LinkedIn, jamais stockée comme vérité légale :

| Tranche LinkedIn | Étiquette |
|---|---|
| 1 à 10 | TPE |
| 11-50, 51-200 | PME |
| 201-500, 501-1 000, 1 001-5 000 | ETI |
| 5 001 et plus | Grand compte |

Toujours affichée avec « estimée » et la tranche (201-500 chevauche le seuil légal de 250).

### 6. Réglage par source

Dans le tiroir d'une source LinkedIn : « Taille d'entreprise » = catégories acceptées (cases TPE / PME / ETI / Grand compte) + minimum de commerciaux (nombre, vide = pas de minimum). Les deux vides = aucun filtrage, aucune mesure. Stocké dans `sources.config`, validé par Zod.

Décision :
- mesurée et hors catégories, ou commerciaux < minimum → **écartée** par `ecarterSignalDePersonne` (mémoire d'écart incluse, pour ne pas recollecter), motif « taille hors cible » visible dans le compteur d'écarts du passage ;
- inconnue → **gardée**, marquée « taille inconnue », inscrite normalement (choix validé par JB le 02/12/2026).

Mesure partielle (choix du coordinateur) : chaque critère se juge sur sa propre donnée. Un critère non réglé est ignoré. Un critère réglé dont la donnée manque (tranche illisible, ou nombre de commerciaux non compris) ne fait pas écarter : la personne est gardée pour ce critère, et la fiche dit ce qui manque. Seul un critère réglé ET mesuré peut écarter. « 10 001 et plus » est une tranche lue normalement (borne haute nulle), donc Grand compte.

### 7. Affichage

- Fiche contact (`TiroirFiche`) : un bloc Entreprise — nom (lien vers la page LinkedIn), étiquette « PME (estimée) », « 51-200 employés », « 33 en Ventes sur LinkedIn », « relevé le 02/12/2026 » ; ou « Taille inconnue » avec le motif.
- Liste des contacts de campagne (`TableContacts`) : l'étiquette à côté de l'entreprise.
- Trois langues (fr, en, nl), aucune chaîne en dur.

## Décisions prises par JB

- Approche A (02/12/2026).
- Usage du critère : écarter avant contact.
- Taille inconnue → lead gardé.
- Sources email hors périmètre.

## Laissé au constructeur

- Forme exacte des colonnes et de l'énumération de statut.
- Où s'insère l'étape de mesure (job pg-boss dédié ou passage dans la collecte LinkedIn), tant qu'elle respecte les plafonds, les heures de session et l'ordre du §1.
- Fixtures : dérivées du relevé réel du 02/12/2026 (`positionGroups` de deux profils tiers, réponse `voyagerSearchDashClusters` valide, réponse à un `queryId` mort = statut 500), ANONYMISÉES (noms, intitulés, identifiants, `universalName` remplacés), jamais écrites à la main (règle du dépôt et mémoire « une fixture maison ne prouve rien »).
