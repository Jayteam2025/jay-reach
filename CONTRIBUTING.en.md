> [Français](CONTRIBUTING.md) | **English**

# Contributing to Jay Reach

Thank you for your interest in Jay Reach! This document explains how to contribute to the project and the rules we follow.

## About Jay Reach

Jay Reach is a prospecting engine designed to run self-hosted. This repository is public and welcomes contributions from everyone to improve the product, fix bugs, and enrich documentation.

## Contributing Process

Any code change must go through a **Pull Request**:

1. **Never push directly to `main`** — create a feature or bugfix branch
2. **Open a PR** describing the change
3. **An admin of the project** (notably @Jeeiib) will review your changes
4. Once approved, your PR is merged to `main`

This approach ensures quality and traceability of all changes.

## How to Contribute

The repository is public. **Fork it, create a branch, and open a Pull Request.**

### Signing the CLA

The CLA (Contributor License Agreement) is automatically signed via a GitHub bot:

1. When you submit your first PR, a bot automatically comments with a link to [CLA.md](CLA.md).
2. Read the CLA document.
3. Post a comment on your PR containing exactly: `I have read the CLA Document and I hereby sign the CLA`
4. The check will pass and your PR can be reviewed. Subsequent PRs are automatically recognized.

## License Agreements

By contributing to Jay Reach, you agree that your contribution may be used under the **Functional Source License (FSL-1.1-ALv2)** described in the [v2/LICENSE.md](v2/LICENSE.md) file (in French).

The CLA allows us to relicense the project in the future if needed, while guaranteeing that your contribution will be credited and protected.

## Setting up your development environment

The active product lives in `v2/`. To install it (Node.js, pnpm, Docker, Supabase CLI, environment variables, first account), follow the [installation guide](docs/installation.en.md). **Never** commit secrets or API keys: the `.env` file is never versioned.

The `src/`, `supabase/` and `scripts/` folders at the root belong to the old application, which is no longer maintained: do not open feature PRs there.

## Before pushing: mandatory local checks

CI (the `v2-ci.yml` workflow) runs these four commands in `v2/`, in this order, after `pnpm install --frozen-lockfile`. They must pass on your machine before you push:

```bash
cd v2
pnpm lint        # ESLint
pnpm typecheck   # TypeScript, all packages
pnpm test        # unit tests (Vitest)
pnpm build       # packages, web application and worker
```

End-to-end journeys (Playwright, `pnpm --filter @jay-reach/web e2e`) only run in CI on manual trigger: a test database is required.

If a check fails, fix the problem locally. PRs with failing checks will not be merged.

## Commit conventions

- **In French or English** (pick whichever you're more comfortable with)
- **No emojis** in the message
- **No mention of AI tools** (e.g., "Claude", "ChatGPT") in the message
- Be descriptive about the **why**, not just the **what**

Examples:

```
# GOOD
fix: fix a prospecting ranking bug
docs: add Supabase configuration guide

# BAD
update code
fix: 123456
feat: done with Claude
```

## Tests and coverage

Tests (Vitest, in `v2/`) run with `pnpm test`:

```bash
cd v2
pnpm test
```

When you add a feature or fix a bug, **add corresponding tests**. A PR without tests is less likely to be approved.

## Security

- **Never commit secrets** (API keys, tokens, passwords)
- **RLS (Row-Level Security)** on all new tables
- **Zod validation** on all user inputs
- **HTTPS required** for external redirects
- Report vulnerabilities privately (see [SECURITY.en.md](SECURITY.en.md))

## Reporting a bug or suggesting a feature

Any bug discovery, feature request, or improvement must be submitted via a **GitHub Issue**:

1. Check [existing issues](https://github.com/Jayteam2025/jay-reach/issues) to avoid duplicates
2. Describe the problem or request clearly (context, steps, expected outcome)
3. A maintainer will respond and assign labels

## Questions and support

- **Bugs or feature ideas**: [open an Issue](https://github.com/Jayteam2025/jay-reach/issues/new)
- **Design or architecture questions**: discuss in a PR or Discussion
- **Security issues**: see [SECURITY.en.md](SECURITY.en.md) and report privately

## Licenses and attributions

All code in this repository is under Functional Source License (FSL-1.1-ALv2). See [v2/LICENSE.md](v2/LICENSE.md) (in French) for full details.

Thank you for contributing!

---

**Need help?** Ask a question in an Issue or PR, and a maintainer will respond.
