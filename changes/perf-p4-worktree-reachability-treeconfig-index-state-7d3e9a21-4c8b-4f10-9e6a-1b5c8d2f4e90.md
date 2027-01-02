---
package: swarmready-tools
bump: patch
section: Changed
---

- Batch `trusted-remote` reachability (`refs/worktree/` `lstat` fast-path, `for-each-ref refs/remotes/` tip map, `rev-list --not`, and bounded-parallel residual `--contains`), share repository `TreeConfig` across worktrees when `config.worktree` is absent and no `includeIf` is configured, and parse `<admin>/index` in memory with `parseGitIndex` in `index-state` with fail-closed fallback to `git ls-files`.
