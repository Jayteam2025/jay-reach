---
name: verify
description: À utiliser après toute modification de Jay Reach, avant de dire qu'un changement marche, de commiter ou d'ouvrir une PR. Dit quoi installer, quels contrôles lancer selon ce qui a changé, comment lancer l'application et quels parcours regarder.
---

# Vérifier un changement

Le produit actif est dans `v2/`. La racine (`src/`, `supabase/`, `scripts/`) est l'ancienne application, non maintenue.
Toutes les commandes se lancent depuis `v2/`, sauf mention.

## Installer

Node 22.12 ou plus, pnpm (`corepack enable`), `zip`. Docker et Supabase CLI pour la base.

```bash
cd v2 && pnpm install --frozen-lockfile
```

## Choisir les contrôles

| Ce qui a changé | À lancer |
|---|---|
| Documentation seule | `node scripts/check-donnees-publiques.mjs` (racine) |
| Code TypeScript de `v2/` | `pnpm lint`, `pnpm typecheck`, `pnpm test`, puis `pnpm build` |
| SQL, requêtes du worker, séquenceur, quotas | en plus, le harnais concerné de `test/pg-verify/` |
| Migration ou règle d'accès | en plus, `bash test/pg-verify/run.sh` (isolation entre organisations) |
| Écran | en plus, l'application lancée et le parcours ci-dessous |
| Ancienne application (racine) | `pnpm lint`, `typecheck`, `build`, `test:run`, `check:hardcodes` à la racine |

Toujours, avant une PR : `node scripts/check-donnees-publiques.mjs` à la racine (le dépôt est public).

- Un seul test : `pnpm vitest run <chemin>`.
- Tous les harnais : `bash test/pg-verify/tous.sh` (long, un Postgres par script). Un seul : `SEUL=<motif>`.
- La CI (`v2-ci.yml`) ne joue ni les harnais ni les parcours Playwright : une CI verte ne prouve rien sur le SQL.

## Lancer en local

```bash
supabase start                      # base, migrations, données de démonstration
cp .env.example .env                # remplir avec `supabase status -o env` et `openssl rand -base64 32`
printf '%s' 'mot-de-passe-de-test' | node --env-file=.env apps/worker/scripts/creer-compte.mjs vous@example.com d0000000-0000-4000-8000-000000000001 owner
pnpm dev                            # http://localhost:3000
pnpm --filter @jay-reach/worker dev # moteur, second terminal
```

Sans `.env`, `next dev` démarre mais seule `/login` répond (200) ; `/api/health` répond 503 et `/` répond 500.

## Parcours à contrôler

| Parcours | Résultat attendu |
|---|---|
| `GET /api/health` avec la base | 200 |
| Ouvrir `/` sans session | redirection vers `/login` |
| Connexion avec le compte créé | accueil de l'organisation de démonstration |
| Créer une campagne et l'enregistrer en brouillon | elle apparaît dans la liste, et reste après rechargement |
| Onglets d'une campagne (séquence, sources, contacts, file, réglages) | chaque réglage modifié est relu après rechargement |
| Réception, fiche contact, Réglages | pas d'erreur serveur dans la console |
| Changer de langue (fr, en, nl) | aucune clé de traduction visible |

Automatisé : `pnpm --filter @jay-reach/web e2e:install` puis `e2e` (port 3100, `SALESBLINK_FAKE=1`). Il faut
`E2E_EMAIL` et `E2E_PASSWORD` d'un compte de test (fixture `apps/web/e2e/fixtures/organisation-test.sql`).

## Cas limites propres au projet

- Une variable de message non résolue bloque l'envoi.
- Un job rejoué ne produit jamais un second envoi.
- Une réponse humaine sort la personne de la séquence et notifie.
- Une requête du worker ne traverse jamais une organisation (il contourne la RLS).
- Un message dont aucun participant n'est un contact connu n'est pas stocké.
- Quotas et fenêtres d'envoi : tester les bornes de journée et le fuseau.

## Ce qui ne peut pas être vérifié ici

- Envoi email, enrichissement, vérification, scoring réels : clés des fournisseurs et dépense réelle.
- Canal LinkedIn : compte, session et proxy résidentiel. Ne jamais l'essayer sans accord de JB.
- Lecture des réponses Microsoft Graph : boîte réelle.
- Déploiement (`deploy/vps/`) et base hébergée : hors périmètre.

Sans secret, un Linux dans le cloud fait installation, lint, typecheck, tests et build. La base et les harnais
exigent Docker. Aucun contrôle n'exige un Mac.

## Pièges connus

- Ne pas lancer `pnpm build` pendant `pnpm dev` : les deux écrivent dans `apps/web/.next` (pages sans CSS, erreurs 500).
- `next build` télécharge les polices Google : un échec `ETIMEDOUT` vient du réseau, pas du code.
- Les tests unitaires du worker utilisent un faux pool Postgres : ils prouvent le texte d'une requête, pas son résultat.
  Une requête modifiée se prouve sur un vrai Postgres.
- Une fixture doit avoir la forme réelle : `pg` rend des `Date`, pas des chaînes.
- Les harnais passent par esbuild et vitest non : un cycle d'imports peut ne rougir que dans vitest. Lancer les deux.
- `ON CONFLICT` sur un index partiel : le prédicat de l'instruction doit suivre celui de l'index.
- `revoke ... from anon` ne retire rien si le droit vient de `PUBLIC` : révoquer `public, anon, authenticated`.
- Une vue filtrée par `auth.uid()` lue depuis le pool du worker rend zéro ligne, sans erreur.
- `gitleaks` scanne toutes les branches récupérées : un secret sur une autre branche fait rougir la PR.

## Windows natif (utiliser WSL2)

- `pnpm build` et `pnpm dev` échouent sans la commande `zip` (empaquetage de l'extension). Contournement pour le build :
  `npx next build` dans `apps/web` après avoir construit les paquets.
- 5 tests rouges connus : 4 dans `apps/worker/src/linkedin/entrypoint.test.ts` (liens symboliques interdits) et 1 dans
  `packages/core/src/inbox/appelants-notifient.test.ts` (chemins avec des antislashs).
