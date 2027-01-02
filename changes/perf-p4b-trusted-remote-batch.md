---
package: swarmready-tools
bump: patch
section: Changed
---

- Batch Gate 210 (`trusted-remote`) reachability checks using a single `git for-each-ref refs/remotes/` pass (including peeled annotated tags) plus `git rev-list --no-walk=unsorted` / `rev-list --not`, falling back unconditionally to bounded per-SHA `for-each-ref --contains` (concurrency 8) on non-commits, unresolved SHAs, or any global ref-listing or `rev-list` failure.
