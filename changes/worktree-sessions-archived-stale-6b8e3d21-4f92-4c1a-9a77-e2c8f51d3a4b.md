---
package: swarmready-tools
bump: minor
section: Fixed
---

- Resolve archived and deleted T3 child threads in `worktree sessions` by ignoring dormant timers and residual `subagents` rows (while keeping direct live signals, unlinked native subagents, and active delivery fail-closed), report `checkout: "none"` for settled unregistered checkouts proven absent and for settled rows closed before a live linked checkout's `birthtimeNs` generation floor, and allow optional `checkout_pin` on `SessionRecord` locator rows without synthesizing pins from live `lstat`.
