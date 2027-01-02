---
package: swarmready-tools
bump: patch
section: Fixed
---

- Ignore transient `total_count` overestimation on short terminal `actions/runs` pages while preserving fail-closed `runs-truncated` detection for `Link: rel="next"`, malformed `Link` headers, full pages, and deduplicated overflow. Closes #876.
