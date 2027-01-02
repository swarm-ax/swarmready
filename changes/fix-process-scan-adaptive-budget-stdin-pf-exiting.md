---
package: swarmready-tools
bump: patch
section: Fixed
---

- Scale the worktree process-scan timeout adaptively with host PID count and target count (`3,000–10,000 ms`, clamped by pass `deadlineMs`), align the scanner retry budget, cache canonical path walks across targets, and overlap container socket queries with mount preparation so busy shared hosts no longer hit spurious 2,000 ms scan timeouts.
- Transport process-scan requests over `--stdin` JSON instead of a single argv element to avoid Linux's `128 KiB` `E2BIG` argument cliff on large worktree fleets, and separate timeout vs launch/validation failures with `elapsed`, `budget`, `procs`, and `targets` diagnostics.
- Recognize Linux `PF_EXITING` (`flags & 0x4`) tasks only after `/ns/mnt` is gone (preserving multi-threaded `surviving-threads` checks and live pre-`nsproxy`-drop inspection), and forward `partialReason` through `retire`'s `same-uid-visible` view wrapper.
