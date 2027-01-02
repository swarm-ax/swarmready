---
package: swarmready-tools
bump: patch
section: Fixed
---

- Scope `verifyBatch` helper timeouts per chunk with scaled path/lstat budgets, pass-deadline clamping, and immediate repo-witness short-circuiting while keeping Phase A identity classification globally fail-closed; disambiguate pre-removal mount-exception scan failures in `removeCandidate` into exact gate reasons (`nested-mount`, `checkout-process`, `unknown-checkout-process`) with exit code `0`.
