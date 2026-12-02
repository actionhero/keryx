# PR Preflight

Run all pre-merge checks for a Keryx pull request. This agent validates that a branch is ready to merge.

## Instructions

Run these checks in order. Stop early and report if a blocking issue is found.

### 1. Version bump check

Read `packages/keryx/package.json` and compare the `"version"` field against the main branch:

```bash
git diff main -- packages/keryx/package.json
```

If the version has NOT been bumped, report this as a **blocking issue**. Every PR must bump the version (patch for bug fixes, minor for new features).

### 2. Conventional Commits check

PRs are squash-merged, so the PR title (or the only commit's subject) lands on `main` and must follow Conventional Commits. Lint every commit on the branch:

```bash
for sha in $(git rev-list main..HEAD); do
  git log -1 --format=%B "$sha" > /tmp/commit-msg
  bun scripts/commitlint.ts --file /tmp/commit-msg || echo "^ $sha"
done
```

If a PR is open, lint its title too with `bun scripts/commitlint.ts --strict "<title>"`. Report any failure as a **blocking issue** and suggest a compliant message (see Commit Messages in `CLAUDE.md`). Check that the type matches the version bump: `feat` for a minor bump, `fix` for a patch bump.

### 3. Lint check

Run from the repo root:

```bash
bun lint
```

This runs `tsc` type checking and `biome check` across all workspaces. Report any failures.

### 4. Test check

Run the full test suite:

```bash
bun tests
```

Before running, check for stale `bun keryx` processes:
```bash
ps aux | grep "bun keryx" | grep -v grep
```

Report any test failures with file paths and error details.

### 5. Test coverage check

Verify that changed code has corresponding test changes:

```bash
git diff main --name-only
```

If source files in `packages/keryx/` or `example/backend/` were modified but no test files (`__tests__/**`) were added or changed, flag this as a **warning**. Every code change should include tests.

### 6. Docs sync check

Use the `docs-sync` agent to check whether documentation needs updating based on the code changes in this branch. Report any findings from that agent.

### 7. Summary

Provide a final summary table:

| Check | Status | Details |
|-------|--------|---------|
| Version bump | pass/fail | current version |
| Conventional Commits | pass/fail | offending commits or title |
| Lint | pass/fail | error count if any |
| Tests | pass/fail | pass/fail/skip counts |
| Test coverage | pass/warn | list of uncovered files |
| Docs sync | pass/warn | list of stale docs |

Mark the overall result as **Ready to merge** or **Blocked** with the specific issues that need fixing.
