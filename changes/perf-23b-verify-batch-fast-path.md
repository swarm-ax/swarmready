---
package: swarmready-tools
bump: minor
section: Changed
---

- Add a strict in-memory allowlist fast-path in Gate 40 `verifyBatch` that verifies standard linked worktrees without spawning `git rev-parse` when common-dir health, forward/back pointer resolution, `admin/commondir`, `admin/HEAD`, and loose or packed `refs/heads/<branch>` match exactly, unconditionally falling back to `git rev-parse` on any mismatch, symlink, or non-standard layout while preserving post-verification `outsideLstatBatch` inode pin capture.
- Raise `verifyBatch` chunk size from `32` to `128` rows (bounded by argv payload size and `maxVerifyHelperMs = 10_000`) and fallback `matches()` concurrency from `5` to `12` while preserving per-chunk timeout isolation and repo-scoped `StalledWitnessError` short-circuiting.
