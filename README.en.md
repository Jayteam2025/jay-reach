> [Français](README.md) | **English**

# Jay Reach

A self-hosted, multichannel prospecting engine. It starts from a reason to write, not from a list to burn through.

Jay Reach detects what has just changed at your prospects (a hire, an appointment, a trade show appearance) or starts from your own lists, then runs a sequence that cites that reason: email and LinkedIn today, handwritten mail planned.

Your data stays with you. Your vendor accounts stay yours.

[![License: FSL-1.1-ALv2](https://img.shields.io/badge/License-FSL--1.1--ALv2-blue.svg)](v2/LICENSE.md) [![CI v2](https://github.com/Jayteam2025/jay-reach/actions/workflows/v2-ci.yml/badge.svg)](https://github.com/Jayteam2025/jay-reach/actions/workflows/v2-ci.yml)

The active product lives in the [`v2/`](v2/) folder. The other folders at the repository root belong to an older application: see [Old version](#old-version).

---

## How it works

```
detect or import  →  qualify  →  enrich  →  engage  →  reply
```

**Detect or import.** Connectors watch public sources (job postings, the public company directory, LinkedIn). Or you upload a file: sales directors in a vertical, contacts met at a trade show.

**Qualify.** Rules first, then a language model (Anthropic). Each company is tied to its legal identity.

**Enrich.** Company and contacts completed: emails found then verified, LinkedIn profiles.

**Engage.** An email and LinkedIn sequence, in French, English or Dutch depending on the contact. The first sends of a campaign can wait for a manual review, which is configurable.

**Reply.** A unified inbox: email replies are read directly from the mailbox, LinkedIn threads can be read in the application. A human reply takes the person out of the sequence.

## Quickstart

Requirements: Node.js 22.12 or later, pnpm (via `corepack enable`), Docker, Supabase CLI, `zip`. macOS or Linux; Windows through WSL2.

```bash
git clone https://github.com/Jayteam2025/jay-reach.git
cd jay-reach/v2
corepack enable && pnpm install
supabase start                       # local database, migrations and demo data
cp .env.example .env                 # fill in from `supabase status -o env`, and `openssl rand -base64 32` for ENCRYPTION_KEY
printf '%s' 'a-long-password' | node --env-file=.env apps/worker/scripts/creer-compte.mjs you@example.com d0000000-0000-4000-8000-000000000001 owner
pnpm dev                             # application on http://localhost:3000
pnpm --filter @jay-reach/worker dev  # background engine, in a second terminal
```

There is no sign-up screen: the first account is created with the script above, here attached to the demo organization loaded by `supabase start` (password of at least 12 characters). The step-by-step details (organization id, variables, first connections) are in the [installation guide](docs/installation.en.md).

## What you need

Jay Reach ships with no data and no sending quota. You plug in your own accounts.

| Need | Supported vendors | Required |
|---|---|---|
| Signal sources | France Travail, Adzuna, Apify; public company directory (no key); file import | No if you import your lists |
| Contact enrichment | FullEnrich, Dropcontact | Recommended |
| Address verification | Bouncer, Reoon | Recommended |
| Language model | Anthropic (the only supported language model) | Yes |
| Email sending | SalesBlink | If you use the email channel |
| Email replies | Microsoft Graph (direct mailbox reading) | Recommended |
| LinkedIn, collection and sending | The server's dedicated browser behind a residential proxy, no third-party vendor; adjustable caps | If you use the LinkedIn channel |

Planned, not yet available: handwritten mail (mail steps exist in the sequence, but no sending vendor is connected), automatic push to a CRM (only the CSV export of contacts exists), other language models (OpenAI, Ollama).

## Write a connector

```bash
pnpm reach:scaffold signal my-connector
```

Two functions to implement: `discover()` which streams events, and `normalize()` which turns them into signals. No change to the core is needed.

Guide (in French): [`v2/docs/03-sources.md`](v2/docs/03-sources.md)

## What Jay Reach is not

Not a CRM. Not a contact database to buy. Not a mass-sending tool: quotas and the blocking of incomplete messages are structural and cannot be switched off.

## Know before you use it

**You are the data controller.** Jay Reach is self-hosted: HEY JAY publishes the code and does not host, see or process any of your data. The GDPR obligations tied to your prospecting are yours. Jay Reach provides the tools to meet them: access, erasure, objection, automatic purge, register. See [`v2/docs/10-conformite.md`](v2/docs/10-conformite.md) (in French).

**The inbox only stores what concerns you.** A message where no participant matches a contact in your database is ignored and leaves no trace.

**LinkedIn automation breaches the platform's terms of use.** Jay Reach browses LinkedIn from your server, with your account and your session: there is no official API and no intermediary that would make this compliant. The risk of restriction or closure of the account is real and is yours. No setting removes it: the caps and the per-request trace are there to measure and contain it, not to cancel it. The only way not to take it is to connect no account: the channel then stays inactive.

---

## Documentation

The v2 documentation is only available in French.

- [Installation guide](docs/installation.en.md) ([Français](docs/installation.md))
- [Operator guide](v2/docs/14-guide-operateur.md) (in French): the application day to day
- [Deployment on a server](v2/deploy/vps/README.md) (in French)
- [Architecture](v2/docs/01-architecture.md) (in French)
- [Data model](v2/docs/02-data-model.md) (in French)
- [Sources and connectors](v2/docs/03-sources.md) (in French)
- [Compliance](v2/docs/10-conformite.md) (in French)
- [Contributing](CONTRIBUTING.en.md) · [Security](SECURITY.en.md) · [Code of conduct](CODE_OF_CONDUCT.en.md)

## Old version

The `src/`, `supabase/` and `scripts/` folders at the root, and the documents `docs/ARCHITECTURE.md`, `docs/data-model.md`, `docs/providers.md` and `docs/self-host.md`, describe the old application (Vite, Supabase Edge Functions, Smartlead). It is no longer maintained and must not be installed. To install Jay Reach, follow the [installation guide](docs/installation.en.md) and work in `v2/`.

## Report a bug or suggest an idea

- **Bug**: [open an issue](https://github.com/Jayteam2025/jay-reach/issues/new?template=bug_report.yml)
- **Idea**: [open an issue](https://github.com/Jayteam2025/jay-reach/issues/new?template=feature_request.yml)
- **Security**: never a public issue. See [SECURITY.en.md](SECURITY.en.md) to report privately.

## Contribute

1. Read [CONTRIBUTING.en.md](CONTRIBUTING.en.md).
2. Sign the CLA in a comment on your first PR.
3. Open a PR with a clear description.
4. Review and merge by a maintainer.

## License

Jay Reach is released under **FSL-1.1-ALv2** (Functional Source License, switching to Apache 2.0 two years after each release). Full text: [`v2/LICENSE.md`](v2/LICENSE.md) (in French).

The FSL is not an OSI open source license: it is a *fair source* license. The code is public, modifiable and free to use, including commercially for your own prospecting. The only restriction: you may not turn it into a competing product. After two years, each version becomes Apache 2.0, with no restriction.

## Published by

[HEY JAY](https://jay-assistant.fr), Roubaix, France.

**Main maintainer**: [@Jeeiib](https://github.com/Jeeiib)
