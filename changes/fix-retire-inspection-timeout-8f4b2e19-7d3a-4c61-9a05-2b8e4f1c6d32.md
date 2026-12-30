---
package: swarmready-tools
bump: patch
section: Fixed
---

- Scale the default `worktree retire` eligibility and revalidation pass budget to registration batches, active candidate scope, `--walk-budget-ms`, and `--lookup-timeout-ms` so repositories with hundreds of worktrees do not hit spurious `inspection-timeout` failures, while preserving explicit budget caps, per-helper timeouts, and stalled-witness fail-closed checks.
