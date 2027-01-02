---
package: swarmready-tools
bump: minor
section: Changed
---

- Make `adaptivePassBudgetMs()` stage-aware across base, identity batches, ownership adapter and 50-PR batched pending PR lookups, process scan, 12-wide gate waves, sequential tree walks, 25-branch batched (or 5-wide fallback) forge lookups, and remote lookups, saturating overflow at `2,147,483,647 ms` while honoring explicit programmatic `passBudgetMs` and `deadlineMs` overrides without adding CLI flags.
- Expose deduplicated `pendingPrCount` on `OwnershipBudgetInfo` from `ownershipPass()` and share the exact batch chunk-partition helper across `classifyAll()`, `identityBatchCount()`, and `identitySupervisorBudgetMs()` so the 9-byte `peer-git` header and `p:` peer prefixes match across execution and budgeting.
