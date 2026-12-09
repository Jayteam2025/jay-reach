> [Français](installation.md) | **English**

# Install and run Jay Reach

This guide is for someone who downloads the repository from GitHub and wants to install Jay Reach alone, first on their own machine and then on a server. No prior knowledge of the project is needed. Allow half an hour for the local installation, not counting the Docker image downloads.

Contents: 1. What you are installing, 2. Prerequisites, 3. Local installation, 4. Connecting providers, 5. Going to production, 6. Environment variables, 7. Troubleshooting, 8. Going further.

## 1. What you are installing

The active product lives in the `v2/` folder. The repository root contains an older version (a Vite application and Supabase functions) that is no longer maintained: do not install it.

Jay Reach has three parts that talk to each other through the database:

```
  Browser
      |
      v
  Web application (apps/web, Next.js, port 3000)
      |                              ^
      v                              |
  Supabase database  <----------  Worker (apps/worker)
  (Postgres + Auth)                  the engine: signal collection, scoring,
                                     enrichment, sequences, reply polling
```

- The web application is what you see: campaigns, contacts, inbox, settings.
- The worker is the engine. It is a process that runs permanently. Without it the application displays, but nothing is collected, scored or sent.
- The database is a Supabase instance (Postgres, authentication). Locally, the `supabase start` command creates it for you.

The `v2/` folder also holds `packages/` (shared code), `supabase/` (configuration, migrations and demo data) and `deploy/vps/` (deploying the worker on a server with Docker Compose).

## 2. Prerequisites

| Tool | Version | Why |
|---|---|---|
| macOS or Linux | | On Windows, use WSL2 (see the note below). |
| git | recent | Download the repository. |
| Node.js | 22.12 or later (`v2/.nvmrc` says 22.12) | Web application and worker. |
| pnpm | through corepack | The repository pins its version (`packageManager` in `v2/package.json`): running `corepack enable` is enough. |
| Docker | recent, running | Runs the local Supabase database. |
| Supabase CLI | recent | The `supabase` command. On macOS: `brew install supabase/tap/supabase`. On Linux, follow [the official installation guide](https://supabase.com/docs/guides/local-development/cli/getting-started). |
| zip | | `pnpm dev` and `pnpm build` build a package with the system `zip` command. On Debian or Ubuntu: `sudo apt install zip`. Already present on macOS. |
| openssl | | Generate the encryption key (present by default on macOS and Linux). |

Windows: installing on native Windows is not supported. It fails on several measured points: no `zip` command, the worker fails on a heartbeat file placed under `/tmp` by default, and a few tests fail because of symbolic links and paths. Install WSL2 with an Ubuntu distribution, then follow this guide in the Ubuntu terminal, with Docker Desktop configured for WSL2.

## 3. Local installation, step by step

Run every command from the `v2/` folder unless stated otherwise.

### Step 1. Download the repository

```bash
git clone https://github.com/Jayteam2025/jay-reach.git
cd jay-reach/v2
```

### Step 2. Install the dependencies

```bash
corepack enable
pnpm install
```

At the end, a warning about ignored build scripts (`esbuild`, `sharp`) may appear. It is harmless.

### Step 3. Start the local Supabase database

Docker must be running.

```bash
supabase start
```

On the first run, the Docker images are downloaded (several minutes). The command then applies every migration in the `supabase/migrations` folder, in order, and loads `supabase/seed.sql`. That file holds entirely fictional demo data, including an organization named "Atelier Démo SAS" (identifier `d0000000-0000-4000-8000-000000000001`).

When it finishes, the command prints the local addresses (`supabase status` prints them again at any time):

| Port | Service |
|---|---|
| 54321 | Supabase API |
| 54322 | Postgres |
| 54323 | Studio (database administration interface) |
| 54324 | Mailpit (test mailbox) |

To wipe everything and replay the migrations and demo data from scratch: `supabase db reset`.

### Step 4. Create the configuration file

```bash
cp .env.example .env
```

The `.env` file goes at the root of `v2/`, not in `apps/web`. Both the web application and the worker read it. Open it and fill in three values.

1. Print the local keys:

   ```bash
   supabase status -o env
   ```

   Copy `ANON_KEY` into `NEXT_PUBLIC_SUPABASE_ANON_KEY`, and `SERVICE_ROLE_KEY` into `SUPABASE_SERVICE_ROLE_KEY`.

2. Generate the encryption key and paste it into `ENCRYPTION_KEY`:

   ```bash
   openssl rand -base64 32
   ```

The other values in the file already suit local mode: `NEXT_PUBLIC_SUPABASE_URL` is `http://localhost:54321` and `DATABASE_URL` points to port 54322. Keep the value of `ENCRYPTION_KEY`: if you lose it, the provider keys you have saved become unreadable.

### Step 5. Create your first account

The application has no sign-up screen: it only offers login (`/login`). An account is created by script, or by hand (method B), and must be attached to an organization. An account with no organization gets a 500 error with the message "Aucune organisation associée à cet utilisateur" (no organization is associated with this user).

Locally, the demo database already contains the organization "Atelier Démo SAS". Replace the address and password with your own (12 characters minimum):

**Method A, with the provided script**

```bash
printf '%s' 'your-password' | node --env-file=.env apps/worker/scripts/creer-compte.mjs you@example.com d0000000-0000-4000-8000-000000000001 owner
```

The script reads the password from standard input (so it does not show in the process list). It creates the account through the Supabase administration API, already confirmed (no validation email is needed), then attaches it to the given organization with the requested role: `owner`, `admin`, `operator` or `viewer`. If the address already exists, it simply resets its password. It prints `compte cree` (or `compte existant : mot de passe reinitialise`), then `membre de l organisation, role : owner`, then the account identifier.

**Method B, by hand, without the script**

1. Open Studio at http://localhost:54323, then Authentication, Users, Add user, Create new user. Enter the address and password, and tick Auto Confirm User.
2. In Studio's SQL Editor, attach the account to the organization:

   ```sql
   insert into public.memberships (organization_id, user_id, role)
   select 'd0000000-0000-4000-8000-000000000001', id, 'owner'
   from auth.users where email = 'you@example.com';
   ```

### Step 6. Start the application and the worker

First terminal, from `v2/`:

```bash
pnpm dev
```

The application starts on http://localhost:3000, which redirects to `/login`. Log in with the account from step 5. You see the menu Aujourd'hui (Today), Campagnes, Contacts, Réception (Inbox), Réglages (Settings), and a card "Démarrer Jay Reach" that lists the connections still to be made. At startup, Next.js may report that it inferred the workspace root ("inferred your workspace root"): this is harmless.

Second terminal, again from `v2/`:

```bash
pnpm --filter @jay-reach/worker dev
```

The worker prints `pg-boss démarré` when it is ready. It starts with only `DATABASE_URL` and `ENCRYPTION_KEY`. With the demo data, it then writes lines such as `[tick] ... ignorée` or `FullEnrich non configuré ... job ignoré`: this is normal while no provider is connected. Keep both terminals open.

To learn how to use Jay Reach (create a campaign, approve messages, read replies), see the [operator guide](../v2/docs/14-guide-operateur.md) (in French).

### Step 7. Check and stop

To check that your copy is healthy, first stop `pnpm dev` (the build and the development server write to the same `.next` folder, and the server then starts returning errors):

```bash
pnpm typecheck
pnpm test
pnpm build
```

To stop: `Ctrl+C` in each terminal, then `supabase stop` for the database.

## 4. Connecting providers

Jay Reach produces nothing without the external services you choose to connect. Each one is paid for and configured with its own vendor. Keys are entered in the application: Réglages (Settings), Fournisseurs (Providers), one line per service. They are encrypted in the database with `ENCRYPTION_KEY` and are specific to your organization. The matching environment variables are only a fallback, used when no key is saved in the application.

| Provider (displayed name) | Role | Fallback variable |
|---|---|---|
| Anthropic (IA) | Signal scoring and message writing. It is the only language model supported. | `ANTHROPIC_API_KEY` |
| SalesBlink (email) | Sending emails. | `SALESBLINK_API_KEY` |
| Microsoft 365 (relève des réponses) | Reading replies directly in mailboxes. Needs a tenant identifier, a client identifier and a client secret. | `MS_GRAPH_TENANT_ID`, `MS_GRAPH_CLIENT_ID`, `MS_GRAPH_CLIENT_SECRET` |
| FullEnrich (enrichissement) | Contact details of people. | `FULLENRICH_API_KEY` |
| Dropcontact (enrichissement) | Contact details of people. | `DROPCONTACT_API_KEY` |
| Bouncer (vérification email) | Address verification. | `BOUNCER_API_KEY` |
| Reoon (vérification email) | Address verification. | `REOON_API_KEY` |
| France Travail (offres d'emploi) | Signal source. | `FRANCE_TRAVAIL_CLIENT_ID`, `FRANCE_TRAVAIL_CLIENT_SECRET` |
| Adzuna (offres d'emploi) | Signal source. | `ADZUNA_APP_ID`, `ADZUNA_APP_KEY` |
| Apify (offres LinkedIn) | Signal source. | `APIFY_TOKEN` |

To see the engine work end to end, you need at least one signal source (France Travail, Adzuna or Apify) or an imported list, Anthropic for scoring, an enricher to find contact details, and SalesBlink to send. The address verification settings are in the application; see the operator guide for their detail. Providers do nothing until the worker is running and the key is saved.

### LinkedIn (optional)

The LinkedIn channel is off by default. When enabled, the worker drives a dedicated browser, installed on the server, behind a residential proxy (variable `JAY_REACH_LINKEDIN=1` on the worker). Automating LinkedIn breaches LinkedIn's terms of use: the risk to your account is yours. Setup is described in the section "Le navigateur LinkedIn" of [deploy/vps/README.md](../v2/deploy/vps/README.md) (in French).

## 5. Going to production

This section describes the standard path. The Supabase and Vercel interfaces change over time: if a label or command differs, their documentation prevails.

### 5.1 The database: a hosted Supabase project

1. Create a project on supabase.com.
2. From `v2/`, link it and apply the migrations (the project reference is in the address of its dashboard):

   ```bash
   supabase link --project-ref <ref-de-votre-projet>
   supabase db push
   ```

3. Do not apply `supabase/seed.sql` in production: it is demo data.
4. The `supabase/migrations-differees/` folder holds migrations deliberately left out of `db push`, because they remove something still read by an earlier deployment. They do not apply to a first installation; if you need one later, read its `README.md` first.
5. In the Supabase dashboard, Authentication section: turn off public sign-ups, because by default the authentication API accepts sign-ups and `supabase/config.toml` does not close them for a hosted project. Also set the Site URL to the public address of your application.

### 5.2 The organization and the first account

Without the demo data, you must first create the organization. In the dashboard SQL editor (or with `psql`):

```sql
insert into public.organizations (name, slug, default_locale)
values ('Ma société', 'ma-societe', 'fr')
returning id;
```

Note the returned identifier. The `default_locale` field is the organization's default language (`fr`, `en` or `nl`). This insert is enough: the table has no other mandatory column and no extra trigger is attached to creating an organization. Then create the account as in step 5, with that identifier. To use the script (method A), run it from your machine with a `.env` file whose `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and `DATABASE_URL` point to the hosted project; for method B, use Authentication, Users in the dashboard.

### 5.3 The web application

Two options.

- On a Node host: from `v2/`, `pnpm build` then `pnpm --filter @jay-reach/web start`, behind a web server that provides HTTPS.
- On Vercel: import the repository with the project root directory set to `v2/apps/web`. The `v2/apps/web/vercel.json` file already carries the install and build commands (they go up to the root of `v2/`); the Vercel project must therefore be able to read files outside its root directory.

Variables to set on the web side: `APP_URL` (the public address), `ENCRYPTION_KEY`, `DATABASE_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY`. Details are in section 6.

### 5.4 The worker

The worker is a permanent process, to host on a server (a small machine is enough). Two rules:

- `ENCRYPTION_KEY` must be exactly the same value as on the web application, otherwise it cannot read the keys you saved there.
- `DATABASE_URL` must be a direct connection or the Supabase pooler in session mode (port 5432). Never use the pooler in transaction mode (port 6543): pg-boss, the engine's job queue, does not support it.

The full deployment with Docker Compose is described in [v2/deploy/vps/README.md](../v2/deploy/vps/README.md) (in French). The document [v2/apps/worker/DEPLOIEMENT.md](../v2/apps/worker/DEPLOIEMENT.md) explains how to build and run the image by hand, but its beginning describes a mode where the engine runs inside Vercel functions: for a permanent server, follow the `deploy/vps` guide first.

## 6. Environment variables

Every variable is documented, one by one, in [v2/.env.example](../v2/.env.example): mandatory or optional, who reads it (web application or worker), where to find the value, local value. This table only repeats the essential ones.

| Variable | Read by | Where to find it |
|---|---|---|
| `DATABASE_URL` | web, worker | Local: the value in the example file. Production: Postgres connection string of the Supabase project (port 5432). |
| `ENCRYPTION_KEY` | web, worker | `openssl rand -base64 32`: exactly 32 bytes, never a free-form phrase. |
| `NEXT_PUBLIC_SUPABASE_URL` | web | Local: `http://localhost:54321`. Production: the Supabase "Project URL". |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | web | Local: `ANON_KEY` from `supabase status -o env`. Production: the project's public (anon) key. |
| `SUPABASE_SERVICE_ROLE_KEY` | web, account script | Local: `SERVICE_ROLE_KEY` from `supabase status -o env`. Production: the project's service key. Secret. |
| `APP_URL` | web, worker | Public address of the application. Mandatory in production. |

The other variables are optional: fallback provider keys, worker cadences and caps, LinkedIn, push notifications (`npx web-push generate-vapid-keys` generates the key pair), and `CRON_SECRET`. The latter protects a route that manually triggers one engine run from the web; it is not needed when the worker runs permanently.

## 7. Troubleshooting

**`[package-extension] échec de la commande zip` when running `pnpm dev` or `pnpm build`.**
Cause: the `zip` command is not installed. Fix: `sudo apt install zip` on Debian or Ubuntu (already present on macOS).

**`supabase start` fails on ports 54321 to 54324.**
Cause: another local Supabase project is already running. Fix: run `supabase stop` in the other project, or change the ports in `v2/supabase/config.toml`, then update your `.env` with the new ports.

**Blank page or 500 error with "Aucune organisation associée à cet utilisateur".**
Cause: your account is not attached to any organization. Fix: redo step 5 with the identifier of an existing organization.

**I cannot find a sign-up screen.**
This is normal: there is none. Accounts are created by script or by hand (step 5).

**`docker compose up` shows nothing on http://localhost:3000.**
It is not the installation path. The `v2/docker-compose.yml` file only starts a bare Postgres database, with no Supabase authentication and no migrations, and its two containers run `pnpm install` at the same time in the same folder, which makes them fail. Follow section 3.

**The worker fails with `ENOENT ... jay-reach-battement`.**
Cause: the worker's heartbeat file is placed under `/tmp` by default, which does not exist on native Windows. Fix: work under WSL2, or set `HEARTBEAT_FILE` to a real path.

**I cannot find the `anon` and `service_role` keys.**
Run `supabase status -o env` from `v2/`: `ANON_KEY` and `SERVICE_ROLE_KEY` are listed there.

**Providers do nothing.**
Check two things: the keys are saved in Réglages, Fournisseurs (or set as fallback variables), and the worker is running (`pnpm --filter @jay-reach/worker dev`, or the service in production). The application alone does not collect, score or send anything.

## 8. Going further

- [Operator guide](../v2/docs/14-guide-operateur.md) (French): using Jay Reach day to day.
- [Architecture](../v2/docs/01-architecture.md) (French): how the parts fit together.
- [Worker deployment with Docker Compose](../v2/deploy/vps/README.md) and [manual image build](../v2/apps/worker/DEPLOIEMENT.md).
- [All environment variables](../v2/.env.example).
- [Contributing](../CONTRIBUTING.en.md).
