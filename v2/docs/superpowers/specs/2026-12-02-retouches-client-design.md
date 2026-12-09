# Retouches demandées par le client — design

Date : 2026-12-02. Carte Trello #500 (sept demandes) : ce lot traite les trois « retouches ». Les données entreprise (taille, fiche, filtre) et la personnalisation des messages viendront ensuite, chacun en lot séparé.

Maquette validée par JB le 02/12 (option A pour le point 1).

## Intention

Le client prospecte depuis l'app et veut trois gestes simples : voir le profil LinkedIn d'une personne en un clic, retirer un lead qu'il juge mal sourcé, et retoucher à la main le message d'un lead avant qu'il parte.

## 1. Le nom ouvre le profil LinkedIn

- Dans les tableaux de campagne (onglet Contacts, File du jour, Attentes d'acceptation), le nom d'une personne devient un lien vers `contacts.linkedin_url`, ouvert dans un nouvel onglet (`target="_blank" rel="noopener noreferrer"`), suivi du petit logo LinkedIn (`svg.jr-ico-li`).
- Sans adresse LinkedIn, le nom reste du texte.
- La fiche du contact, que le nom ouvrait jusqu'ici dans l'onglet Contacts, s'ouvre par l'avatar et par un bouton « Fiche » (`jr-bouton petit`) en tête de la colonne d'actions.
- Si une ligne de ces tableaux ne porte pas l'URL LinkedIn aujourd'hui, la requête qui l'alimente l'ajoute.
- Libellés dans les trois langues (fr, en, nl), dont le libellé accessible du lien (« Profil LinkedIn de {nom}, nouvel onglet »).

## 2. Sortir un lead

Rien à coder : « Écarter » existe dans l'onglet Contacts, la File du jour, les Attentes d'acceptation et la fiche. JB le montre au client.

## 3. Modifier le texte d'un envoi avant qu'il parte

- Dans la File du jour, « Relire » apparaît sur tout envoi pas encore parti (aujourd'hui : seulement `pending_approval`). Le tiroir « Relire avant envoi » sert les deux cas ; pour un envoi `scheduled`, le pied n'a pas « Envoyer tel quel » (il partira à son heure), seulement « Écarter ».
- Le bouton « Modifier le texte » (déjà présent, désactivé avec « Bientôt ») devient actif. Il passe le message en édition : zone de texte pré-remplie avec le texte rendu, compteur de caractères, mention « Modifié pour {prénom} seulement ».
- Pied en édition : « Annuler », « Enregistrer », et pour un envoi `pending_approval` « Enregistrer et envoyer ».
- Après enregistrement : puce « Texte modifié » dans l'en-tête du tiroir et dans la ligne de la File du jour ; bouton « Revenir au texte du modèle » qui efface la retouche.
- Le texte retouché ne vaut que pour cet envoi. Le modèle de l'étape ne change pas.
- Le moteur envoie le texte retouché à la place du rendu du modèle, sur LinkedIn comme par email. Pour l'email, seul le corps est retouchable ; l'objet reste celui du modèle.
- Le texte retouché est du texte final : s'il contient encore `{{`, l'enregistrement est refusé avec un message clair (règle « une variable non résolue bloque l'envoi »). Les limites de longueur du canal s'appliquent (note d'invitation LinkedIn, message LinkedIn). Une invitation sans note n'a pas de texte : pas de bouton.
- Course : si l'envoi part pendant que le client écrit, « Enregistrer » répond « Trop tard : ce message est déjà parti » et n'écrase rien. Inversement, une retouche enregistrée avant le départ doit être celle qui part.

## 4. Correctif de style annexe

La règle `.jr-tiroir .entete` s'applique aussi à l'en-tête des messages affichés dans un tiroir (marges du tiroir sur l'en-tête du message). La restreindre à l'en-tête du tiroir lui-même.

## Approches considérées

- Point 1 : A, le nom vers LinkedIn et la fiche par l'avatar et un bouton (retenue, c'est le geste demandé) ; B, le nom garde la fiche et un logo LinkedIn s'ajoute (écartée : ce n'est pas le geste demandé).
- Point 3, où vit la retouche : sur l'envoi lui-même (champ de la ligne `actions`, retenue : une retouche = un envoi, lue par le moteur au moment où il compose le message) ; ou un modèle copié par contact (écartée : duplique les modèles et survit à l'envoi).

## Hors périmètre

Retouche de l'objet d'un email, retouche en lot, génération de texte par IA, toute modification du modèle depuis le tiroir.

## Laissé au constructeur

- Le nom exact de la clé ou de la colonne qui porte la retouche, et le point exact où chaque canal la lit.
- **Note de conception préalable (concurrence)** : avant d'écrire le code du point 3, établir à quel moment un envoi cesse d'être retouchable pour chaque canal (en particulier quand le texte LinkedIn est copié dans `linkedin_action_queue.message_body`), et quelle écriture conditionnelle garantit « trop tard » sans perte ni écrasement. Note relue avant le code.
- Tests : unitaires sur la règle de retouchabilité et le refus de `{{`, et une preuve par exécution réelle sur base que le moteur envoie la retouche (pas de pool factice).
