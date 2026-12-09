# Vérification des adresses saisies ou importées : la faire faire par Jay Reach (en option)

Date : 09/12/2026 · Chantier « Vérification des adresses saisies » · Suite de #227 et #228

## Intention

Depuis #228, une adresse saisie à l'ajout manuel ou importée en CSV entre en `email_status = 'valid'` : l'utilisateur
(le client) la vérifie dans Reoon avant de l'ajouter. JB veut pouvoir, un jour, confier cette vérification à Jay Reach au
lieu de faire confiance d'office. Tant que rien n'est activé, le comportement de #228 reste celui d'aujourd'hui.

## Objectifs

- Un réglage d'organisation « Jay Reach vérifie les adresses que j'ajoute ou j'importe », **éteint par défaut**.
- Une case à l'import CSV et à l'ajout manuel, pré-cochée selon ce réglage, qu'on peut changer pour cet import seulement.
- Case cochée : l'adresse entre en `unknown`, le balayage Reoon existant la vérifie, le contact inscrit attend le verdict
  sans recevoir d'e-mail, et **repart tout seul** si le verdict est `valid`.

## Non-objectifs

- Revérifier les adresses déjà passées en `valid` par #228 : elles ne bougent pas (décision JB).
- Le mode « en masse » de Reoon (voir § Volume × 100) : noté comme piste, pas construit.
- Changer le contrôle de délivrabilité (gate). Il bloque une adresse `unknown` (`email_non_verifie`), **sauf** sur un
  domaine dont le motif FullEnrich est de tier `high` avec une confiance d'au moins 0,85 (`fullenrich_risky_pattern_high`,
  `email-gate.ts:88-95`) : là, l'adresse part avant le verdict. Décision JB du 09/12 : on l'accepte, pas de marque
  « vérification demandée » ni de migration. Sur ces domaines, la vérification ne sert qu'aux étapes suivantes.

## Anti-objectifs (échec même si « ça marche »)

- Un second chemin de vérification Reoon à côté du balayage de #227.
- Un appel Reoon pendant la requête d'import ou d'ajout.
- Un changement du comportement par défaut : sans réglage ni case, tout doit se passer exactement comme après #228.
- Un e-mail envoyé à une adresse pas encore vérifiée alors que la vérification a été demandée, hors l'exception du
  domaine à motif fort acceptée par JB (voir Non-objectifs).
- Une adresse laissée `unknown` sans que rien ne puisse jamais la vérifier (organisation sans clé Reoon), sans que l'écran
  le dise.

## Décisions de JB (09/12/2026)

| Point | Décision |
|---|---|
| Où vit le réglage | Par organisation (Réglages), plus une case à l'import et à l'ajout manuel qui le reprend et permet d'en changer pour cette fois |
| Qui peut le changer | Tout membre (voir le choix du rôle minimal plus bas) |
| Adresses déjà en `valid` par #228 | Rien |
| Pendant la vérification | Le contact inscrit attend (pause), et repart seul sur un verdict `valid` ; `risky`/`invalid` : reste en pause, l'utilisateur décide |
| Construction | Approche A : réutiliser le balayage tel quel |
| Domaine à motif fort | Laisser partir avant le verdict (pas de migration) |

## Approches considérées

- **A. Réutiliser le balayage de #227 (retenue).** On ne change que le statut d'entrée (`unknown` au lieu de `valid` quand
  la vérification est demandée), on ajoute la reprise automatique et les écrans. Un seul chemin de vérification ; le
  plafond quotidien Reoon de l'organisation reste le garde-fou de dépense. Limite : environ 240 adresses par heure.
- **B. A, plus un débit réglable** (adresses par passage). Presque gratuit à ajouter, mais seulement si les imports réels
  le justifient. Pas dans ce lot.
- **C. Mode « en masse » de Reoon** (lot de 50 000 adresses max). Le plus rapide sur de gros volumes, mais c'est un second
  chemin (soumission, attente, relecture). Écarté pour ce lot.

## Comment ça marche aujourd'hui (constaté dans le code)

- `v2/packages/core/src/fonctions/ajout-manuel.ts` (`ajouterManuellement`) et `sources.ts` (`importerCsv`) posent
  `email_status = 'valid'` à l'insertion quand il y a une adresse, et relèvent `unknown` → `valid` sur un contact déjà
  connu (même adresse, ou fiche sans adresse à qui l'import l'apporte). Un verdict posé n'est jamais écrasé.
- `v2/apps/worker/src/verification-emails.ts` balaie toutes les 5 min : au plus 20 adresses `unknown` par passage, toutes
  organisations confondues, organisations à clé Reoon seulement, contacts inscrits d'abord. N'écrit jamais `unknown` ;
  écriture gardée (`email_status = 'unknown'` et même adresse). Cache `reoon_verify` de 30 jours.
- Plafond Reoon par organisation : `PLAFOND_REOON_PAR_DEFAUT = 20` par jour (`apps/worker/src/email-verification.ts`),
  relevable par la config du fournisseur.
- Le gate (`v2/packages/providers/src/email-validation/email-gate.ts` et sa copie `supabase/functions/_shared/email-gate.ts`)
  refuse une adresse `unknown` avec `email_non_verifie` ; le worker met alors l'inscription en pause avec le motif
  `email_gate:email_non_verifie` (`apps/worker/src/handlers/sequence.ts`, `pauserInscription`). **Aujourd'hui cette pause ne
  repart jamais seule.**
- Les réglages d'organisation vivent dans `organization_settings` (clé/valeur) ; `ecrireReglage` exige le rôle `admin`.
- Rôles : `viewer` < `operator` < `admin` < `owner` (`v2/packages/core/src/roles.ts`).

## Conception

### 1. Le réglage

- Clé `organization_settings` : `verification_adresses_saisies`, valeur booléenne. Absente = `false`. Aucune migration.
- Lecture et écriture par des fonctions du cœur dédiées. Écriture au rôle **`operator`** (*mon choix* : « tout membre »
  pour JB, mais un `viewer` est en lecture seule partout ailleurs et ne peut pas importer ; le réglage ne sert qu'à qui
  importe). Pas de passage par `ecrireReglage`, qui exige `admin`.
- Écran Réglages : un interrupteur avec une phrase qui dit ce que ça coûte (crédits Reoon) et le plafond quotidien en
  vigueur. Si l'organisation n'a pas de clé Reoon : interrupteur désactivé, avec le lien vers l'écran Fournisseurs.

### 2. La case à l'import et à l'ajout manuel

- Libellé : « Faire vérifier ces adresses par Jay Reach ». Pré-cochée selon le réglage ; désactivée sans clé Reoon.
- Écrans : `apps/web/components/contact/ImportContacts.tsx`, `apps/web/components/sources/TiroirSourceCsv.tsx`
  (import CSV) et `apps/web/components/campagne/TiroirAjoutPersonnes.tsx` (ajout manuel). Le constructeur vérifie
  qu'aucun autre point d'entrée n'appelle `importerCsv` ou `ajouterManuellement`.
- Contrat : champ optionnel `verifierAdresses?: boolean` dans l'entrée de `importerCsv` et `ajouterManuellement`.
  Résolution : valeur passée si présente, sinon le réglage de l'organisation, sinon `false`.

### 3. Le statut d'entrée

- `verifierAdresses = false` (défaut) : **rien ne change** par rapport à #228.
- `verifierAdresses = true` : insertion en `unknown` ; sur un contact connu, aucun relèvement `unknown` → `valid` (il reste
  `unknown`, le balayage le prendra) ; un verdict déjà posé n'est jamais touché. Les fiches retrouvées par leur profil
  LinkedIn suivent la même règle.
- Ajout manuel par profil LinkedIn traité plus tard par le worker (`enAttente`, `handlers/ajout-manuel-linkedin.ts:413-419`) :
  le contact y est créé par `contactDuLead` à partir de la lecture du profil, sans adresse saisie (le lead est reconstruit
  l.416, la table `ajouts_manuels` ne porte pas d'e-mail). Rien à transmettre : `contactDuLead` garde la confiance par
  défaut sur ce chemin, et un contact sans adresse reste `unknown` comme aujourd'hui.
- Si la vérification est demandée sans clé Reoon (appel direct de l'API) : *mon choix* : refuser par une erreur sèche
  « Ajoutez une clé Reoon pour faire vérifier les adresses », plutôt que de laisser des adresses `unknown` à vie.
- Résultat de l'import : le nombre d'adresses mises en vérification, et une estimation du délai (`n / plafond quotidien`
  jours, arrondi au-dessus) quand il dépasse un jour.

### 4. La reprise automatique

- Nouvelle fonction du worker, sur le modèle de `reprendreInscriptionsSansCoordonnee` (même famille de gardes) : reprend
  les inscriptions `paused` dont le motif est **exactement** `email_gate:email_non_verifie` et dont le contact est
  désormais `valid`. Les autres motifs `email_gate:*` (un verdict `risky`, `invalid`...) ne sont jamais repris.
- Gardes reprises de l'existant : campagne active, contact actif, pas de réponse humaine, pas de suppression active, pas
  d'autre inscription vivante, filtrage par organisation sur chaque jointure. L'action bloquée qui porterait la clé
  d'idempotence de l'étape est traitée comme dans `reprendreInscriptionsSansCoordonnee` (le constructeur vérifie si la
  pause sur gate en laisse une).
- Sélection : `status = 'paused'` et `stop_reason = 'email_gate:email_non_verifie'`, contact `valid`. Le constructeur vérifie
  que le `coalesce` de `pauserInscription` ne garde pas un motif antérieur qui masquerait celui-ci. La reprise remet
  `status = 'active'` et `next_action_at = now()`, et supprime dans la même instruction l'action `blocked` de l'étape
  (clé d'idempotence `enrollment:étape:…`, `sequence.ts:1807`) comme le fait le CTE `supprimee` de
  `reprendreInscriptionsSansCoordonnee`, sinon le tick trouverait la clé prise et ignorerait l'inscription à vie.
- **Elle vaut quel que soit le réglage** (*mon choix*) : le motif `email_non_verifie` ne vise que des adresses `unknown`, et
  le balayage de #227 les fait déjà passer en `valid` ; les laisser en pause était le défaut connu. Mesuré en prod le
  09/12 : **aucune** inscription en pause sur ce motif, donc rien ne repart au déploiement.
- Appelée par le balayage de vérification à la fin de chaque passage qui a écrit au moins un `valid` (pas de nouveau
  cron). Elle ne contourne aucune garde du tick : celui-ci recompose l'action avec le gate, qui laisse désormais passer.
- Ce n'est pas une reprise après absence : la pause a eu lieu avant le premier envoi de l'étape, l'étape part au tick
  suivant, dans les fenêtres d'envoi habituelles.

### 5. Ce que voit l'utilisateur

- Motif de pause lisible pour `email_gate:email_non_verifie` (`apps/web/lib/motif-pause.ts`, aujourd'hui un texte unique pour
  tous les `email_gate:*`) : « Adresse en cours de vérification » tant que le contact est `unknown` ; si le verdict est
  tombé `risky` ou `invalid`, le texte le dit (« Adresse jugée risquée » / « invalide ») au lieu de « en cours ». Le
  libellé se calcule d'après `email_status`, le motif en base ne change pas (*mon choix*). Français seulement.
- Liste des contacts d'une campagne (`campagnes.ts:104`) : un contact avec une adresse `unknown` est aujourd'hui classé
  `sans_email`. Il passe dans un état « Adresse en vérification » (*mon choix*), pour ne pas faire croire qu'il n'a pas
  d'adresse.
- Le filtre « seulement les e-mails vérifiés » de l'ajout depuis une liste (`sources.ts:1827`) reste tel quel : une adresse
  en vérification n'est pas vérifiée.

## Volume × 100 (règle de JB)

Chiffres Reoon relevés le 09/12/2026 sur reoon.com/pricing et la documentation de l'API :

- **Coût.** Offre gratuite : 20 crédits par jour, 600 par mois. Crédits à l'unité, sans expiration : 10 000 pour 11,90 $,
  100 000 pour 116,40 $, soit environ **0,0012 $ l'adresse**. Abonnement : 500 crédits par jour à partir de 9 $ par mois,
  non reportables. Un verdict `unknown` n'est pas facturé. Coût en crédits selon le mode : non publié.
- **Un import de 1 000 adresses** : environ 1,20 $ en crédits. Un import cent fois plus gros (100 000) : environ 116 $.
- **Débit Reoon.** Pas de limite chiffrée publiée ; Reoon recommande de ne pas dépasser 5 appels simultanés sur l'API
  unitaire. Le mode `power` (celui du balayage) prend de quelques secondes à plus d'une minute par adresse.
- **Débit de notre balayage.** 20 adresses par passage, un passage toutes les 5 minutes, séquentiel : **environ 240 adresses
  par heure au mieux**, partagées entre toutes les organisations. 1 000 adresses : environ 4 h ; 10 000 : environ 42 h ;
  100 000 : environ 17 jours.
- **Plafond quotidien de l'organisation.** C'est lui qui borne d'abord : à 20 par jour (défaut), 1 000 adresses prennent
  50 jours. Pour un gros import, il faut acheter des crédits et relever le plafond (config du fournisseur Reoon).
- **Pourquoi une file et pas des appels dans la requête.** Un import de 10 000 lignes en mode `power` durerait des heures
  et dépasserait toute limite de requête HTTP. La file existe déjà : c'est la table `contacts` elle-même
  (`email_status = 'unknown'`, index partiel de la migration `20261209120000`), lue par le balayage. Rien n'est appelé
  pendant l'import.
- **Seuils de passage.** Si les imports dépassent quelques milliers d'adresses par semaine : approche B (passer à 50
  adresses par passage, sans dépasser 5 appels simultanés, soit environ 600 par heure). Au-delà de dizaines de milliers :
  approche C (lot Reoon en masse, 50 000 adresses max par lot).
- **Effet sur le pool de connexions.** Inchangé : le balayage emprunte une connexion le temps d'une requête (4 connexions
  en production).

## Tests

- **Verrou du comportement par défaut** : sans réglage ni champ `verifierAdresses`, `importerCsv` et `ajouterManuellement`
  produisent exactement ce que #228 produit (insertion `valid`, relèvement `unknown` → `valid`, verdict posé intact). Les
  tests de #228 restent verts sans modification.
- Champ explicite `false` avec réglage d'organisation à `true` : `valid` (la case l'emporte).
- `verifierAdresses = true` : insertion `unknown`, contact connu `unknown` qui reste `unknown`, verdict posé intact, fiche
  retrouvée par LinkedIn qui reste `unknown`.
- Sans clé Reoon et vérification demandée : refus.
- Reprise automatique : reprend `email_gate:email_non_verifie` + `valid` ; ne reprend ni `email_gate:` d'un autre motif, ni un
  contact encore `unknown`, ni une campagne en pause, ni un contact qui a répondu.
- Mémoire du dépôt : les tests sur pool factice ne prouvent pas le SQL. Le SQL de reprise et les insertions se prouvent sur
  une vraie base (harnais du dépôt), pas seulement sur un pool simulé.

## Laissé au constructeur

- Le nom exact des fonctions du cœur et la forme de la réponse de l'import.
- La place précise de l'interrupteur dans l'écran Réglages.
- La façon de passer la case de l'écran à l'action serveur.

## Déploiement

- Pas de migration prévue. Si le constructeur en trouve une nécessaire : feu vert du chef de chantiers, numéro vérifié
  contre les autres branches.
- Worker et application web : feu vert du chef de chantiers avant le déploiement, staging d'abord si le dépôt en a un.
