---
package: swarmready-tools
bump: minor
section: Changed
---

- Add optional `Forge.lookupBranches` on the GitHub forge using batched GraphQL queries (up to 25 branches per query, skipping redundant REST calls under `remote-reachable`, and keeping REST `ref/pull/<N>/head` fallback only for deleted branches with a single terminal PR in `exact-pr`), and batch `remote-reachable` default-branch ancestry checks with `git rev-list --stdin`.
