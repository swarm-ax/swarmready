---
package: swarmready-tools
bump: minor
section: Changed
---

- Retire the `@swarm-ax/swarmready-tools-darwin-x64` native npm package and remove the `macos-15-intel` runner from the tools smoke matrix. On Intel Macs, the npm wrapper runs `dist/cli.js` with an installed JavaScript runtime.
