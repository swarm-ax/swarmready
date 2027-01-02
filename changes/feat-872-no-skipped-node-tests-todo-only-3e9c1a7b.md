---
package: swarmready
bump: minor
section: Changed
---

- Extend `swarmready/no-skipped-node-tests` to detect pending-test modifiers, inline contextual pending calls, and literal, non-literal, spread, or conditional pending options with the existing quarantine and capability exemptions; unconditionally reject focused `.only` and `{ only }` tests; evaluate option objects and spreads left-to-right; and normalize default re-export aliases from `node:test`. Closes #872.
