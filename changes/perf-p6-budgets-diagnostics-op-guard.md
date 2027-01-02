---
package: swarmready-tools
bump: minor
section: Changed
---

- Make `adaptivePassBudgetMs()` stage-aware across base, P3 identity-batch scaling, ownership command/file and 50-PR batched pending PR lookup budgets, process-scan budget, 12-wide gate waves, 25-branch GraphQL forge batches, and remote lookups while preserving explicit programmatic `passBudgetMs` and `deadlineMs` overrides (no new CLI flags).
- Emit sanitized closed-catalog stage diagnostics (`timeout: <stage> (<elapsed>ms/<budget>ms)`) in optional `diagnostic` on `inspection-timeout` rows (and `# timeout: <stage> (<elapsed>ms/<budget>ms)` in human output) without changing `contract().reasons` or `worktree.schema`.
- Add deterministic CI operation-budget coverage (`worktree-perf-budget.process.test.ts`) and an optional zero-cost `onOutside` instrumentation hook for `ownershipPass`.
