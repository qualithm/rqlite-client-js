# AGENTS.md

A portable summary for agents that don't load `.claude/rules/`; those files are the full contract.

- **Checks** — before committing, run `.claude/rules/checks.md`: CI's every-PR checks.
- **Commits** — Conventional Commit header only: `type(scope)!: subject`, imperative, lowercase, no
  trailing period. `Refs: qualithm/pm#N` for progress, `Closes:` only when the commit completes the
  issue. An agent signs its commits with `Co-Authored-By: Claude <noreply@anthropic.com>`. Never
  restate internal content.
- **Branches and PRs** — cut a kebab-case branch from `development` (or `main` in single-branch
  repos) and PR it back there with `dx git feature`; never push to a core branch. Delete the branch
  once its PR merges.
- **Code** — `.claude/rules/code.md`.
- **Skills** — `.claude/skills/` holds review, security and content guidance; the workspace
  `CLAUDE.md` one directory up holds the operating rules; product work loads the `strategy` skill.
