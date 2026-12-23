# Jay Reach

Moteur de prospection multicanale (email et LinkedIn), self-hosted. Dépôt **public**.

Le produit actif est dans `v2/` (monorepo pnpm : Next.js, worker pg-boss, Supabase). La racine (`src/`, `supabase/`,
`scripts/`) est l'ancienne application, non maintenue.

**Avant de travailler dans `v2/`, lire [v2/CLAUDE.md](v2/CLAUDE.md)** : ses règles non négociables s'appliquent.

## Commandes (depuis `v2/`)

```bash
pnpm install --frozen-lockfile
pnpm lint && pnpm typecheck && pnpm test && pnpm build
pnpm dev                              # application, port 3000
pnpm --filter @jay-reach/worker dev   # moteur
node ../scripts/check-donnees-publiques.mjs
```

## Pièges

- Dépôt public : aucun nom, e-mail, identifiant, adresse de serveur ni chemin réel, même dans un test.
- Ne pas lancer `pnpm build` pendant `pnpm dev`.
- Les tests du worker utilisent un faux Postgres : une requête modifiée se prouve avec `v2/test/pg-verify/`.
- Jamais d'envoi réel ni d'appel payant pour essayer.

## Préférences

- Français avec les accents. Pas d'emojis dans le code.
- Commits sans aucune mention de Claude, sans Co-Authored-By.
- PR rédigées à la première personne.

## Lire ensuite

- Vérifier un changement : skill `verify` (`.claude/skills/verify/SKILL.md`)
- [Produit](docs/PRODUCT.md) · [Interface](docs/DESIGN.md) · [Modèle de menace](docs/SECURITY.md)
- [Contribuer](CONTRIBUTING.md) · [Installation](docs/installation.md)

## À confirmer par JB

- Langue des commits : `v2/CLAUDE.md` dit anglais, `CONTRIBUTING.md` et l'historique disent français.
