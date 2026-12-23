---
package: swarmready
bump: major
section: Removed
---

- Remove the `swarmready-agent-guard`, `swarmready-hotspots`, `swarmready-config-ratchet`, and `swarmready-ci-classify` CLIs, `./ci-recovery`, `dist/agent-guard/cli.js`, `dist/ci-recovery/github.js`, `templates/ci-recovery.yml`, and the `jsonc-parser` dependency. Upgrade to `@swarm-ax/swarmready@0.10.0` and add `@swarm-ax/swarmready-tools@0.9.1` in one change, following https://github.com/swarm-ax/swarmready/blob/main/docs/adopt.md#move-to-the-cli-tools-package.
