---
package: swarmready-tools
bump: minor
section: Added
---

- Add zero-write worktree setup preflight verifier (`setup-preflight.ts`) with canonical path/fd verification, symlink escape and exclusion checks, common-dir/index ownership checks, `tmpfs`/`/tmp` rejection, and admin-directory ownership checks for linked worktrees inside primary (Closes #664, Part of #425, Part of #409).
