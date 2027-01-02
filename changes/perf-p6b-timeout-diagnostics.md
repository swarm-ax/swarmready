---
package: swarmready-tools
bump: minor
section: Changed
---

- Emit closed-catalog `inspection-timeout` stage diagnostics formatted as `timeout: <stage> (<elapsed>ms/<budget>ms)` (appended as `# timeout: <stage> (<elapsed>ms/<budget>ms)` in human output) across inventory, eligibility, revalidation, discovery, seal, and Step 1 identity timeouts without changing `contract().reasons`, `worktree.schema`, or pre-existing witness/admission/release diagnostics, and drop stale timeout diagnostics when journal findings override a row to `recovery-required` or `retirement-in-progress`.
- Preserve `container_inspection: "skipped-by-config"` alongside `diagnostic` in all `buildKeepRow` branches when `containers: none` is configured.
