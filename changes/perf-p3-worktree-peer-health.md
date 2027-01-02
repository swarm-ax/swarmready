---
package: swarmready-tools
bump: patch
section: Changed
---

- Add a fail-closed fast physical peer-health check and inline peer `.git` baseline capture inside `identity-worker` (Node and native `scriptc`), escalating any non-canonical or anomalous peer to `git rev-parse --absolute-git-dir`.
- Scale `identity-worker` and `lookupIdentities` batch deadlines with batch size while keeping each individual `git rev-parse` call bounded at 1,500 ms so large healthy fleets do not hit spurious 2,000 ms batch timeouts while genuinely stalled peers still fail closed promptly.
- Scope identity resolution in `inventory --path`, `retire --path` (Steps 1, 3, and 5), and `--detached`/`--branch` passes so only selected candidates and escalated peers invoke `git rev-parse`, and reuse inline peer `.git` entries in Step 5.
- Re-verify only new, changed, or unhealthy peers (`Δ`) plus the active candidate on Step 6.3 `peerDrift`, bind peer admin metadata fingerprints (`SR1 FP`) directly to identity verification (pre- and post-check) across Step 5 and Step 6.3 delta passes, carry the updated baseline across multi-`--path` batches, and skip `git for-each-ref refs/worktree/` in Step 6.4 only when `refStorage` is `files` and `<common>/packed-refs`, `<admin>/packed-refs`, and `<admin>/refs/worktree` all return `ENOENT`. Pre-existing collisions between unrelated peers continue to fail closed across candidates by design.
