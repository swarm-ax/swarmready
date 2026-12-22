---
package: swarmready-tools
bump: minor
section: Added
---

- Port `config-ratchet` into `@swarm-ax/swarmready-tools`: `swarmready config-ratchet` and `swarmready-config-ratchet` keep the human output and exit codes, `--json` returns a v1 envelope, URL credentials are redacted, and `extends` also resolves the bundled `strict` preset. The policy, plugin names and presets are embedded, so the tool needs no runtime dependency or installed preset.
