## What

<!-- One sentence: what does this PR do? -->

## Why

<!-- Why is this change needed? Link to issue if applicable. Closes #XXX -->

## Type of change

- [ ] Bug fix
- [ ] New feature
- [ ] Breaking change (requires major version bump)
- [ ] Refactor / internal
- [ ] Docs / chore

## Checklist

- [ ] `pnpm check` passes (lint + typecheck + tests)
- [ ] Core e2e tests pass with Foundry installed (`pnpm -C packages/core test:e2e`) when relevant
- [ ] New public API exported from `packages/core/src/index.ts` has tests
- [ ] No `any` types introduced (exception: test mock casts)
- [ ] No new dependencies added without justification in this PR
- [ ] No obfuscated code in `benchmarks/` or `tests/`
- [ ] `packages/core/CHANGELOG.md` updated if this is a user-facing change
