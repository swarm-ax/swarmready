---
package: swarmready-tools
bump: minor
section: Added
---

- Add report-only worktree resource reconciliation primitive (`resource-reconcile.ts`) with strict uniform Pass 1 runtime validation across Git registrations, durable resource owner records, containers, evidence references, and corrupt registry entries, failing closed as `ownership-unknown` on malformed or conflicting ownership metadata (W7-4a2 v2; Part of #681, Part of #678, Part of #425, Part of #409).
