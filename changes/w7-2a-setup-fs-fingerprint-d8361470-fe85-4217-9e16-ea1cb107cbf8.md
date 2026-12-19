---
package: swarmready-tools
bump: minor
section: Added
---

- Add fd-anchored worktree setup filesystem primitives (`setup-fs.ts`) with preserve/overwrite/merge semantics, explicit restrictive modes, exclusion enforcement, and symlink/depth caps, plus checkout-local install fingerprint storage (`setup-fingerprint.ts`) with atomic writes and drift rejection (Part of #425, Part of #409).
