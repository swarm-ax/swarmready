---
id: process/agent-command-guards
kind: check
verdict: adopt
applies-to: [shell, agent-hooks]
blocking: true
---

## Agent failure it prevents

A name-based signal can kill processes owned by another agent on a shared
host. Unbounded GitHub polling can drain the quota that other agents and the
merge queue need.

## Configuration

Install `@swarm-ax/swarmready-tools` and follow the
[Claude Code or Codex setup](../../docs/agent-command-guard.md).
Both harnesses use the same `swarmready agent-guard` CLI. `@swarm-ax/swarmready`
0.10.0 removed its copy.

See [instructions to tooling](instructions-to-tooling.md) for adoption conditions and evidence limits.

## Message contract

On a block, identify the shared resource at risk and emit one stderr line.
Name `kill <recorded-pid>` or `kill -- -<owned-pgid>` for process signals.
Name `gh pr checks <pr>` as a one-shot check or use harness status
notifications for polling. Pass allowed Bash calls silently: the guard itself
writes nothing. Without a native binary, the launcher adds its own stderr
notice line to every call; see [the expected
output](../../docs/agent-command-guard.md#check-the-result).

## Evidence

In a sibling repo, a name-based signal interrupted other agents' waits
(PR #583). GitHub polling exhausted the shared REST quota in the same repo
(issue #785, PR #823). Another sibling repo adopted recorded PIDs after a
similar cross-session process incident (PR #1001).

## Cost

On Linux x64 with Node 26.15.0, 31 fresh processes of the
former `@swarm-ax/swarmready` CLI per fixture produced median wall times of 22.4 ms for an allowed PR check, 26.2 ms for a blocked
process signal, and 27.5 ms for a blocked polling loop. The two blocked
fixtures emitted 96 and 95 bytes respectively. The check uses no shared
mutable state and makes no network calls. Each harness may require initial
hook trust.

## Exceptions

Use a positive literal timeout for a direct watch. For user-requested
polling, the operator can opt in through the harness environment.

## Bypass

Executable tests assert that representative blocked payloads return exit 2
with one actionable line, that the guard writes nothing for permitted payloads, and that
in-command environment assignments cannot opt out. The documented harness
smoke check detects a missing or disabled hook in a live session. Dynamic
shell behavior and commands outside the configured hook are outside its
inspection scope.
