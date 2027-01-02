---
package: swarmready-tools
bump: minor
section: Changed
---

- Enable `p:` fast-identity verification for all linked worktrees in `evaluateEligibility` (keeping primary checkouts on direct `git rev-parse --absolute-git-dir` and preserving unconditional fallback on non-standard layouts) and run up to 4 concurrent batches in `classifyAll` with strict listing-order determinism and global fail-closed lowest-`at` reporting.
