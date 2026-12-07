# 04 — Séquenceur

Cœur du produit, et partie à écrire le plus soigneusement. Un bug ici n'est pas un pixel mal placé : c'est un message envoyé deux fois, ou envoyé à quelqu'un qui vient de demander à ne plus être contacté.

## Modèle

Une **campagne** porte une liste ordonnée d'étapes. Une **inscription** est le parcours d'un contact. Une **action** est une occurrence concrète d'étape, avec son contenu figé.

## Cycle de vie d'une inscription

```
        entry_rules satisfaites
                 │
                 ▼
            [ active ] ──── réponse humaine ──────▶ [ replied ]   terminal
                 │
                 ├───── stop_on déclenché ────────▶ [ stopped ]   terminal
                 ├───── bounce dur ───────────────▶ [ bounced ]   terminal
                 ├───── contact parti ────────────▶ [ stopped ]   terminal
                 ├───── absence détectée ─────────▶ [ paused_absence ] ──▶ reprise à resume_at
                 ├───── pause manuelle ───────────▶ [ paused ] ──▶ reprise manuelle
                 │
          dernière étape franchie
                 │
                 ▼
           [ completed ]   terminal
```

Un état terminal est définitif. Toute reprise crée une nouvelle inscription, jamais une réouverture.

## La boucle `sequence.tick`

Toutes les cinq minutes :

1. Sélectionner les inscriptions dues (`status = active`, `next_action_at <= now()`) avec `FOR UPDATE SKIP LOCKED`.
2. Résoudre l'étape courante, évaluer ses `conditions`.
3. Condition non satisfaite → action `skipped`, passage à l'étape suivante.
4. Condition satisfaite → **résoudre le template** (famille + locale du contact + version courante), **rendre les variables**, créer l'action.
5. Appliquer la politique d'approbation et les garde-fous pour déterminer le statut de l'action.
6. Recalculer `next_action_at`.

La génération se fait **au tick, pas à l'inscription**. Un message écrit trois semaines à l'avance ignore tout ce qui s'est passé entre-temps.

## Accroche IA (`{{accroche_ia}}`)

Une étape dont le modèle (corps ou objet) utilise `{{accroche_ia}}` ne part que si l'accroche de l'inscription est écrite. L'accroche
est écrite une seule fois par inscription, en arrière-plan, pour la première étape qui l'utilise, et réutilisée par les suivantes.
Une campagne dont aucune étape n'utilise la variable ne lit ni n'écrit rien. Le canal courrier la refuse (`accroche_courrier`).

**Ce que fait le tick.** Il lit l'état frais de l'accroche (`etatAccrochePour`) quand il rend l'étape :
- ligne absente : elle est créée `pending` (le tick n'enfile rien, c'est le balayage ci-dessous qui enfile) ;
- `pending` : l'action est bloquée avec le motif `accroche_en_attente`, distinct de `missing_variable` (qui est un cul-de-sac,
  rien ne le relâche) ;
- `written` : la variable est résolue avec le texte écrit ;
- `refused`, `guard_failed`, `failed` : la variable reste vide, l'action se bloque `missing_variable` avec `accroche_ia` nommée et
  apparaît en File du jour, où l'opérateur retouche le message : « Retoucher » ouvre le tiroir, la retouche pose `body_override` ET
  passe l'action en `pending_approval`, et « Enregistrer et envoyer » l'approuve par `approuverEnvoi`, comme toute approbation. Seul
  ce cas ouvre la retouche à une action bloquée : un motif autre que `missing_variable`, ou une variable manquante dans l'OBJET
  (le blocage pose `objetManquant: true` : la retouche ne change que le corps, le départ rebloquerait), reste non retouchable ; une
  variable `{{accroche_ia}}` refusée dans le seul corps reste retouchable.
  L'envoi d'une action portant `body_override` ne re-résout pas les variables. `accroche_ia` est dans `NO_FALLBACK_VARIABLES` : aucun
  repli littéral.

**Une campagne qui utilise `{{accroche_ia}}` compte comme une campagne qui nomme un post** (`sqlCampagneNommeUnPost`) : la fiche du
post du lead est demandée à la relecture, et la relire rend l'accroche écrivable puis écrite. Rien ne part ni ne se dépense sur un
post qu'aucun humain n'a relu. Une fiche rejetée laisse l'envoi retenu (`post_a_relire`), comme pour toute campagne qui nomme le post.
La ligne d'accroche d'une inscription n'est créée que si une étape de rang supérieur ou égal à `current_step` utilise la variable.
L'envoi de test d'une étape qui l'utilise est refusé (`accroche_test`).

**Relâche.** Elle suit le geste de `relacherLesRetenuesDuPost` (`posts.ts`). Quand l'écriture atteint un état terminal (écrite ou non),
`relacherActionsEnAttenteDAccroche` remet les actions `accroche_en_attente` de l'inscription en `scheduled` (ou `pending_approval`
quand un humain doit approuver). `next_action_at` n'est pas posé : les balayages existants les enfilent, et le corps est rendu au
départ. Un balayage (`relacherAttentesResolues`, toutes organisations, chaque jointure porte l'organisation) relâche toute action
restée `accroche_en_attente` dont l'accroche n'est plus `pending`, pour la course entre le tick et l'écriture.

**Écriture** (file `accroche.ecrire`, handler `apps/worker/src/handlers/accroche.ts`) :
- le seul enfilage est celui du balayage `balayerAccroches`, toutes les cinq minutes : il crée les lignes manquantes des inscriptions actives, puis enfile (un job par accroche, `singletonKey` = id de l'accroche) chaque accroche `pending` écrivable dont l'heure d'essai est passée ou absente. Une étape qui utilise la variable peut donc attendre jusqu'à environ cinq minutes avant même que son écriture soit enfilée ;
- elle n'écrit que si l'accroche est écrivable : inscription active, campagne active, aucune suppression active, et post du lead relu
  (si le lead a un post non relu, l'écriture attend la relecture, et l'action reste bloquée `post_a_relire`) ;
- sans clé Anthropic pour l'organisation : `failed` (`sans_cle`), sans appel ; si le plafond restant pour l'accroche est inférieur à
  40 caractères (300 moins le modèle rendu sans l'accroche, pour une invitation LinkedIn) : `guard_failed` (`longueur`), sans appel ;
- **crédit à part** : chaque appel au modèle prend une unité du crédit du jour `anthropic_accroche`, au plafond réglable `accroches_par_jour`
  (50 par défaut, `ACCROCHE_DAILY_CAP`, réglable par organisation, jour et remise à zéro au fuseau de l'organisation). La notation et la
  fiche de post gardent `anthropic` et `scoring_par_jour` : l'un n'épuise pas l'autre. Elle se règle et se lit dans Réglages › Plafonds (« Accroches par jour »), et l'écran Aujourd'hui signale un plafond à zéro. Crédit épuisé : l'accroche est reportée au
  début du lendemain, sans appel, sans tentative comptée ;
- deux appels au modèle au plus par accroche, toutes exécutions confondues ; un JSON invalide compte comme une tentative, et la
  seconde reçoit l'erreur exacte de la première ;
- une erreur technique du modèle (clé révoquée, 429, 5xx) compte comme une tentative et déclenche un nouvel essai 30 minutes plus
  tard ; une seconde erreur donne `failed` (`erreur_llm`) ;
- le crédit Anthropic est celui de la notation (`prendreCreditAnthropic`). Un plafond atteint repousse l'écriture au début du
  lendemain, fuseau de l'organisation : ce n'est ni une tentative ni un échec ;
- la garde automatique remplace la relecture : longueur (plafond de 300 moins la longueur du modèle rendu sans l'accroche pour une
  invitation LinkedIn, 280 caractères pour les autres canaux), faits cités présents dans les entrées, noms propres connus (liste
  blanche : le nom de l'organisation), liste noire de style. Le motif du rejet est enregistré dans `accroches.error`.

**Garde de temps : 36 h.** Une accroche `pending` abandonnée passe `failed` (`delai_depasse`) et son action est relâchée vers
`missing_variable`. Le délai ne court que pendant que l'accroche est écrivable : la colonne `ecrivable_depuis` est posée par le
balayage quand elle l'est, et remise à nul quand elle ne l'est plus. Une pause de campagne ne condamne donc personne, et à la
reprise le délai repart de zéro.

**Apprentissage.** Le taux de réponse se mesure par angle et par famille de source (`engageur` ou `autre`). Un envoi compte quand
une action portant la variable est partie sans `body_override` ; la réponse compte si elle arrive après ce premier départ. Une case
angle × famille n'est « mesurée » qu'à partir de 30 envois. Environ 20 % des écritures reçoivent un angle imposé (exploration), tiré
dans la famille du lead parmi les angles permis les moins envoyés. Une accroche qui a obtenu une réponse devient un exemple appris
(5 au plus injectés, 2 par angle et par famille) ; les exemples de l'opérateur restent présents, dans la limite des 10 plus récents actifs (`EXEMPLES_OPERATEUR_MAX`), bornée dans la requête et dans la consigne. L'écran Ton les affiche tous.

**Passage à blanc.** `jay-reach accroche essai --organisation <uuid> [--nombre <1..50>] [--campagne <uuid>]` (20 par défaut)
rédige les accroches de N inscriptions réelles sans rien enregistrer ni envoyer ; il consomme le crédit du jour des accroches (voir ci-dessous), jamais celui de la notation. `--campagne <uuid>` (facultatif) limite l'essai à une campagne, même en brouillon ou en pause ; si aucune de ses étapes n'utilise la variable, le corps de la première étape à message sert de modèle (plafond 280). `--corps "<texte>"` (exige `--campagne`, doit contenir `{{accroche_ia}}`, 5000 caractères au plus) remplace, en mémoire seulement, le corps de l'étape de référence (celle qui utilise déjà la variable, sinon la première étape à message) en gardant sa position et son canal : il mesure le cas réel d'un message où l'accroche remplace la phrase d'ouverture, au lieu de refuser un corps qui contient déjà sa question. Chaque ligne par lead porte `jetons: { entree, sortie }` (somme des appels au modèle, `null` sans appel) et le bilan final `jetons_entree`, `jetons_sortie` et `modele` ; aucun coût en argent n'est affiché, le prix n'est pas mesuré.

## Politique d'approbation

Réglée par canal dans les paramètres de campagne.

| Canal | Défaut | Modifiable |
|---|---|---|
| Email | Automatique | Oui |
| Invitation LinkedIn | Automatique | Oui |
| Message LinkedIn | Automatique | Oui |
| Courrier | **Validation obligatoire** | Non |

Trois règles s'ajoutent quel que soit le réglage :

- **Rodage** — les trois premiers envois d'un couple `template_id` + `version` passent en file. Voir partir les premiers exemplaires évite de découvrir une variable cassée au bout de deux cents envois.
- **Dépassement de budget** — une action qui ferait franchir `letter_monthly_budget_eur` passe en file au lieu d'être perdue.
- **Adresse postale non vérifiée** — voir plus bas.

La file d'attente est un onglet de la campagne, pas une destination de navigation. Vide, elle affiche un compteur à zéro.

## Ordonnancement réel

Le `delay_hours` d'une étape est une intention, pas une heure d'envoi. Le planificateur applique ensuite, dans cet ordre :

1. **Fenêtre horaire** — heures ouvrées du sender, fuseau du contact. Une action prévue samedi 22 h glisse à lundi matin.
2. **Lead time du canal** — `dispatch_after = scheduled_for − leadTimeHours`. Un courrier qui doit arriver mardi part vendredi.
3. **Quota du sender** — journalier et horaire. Quota atteint : l'action glisse au prochain créneau libre, elle n'est jamais supprimée.
4. **Jitter** — ±20 % sur l'espacement, pour éviter un motif mécaniquement régulier.
5. **Un contact par compte et par jour** — deux personnes de la même entreprise ne reçoivent jamais quelque chose le même jour. Configurable, activé par défaut.

## Attribution des expéditeurs

Un contact est lié à un sender au moment de sa première action, et **conserve ce lien à vie** (`contact_sender_bindings`). Changer d'expéditeur en cours de séquence casse le fil de discussion et fait arriver la relance d'un inconnu.

Attribution initiale : le sender actif du bon type ayant la plus faible consommation de quota du jour. Si le sender lié devient inactif, l'inscription est mise en pause avec un message explicite plutôt que réattribuée en silence.

## Canaux

### Email — SalesBlink

Jay Reach décide quoi envoyer et rend le texte ; SalesBlink n'est que le transport, depuis la boîte connectée.

- Une séquence SalesBlink evergreen par étape email, créée au premier envoi et alimentée contact par contact.
- Le fil est conservé : les relances partent en réponse à notre propre email, pas dans une nouvelle séquence.
- Relève périodique (réglable dans Fournisseurs, pas de webhook) : envois, réponses, rebonds, désinscriptions, santé de la boîte ; alimente `outcomes` puis les transitions.

Isoler derrière `EmailProvider` dès le premier jour, même avec une seule implémentation.

### LinkedIn — collecte et actions côté serveur

La collecte des engageurs d'un post (lot 4a) et l'envoi (lot 4b) s'exécutent côté serveur : navigateur dédié, session ouverte en ligne de commande, proxy résidentiel (voir `03-sources.md`). L'envoi part de la session LinkedIn du serveur, par l'IP résidentielle dédiée ; l'extension de navigateur est gelée.

Actions : visite de profil (réchauffement passif, 1 à 2 jours avant l'invitation), invitation avec ou sans note, message après acceptation, lecture des réponses.

Garde-fous appliqués avant chaque envoi :
- un **plafond hebdomadaire** (`linkedin_settings`), au plus 200 ; au-delà de 200 actions sur 7 jours glissants, rien ne part, quel que soit le réglage. Attention : la carte qui règle ce plafond (Réglages › Expéditeurs) n'apparaît que pour un compte relié par l'ancienne extension. Sur une instance dont la session est ouverte par `jay-reach linkedin connecter`, ce plafond s'applique mais n'a pas encore d'écran pour le modifier
- un **intervalle irrégulier de 1 à 20 minutes** entre deux envois du même compte, tiré d'une graine dérivée du dernier envoi
- aucune action hors de la fenêtre horaire et des jours d'envoi réglés
- **un seul provider LinkedIn actif par compte** : deux outils sur le même profil font sauter le compte

Avertissement affiché à la connexion d'un compte : ces API ne sont pas officielles, l'automatisation contrevient aux conditions d'utilisation de la plateforme, le risque de restriction est assumé par l'utilisateur.

### Courrier — Manuscry

Le canal qui différencie, parce que presque personne ne le fait.

**Adresse postale.** L'adresse vient de l'annuaire légal, pas d'un enrichisseur de contacts. Une société a un siège et des établissements, et le directeur commercial travaille rarement au siège — un courrier nominatif envoyé au siège fait trois jours de circulation interne avant la poubelle.

Règle : siège par défaut, liste des établissements présentée si l'entreprise en a plusieurs, et **confirmation humaine obligatoire au premier courrier vers une entreprise donnée**. Une fois `postal_address_verified_at` renseigné, l'adresse est réutilisée sans redemander. Une action courrier vers un compte non vérifié part en `blocked` avec le motif correspondant.

**Jamais d'adresse personnelle.** Adresses professionnelles exclusivement. Règle produit, pas préférence.

Autres contraintes : lead time 72 h configurable, coût unitaire et total engagé affichés avant validation, plafond mensuel par organisation, approbation systématique sans possibilité de désactivation, une page maximum.

Manuscry remonte l'impression et l'expédition. Il n'y a pas d'accusé de lecture : le suivi se fait par l'étape suivante.

Placement optimal : après un email sans réponse et une invitation acceptée. Le courrier arrive alors comme troisième contact, pas comme intrusion.

### Téléphone — le canal qui n'envoie rien

Une étape `call` ne produit aucun envoi et n'appelle aucun provider. Elle crée une **tâche datée**, et c'est tout.

- Créée directement en `approved` : pas de validation, pas de quota d'envoi, pas de garde-fou de fenêtre horaire pour l'envoi — en revanche, elle est planifiée dans les heures ouvrées du contact, puisqu'on va l'appeler.
- Poussée vers le CRM du client via `CrmProvider.pushTask()`. C'est là que la notification arrivera sur le téléphone du commercial, par son application CRM habituelle : Jay Reach n'a pas à réinventer ce chemin.
- Elle porte le contexte que l'utilisateur aura besoin d'avoir sous les yeux : le signal d'origine et sa date, ce qui a déjà été envoyé, ce qui a été ouvert ou accepté, et la consigne courte de l'étape (`call_brief`).

**Résultat de l'appel.** L'utilisateur saisit `call_outcome`, et la séquence s'adapte :

| Résultat | Effet |
|---|---|
| `reached` | Étape terminée, la suite se déroule normalement |
| `not_reached` | Étape terminée, la suite se déroule normalement |
| `callback` | `call_callback_at` décale toutes les étapes suivantes de la même durée |
| `wrong_person` | Inscription arrêtée, contact marqué à revoir |
| `not_interested` | Inscription arrêtée, suppression proposée à l'utilisateur |

Une tâche sans résultat reste due et remonte chaque jour. Elle ne bloque pas la séquence indéfiniment : au-delà de sept jours, elle passe en `skipped` et la suite reprend, avec une notification.

**Ce que le canal `call` ne fait pas en v1 :** pas de téléphonie intégrée, pas d'enregistrement, pas de composeur. Jay Reach dit qui appeler, quand et pourquoi. L'appel se passe ailleurs.

## Garde-fous transverses

Dans `packages/core/src/guards/`, appelés avant tout `dispatch`, dans cet ordre :

1. Liste de suppression — email, domaine, profil LinkedIn, adresse postale, compte entier, **entreprise cliente**, **opposition légale au démarchage**
2. Une seule inscription en cours par contact (contrainte base)
3. Un contact par compte et par jour
4. Variables toutes résolues
5. Adresse postale vérifiée (courrier uniquement)
6. Quotas du sender
7. Fenêtre horaire
8. Plafond de dépense
9. Interrupteur d'arrêt global de l'organisation

Chaque garde-fou renvoie une décision explicite : `allow`, `defer` avec nouvelle date, ou `block` avec motif. Jamais un booléen — on veut savoir pourquoi une action ne part pas et pouvoir l'afficher.

## Tests obligatoires

- Un tick rejoué deux fois ne crée pas deux actions
- Une réponse reçue entre `approved` et `dispatched` annule l'envoi
- Une suppression ajoutée après approbation bloque l'envoi
- Le lead time du courrier décale `dispatch_after` sans décaler `scheduled_for`
- Un quota atteint reporte l'action au lieu de la perdre
- 500 inscriptions ne dépassent jamais le quota journalier du sender
- Un contact reçoit toujours du même expéditeur, sur toute la séquence
- Une action courrier vers un compte sans adresse vérifiée est bloquée
- Une variable non résolue bloque l'action et ne l'envoie jamais
- Une entreprise figurant dans la liste clients ne génère aucune inscription, même sur un signal à score élevé
- Une entreprise en opposition légale au démarchage ne génère aucune inscription, quelle que soit la configuration
- Une étape `call` ne consomme aucun quota d'envoi et ne passe par aucune validation
- Un résultat d'appel `callback` décale bien toutes les étapes suivantes, pas seulement la prochaine
