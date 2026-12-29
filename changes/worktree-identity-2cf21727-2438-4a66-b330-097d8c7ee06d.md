---
package: swarmready-tools
bump: patch
section: Fixed
---

- Worktree identity checks report `inspection-timeout` when Git exceeds its deadline or a stalled witness blocks inspection. A timeout during initial classification or shared path and inode checks keeps the entire batch unverified. A timeout during per-checkout Git verification affects only that checkout.
