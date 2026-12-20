---
package: swarmready-tools
bump: patch
section: Fixed
---

- Route `swarmready worktree setup`, `worktree resource`, and `worktree recover` through the verified Node.js 22.17.0 or later runtime in the launcher, exiting 127 instead of falling back to Bun or the native build when Node.js is absent, too old, or unrecognized (#722).
