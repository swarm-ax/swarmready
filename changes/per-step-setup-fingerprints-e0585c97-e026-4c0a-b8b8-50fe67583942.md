---
package: swarmready-tools
bump: patch
section: Fixed
---

- Key `worktree setup` fingerprints per `(checkoutHash, stepId)` using separate `<checkoutHash>-<stepHash>.json` v2 records so multiple `command` steps declaring `fingerprint` no longer overwrite one another (#723).
