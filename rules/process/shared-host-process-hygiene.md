---
id: process/shared-host-process-hygiene
kind: template
verdict: adopt
applies-to: [any]
blocking: false
---

## Agent failure it prevents

Agents can terminate servers or test runners from another worktree when
they select processes by name or command-line pattern on a shared host.

## Configuration

Add this instruction to the repository's agent guidance:

> Start each long-lived command through a runner that records and owns its
> children. Stop it through the same runner. For shell-owned jobs, keep the
> recorded child identity in the launching session and use that session's
> job control. Check ownership before signaling a recorded PID, since a
> stale PID can be reused. For a process group, use a runner that created
> and tracks that group. Avoid name, command-line, and port matches as a
> basis for termination.

For non-process resources and cleanup, see [worktree ownership](worktree-owned-resources.md).

Scope any runner state to the session or worktree that started the service.
A pidfile can record the PID, with an owner check before signaling. A runner
can also create and track a process group with `setsid` or a detached `spawn`,
then stop that owned group with `kill -- -<owned-pgid>`.

Install the [agent command guard](../../docs/agent-command-guard.md) for
Bash calls; see [process/agent-command-guards](agent-command-guards.md) for
its coverage and limitations.

## Message contract

For a blocked process signal, `swarmready agent-guard` (from
`@swarm-ax/swarmready-tools`) emits one stderr
line identifying the blocked command segment and the shared host risk. It
directs the agent to stop only a process it started with `kill <recorded-pid>`
or `kill -- -<owned-pgid>`. A native install writes nothing else and is silent
when it allows a call. On the Node.js or Bun fallback (no native package, as on
Intel macOS or with `--no-optional`), the launcher adds one stderr notice line to
every call: an allowed call then has one stderr line and a blocked call two.
Stdout stays empty.

## Evidence

A sibling repo's PR #1001 followed an incident in which a broad name match
stopped another session's processes. It put the ownership guidance in
`AGENTS.md`.

A search of local agent conversations on two machines (2026-02-11 to
2026-12-16) found 6 shell-command cases: in 4, an agent stopped processes
by name or pattern and hit another session's queue runner, two Playwright
processes in a neighboring worktree, an API server in another worktree,
or concurrent builds; 2 more were risks without an identified victim. It
also found 2 defects and 1 latent risk in TypeScript tooling that signaled
processes found by an inherited environment marker. One stopped a shared
emulator network daemon, which took down at least two other device
reservations. No case came from `pkill`, `killall` or a port-based
terminator called from JavaScript, and process ownership needs runtime
identity, so this stays guidance and a shell guard rather than a lint
rule.

## Cost

The host-hygiene section in that sibling repo measured 242 bytes across
seven lines, including its heading and adjacent section boundary. The
guidance adds no hook or validation process. It requires keeping the
runner handle or shell job identity for each managed process.

## Exceptions

A service under a supervisor should use that supervisor's stop command for
the specific owned instance.

## Bypass

Review cleanup by starting two identical commands in separate sessions and
stopping one with its recorded handle. Verify the owned command exits and
the other stays healthy. Broad matches, stale identity reuse, and silently
skipping cleanup fail the probe.
