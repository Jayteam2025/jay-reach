# Jay Reach v2

Le produit actif : un moteur de prospection multicanale, self-hosted, en monorepo pnpm.

- Présentation, prérequis et avertissements : [`../README.md`](../README.md)
- Installation : [`../docs/installation.md`](../docs/installation.md)
- Utilisation au quotidien : [`docs/14-guide-operateur.md`](docs/14-guide-operateur.md)
- Déploiement sur un serveur : [`deploy/vps/README.md`](deploy/vps/README.md)

## Plan du dossier

| Dossier | Contenu |
|---|---|
| `apps/web` | Application Next.js (interface, actions serveur, parcours Playwright) |
| `apps/worker` | Moteur permanent : sources, scoring, enrichissement, séquenceur, relève des réponses, navigateur LinkedIn |
| `apps/extension` | Extension navigateur LinkedIn (gelée, ne pilote plus rien) |
| `packages/core` | Règles métier partagées : séquenceur, scoring, contrats |
| `packages/db` | Types de la base de données |
| `packages/i18n` | Messages de l'interface en français, anglais et néerlandais |
| `packages/providers` | Tous les fournisseurs externes derrière des interfaces, et leur catalogue |
| `packages/ui` | Composants d'interface partagés |
| `supabase/` | Configuration, migrations et données de démonstration |
| `deploy/vps/` | Déploiement sur un serveur |
| `docs/` | Documentation du produit, en français |
| `scripts/` | Scripts du monorepo : création d'un connecteur, empaquetage de l'extension |

## Commandes

À lancer depuis `v2/` :

```bash
pnpm dev                                    # application web
pnpm build                                  # paquets, application et moteur
pnpm typecheck                              # types de tous les paquets
pnpm lint                                   # ESLint
pnpm test                                   # tests unitaires (Vitest)
pnpm reach:scaffold signal mon-connecteur   # squelette d'un connecteur
pnpm package:extension                      # archive de l'extension
```

## Écrire un connecteur

```bash
pnpm reach:scaffold signal mon-connecteur
```

Deux fonctions à implémenter : `discover()` qui streame les événements, `normalize()` qui les transforme en signaux. Aucune modification du cœur nécessaire.

Guide : [`docs/03-sources.md`](docs/03-sources.md)

## Licence

FSL-1.1-ALv2, bascule en Apache 2.0 deux ans après chaque publication. Voir [`LICENSE.md`](LICENSE.md).
