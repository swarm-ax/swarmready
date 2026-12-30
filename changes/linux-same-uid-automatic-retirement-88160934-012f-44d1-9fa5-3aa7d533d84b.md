---
package: swarmready-tools
bump: patch
section: Fixed
---

- Allow automatic worktree retirement (`--mode auto` and `--apply --branch`) with Linux `--process-visibility same-uid-visible`, under the same trusted user consent and `autoRetireEnabled: true`. `strict` remains the default. Part of #782.
