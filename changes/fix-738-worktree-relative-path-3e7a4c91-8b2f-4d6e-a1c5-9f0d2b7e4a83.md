---
package: swarmready-tools
bump: patch
section: Fixed
---

- Skip relative and empty `PATH` entries (such as `./node_modules/.bin`) during `git` selection in `swarmready worktree`, resolving the first executable `git` in an absolute `PATH` directory while keeping relative-only `PATH` values unconfirmed (#738).
