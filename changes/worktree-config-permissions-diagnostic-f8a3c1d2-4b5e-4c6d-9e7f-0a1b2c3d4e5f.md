---
package: swarmready-tools
bump: patch
section: Fixed
---

- Include the file mode, the Git checkout cause (for example, regular non-executable files checked out as `0664` under a umask such as `0002`), and the `chmod 0600` / `chmod go-w` remedy in the `WORKTREE_CONFIG` diagnostic when a trusted `--config` file is group- or world-writable.
