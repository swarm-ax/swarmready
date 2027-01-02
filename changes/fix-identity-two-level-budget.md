---
package: swarmready-tools
bump: patch
section: Fixed
---

- Use a two-level monotonic identity budget (`budget:<ms>` batch deadline up to 45 s with differentiated Git and peer-entry scaling, plus `call:<ms>` per-call cap defaulting to 5 s in `lookupIdentities` and 1.5 s in direct worker calls) so scheduler jitter does not abort small identity batches while stalled Git calls still fail closed with `SR1 TIMEOUT`.
