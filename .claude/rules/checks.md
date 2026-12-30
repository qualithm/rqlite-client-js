---
description: "Exact pre-commit commands for the bun-lib CI archetype, kept in sync with ci.yaml"
---

# Pre-commit Checks

This repo's `ci.yaml` is generated from `dx/ci-templates/bun-lib.yaml` via `dx ci sync` (check for
drift with `dx ci drift`). Run these before committing so CI passes on the first try:

```bash
bash .claude/checks/images.sh
bun run lint
bun run format
bun run typecheck
bun run build
bash .claude/checks/pack-check.sh   # the pack check from CI Static Checks: every `exports` target is in the packed files
bun run docs --treatWarningsAsErrors --validation.notDocumented false --emit none
python3 .claude/checks/ci-jobs.py --skip-ci-only coverage
```

The `ci-jobs.py --skip-ci-only coverage` step runs CI's Coverage job locally: the same tests and the
coverage floors in `vitest.config.ts`, minus Codecov, so coverage is fixed in the same PR.

CI runs coverage on every PR, whatever the target branch, and on push to `main`:

```bash
bun run test:coverage:unit                     # holds vitest.config.ts's floors
```

The build, the pack check and the docs build match CI's Static Checks, which runs them on every PR:
a declaration-emit error, an `exports` target missing from the package, or a broken doc comment
fails the feature PR, not the promotion.

On PRs targeting `main`, CI additionally runs and blocks on:

```bash
bun run build && bun run validate:runtime      # cross-runtime export shape
npx vitest run src/__tests__/unit              # Node.js
bun --bun run test:unit                        # Bun; without --bun, vitest runs on Node.js
deno run -A npm:vitest run src/__tests__/unit  # Deno
```

and repeats the unit tests on the oldest supported Bun (1.3.14) and on Node.js 26. Every PR runs
them on the current Bun and on Node.js 22 and 24.

Re-run these before a `main`-bound change, especially after touching runtime-conditional code or
adding untested branches.
