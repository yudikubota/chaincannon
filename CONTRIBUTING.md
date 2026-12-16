# Contributing to ChainCannon

## Get started

For development, install Node.js 22 LTS, version 22.12.0 or newer, and enable Corepack. Install [Foundry](https://book.getfoundry.sh/getting-started/installation) if you plan to run e2e tests; `anvil` and `forge` must be on your `PATH`.

```bash
git clone https://github.com/yudikubota/chaincannon.git
cd chaincannon
corepack enable
pnpm install --frozen-lockfile
pnpm check
```

The published library supports Node.js 20.3.0+, but the installed Vite 8 test tooling requires Node 20.19+ or 22.12+. CI tests current releases of Node 20, 22 and 24.

`pnpm check` runs Biome, builds core, then runs TypeScript checks and unit tests in both packages. Core must be built before bench typechecking because bench imports its published declarations; the command also works after removing package `dist` directories. The lockfile and root `packageManager` field select pnpm 9.15.9 through Corepack.

To run the core and bench e2e suites against local Anvil nodes, first build the packages. Their test setup starts and stops Anvil for you:

```bash
pnpm build
pnpm -C packages/core test:e2e
pnpm -C packages/bench test:e2e
```

The opt-in manual smoke test spends gas on zero-value self-transfers. Export `CHAINCANNON_RPC_URLS`, `CHAINCANNON_PRIVATE_KEYS`, and `CHAINCANNON_CHAIN_ID`, then run:

```bash
pnpm -C packages/core smoke
```

`CHAINCANNON_TX_COUNT` defaults to 20. Chain 1 requires `CHAINCANNON_ALLOW_MAINNET=1`. Exported environment variables work on every supported Node version. With Node 20.6 or newer, the launcher also reads an optional `packages/core/.env` using `--env-file`. Node 20.3–20.5 ignores that file with a notice; export the variables instead.

Other useful checks are `pnpm check:docs` for compiled examples and `pnpm check:pack` for the contents of the core npm package. Use `pnpm lint:fix` to format package code. TypeScript is strict; use `.js` import extensions, named exports, and `bigint` for wei and gas amounts. Explain any new dependency in your pull request.

## Pull requests

Open a branch from `main`, include tests for public API changes, and run `pnpm check`. Update `packages/core/CHANGELOG.md` for user-facing changes. See [Architecture](docs/ARCHITECTURE.md) for package boundaries.

## Releasing core

Only `@chaincannon/core` is published to npm. `@chaincannon/bench` is private. Releases use tags such as `v0.1.0` or `v0.2.0-rc.1`, and the tag must match the version in `packages/core/package.json`. Prereleases go to npm's `next` tag.

Before tagging, run the full set of checks locally:

```bash
pnpm build
pnpm check
pnpm check:docs
pnpm check:pack
pnpm -C packages/core test:e2e
pnpm -C packages/bench test:e2e
```

Pushing a tag runs the release workflow. It validates the build, lint, types, unit tests, compiled examples and package contents, then creates a GitHub release with the matching `CHANGELOG.md` section as its notes. The workflow does not run the Anvil e2e suites; the regular CI workflow runs the core e2e suite.

The workflow publishes to npm only when the repository variable `NPM_PUBLISH` is `true`. Version 0.1.0 is published by hand from a maintainer's npm session with two-factor authentication. Before turning on automated publishing, set up:

- a GitHub `npm` environment with a required human reviewer, limited to release tags;
- a tag ruleset for `v*` tags that limits who can create or update them;
- an npm Trusted Publisher for owner `yudikubota`, repository `chaincannon`, workflow `release.yml` and environment `npm`.

With those in place, a maintainer approves each release, and the workflow publishes the validated package with provenance. No npm token is stored in the repository.
