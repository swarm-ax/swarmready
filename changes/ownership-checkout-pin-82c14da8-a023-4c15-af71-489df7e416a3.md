---
package: swarmready-tools
bump: minor
section: Added
---

- Add optional `checkout_pin` and `require_clear_pin` to `ownership.v1` snapshots and report `checkoutPin: true` in `worktree contract` under `ownership`. `verifyBatch` now verifies target, `.git`, and admin inode pins via `outsideLstatBatch`, threads them through ownership checks, and fails closed on missing, zero-`birthtimeNs`, or mismatched generations.
