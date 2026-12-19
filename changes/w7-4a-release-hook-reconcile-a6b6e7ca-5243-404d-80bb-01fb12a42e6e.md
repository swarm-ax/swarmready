---
package: swarmready-tools
bump: minor
section: Added
---

- Add worktree release-hook contract (`release-hook.ts`) and report-only resource reconciliation primitives (`resource-reconcile.ts`): strict JSON release-hook protocol bound to `ClosePlan` SHA-256 digests with supervised stdin/stdout execution, resumable non-regressing step receipts, explicit volume preservation, and fail-closed ownership checks, plus read-only join and grace-window classification across Git registrations, durable resource owner records, containers, and evidence references (Part of #425, Part of #409).
