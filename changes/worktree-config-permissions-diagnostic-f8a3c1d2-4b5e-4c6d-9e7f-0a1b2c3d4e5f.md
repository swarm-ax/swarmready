---
package: swarmready-tools
bump: patch
section: Fixed
---

- Include the file mode, the `umask 0002` / Git `0664` checkout cause, and the `chmod 0600` / `chmod go-w` remedy in the `WORKTREE_CONFIG` diagnostic when a trusted `--config` file is group- or world-writable.
