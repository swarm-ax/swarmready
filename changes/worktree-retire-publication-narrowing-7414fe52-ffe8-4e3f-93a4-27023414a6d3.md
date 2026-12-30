---
package: swarmready-tools
bump: patch
section: Fixed
---

- The native `worktree retire` binary no longer aborts (exit 134) when a branch with no publication proof is checked under `--branch-publication remote-reachable`. The affected checkout is now kept with `unpublished-head`.
