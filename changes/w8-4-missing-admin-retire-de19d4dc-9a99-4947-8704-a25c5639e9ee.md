---
package: swarmready-tools
bump: minor
section: Added
---

- Finish an in-flight `worktree retire` when Git loses the checkout registration and admin directory after final inspection. Retirement rechecks the checkout under the original locks and keeps it for repair if proof is incomplete.
