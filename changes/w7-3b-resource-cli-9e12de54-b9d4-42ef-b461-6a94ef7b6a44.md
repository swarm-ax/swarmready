---
package: swarmready-tools
bump: minor
section: Added
---

- Add `swarmready worktree resource` CLI dispatch (`--config`, `--target`, `--source`, `--check`, `--apply`, `--slot N`, `--allow-tmp-target`, `--json`), explicit `contract().resource` and `setup-target-tmp` contract reasons, `setup --check` `.git` merge parity, and resource registry/profile hardening for inode-bound directory descriptors, non-local filesystem rejection before state-root creation, hardlinked cache rejection, and launcher runtime/environment guards (W7-3b; Closes #671, Closes #673, Part of #425, Part of #409).
