# Accroche IA dans le ton de l'opérateur, qui apprend des réponses

Carte Trello 500, point « Personnaliser davantage les messages sur le ton du client, à partir des infos
du profil ». Cadré avec JB et le client le 03/12/2026.

## Pourquoi

Le message part aujourd'hui du modèle de l'opérateur plus des variables. La seule partie écrite par
une IA est `{{post_sujet}}`. Elle porte l'accroche qui nomme le post, et cette accroche fait à elle
seule le facteur 3 mesuré par le client (31 % de réponses contre 0 %). Le client veut aller plus loin : une
phrase propre à chaque personne, écrite **dans son ton**, sur l'angle qui a le plus d'impact pour
CETTE personne. Selon le cas, ce sera le post réagi, le titre, une nomination ou l'entreprise.

Ce que le client a dit (03/12) :
- « Modèle + IA dans mon ton. » Son modèle reste la base, l'IA ajoute la partie personnalisée.
- Une proposition d'accroche qu'on lui a montrée « reste très IA ». Le style est l'enjeu principal.
- « Que l'IA décide ce qui a le plus d'impact au cas par cas. »

Ce que JB a décidé (03/12) :
- **Pas de relecture humaine.** Les messages partent seuls. Une garde automatique remplace la relecture.
- **L'IA apprend des réponses**, et l'adaptation est automatique.
- **Un seul lot** : l'apprentissage est livré avec l'accroche, pas après.
- Apprentissage **par les chiffres** (approche A ci-dessous), pas par une consigne que l'IA réécrit.
- L'IA n'utilise que les données **déjà en base**. Aucune lecture LinkedIn en plus dans ce lot.

## Le ton du client (tiré de cinq messages qui ont obtenu une réponse)

Les exemples nomment de vraies personnes. Ils ne vont **jamais dans le dépôt**, ni en fixture ni en
test. Le client les saisit dans l'écran Réglages, et ils sont stockés en base dans son organisation. Les
traits qui en ressortent :
- On parle de la personne d'abord (son nouveau poste, son profil, un de ses posts), pas de Jay.
- On pose une question ouverte, concrète, à laquelle il est facile de répondre.
- Jay arrive tard, voire pas du tout.
- Une référence commune, quand elle existe, crédibilise tout de suite.
- Le registre est oral et court (« dir' co », un « ;) »). Le tutoiement ou le vouvoiement suit la personne.

Ce qui fait « IA », et donc à proscrire : la flatterie générique, les formules de remplissage
(« sujet que je connais bien », « je me permets »), les adjectifs creux, et un fait déduit
présenté comme constaté.

## Objectifs, non-objectifs, anti-objectifs

Objectifs
- Une variable `{{accroche_ia}}` que l'opérateur place où il veut dans n'importe quel modèle d'étape.
- Une accroche écrite **une fois par inscription** et réutilisée par toutes les étapes de cette inscription.
- Un angle choisi par l'IA parmi ceux que les données du lead permettent.
- Une garde automatique : aucun fait absent des données du lead ne part.
- L'apprentissage : taux de réponse par angle, angles gagnants favorisés, accroches qui ont obtenu
  une réponse reprises comme exemples, et une part d'exploration fixe.
- Un écran où le client saisit son ton et voit ce qui marche.

Non-objectifs (ce lot)
- Lire le résumé du profil ou les posts de la personne. Ce sera un lot ultérieur si le premier ne suffit pas.
- Écrire tout le message par l'IA.
- Trier les réponses par intention : toute réponse compte, conformément à la règle de JB du 16/10.
- Le canal courrier : la variable y est refusée, puisque le courrier passe toujours en relecture
  manuscrite et que le sujet n'a pas été posé.

Anti-objectifs (échec même si « ça marche »)
- Une accroche qui affirme un fait faux sur un prospect, au nom du client.
- Des accroches qui sonnent IA. Si le client les retouche toutes en File du jour, le lot a échoué.
- Un apprentissage opaque : chaque décision doit pouvoir s'expliquer par un chiffre affiché.
- Un chiffre affiché que Jay Reach ne mesure pas (CLAUDE.md).
- Une inscription qui reste coincée sans que personne ne le voie, faute d'accroche.

## Approches considérées

**Quand l'accroche est écrite**
- *Retenu : une fois par inscription, par un travail de fond déclenché à l'inscription.* Un seul
  appel par lead, les relances restent cohérentes, et la fiche peut montrer l'accroche avant l'envoi.
- Écarté : à chaque envoi. Plusieurs appels par lead, des relances qui se contredisent, et un appel
  LLM dans le tick du séquenceur.

**Comment l'IA apprend**
- *Retenu (A) : par les chiffres.* Le taux de réponse est mesuré par angle à partir d'un minimum
  d'envois. L'IA reçoit ces taux et choisit en conséquence. Environ 20 % des leads reçoivent un
  angle imposé, pour continuer à mesurer. Les accroches qui ont obtenu une réponse rejoignent les
  exemples. Tout est vérifiable et affiché.
- Écarté (B) : l'IA relit les envois et réécrit sa propre consigne chaque semaine. C'est opaque et
  invérifiable, avec un risque de dérive vers des phrases racoleuses.
- Écarté (A + B) : un résumé en clair écrit par l'IA. Utile, mais il grossit le lot sans changer ce
  qui part.

## Conception

### 1. Données

Nouvelle table `accroches` (une ligne par inscription ; RLS, `organization_id` partout) :
- `enrollment_id` (unique), `contact_id`, `campaign_id`, `organization_id`
- `status` : `pending` | `written` | `refused` (l'IA n'avait rien de solide) | `guard_failed`
  (la garde a rejeté) | `failed` (erreur technique après les tentatives)
- `angle` : `post_reagi` | `titre` | `nomination` | `offre_emploi` | `entreprise` | `autre`
- `text`, `sources` jsonb (les faits cités et le champ d'où vient chacun), `explored` boolean
  (l'angle a été imposé par l'exploration), `model`, `attempts`, `error`, horodatages

Nouvelle table `ton_exemples` (par organisation) : `body`, `origin` (`operator` | `learned`),
`accroche_id` (pour un exemple appris), `active`, horodatages. Les règles de style libres de
l'opérateur sont une ligne de réglage par organisation (table dédiée `ton_reglages` ou équivalent).
Le choix revient au constructeur, `organizations` n'ayant pas de colonne de réglages.

### 2. Écriture (worker)

- Une file pg-boss `accroche.ecrire`, enfilée à la création d'une inscription **seulement si une
  étape de sa campagne utilise `{{accroche_ia}}`**, et rattrapée par un balayage, sur le modèle des
  rejeux existants.
- Entrées données au modèle : les champs du lead déjà en base (prénom, titre, entreprise, taille et
  catégorie, type et titre du signal, auteur et sujet du post réagi s'il est relu, date du signal),
  le corps du modèle d'étape (pour accorder le tu/vous et ne pas répéter ce que dit le modèle), les
  exemples de ton actifs, les règles de style, les taux par angle (§4) et, le cas échéant, l'angle
  imposé.
- Sortie structurée (JSON validé par Zod) : `{ angle, phrase, faits: [{ champ, valeur }] }`, ou
  `{ refus: motif }` quand rien de solide n'est disponible. Une consigne explicite : « dire
  qu'il n'y a rien de solide plutôt qu'inventer ».
- Modèle : Sonnet (`resolveScoringModel('smart')`), avec la clé et le crédit Anthropic de
  l'organisation, comme `post_sujet` (`prendreCreditAnthropic`).
- **L'appel passe par l'interface `LLMProvider` de `packages/providers`** (CLAUDE.md, règle 4).
  Les deux adaptateurs existants (`sujet-post-anthropic.ts`, `scorer-anthropic.ts`) ne le font pas :
  l'écart est signalé dans `QUESTIONS.md` mais n'est pas corrigé dans ce lot.

### 3. Garde automatique (remplace la relecture)

Une accroche part seulement si tous ces contrôles passent ; sinon `status = guard_failed` :
- Chaque fait cité a un `champ` qui existe dans les entrées, et sa `valeur` s'y retrouve (comparaison
  normalisée : casse, accents, espaces).
- Aucun nom propre de la phrase n'est absent des entrées. Une liste blanche d'organisation couvre le
  nom de l'opérateur et celui du produit.
- La longueur reste sous un plafond. Une invitation LinkedIn est limitée à 300 caractères pour toute
  la note, il faut donc la marge du modèle.
- Aucune formule de la liste noire de style n'apparaît.

Ces contrôles sont déterministes et testables. Le seuil exact et la liste noire sont à fixer par le
constructeur, puis à ajuster sur les premiers envois réels.

### 4. Tick du séquenceur et blocages

`missing_variable` est un cul-de-sac (rien ne relâche une action bloquée pour ce motif) ; il ne
faut donc pas l'utiliser pour « pas encore écrite ». Comportement :
- Accroche `pending` au moment de rendre l'étape : l'action est bloquée avec un **motif distinct**
  (`accroche_en_attente`). Elle est **relâchée** à l'écriture de l'accroche, sur le modèle exact de
  la relâche des inscriptions retenues par un post (`packages/core/src/fonctions/posts.ts`), en
  restituant l'état d'approbation éventuel.
- Accroche `written` : la variable est résolue.
- Accroche `refused`, `guard_failed` ou `failed` : la variable est vide, donc `missing_variable`
  (règle CLAUDE.md n° 2). L'action apparaît en File du jour, où l'opérateur retouche le message
  (`body_override`, PR #200). Le motif de refus est lisible dans la fiche.
- `accroche_ia` rejoint `NO_FALLBACK_VARIABLES` : un repli littéral réintroduirait un texte générique
  sans que personne le voie.
- Garde de temps : une accroche restée `pending` au-delà d'un délai passe en `failed` et l'action est
  relâchée vers `missing_variable`. Personne ne reste coincé en silence.

### 5. Apprentissage

- **Mesure** : pour chaque angle, sur l'organisation, le nombre d'inscriptions dont une action
  portant `{{accroche_ia}}` est partie, et parmi elles, celles passées en `replied`. Les réponses sont
  rattachées par `outcomes(type='replied')` et `enrollments.status`, déjà en place
  (`packages/core/src/inbox/record-reply.ts`).
- **Adaptation** : un angle n'est « mesuré » qu'au-delà d'un seuil d'envois (30 à 50, choix du
  constructeur, affiché à l'écran). Les taux des angles mesurés sont donnés à l'IA comme
  consigne de préférence. Elle garde la main sur le cas par cas, ce que demande le client.
- **Exploration** : environ 20 % des inscriptions reçoivent un angle imposé, tiré parmi ceux que
  leurs données permettent, en favorisant les angles les moins mesurés. Marqué `explored`.
- **Exemples appris** : une accroche dont l'inscription a obtenu une réponse devient un exemple
  `learned`. Les N plus récents s'ajoutent aux exemples de l'opérateur, qui restent toujours
  présents. L'opérateur peut désactiver un exemple appris, par exemple une réponse « non merci ».
- **Limite assumée** : « a répondu » inclut les refus, faute de tri par intention. Un angle peut
  donc gagner en faisant répondre « non ». L'écran le dit en clair.

### 6. Écrans (maquette avant toute intégration, jamais déléguée)

- **Réglages › Ton des messages** (nouvel onglet dans `nav-reglages.ts`) : exemples de l'opérateur
  (ajout, modification, désactivation), règles de style libres, exemples appris (avec leur angle et
  la possibilité de les désactiver), et un bloc « Ce qui marche » : envois et réponses par angle,
  avec la mention « pas encore mesuré » sous le seuil.
- **Éditeur d'étape** : la puce `{{accroche_ia}}` dans les variables proposées. L'aperçu montre
  l'accroche du lead d'aperçu si elle existe, sinon un libellé « accroche écrite par l'IA pour
  chaque personne ».
- **Fiche contact** : l'accroche, son angle, et s'il y a lieu le motif de refus ou de garde, dans
  la section « Pourquoi lui ».
- Trois langues (fr, en, nl) pour tous les libellés.

## Précisions après relecture (03/12, choix du coordinateur sauf mention)

Ces précisions priment sur les sections ci-dessus en cas d'écart.

1. **Une accroche, écrite pour la première étape qui l'utilise.** L'IA reçoit le corps de cette
   étape, dans la variante de langue du contact. Le plafond de longueur est le plus strict des
   étapes de la campagne qui utilisent la variable. Pour une invitation LinkedIn, c'est 300
   caractères moins la longueur du modèle rendu sans l'accroche. Un seul texte est stocké.
2. **Inscription sans ligne `accroches`** : modèle modifié après coup, ou inscription antérieure au
   lot. Quand le tick rend une étape qui utilise la variable sans trouver de ligne, il crée la ligne
   `pending`, enfile l'écriture et bloque `accroche_en_attente`. L'absence de ligne vaut donc
   `pending`, et le balayage de rattrapage n'a pas d'autre critère que les lignes `pending` trop
   anciennes.
3. **Ordre avec `post_a_relire`.** La relecture d'un POST (fiche, sujet) reste humaine : c'est un
   circuit existant, distinct de la relecture des messages que JB a supprimée. Si le lead a un post
   non relu, l'écriture de l'accroche attend sa relecture. La relâche du post enfile alors
   l'écriture, et l'écriture relâche l'action. L'angle `post_reagi` n'est permis que sur un post relu.
4. **Le taux se mesure par angle ET par type de source** (engageur de post, offre d'emploi,
   changement de poste, liste ou ajout manuel…). Les engageurs répondent beaucoup plus que l'ICP
   (45 % contre 4 % chez le client). Un taux par angle seul attribuerait à l'angle ce qui revient à la
   source, ce qui serait un chiffre trompeur. L'IA reçoit les taux mesurés pour le type de source du
   lead. L'écran « Ce qui marche » groupe par type de source.
5. **Ce qui compte comme envoi et comme réponse.** Une inscription compte quand une action dont le
   corps envoyé contenait l'accroche écrite est partie (`dispatched` ou `delivered`), **sans
   `body_override`**. Une accroche retouchée par l'opérateur ne compte ni dans les taux ni comme
   exemple appris. La réponse compte si elle arrive après ce premier départ.
6. **Relecture des premiers envois** : le seuil `relecture_premiers_envois_defaut` vaut 0 par défaut
   (`packages/core/src/fonctions/plafonds.ts`). La règle n° 1 de CLAUDE.md n'est donc pas appliquée
   telle quelle par le code. L'écart est noté dans `QUESTIONS.md`. Ce lot ne change rien à ce seuil.
7. **Langue** : l'accroche est écrite dans la langue de la variante de modèle utilisée, c'est-à-dire
   la locale du contact. Les exemples de l'opérateur servent pour le style, même s'ils sont dans une
   autre langue.
8. **Mesure de la garde avant activation (recette).** Avant de brancher la variable dans une vraie
   campagne, un passage à blanc écrit les accroches de 20 vrais leads de l'organisation du client,
   **sans rien envoyer**. Les résultats sont montrés au client et JB : texte, angle, verdict de la
   garde. Ce passage mesure le taux de `guard_failed`, qui ne doit pas dépasser 20 %, et vérifie
   que le ton ne « fait pas IA ». La garde des noms propres ne regarde que les mots à majuscule
   hors début de phrase, sigles compris, et les compare aux entrées et à la liste blanche.
9. **LLM** : `LLMProvider.complete` n'a pas de sortie structurée. On demande un JSON et on le valide
   par Zod. Un JSON invalide compte comme une tentative échouée.

## Contraintes

- CLAUDE.md : provider derrière une interface, Zod sur la sortie du modèle, RLS et `organization_id`,
  aucune variable vide envoyée, aucun chiffre non mesuré, aucune vraie personne en fixture.
- Migrations appliquées sur la base OSS avant la fusion (Vercel déploie au merge) et vérifiées en base.
- Ne rien changer au comportement des campagnes qui n'utilisent pas `{{accroche_ia}}`.

## Laissé au constructeur

Nom exact des tables et des motifs, seuil de mesure, part d'exploration (autour de 20 %), plafond de
longueur, liste noire de style, délai de la garde de temps, nombre d'exemples appris injectés,
forme de stockage des règles de style.

## Précisions du 04/12 (priment sur ce qui précède)

10. **Deux familles de source, pas cinq** (décision de JB). Le volume mesuré le 04/12 est de 73 inscriptions
    sur 30 jours, dont 48 sur la dernière semaine. Cinq types de source croisés avec six angles ne donneraient
    aucun taux mesuré avant plusieurs mois. Les familles sont `engageur` (personne qui a réagi à un post) et
    `autre` (tout le reste). Le seuil de mesure est de 30 envois par case angle × famille. La précision 4 est
    appliquée avec ces deux familles.
11. **Les exemples de ton du client sont saisis par JB** dans l'écran Réglages, à partir des messages que le client a
    fournis. Ils restent hors du dépôt. Cette saisie précède la recette à blanc (précision 8).
12. **Premier adaptateur `LLMProvider`.** L'interface de `packages/providers` n'a aucune implémentation au
    04/12. Ce lot écrit l'adaptateur Anthropic dans `packages/providers`, et seule l'accroche l'utilise. Les deux
    adaptateurs du worker ne changent pas.
13. **Crédit Anthropic.** L'accroche partage le plafond quotidien de la notation (`prendreCreditAnthropic`).
    Un plafond atteint repousse l'écriture au lendemain : ce n'est ni une tentative ni un échec. Le délai de la
    garde de temps dépasse donc 24 h (choix du constructeur, au moins 36 h).
14. **Pratiques retenues de la recherche du 04/12** (doc Anthropic sur l'écriture de consignes, étude de 2026
    sur la sortie JSON de neuf modèles) :
    - Ton : 3 à 5 exemples variés, balisés `<example>`, et une courte description positive du style. Pas de longue
      liste d'interdits dans la consigne.
    - JSON : retirer les clôtures Markdown avant d'analyser, contrôler la longueur en premier, et renvoyer à la
      nouvelle tentative le message d'erreur exact. Deux tentatives au plus.
    - Liste noire de la garde : une heuristique, à ajuster sur les premiers envois. Il n'existe aucune liste
      française mesurée.
    - Limite assumée de la garde : elle vérifie les faits cités, pas une déduction reformulée (« il pilote une
      équipe » tiré d'un titre). Le filet est la recette à blanc.
    - Contre l'homogénéisation : les exemples de l'opérateur restent fixes, et le nombre d'exemples appris est
      plafonné par angle et par famille. Le motif de chaque rejet de la garde est enregistré.
    - Exploration : l'angle imposé est tiré à l'intérieur de la famille du lead.
