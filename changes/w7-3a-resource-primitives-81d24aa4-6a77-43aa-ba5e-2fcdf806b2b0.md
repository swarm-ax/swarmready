---
package: swarmready-tools
bump: minor
section: Added
---

- Add project worktree resource primitives: durable external owner registry (`resource-registry.ts`) with atomic `0600`/`0700` persistence and non-pruning orphan preservation, deterministic locked slot allocator (`resource-slots.ts`) with rank-2 `flock` admission and single-attempt explicit slot mode, and lazy on-demand profile resolver (`resource-profile.ts`) with fd-anchored cache repair, foreign copied-config isolation, live-use deferral, and supervised profile hook execution (Part of #425, Part of #409).
