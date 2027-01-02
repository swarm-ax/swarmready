---
package: swarmready-tools
bump: patch
section: Changed
---

- Deduplicate and batch `path` and `admin_dir` ownership claim validation with 64 KiB `outsideBatch("paths")` chunks after syntactic pre-validation, and pre-index validated claims in `Map`s for O(1) `inspect()` lookup (#860).
