---
package: swarmready-tools
bump: patch
section: Fixed
---

- Worktree identity checks report `inspection-timeout` when Git exceeds its deadline or a stalled witness blocks inspection. A Git timeout affects only that checkout. If a shared path or inode check times out, the entire batch stays unverified.
