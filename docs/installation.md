> **Français** | [English](installation.en.md)

# Installer et lancer Jay Reach

Ce guide s'adresse à une personne qui télécharge le dépôt depuis GitHub et veut installer Jay Reach seule, d'abord sur son poste, puis sur un serveur. Aucune connaissance préalable du projet n'est nécessaire. Comptez une demi-heure pour l'installation locale, hors téléchargement des images Docker.

Sommaire : 1. Ce que vous installez, 2. Prérequis, 3. Installation locale, 4. Brancher les fournisseurs, 5. Passer en production, 6. Variables d'environnement, 7. Dépannage, 8. Pour aller plus loin.

## 1. Ce que vous installez

Le produit actif se trouve dans le dossier `v2/`. Le dossier racine du dépôt contient une ancienne version (une application Vite et des fonctions Supabase) qui n'est plus maintenue : ne l'installez pas.

Jay Reach se compose de trois parties qui se parlent par la base de données :

```
  Navigateur
      |
      v
  Application web (apps/web, Next.js, port 3000)
      |                              ^
      v                              |
  Base de données Supabase  <----  Worker (apps/worker)
  (Postgres + Auth)                  le moteur : collecte des signaux, scoring,
                                     enrichissement, séquences, relève des réponses
```

- L'application web est ce que vous voyez : campagnes, contacts, réception, réglages.
- Le worker est le moteur. C'est un processus qui tourne en permanence. Sans lui, l'application s'affiche mais rien ne se collecte, ne se score et ne s'envoie.
- La base est un Supabase (Postgres, authentification). En local, la commande `supabase start` la crée pour vous.

Le dossier `v2/` contient aussi `packages/` (code partagé), `supabase/` (configuration, migrations et données de démonstration) et `deploy/vps/` (déploiement du worker sur un serveur avec Docker Compose).

## 2. Prérequis

| Outil | Version | Pourquoi |
|---|---|---|
| macOS ou Linux | | Sous Windows, utilisez WSL2 (voir l'encadré ci-dessous). |
| git | récent | Télécharger le dépôt. |
| Node.js | 22.12 ou plus (`v2/.nvmrc` indique 22.12) | Application web et worker. |
| pnpm | via corepack | Le dépôt fixe sa version (`packageManager` dans `v2/package.json`) : la commande `corepack enable` suffit. |
| Docker | récent, démarré | Fait tourner la base Supabase locale. |
| Supabase CLI | récent | Commande `supabase`. Sur macOS : `brew install supabase/tap/supabase`. Sur Linux, suivez [le guide officiel d'installation](https://supabase.com/docs/guides/local-development/cli/getting-started). |
| zip | | Les commandes `pnpm dev` et `pnpm build` fabriquent un paquet avec la commande système `zip`. Sur Debian ou Ubuntu : `sudo apt install zip`. Déjà présente sur macOS. |
| openssl | | Générer la clé de chiffrement (présent par défaut sur macOS et Linux). |

Windows : l'installation sous Windows natif n'est pas prise en charge. Elle échoue sur plusieurs points mesurés : pas de commande `zip`, le worker échoue sur un fichier de battement placé par défaut sous `/tmp`, et quelques tests échouent à cause des liens symboliques et des chemins. Installez WSL2 avec une distribution Ubuntu, puis suivez ce guide dans le terminal Ubuntu, avec Docker Desktop configuré pour WSL2.

## 3. Installation locale pas à pas

Toutes les commandes se lancent depuis le dossier `v2/`, sauf indication contraire.

### Étape 1. Télécharger le dépôt

```bash
git clone https://github.com/Jayteam2025/jay-reach.git
cd jay-reach/v2
```

### Étape 2. Installer les dépendances

```bash
corepack enable
pnpm install
```

À la fin, un avertissement sur des scripts de construction ignorés (`esbuild`, `sharp`) peut apparaître. Il est sans conséquence.

### Étape 3. Démarrer la base Supabase locale

Docker doit être lancé.

```bash
supabase start
```

Au premier lancement, les images Docker sont téléchargées (plusieurs minutes). La commande applique ensuite toutes les migrations du dossier `supabase/migrations`, dans l'ordre, puis charge `supabase/seed.sql`. Ce fichier contient des données de démonstration entièrement fictives, dont une organisation nommée « Atelier Démo SAS » (identifiant `d0000000-0000-4000-8000-000000000001`).

Quand elle se termine, la commande affiche les adresses locales (`supabase status` les réaffiche à tout moment) :

| Port | Service |
|---|---|
| 54321 | API Supabase |
| 54322 | Postgres |
| 54323 | Studio (interface d'administration de la base) |
| 54324 | Mailpit (boîte mail de test) |

Pour tout effacer et rejouer les migrations et les données de démonstration depuis zéro : `supabase db reset`.

### Étape 4. Créer le fichier de configuration

```bash
cp .env.example .env
```

Le fichier `.env` va à la racine de `v2/`, pas dans `apps/web`. L'application web et le worker le lisent tous les deux. Ouvrez-le et renseignez trois valeurs.

1. Affichez les clés locales :

   ```bash
   supabase status -o env
   ```

   Recopiez `ANON_KEY` dans `NEXT_PUBLIC_SUPABASE_ANON_KEY`, et `SERVICE_ROLE_KEY` dans `SUPABASE_SERVICE_ROLE_KEY`.

2. Générez la clé de chiffrement et collez-la dans `ENCRYPTION_KEY` :

   ```bash
   openssl rand -base64 32
   ```

Les autres valeurs du fichier conviennent déjà au mode local : `NEXT_PUBLIC_SUPABASE_URL` vaut `http://localhost:54321` et `DATABASE_URL` pointe sur le port 54322. Conservez la valeur de `ENCRYPTION_KEY` : si vous la perdez, les clés de fournisseurs que vous aurez enregistrées deviennent illisibles.

### Étape 5. Créer votre premier compte

L'application n'a pas d'écran d'inscription : elle ne propose que la connexion (`/login`). Un compte se crée par script, ou à la main (méthode B), et doit être rattaché à une organisation. Un compte sans organisation obtient une erreur 500 avec le message « Aucune organisation associée à cet utilisateur ».

En local, la base de démonstration contient déjà l'organisation « Atelier Démo SAS ». Remplacez l'adresse et le mot de passe par les vôtres (12 caractères minimum) :

**Méthode A, par le script fourni**

```bash
printf '%s' 'votre-mot-de-passe' | node --env-file=.env apps/worker/scripts/creer-compte.mjs vous@example.com d0000000-0000-4000-8000-000000000001 owner
```

Le script lit le mot de passe sur l'entrée standard (il n'apparaît donc pas dans la liste des processus). Il crée le compte par l'API d'administration de Supabase, déjà confirmé (aucun email de validation n'est nécessaire), puis le rattache à l'organisation indiquée avec le rôle demandé : `owner`, `admin`, `operator` ou `viewer`. Si l'adresse existe déjà, il réinitialise simplement son mot de passe. Il affiche `compte cree` (ou `compte existant : mot de passe reinitialise`), puis `membre de l organisation, role : owner`, puis l'identifiant du compte.

**Méthode B, à la main, sans script**

1. Ouvrez Studio sur http://localhost:54323, puis Authentication, Users, Add user, Create new user. Saisissez l'adresse et le mot de passe, et cochez Auto Confirm User.
2. Dans le SQL Editor de Studio, rattachez le compte à l'organisation :

   ```sql
   insert into public.memberships (organization_id, user_id, role)
   select 'd0000000-0000-4000-8000-000000000001', id, 'owner'
   from auth.users where email = 'vous@example.com';
   ```

### Étape 6. Lancer l'application et le worker

Premier terminal, depuis `v2/` :

```bash
pnpm dev
```

L'application démarre sur http://localhost:3000, qui redirige vers `/login`. Connectez-vous avec le compte de l'étape 5. Vous voyez le menu Aujourd'hui, Campagnes, Contacts, Réception, Réglages, et une carte « Démarrer Jay Reach » qui liste les branchements restant à faire. Au démarrage, Next.js peut signaler qu'il a déduit la racine du projet (« inferred your workspace root ») : c'est sans conséquence.

Second terminal, toujours depuis `v2/` :

```bash
pnpm --filter @jay-reach/worker dev
```

Le worker affiche `pg-boss démarré` quand il est prêt. Il démarre avec seulement `DATABASE_URL` et `ENCRYPTION_KEY`. Avec les données de démonstration, il écrit ensuite des lignes `[tick] ... ignorée` ou `FullEnrich non configuré ... job ignoré` : c'est normal tant qu'aucun fournisseur n'est branché. Laissez les deux terminaux ouverts.

Pour apprendre à utiliser Jay Reach (créer une campagne, valider les messages, lire les réponses), voir le [guide opérateur](../v2/docs/14-guide-operateur.md).

### Étape 7. Vérifier et arrêter

Pour contrôler que votre copie est saine, arrêtez d'abord `pnpm dev` (la construction et le serveur de développement écrivent dans le même dossier `.next`, et le serveur se met alors à renvoyer des erreurs) :

```bash
pnpm typecheck
pnpm test
pnpm build
```

Pour arrêter : `Ctrl+C` dans chaque terminal, puis `supabase stop` pour la base.

## 4. Brancher les fournisseurs

Jay Reach ne produit rien sans les services externes que vous choisissez de brancher. Chacun se paie et se configure chez son éditeur. Les clés se saisissent dans l'application : Réglages, Fournisseurs (une ligne par service). Elles sont chiffrées en base avec `ENCRYPTION_KEY` et propres à votre organisation. Les variables d'environnement équivalentes ne servent que de repli, quand aucune clé n'est enregistrée dans l'application.

| Fournisseur (nom affiché) | Rôle | Variable de repli |
|---|---|---|
| Anthropic (IA) | Scoring des signaux et rédaction des messages. C'est le seul modèle de langage pris en charge. | `ANTHROPIC_API_KEY` |
| SalesBlink (email) | Envoi des emails. | `SALESBLINK_API_KEY` |
| Microsoft 365 (relève des réponses) | Lecture directe des réponses dans les boîtes. Demande un identifiant de tenant, un identifiant client et un secret client. | `MS_GRAPH_TENANT_ID`, `MS_GRAPH_CLIENT_ID`, `MS_GRAPH_CLIENT_SECRET` |
| FullEnrich (enrichissement) | Coordonnées des personnes. | `FULLENRICH_API_KEY` |
| Dropcontact (enrichissement) | Coordonnées des personnes. | `DROPCONTACT_API_KEY` |
| Bouncer (vérification email) | Vérification des adresses. | `BOUNCER_API_KEY` |
| Reoon (vérification email) | Vérification des adresses. | `REOON_API_KEY` |
| France Travail (offres d'emploi) | Source de signaux. | `FRANCE_TRAVAIL_CLIENT_ID`, `FRANCE_TRAVAIL_CLIENT_SECRET` |
| Adzuna (offres d'emploi) | Source de signaux. | `ADZUNA_APP_ID`, `ADZUNA_APP_KEY` |
| Apify (offres LinkedIn) | Source de signaux. | `APIFY_TOKEN` |

Pour voir le moteur travailler de bout en bout, il faut au moins une source de signaux (France Travail, Adzuna ou Apify) ou une liste importée, Anthropic pour le scoring, un enrichisseur pour trouver les coordonnées, et SalesBlink pour envoyer. Les réglages de vérification des adresses se trouvent dans l'application ; consultez le guide opérateur pour leur détail. Les fournisseurs ne font rien tant que le worker n'est pas lancé et que la clé n'est pas enregistrée.

### LinkedIn (facultatif)

Le canal LinkedIn est désactivé par défaut. Quand on l'active, le worker pilote un navigateur dédié, installé sur le serveur, derrière un proxy résidentiel (variable `JAY_REACH_LINKEDIN=1` sur le worker). L'automatisation de LinkedIn contrevient aux conditions d'utilisation de LinkedIn : le risque pour votre compte est le vôtre. La mise en place est décrite dans la section « Le navigateur LinkedIn » de [deploy/vps/README.md](../v2/deploy/vps/README.md).

## 5. Passer en production

Cette section décrit le chemin standard. Les interfaces de Supabase et de Vercel évoluent : en cas d'écart sur un libellé ou une commande, leur documentation fait foi.

### 5.1 La base : un projet Supabase hébergé

1. Créez un projet sur supabase.com.
2. Depuis `v2/`, liez-le et appliquez les migrations (la référence du projet figure dans l'adresse de son tableau de bord) :

   ```bash
   supabase link --project-ref <ref-de-votre-projet>
   supabase db push
   ```

3. N'appliquez pas `supabase/seed.sql` en production : ce sont des données de démonstration.
4. Le dossier `supabase/migrations-differees/` contient des migrations volontairement exclues de `db push`, parce qu'elles suppriment un élément encore lu par un déploiement antérieur. Elles ne concernent pas une première installation ; si vous en avez besoin plus tard, lisez d'abord son `README.md`.
5. Dans le tableau de bord Supabase, section Authentication : fermez les inscriptions publiques, car par défaut l'API d'authentification accepte les inscriptions et le fichier `supabase/config.toml` ne les ferme pas pour un projet hébergé. Réglez aussi l'URL du site (Site URL) sur l'adresse publique de votre application.

### 5.2 L'organisation et le premier compte

Sans les données de démonstration, il faut d'abord créer l'organisation. Dans l'éditeur SQL du tableau de bord (ou avec `psql`) :

```sql
insert into public.organizations (name, slug, default_locale)
values ('Ma société', 'ma-societe', 'fr')
returning id;
```

Notez l'identifiant renvoyé. Le champ `default_locale` accepte `fr`, `en` ou `nl`. Cette insertion suffit : la table n'a pas d'autre colonne obligatoire et aucun déclencheur supplémentaire n'est attaché à la création d'une organisation. Créez ensuite le compte comme à l'étape 5, avec cet identifiant. Pour utiliser le script (méthode A), lancez-le depuis votre poste avec un fichier `.env` dont `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` et `DATABASE_URL` pointent sur le projet hébergé ; pour la méthode B, utilisez Authentication, Users du tableau de bord.

### 5.3 L'application web

Deux options.

- Sur un hôte Node : depuis `v2/`, `pnpm build` puis `pnpm --filter @jay-reach/web start`, derrière un serveur web qui fournit le HTTPS.
- Sur Vercel : importez le dépôt avec le dossier racine du projet `v2/apps/web`. Le fichier `v2/apps/web/vercel.json` porte déjà les commandes d'installation et de construction (elles remontent à la racine de `v2/`) ; le projet Vercel doit donc pouvoir lire les fichiers hors de son dossier racine.

Variables à poser côté web : `APP_URL` (l'adresse publique), `ENCRYPTION_KEY`, `DATABASE_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` et `SUPABASE_SERVICE_ROLE_KEY`. Le détail est en section 6.

### 5.4 Le worker

Le worker est un processus permanent, à héberger sur un serveur (une petite machine suffit). Deux règles :

- `ENCRYPTION_KEY` doit être strictement la même valeur que sur l'application web, sinon il ne peut pas lire les clés que vous y avez enregistrées.
- `DATABASE_URL` doit être une connexion directe ou le pooler Supabase en mode session (port 5432). N'utilisez jamais le pooler en mode transaction (port 6543) : pg-boss, la file de travaux du moteur, ne le supporte pas.

Le déploiement complet, avec Docker Compose, est décrit dans [v2/deploy/vps/README.md](../v2/deploy/vps/README.md). Le document [v2/apps/worker/DEPLOIEMENT.md](../v2/apps/worker/DEPLOIEMENT.md) explique la construction et le lancement manuels de l'image, mais son début décrit un mode où le moteur tourne dans des fonctions Vercel : pour un serveur permanent, suivez en priorité le guide `deploy/vps`.

## 6. Variables d'environnement

Toutes les variables sont documentées, une par une, dans [v2/.env.example](../v2/.env.example) : obligatoire ou facultative, qui la lit (application web ou worker), où trouver la valeur, valeur locale. Ce tableau ne reprend que les indispensables.

| Variable | Lue par | Où la trouver |
|---|---|---|
| `DATABASE_URL` | web, worker | Local : valeur du fichier d'exemple. Production : chaîne de connexion Postgres du projet Supabase (port 5432). |
| `ENCRYPTION_KEY` | web, worker | `openssl rand -base64 32` : exactement 32 octets, jamais une phrase libre. |
| `NEXT_PUBLIC_SUPABASE_URL` | web | Local : `http://localhost:54321`. Production : « Project URL » Supabase. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | web | Local : `ANON_KEY` de `supabase status -o env`. Production : clé publique (anon) du projet. |
| `SUPABASE_SERVICE_ROLE_KEY` | web, script de compte | Local : `SERVICE_ROLE_KEY` de `supabase status -o env`. Production : clé de service du projet. Secrète. |
| `APP_URL` | web, worker | Adresse publique de l'application. Obligatoire en production. |

Les autres variables sont facultatives : clés de repli des fournisseurs, cadences et plafonds du worker, LinkedIn, notifications push (`npx web-push generate-vapid-keys` génère la paire de clés), et `CRON_SECRET`. Ce dernier protège une route qui déclenche manuellement un tour du moteur depuis le web ; elle n'est pas nécessaire quand le worker tourne en permanence.

## 7. Dépannage

**`[package-extension] échec de la commande zip` au lancement de `pnpm dev` ou `pnpm build`.**
Cause : la commande `zip` n'est pas installée. Solution : `sudo apt install zip` sur Debian ou Ubuntu (déjà présente sur macOS).

**`supabase start` échoue sur les ports 54321 à 54324.**
Cause : un autre projet Supabase local tourne déjà. Solution : lancez `supabase stop` dans l'autre projet, ou changez les ports dans `v2/supabase/config.toml`, puis reportez les nouveaux ports dans votre `.env`.

**Page blanche ou erreur 500 avec « Aucune organisation associée à cet utilisateur ».**
Cause : votre compte n'est rattaché à aucune organisation. Solution : refaites l'étape 5 avec l'identifiant d'une organisation existante.

**Je ne trouve pas d'écran d'inscription.**
C'est normal : il n'y en a pas. Les comptes se créent par script ou à la main (étape 5).

**`docker compose up` ne donne rien sur http://localhost:3000.**
Ce n'est pas le chemin d'installation. Le fichier `v2/docker-compose.yml` ne lance qu'une base Postgres nue, sans authentification Supabase ni migrations, et ses deux conteneurs exécutent `pnpm install` en même temps dans le même dossier, ce qui les fait échouer. Suivez la section 3.

**Le worker échoue avec `ENOENT ... jay-reach-battement`.**
Cause : le fichier de battement du worker est placé par défaut sous `/tmp`, qui n'existe pas sous Windows natif. Solution : travaillez sous WSL2, ou définissez `HEARTBEAT_FILE` vers un chemin réel.

**Je ne retrouve pas les clés `anon` et `service_role`.**
Lancez `supabase status -o env` depuis `v2/` : `ANON_KEY` et `SERVICE_ROLE_KEY` y figurent.

**Les fournisseurs ne font rien.**
Vérifiez deux choses : les clés sont enregistrées dans Réglages, Fournisseurs (ou en variable de repli), et le worker tourne (`pnpm --filter @jay-reach/worker dev`, ou le service en production). L'application seule ne collecte, ne score et n'envoie rien.

## 8. Pour aller plus loin

- [Guide opérateur](../v2/docs/14-guide-operateur.md) : utiliser Jay Reach au quotidien.
- [Architecture](../v2/docs/01-architecture.md) : comment les parties s'articulent.
- [Déploiement du worker avec Docker Compose](../v2/deploy/vps/README.md) et [construction manuelle de l'image](../v2/apps/worker/DEPLOIEMENT.md).
- [Toutes les variables d'environnement](../v2/.env.example).
- [Contribuer au projet](../CONTRIBUTING.md).
