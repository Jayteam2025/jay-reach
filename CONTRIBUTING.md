> **Français** | [English](CONTRIBUTING.en.md)

# Contribuer à Jay Reach

Merci de votre intérêt pour Jay Reach ! Ce document explique comment contribuer au projet et les règles que nous suivons.

## À propos de Jay Reach

Jay Reach est un moteur de prospection conçu pour fonctionner en self-hosted. Ce dépôt est public et accueille les contributions de tous pour améliorer le produit, corriger des bugs et enrichir la documentation.

## Processus de contribution

Toute modification du code doit passer par une **Pull Request** :

1. **Jamais de push direct sur `main`** — créez une branche de feature ou bugfix
2. **Ouvrez une PR** en décrivant le changement
3. **Un admin du projet** (notamment @Jeeiib) reviendra vos changements
4. Une fois approuvée, votre PR est fusionnée sur `main`

Cette approche garantit la qualité et la traçabilité de tous les changements.

## Contribuer

Le dépôt est public. **Forkez-le, créez une branche, et ouvrez une Pull Request.**

### Signer le CLA

Le CLA (Contributor License Agreement) se signe automatiquement via un bot GitHub :

1. À la soumission de votre première PR, un bot commente automatiquement avec un lien vers [CLA.md](CLA.md).
2. Lisez le document CLA.
3. Postez un commentaire sur votre PR contenant exactement : `I have read the CLA Document and I hereby sign the CLA`
4. Le check passe au vert et votre PR peut être examinée. Les PR suivantes sont automatiquement reconnues.

## Accords de licence

En contribuant à Jay Reach, vous acceptez que votre contribution soit utilisée sous la **Functional Source License (FSL-1.1-ALv2)** décrite dans le fichier [v2/LICENSE.md](v2/LICENSE.md).

Le CLA nous permet de relicencier le projet à l'avenir si nécessaire, tout en vous garantissant que votre contribution sera créditée et protégée.

## Configuration de l'environnement de développement

Le produit actif vit dans `v2/`. Pour l'installer (Node.js, pnpm, Docker, Supabase CLI, variables d'environnement, premier compte), suivez le [guide d'installation](docs/installation.md). Ne commitez **jamais** de secrets ou de clés API : le fichier `.env` n'est jamais versionné.

Les dossiers `src/`, `supabase/` et `scripts/` à la racine appartiennent à l'ancienne application, qui n'est plus maintenue : n'y ouvrez pas de PR de fonctionnalité.

## Avant de pousser : checks locaux obligatoires

La CI (workflow `v2-ci.yml`) lance ces quatre commandes dans `v2/`, dans cet ordre, après `pnpm install --frozen-lockfile`. Elles doivent passer sur votre machine avant de pousser :

```bash
cd v2
pnpm lint        # ESLint
pnpm typecheck   # TypeScript, tous les paquets
pnpm test        # tests unitaires (Vitest)
pnpm build       # paquets, application web et moteur
```

Les parcours de bout en bout (Playwright, `pnpm --filter @jay-reach/web e2e`) ne tournent en CI que sur déclenchement manuel : une base de test est nécessaire.

Si un check échoue, corrigez le problème localement. Les PRs avec checks échoués ne seront pas fusionnées.

## Conventions de commit

- **En français** (ou anglais si vous êtes plus à l'aise)
- **Pas d'emoji** dans le message
- **Pas de mention d'outils IA** (ex: "Claude", "ChatGPT") dans le message
- Soyez descriptif sur le **pourquoi**, pas juste le **quoi**

Exemples :

```
# BON
fix: correction d'un bug de classement en prospecton
docs: ajouter le guide de configuration Supabase

# MAUVAIS
update code
fix: 123456
feat: fait avec Claude
```

## Tests et couverture

Les tests (Vitest, dans `v2/`) se lancent avec `pnpm test` :

```bash
cd v2
pnpm test
```

Quand vous ajoutez une feature ou corriger un bug, **ajoutez des tests** correspondants. Une PR sans tests est moins probable d'être approuvée.

## Sécurité

- **Jamais de secret commité** (clés API, tokens, mots de passe)
- **RLS (Row-Level Security)** sur toute nouvelle table
- **Validation Zod** sur tous les inputs utilisateur
- **HTTPS obligatoire** pour les redirections externes
- Signalez les vulnérabilités en privé (voir [SECURITY.md](SECURITY.md))

## Signaler un bug ou proposer une feature

Toute découverte de bug, demande de feature ou amélioration doit passer par une **Issue GitHub** :

1. Consultez les [issues existantes](https://github.com/Jayteam2025/jay-reach/issues) pour éviter les doublons
2. Décrivez le problème ou la demande de manière claire (contexte, étapes, résultat attendu)
3. Un mainteneur vous répondra et assignera des labels

## Questions et support

- **Bugs ou idées de features** : [ouvrez une Issue](https://github.com/Jayteam2025/jay-reach/issues/new)
- **Questions de design ou architecture** : discutez dans une PR ou une Discussion
- **Problèmes de sécurité** : consultez [SECURITY.md](SECURITY.md) et reportez en privé

## Licences et attributions

Tout le code du dépôt est sous Functional Source License (FSL-1.1-ALv2). Consultez [v2/LICENSE.md](v2/LICENSE.md) pour les détails complets.

Merci de contribuer !

---

**Besoin d'aide ?** Posez une question dans une Issue ou une PR, et un mainteneur vous répondra.
