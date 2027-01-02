---
package: swarmready-tools
bump: patch
section: Changed
---

- Cache `GET /info` once per container runtime socket, deduplicate `/volumes/<name>` lookups, and inspect containers and volumes with bounded concurrency (`8` in-flight queries per socket). Raise local worktree gate wave concurrency from `5` to `12` (keeping Gate 200 forge lookups at `5`) and add a fail-closed root/`admin/index` mtime pre-check in the tree-walk gate.
