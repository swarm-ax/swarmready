---
package: swarmready-tools
bump: minor
section: Changed
---

- Breaking in 0.15.0. Add `--apply` to `worktree retire --path DIR` and `worktree retire --branch NAME` to retire checkouts. Linux previews these selectors by default. Native macOS requires `--apply` for its single-path operation. Automatic `--mode auto` remains explicit. Evidence discard requires `--apply` with one path.
