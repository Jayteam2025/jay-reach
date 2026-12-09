> **Français** | [English](README.en.md)

# Jay Reach

Moteur de prospection multicanale, self-hosted. Il part d'une raison d'écrire, pas d'une liste à brûler.

Jay Reach détecte ce qui vient de changer chez vos prospects (un recrutement, une nomination, une participation à un salon) ou part de vos propres listes, puis déroule une séquence qui cite ce motif : email et LinkedIn aujourd'hui, courrier manuscrit prévu.

Vos données restent chez vous. Vos comptes fournisseurs restent les vôtres.

[![License: FSL-1.1-ALv2](https://img.shields.io/badge/License-FSL--1.1--ALv2-blue.svg)](v2/LICENSE.md) [![CI v2](https://github.com/Jayteam2025/jay-reach/actions/workflows/v2-ci.yml/badge.svg)](https://github.com/Jayteam2025/jay-reach/actions/workflows/v2-ci.yml)

Le produit actif vit dans le dossier [`v2/`](v2/). Les autres dossiers à la racine appartiennent à une ancienne application : voir [Ancienne version](#ancienne-version).

---

## Comment ça marche

```
détecter ou importer  →  qualifier  →  enrichir  →  engager  →  répondre
```

**Détecter ou importer.** Des connecteurs surveillent des sources publiques (offres d'emploi, annuaire public des entreprises, LinkedIn). Ou vous déposez un fichier : directeurs commerciaux d'une verticale, contacts rencontrés sur un salon.

**Qualifier.** Règles puis modèle de langage (Anthropic). Chaque entreprise est rattachée à son identité légale.

**Enrichir.** Entreprise et interlocuteurs complétés : emails trouvés puis vérifiés, profils LinkedIn.

**Engager.** Séquence email et LinkedIn, en français, anglais ou néerlandais selon le contact. Les premiers envois d'une campagne peuvent attendre une relecture manuelle, réglable.

**Répondre.** Boîte unifiée : les réponses email sont relevées directement dans la boîte, les fils LinkedIn se lisent dans l'application. Une réponse humaine sort la personne de la séquence.

## Quickstart

Prérequis : Node.js 22.12 ou plus, pnpm (via `corepack enable`), Docker, Supabase CLI, `zip`. macOS ou Linux ; Windows via WSL2.

```bash
git clone https://github.com/Jayteam2025/jay-reach.git
cd jay-reach/v2
corepack enable && pnpm install
supabase start                       # base locale, migrations et données de démonstration
cp .env.example .env                 # à remplir avec `supabase status -o env`, et `openssl rand -base64 32` pour ENCRYPTION_KEY
printf '%s' 'un-mot-de-passe-long' | node --env-file=.env apps/worker/scripts/creer-compte.mjs vous@example.com d0000000-0000-4000-8000-000000000001 owner
pnpm dev                             # application sur http://localhost:3000
pnpm --filter @jay-reach/worker dev  # moteur d'arrière-plan, dans un second terminal
```

Il n'y a pas d'écran d'inscription : le premier compte se crée avec le script ci-dessus, ici rattaché à l'organisation de démonstration que charge `supabase start` (mot de passe de 12 caractères minimum). Le détail pas à pas (identifiant d'organisation, variables, premiers branchements) est dans le [guide d'installation](docs/installation.md).

## Ce dont vous avez besoin

Jay Reach n'inclut aucune donnée et aucun quota d'envoi. Vous branchez vos propres comptes.

| Besoin | Fournisseurs supportés | Obligatoire |
|---|---|---|
| Sources de signaux | France Travail, Adzuna, Apify ; annuaire public des entreprises (sans clé) ; import de fichiers | Non si vous importez vos listes |
| Enrichissement des contacts | FullEnrich, Dropcontact | Recommandé |
| Vérification des adresses | Bouncer, Reoon | Recommandé |
| Modèle de langage | Anthropic (seul modèle de langage pris en charge) | Oui |
| Envoi email | SalesBlink | Si canal email |
| Réponses email | Microsoft Graph (lecture directe de la boîte) | Recommandé |
| LinkedIn, collecte et envoi | Navigateur dédié du serveur derrière un proxy résidentiel, sans fournisseur tiers ; sous plafonds réglables | Si canal LinkedIn |

Prévu, pas encore disponible : le courrier manuscrit (les étapes courrier existent dans la séquence, mais aucun fournisseur d'envoi n'est branché), la poussée automatique vers un CRM (seul l'export CSV des contacts existe), d'autres modèles de langage (OpenAI, Ollama).

## Écrire un connecteur

```bash
pnpm reach:scaffold signal mon-connecteur
```

Deux fonctions à implémenter : `discover()` qui streame les événements, `normalize()` qui les transforme en signaux. Aucune modification du cœur nécessaire.

Guide : [`v2/docs/03-sources.md`](v2/docs/03-sources.md)

## Ce que Jay Reach n'est pas

Pas un CRM. Pas une base de contacts à acheter. Pas un outil d'envoi de masse : les quotas et le blocage des messages incomplets sont structurels et ne se désactivent pas.

## À savoir avant de l'utiliser

**Vous êtes responsable de traitement.** Jay Reach est self-hosted : HEY JAY édite le code et n'héberge, ne voit ni ne traite aucune de vos données. Les obligations RGPD liées à votre prospection vous incombent. Jay Reach fournit les outils pour les tenir : accès, effacement, opposition, purge automatique, registre. Voir [`v2/docs/10-conformite.md`](v2/docs/10-conformite.md).

**La boîte de réception ne stocke que ce qui vous concerne.** Un message dont aucun participant ne correspond à un contact de votre base est ignoré et ne laisse aucune trace.

**L'automatisation LinkedIn contrevient aux conditions d'utilisation de la plateforme.** Jay Reach parcourt LinkedIn depuis votre serveur, avec votre compte et votre session : il n'existe ni API officielle, ni intermédiaire qui rendrait cela conforme. Le risque de restriction ou de fermeture du compte est réel et vous appartient. Aucun réglage ne le supprime : les plafonds et la trace par requête servent à le mesurer et à le contenir, pas à l'annuler. Le seul moyen de ne pas le prendre est de ne connecter aucun compte : le canal reste alors inactif.

---

## Documentation

La documentation de la v2 n'existe qu'en français.

- [Guide d'installation](docs/installation.md) ([English](docs/installation.en.md))
- [Guide de l'opérateur](v2/docs/14-guide-operateur.md) : l'application au quotidien
- [Déploiement sur un serveur](v2/deploy/vps/README.md)
- [Architecture](v2/docs/01-architecture.md)
- [Modèle de données](v2/docs/02-data-model.md)
- [Sources et connecteurs](v2/docs/03-sources.md)
- [Conformité](v2/docs/10-conformite.md)
- [Contribuer](CONTRIBUTING.md) · [Sécurité](SECURITY.md) · [Code de conduite](CODE_OF_CONDUCT.md)

## Ancienne version

Les dossiers `src/`, `supabase/` et `scripts/` à la racine, ainsi que les documents `docs/ARCHITECTURE.md`, `docs/data-model.md`, `docs/providers.md` et `docs/self-host.md`, décrivent l'ancienne application (Vite, Supabase Edge Functions, Smartlead). Elle n'est plus maintenue et ne doit pas être installée. Pour installer Jay Reach, suivez le [guide d'installation](docs/installation.md) et travaillez dans `v2/`.

## Signaler un bug ou proposer une idée

- **Bug** : [ouvrir une issue](https://github.com/Jayteam2025/jay-reach/issues/new?template=bug_report.yml)
- **Idée** : [ouvrir une issue](https://github.com/Jayteam2025/jay-reach/issues/new?template=feature_request.yml)
- **Sécurité** : jamais d'issue publique. Voir [SECURITY.md](SECURITY.md) pour signaler en privé.

## Contribuer

1. Lire [CONTRIBUTING.md](CONTRIBUTING.md).
2. Signer le CLA en commentaire de votre première PR.
3. Ouvrir une PR avec une description claire.
4. Relecture et fusion par un mainteneur.

## Licence

Jay Reach est publié sous **FSL-1.1-ALv2** (Functional Source License, bascule en Apache 2.0 deux ans après chaque publication). Texte complet : [`v2/LICENSE.md`](v2/LICENSE.md).

La FSL n'est pas une licence open source au sens de l'OSI : c'est une licence *fair source*. Le code est public, modifiable et utilisable librement, y compris commercialement pour votre propre prospection. La seule restriction : vous ne pouvez pas en faire un produit concurrent. Après deux ans, chaque version devient Apache 2.0, sans restriction.

## Édité par

[HEY JAY](https://jay-assistant.fr), Roubaix, France.

**Mainteneur principal** : [@Jeeiib](https://github.com/Jeeiib)
