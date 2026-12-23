# Jay Reach : le produit

Résumé des principes. Le détail est dans [le brief](../v2/docs/00-brief-produit.md), le
[README](../README.md) et le [guide opérateur](../v2/docs/14-guide-operateur.md).

## Pour qui

Fondateur ou commercial d'une PME B2B (équipe d'une à dix personnes), en France, en Belgique ou aux Pays-Bas,
technique ou semi-technique, qui veut garder ses données de prospection et brancher ses propres comptes fournisseurs.

## Quel problème

La prospection sortante s'adresse à des gens qui n'ont aucune raison de répondre aujourd'hui. Jay Reach part
d'une raison d'écrire : un signal daté (offre d'emploi, nomination, salon) ou une liste importée avec son contexte.

## Ce qu'il fait

`détecter ou importer -> qualifier -> enrichir -> engager -> répondre`

- Collecte des signaux sur des sources publiques, ou import de fichiers.
- Qualification par règles puis par modèle de langage, rattachement à l'entreprise légale.
- Séquence email et LinkedIn, en français, anglais ou néerlandais.
- Boîte de réception unifiée ; une réponse humaine sort la personne de la séquence.
- Export CSV des contacts.

## Ce qui n'est pas là

Courrier manuscrit (prévu, aucun fournisseur branché), poussée automatique vers un CRM, autres modèles de langage
qu'Anthropic, offre hébergée, facturation.

## Ce qu'il refuse

- Être un CRM, une base de contacts ou un outil d'envoi de masse.
- Envoyer un message incomplet.
- Permettre de désactiver les quotas.
- Afficher un chiffre qu'il ne mesure pas.
- Livrer des données personnelles avec le produit.

## Principes de décision

1. En cas de doute, l'option qui n'envoie rien, ne dépense rien et ne supprime rien.
2. Une réponse ne passe jamais inaperçue.
3. Migrer un module qui marche plutôt que le réécrire ; rien n'est supprimé sans avoir été classé.
4. Tout fournisseur externe passe par une interface.
5. Multi-organisation dès le schéma.
6. Les risques sont dits clairement, en particulier LinkedIn.
7. Si la documentation de spécification et le code divergent, l'écart est signalé avant d'être corrigé.

## À confirmer par JB

- Le brief cite Unipile et Manuscry, le README décrit un navigateur LinkedIn dédié : le brief doit-il être mis à jour ?
- « Moins de trente minutes du clone à la première séquence » reste-t-il le critère de réussite ?
