---
package: swarmready-tools
bump: patch
section: Changed
---

- Deduplicate worktree discovery and coalesce repository policy checks: batch `[common, cwd]` canonicalization into one `outsideBatch("paths")` call, reuse Step 1.5 discovery in read-only `retire` previews without weakening `--apply` live checks, add a strict loose-ref + loose-object fast-path in `validPolicy` with unconditional Git fallback, and coalesce `loadRepoWorktreeConfig` into a single `git cat-file --batch` commit + root-tree inspection when `.swarmready/worktree.json` is absent and no `[include]`, `worktreeConfig`, or `promisor` remote is configured.
