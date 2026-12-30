---
package: swarmready-tools
bump: minor
section: Added
---

- Add optional `unclaimed: "clear" | "unknown"` to `ownership.v1` snapshots and report it in `worktree contract` as `ownership`. Unknown snapshot and `pr` fields now invalidate the snapshot, and a `clear` path claim covers only the exact checkout root. Part of #866.
