---
package: swarmready-tools
bump: patch
section: Fixed
---

- Classify Linux task state, thread count, and start time together in the worktree process scanner so unrelated thread exits, single-threaded zombies, closing file descriptors, and exited foreign mount-namespace readers no longer trigger spurious `unknown-checkout-process` failures under load, while keeping PID reuse, `pthread_exit()` dead leaders with live sibling threads, and live permission denials fail-closed.
- Allow up to three bounded scan attempts (1,200 ms retry budget) for verified transient snapshot changes and append the static ASCII `partialReason` diagnostic to `unknown-checkout-process` guidance across inventory, seal, and manual discard.
