---
package: swarmready-tools
bump: patch
section: Changed
---

- Share repository `TreeConfig` across worktrees within a pass when `<admin>/config.worktree` is `ENOENT` and no `includeIf.*` directive is present, falling back fail-closed to per-worktree `git config` otherwise.
- Skip `git for-each-ref refs/worktree/` in Gate 210 (`trusted-remote`) when `refStorage` is `files` and `<common>/packed-refs`, `<admin>/packed-refs`, and `<admin>/refs/worktree` all return `ENOENT`, falling back to `git for-each-ref refs/worktree/` whenever `<common>/packed-refs` or per-worktree ref storage is present or unreadable.
