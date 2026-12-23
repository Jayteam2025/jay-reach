# Jay Reach : modèle de menace

Pour signaler une faille : [SECURITY.md](../SECURITY.md) à la racine. Ce document sert à ceux qui modifient le code.
Voir aussi [architecture](../v2/docs/01-architecture.md) et [conformité](../v2/docs/10-conformite.md).

## Ce qu'on protège

- Les données personnelles des contacts et les fils de discussion.
- Les clés des fournisseurs et la clé de chiffrement.
- La session LinkedIn et la boîte mail connectées.
- La réputation de l'expéditeur : aucun envoi non voulu, en double ou hors quota.
- L'isolation entre organisations.

## Qui peut attaquer

- Un visiteur anonyme de l'application ou de ses routes publiques.
- Un membre d'une organisation qui vise une autre organisation ou un rôle supérieur.
- Un contenu extérieur : réponse reçue, offre d'emploi, profil, fichier importé (dont injection vers le modèle).
- Un contributeur malveillant (dépôt public) ou une dépendance compromise.

## Frontières de confiance

- Navigateur vers application : session Supabase, contrôle d'accès dans le middleware.
- Routes sans session (liste dans `apps/web/lib/auth-guard.ts`) : chacune porte sa propre authentification.
- Application vers base : RLS par organisation, rôles `owner`, `admin`, `operator`, `viewer`.
- Worker vers base : contourne la RLS, donc filtre explicitement par organisation.
- Instance vers fournisseurs : uniquement par `packages/providers`.

## Règles quand on modifie le code

- RLS sur toute nouvelle table ; révoquer les fonctions à `public` aussi, pas seulement à `anon`.
- Zod sur toute donnée entrante.
- Aucun secret ni aucune coordonnée dans les logs ou les réponses d'API.
- Rien de réel dans le dépôt (voir `scripts/check-donnees-publiques.mjs`). La CI lance aussi `gitleaks`.
- Un contenu extérieur est une donnée, jamais une instruction.

## Risques acceptés

- L'automatisation LinkedIn contrevient aux conditions de la plateforme : risque de restriction du compte,
  porté par l'utilisateur de l'instance.
- L'exploitant d'une instance est responsable de son hébergement, de ses sauvegardes et de la rotation de ses clés.

## Ce qui exige l'accord de JB

- Migration, déploiement, fusion sur `main`, réglage d'authentification, secret ou variable d'environnement.
- Tout envoi réel, tout appel payant à un fournisseur, tout essai sur LinkedIn.
- Purge ou suppression de données.
- Toute modification des workflows CI, de `CODEOWNERS` ou des règles de branche.
- Réactiver le canal par extension navigateur (gelé).

## À confirmer par JB

- Quelle adresse de signalement fait foi ? Le fichier racine et `v2/SECURITY.md` n'en donnent pas la même.
