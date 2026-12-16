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
node -e 'const p = require("./package.json"); const packed = new Set(JSON.parse(require("child_process").execSync("npm pack --dry-run --ignore-scripts --json", { encoding: "utf8" }))[0].files.map((f) => f.path)); const targets = []; const walk = (v) => { if (typeof v === "string") targets.push(v.replace(/^\.\//, "")); else if (v && typeof v === "object") Object.values(v).forEach(walk) }; walk(p.exports); const glob = (t) => new RegExp("^" + t.split("*").map((s) => s.replace(/[.+?^\x24{}()|[\]\\]/g, (c) => "\\" + c)).join(".+") + "\x24"); const missing = targets.filter((t) => (t.includes("*") ? ![...packed].some((f) => glob(t).test(f)) : !packed.has(t))); if (missing.length > 0) { console.error("exports targets missing from the packed files: " + missing.join(", ")); process.exit(1) } console.log("packed all " + targets.length + " exports targets")'   # the pack check from CI Static Checks: every `exports` target is in the packed files
bun run docs --treatWarningsAsErrors --validation.notDocumented false --emit none
python3 .claude/checks/ci-jobs.py --skip-ci-only coverage
```

The `ci-jobs.py --skip-ci-only coverage` step runs CI's Coverage job locally: the same tests and the
same 80% line-coverage gate, minus Codecov, so coverage is fixed in the same PR.

CI runs coverage on every PR, whatever the target branch, and on push to `main`:

```bash
bun run test:coverage:unit                     # line coverage must be >=80%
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

and repeats the unit tests on the oldest supported Bun (1.3.14) and, while `engines.node` admits it,
on Node.js 20. Every PR runs them on the current Bun and Node.js 22.

Re-run these before a `main`-bound change, especially after touching runtime-conditional code or
adding untested branches.
