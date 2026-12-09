# Ajouter des leads à la main dans une campagne

Carte Trello 500, point « Ajouter des leads à la main dans une campagne (via une extension ?) ».
Cadré avec JB le 03/12/2026.

## Pourquoi

Le client repère des personnes en dehors des sources automatiques : en naviguant sur LinkedIn, sur un
salon, par une recommandation. Il veut les faire entrer dans une campagne sans passer par un
fichier. L'extension navigateur, qui le permettait, est gelée et ne sera pas réactivée (CLAUDE.md).
La saisie se fait donc dans l'app.

## Décisions de JB (03/12)

- Trois façons d'ajouter : **coller des URL de profil LinkedIn**, **un formulaire**, et l'**import
  CSV** (qui existe déjà).
- Un lead manuel **passe outre le scoring et le filtre de taille d'entreprise** : c'est le client qui
  l'a choisi. Il reste **toujours bloqué** par « Ne plus contacter » et les exclusions.
- Lead déjà en cours dans une autre campagne ou déjà contacté : **l'écran avertit, le client décide**.
- **Champ « post » facultatif** : l'URL du post auquel la personne a réagi, une colonne en CSV. Le
  post suit le circuit actuel (fiche, sujet par l'IA, relecture du post), pour que `{{post_sujet}}`
  se résolve comme pour un engageur collecté.

## Existant (relevé du 03/12)

- Import CSV dans une campagne : onglet Sources, tiroir « Fichier CSV »
  (`apps/web/components/sources/TiroirSourceCsv.tsx`), action `actionImporterCsvDansCampagne`, puis
  `importerCsv` (`packages/core/src/fonctions/sources.ts`). Le CSV crée une `lists` (origin `import`),
  dédoublonne par URL LinkedIn puis par email, et insère l'inscription directement (`active`, étape
  0, échéance immédiate). Le seul garde est `do_not_contact`. Il n'y a ni scoring ni avertissement
  « déjà ailleurs », et un doublon dans la campagne est ignoré en silence.
- L'inscription par le worker (`tenterInscription` / `inscrireContact`,
  `apps/worker/src/handlers/sequence.ts`) applique en plus le plafond du jour et la garde « post
  validé ». Les chemins d'import directs les contournent.
- Lecture LinkedIn : `identifiantDeProfil`, `resoudreNomPublic`, `lireProfil` / `lireProfilCourant`
  (nom complet et intitulé, sans l'entreprise, `apps/worker/src/linkedin/profils.ts`), et
  `releverEmployeur` (`apps/worker/src/linkedin/taille-entreprise.ts`) pour l'employeur actuel. Ces
  lectures comptent dans le plafond `linkedin_visites_profil_par_semaine` (100 par défaut).
- Filtre « déjà contactés » : seulement en ligne dans `ajouterDepuisListe`, sans compte par statut.

## Objectifs, non-objectifs, anti-objectifs

Objectifs
- Un bouton « Ajouter des personnes » sur l'onglet Contacts d'une campagne, qui ouvre un tiroir à
  trois onglets : Profils LinkedIn, Formulaire, Fichier CSV.
- Un aperçu avant validation, ligne par ligne : ajoutable, déjà dans cette campagne (ignoré), déjà
  dans une autre campagne en cours ou déjà contacté (avertissement avec date et nom de campagne,
  case « ajouter quand même »), refusé (Ne plus contacter ou exclusion, avec le motif).
- Les profils LinkedIn sont lus par le worker sous les plafonds, puis la personne est inscrite.

Non-objectifs
- Réactiver l'extension, ou tout geste depuis la page LinkedIn elle-même.
- Ajouter à plusieurs campagnes d'un coup.
- Enrichir l'email d'un lead manuel dans ce lot (le circuit d'enrichissement existant s'applique
  s'il s'applique déjà aux contacts importés ; sinon rien de nouveau).

Anti-objectifs
- Un lead manuel qui contourne une exclusion ou un « Ne plus contacter ».
- Un ajout qui disparaît en silence : un profil illisible, un quota épuisé ou un doublon doit se
  voir dans l'écran.
- Une lecture LinkedIn hors plafonds ou hors du navigateur serveur.

## Approches

Une seule façon raisonnable pour l'ensemble. Le web ne peut pas lire LinkedIn : la session vit dans
le navigateur du worker. L'ajout par URL est donc forcément **asynchrone**.
- *Retenu* : le web crée tout de suite le contact (clé = URL LinkedIn normalisée) et une demande
  de lecture. Le worker lit le profil (nom, intitulé, employeur), complète le contact, puis inscrit
  la personne. L'écran montre la personne « en cours de lecture » jusqu'à son inscription.
- Écarté : inscrire tout de suite sans lire. `{{prenom}}` n'a pas de repli, donc chaque message
  serait bloqué.
- Le formulaire et le CSV restent synchrones, comme aujourd'hui.

## Conception

### 1. Chemin commun « ajout manuel »

Une fonction de `packages/core` qui reçoit une liste de leads (venant de l'URL, du formulaire ou du
CSV) et :
1. normalise et dédoublonne (URL LinkedIn puis email), comme `importerCsv` ;
2. classe chaque lead pour l'aperçu (ajoutable, déjà ici, déjà ailleurs ou contacté, refusé) en une
   requête de prévisualisation qui rend le statut et la campagne concernée ;
3. à la validation, crée ou rattache le contact. La provenance est tracée par une `lists` d'origin
   `manual` (ou `import` pour le CSV) par geste, comme le CSV le fait déjà. L'inscription se fait
   en respectant les mêmes gardes que `inscrireContact` : exclusions, `do_not_contact`, une
   inscription par campagne. Le scoring et le filtre de taille ne s'appliquent pas.

Le constructeur décide s'il faut faire converger `importerCsv` vers ce chemin ou garder deux
chemins avec les mêmes gardes. La seule exigence est que le CSV gagne l'aperçu et l'avertissement.

### 2. Profils LinkedIn (URL collées)

- Champ multi-lignes, une URL par ligne, avec en option une URL de post par ligne
  (`profil ; post`, ou deux colonnes, au choix de la maquette).
- Validation immédiate côté web : URL de profil reconnue (`identifiantDeProfil`), doublons dans la
  saisie, déjà connus en base (aperçu).
- Demande de lecture : une file pg-boss dédiée (par exemple `linkedin.profil-manuel`), alimentée
  par une table de demandes comme les autres travaux déclenchés depuis le web.
- Le worker : `resoudreNomPublic`, puis `lireProfil` et `releverEmployeur`. Il découpe prénom et nom
  (le nom public est d'un seul tenant), crée ou rattache le compte entreprise, puis inscrit.
  Profil introuvable, session absente ou quota épuisé : la demande garde son état et son motif,
  affichés dans l'écran. Un quota épuisé fait reprendre la demande plus tard, sans erreur.
- Coût : une à deux pages par personne, dans `linkedin_visites_profil_par_semaine`. L'écran affiche
  le nombre de lectures restantes cette semaine.

### 3. Formulaire

Prénom, nom, entreprise, titre, email, URL LinkedIn, URL du post. Il faut au moins une clé
d'identité (email ou URL LinkedIn) pour que le séquenceur ait un canal envoyable. Si l'URL LinkedIn
est fournie, rien n'est lu sur LinkedIn : la saisie fait foi.

### 4. CSV

L'existant, plus l'aperçu et l'avertissement « déjà ailleurs », plus une colonne facultative
`post_url`.

### 5. Post facultatif

Quand une URL de post accompagne un lead, on crée le signal et la fiche du post par le circuit
existant (fiche, sujet par l'IA, relecture). L'inscription est rattachée à ce signal, et la garde
« post à relire » s'applique comme pour un engageur collecté. Sans post, si la campagne nomme un
post, l'aperçu prévient que ces leads seront bloqués en File du jour.

### 6. Écrans (maquette avant toute intégration, jamais déléguée)

- Bouton « Ajouter des personnes » dans l'en-tête de l'onglet Contacts de la campagne.
- Un tiroir à trois onglets, un aperçu avec les quatre états, et une confirmation.
- Dans l'onglet Contacts, la personne en cours de lecture apparaît avec son état.
- Trois langues (fr, en, nl).

## Précisions après relecture (03/12, choix du coordinateur)

Ces précisions priment sur les sections ci-dessus en cas d'écart.

1. **Plafond du jour de la campagne : non appliqué** aux leads manuels. Le client les a choisis un par un,
   et les volumes sont faibles. Les plafonds d'ENVOI par expéditeur s'appliquent comme toujours au
   départ, et c'est eux qui protègent le compte. L'inscription est directe, comme `importerCsv`, et
   le chemin commun vit dans `packages/core`. Il reprend explicitement les gardes d'inscription
   pertinentes : exclusions, `do_not_contact`, une inscription par campagne.
2. **Post non relu** : l'inscription est créée tout de suite. C'est le tick qui bloque l'envoi en
   `post_a_relire`, puis la relecture du post la relâche (`relacherLesRetenuesDuPost`). On ne
   diffère donc pas l'inscription. **Sans post** dans une campagne qui en nomme un, l'inscription est
   créée et l'envoi sera bloqué `missing_variable`, ce que l'aperçu annonce.
3. **Listes** : un CSV garde une liste par fichier, comme aujourd'hui. Les URL et le formulaire
   alimentent une seule liste « Ajouts manuels » par campagne (`origin = 'manual'`, valeur déjà
   présente dans l'enum `list_origin`), pour ne pas encombrer l'écran Listes.
4. **« Déjà contacté » et « déjà ailleurs »** : une inscription dans une autre campagne qui a au
   moins une action partie (`dispatched`/`delivered`) donne « contacté le <date> (<campagne>) ». Une
   inscription active ailleurs, sans départ, donne « en cours dans <campagne> ». La date affichée est
   celle du dernier départ.
5. **Personne qui a répondu** : la règle de JB du 16/10 la sort de toute l'organisation. L'aperçu la
   classe « refusée », avec le motif « a répondu le <date> ».
6. **Budget de lectures LinkedIn** : les lectures manuelles comptent dans
   `linkedin_visites_profil_par_semaine`. Elles ne peuvent pas consommer les 20 dernières visites de
   la fenêtre, réservées à la relève des réponses et à la collecte (une réponse ne doit jamais
   passer inaperçue). Une demande au-delà attend sans erreur, avec son état affiché. L'écran montre
   combien de profils peuvent encore être lus cette semaine. Le plafond se relève dans Réglages ›
   Limites.
7. **Concurrence** : dédoublonnage par l'index unique existant sur l'URL LinkedIn normalisée
   (`contacts_org_linkedin_url_uidx`), en `on conflict`. Le prédicat de l'index partiel doit être
   repris à l'identique (mémoire projet « on conflict et index partiel »).

8. **Une source « Ajouts manuels » par campagne** (constat de la rédaction du plan). Tout le circuit
   du post suppose que le signal vient d'une SOURCE qui alimente la campagne
   (`sqlSourceAlimenteLaCampagne`, `packages/core/src/linkedin/accroche-post.ts`) : la liste de
   l'onglet Posts (`listerPostsDeCampagne`), la capture des fiches (`SQL_POST_ATTENDU`,
   `apps/worker/src/linkedin/posts-fiches.ts`) et l'épargne de la purge. Un signal sans source
   rendrait le post invisible, et la personne resterait bloquée `post_a_relire` pour toujours. On crée
   donc à la demande, pour chaque campagne, une ligne `sources` avec `provider_id = 'manual'`, nommée
   « Ajouts manuels » et reliée par `campaign_sources`. Les signaux des leads manuels portent cette
   source. Elle apparaît dans l'onglet Sources, et tous les lanceurs de sources doivent l'ignorer
   (aucune collecte, découverte ou scoring ne tourne sur `provider_id = 'manual'`).
9. **Chemin asynchrone commun** : tout lead qui exige le worker passe par une table de demandes
   traitée par une seule file `linkedin.ajout-manuel`. C'est le cas d'un profil à lire (URL seule) ou
   d'un post joint, parce que la clé et la fiche du post sont écrites côté worker
   (`clePost`, `enregistrerFichePost`). Le worker inscrit la personne À LA FIN seulement, une fois
   le signal du post rattaché, sinon le tick rendrait `{{post_sujet}}` vide (impasse
   `missing_variable`). Un lead du formulaire ou du CSV sans post est inscrit tout de suite.

## Contraintes

- CLAUDE.md : aucune lecture LinkedIn hors du navigateur serveur et des plafonds, Zod sur toute
  saisie, RLS, rôle `operator` minimum, aucune vraie personne en fixture.
- Migrations appliquées sur la base OSS avant la fusion et vérifiées en base.

## Laissé au constructeur

Forme de la saisie URL + post, nom de la file et de la table de demandes, convergence avec
`importerCsv`, découpage prénom/nom, délai de reprise sur quota épuisé.
