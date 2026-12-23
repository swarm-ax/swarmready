---
package: swarmready-tools
bump: minor
section: Added
---

- Fail closed on executable Oxlint configs in `config-ratchet`: an executable `--config`, or a root `oxlint.config.*` in place of the default JSON config, exits 2 and names both supported setups. A PR that adds, modifies, or renames a tracked `oxlint.config.{ts,mts,cts,js,mjs,cjs}` at any depth exits 1 until an exception fragment bound to its Git mode and object ID approves it (#715 Stage 1).
