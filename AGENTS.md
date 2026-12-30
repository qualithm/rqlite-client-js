# AGENTS.md

A summary for agents that don't load `.claude/rules/`, the full contract.

- **Checks** — before committing, run `.claude/rules/checks.md`: CI's every-PR checks.
- **Commits** — Conventional Commit header only: `type(scope)!: subject`, imperative, lowercase, no
  trailing period. `Refs: qualithm/pm#N` for progress, `Closes:` only when it completes the issue.
  Agents sign commits with `Co-Authored-By: Claude <noreply@anthropic.com>`. Never restate internal
  content.
- **Branches and PRs** — cut a kebab-case branch from `development` (or `main` in single-branch
  repos) and PR it back with `dx git feature`; never push to a core branch. Delete it once its PR
  merges.
- **Code** — `.claude/rules/code.md`.
- **Skills** — `.claude/skills/` holds review and security guidance, plus content guidance where the
  repo ships copy; the workspace `CLAUDE.md` one directory up holds operating rules; product work
  loads the `strategy` skill.
