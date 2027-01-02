---
package: swarmready-tools
bump: patch
section: Fixed
---

- Deduplicate `scanRealpath` per unique mount source within a single `containerMounts()` call (no cross-call cache), raise Step 6.3 `peerGitSnapshot` cap from `2,000 ms` to `Math.min(5000, remaining)` bounded by `deadlineMs`, and include `processScanBudgetMs` headroom in `sealCandidate()` when `hasMountExceptions` forces a Step 6.0b process scan.
