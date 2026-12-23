# Agent command guard

On a shared host, record the PID when starting a process so you can stop that
process later. Use a one-shot GitHub status check or harness notifications to
preserve the shared API quota. The `swarmready agent-guard` CLI enforces these
practices on Bash calls before they execute.

## Install the hook

Use Linux or macOS with Node.js 22.17.0 or later and install a pinned release of
the [CLI tools package](adopt.md#move-to-the-cli-tools-package) at the project
root:

```sh
pnpm add -DE @swarm-ax/swarmready-tools@0.9.1
```

Merge the relevant
`PreToolUse` entry into your existing hook configuration. Both entries invoke
the locally installed CLI directly. Replace any hook that runs
`node_modules/@swarm-ax/swarmready/dist/agent-guard/cli.js`:
`@swarm-ax/swarmready` 0.10.0 removed that file, and a hook that cannot find its
script does not block the Bash call.

### Claude Code

In `.claude/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "^Bash$",
        "hooks": [
          {
            "type": "command",
            "command": "\"$CLAUDE_PROJECT_DIR/node_modules/.bin/swarmready\" agent-guard"
          }
        ]
      }
    ]
  }
}
```

Open `/hooks` to review project hooks in Claude Code. See the
[Claude Code hook reference](https://code.claude.com/docs/en/hooks).

### Codex

In `.codex/hooks.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "^Bash$",
        "hooks": [
          {
            "type": "command",
            "command": "\"$(git rev-parse --show-toplevel)/node_modules/.bin/swarmready\" agent-guard"
          }
        ]
      }
    ]
  }
}
```

Run from a Git worktree with the package installed at its root. Open `/hooks`
to review and trust the project hook. See the
[Codex hook reference](https://learn.chatgpt.com/docs/hooks).

## Check the result

From the project root, pipe a sample payload into the installed CLI:

```sh
printf '%s\n' '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"pkill -x sleep"}}' |
  ./node_modules/.bin/swarmready agent-guard
```

Expect exit code 2 and empty stdout. A native install writes one line to stderr.
On the [Node.js or Bun fallback](adopt.md#move-to-the-cli-tools-package), such as
Intel macOS or an install with `--no-optional`, the launcher writes its own notice
line first, so expect two. Substitute `gh pr checks 12` to verify exit code 0 and
empty stdout: stderr is empty on a native install and holds only the launcher
notice on the fallback. The CLI only reads and inspects these payloads.
To check the harness wiring itself, submit `pkill -0 -x sr-hook-smoke` as a Bash
tool call and confirm the harness reports the guard's diagnostic before running
it. Signal 0 only checks for matching processes.

A hook command that cannot be found exits 127, which lets the Bash call run.
Run the wiring check after installing dependencies and after changing the hook.

## Malformed hook input and recovery

The guard fails closed: it exits 2 instead of allowing a Bash command it cannot
inspect, so a broken hook cannot silently bypass shared-host protections. Empty
stdin, invalid JSON, and JSON with a leading UTF-8 BOM produce
`Agent command guard: pass the PreToolUse JSON payload on stdin.` For a Bash
`PreToolUse` payload with a missing or non-string `tool_input.command`, it exits
2 with `Agent command guard: configure Bash PreToolUse to pass tool_input.command.`
Other hook events and tools are ignored.

If a harness changes its hook payload schema, inspect the diagnostic and the
harness hook documentation. Temporarily disable or update the guard's hook entry
in `.claude/settings.json` or `.codex/hooks.json` as appropriate, and upgrade
`@swarm-ax/swarmready-tools` to a pinned release compatible with the new schema.
Restore the hook and run the wiring check above before relying on it again. While
the hook is disabled, follow the shared-host practices manually.

## Coverage

- Process signals: `pkill`, `killall`, `killall5`, `skill`, `fuser -k`,
  `kill -1`, and `kill` consuming PIDs from process discovery such as
  `kill "$(pgrep sleep)"`. Stop a PID you started and recorded or a process
  group you created. Literal PIDs, recorded pidfiles, and signal-0 `kill`
  probes are supported. Child selection scoped to the current shell is allowed:
  `pkill -P $$`, `pgrep -P $$ | xargs kill`, and `kill -9 $(pgrep --parent $$)`.
  The current process group may be signalled with `kill 0`, `kill -TERM 0`,
  `kill -- -$$`, or `trap 'kill 0' EXIT`. A recorded PID's group can be
  targeted with `kill -s TERM -- -$(ps -o pgid= -p $PID)`.
  Other parent IDs and broad discovery remain blocked.
  This includes discovery feeding `for` and `while read` signal loops; loops
  fed by `pgrep -P $$` remain allowed.
- GitHub quota: unbounded `gh run watch` and `gh pr checks --watch`, reads
  under `watch` or `while`/`until`, and `for`/`select` reads with a literal sleep
  of at least five seconds. One-shot reads, writes, `gh api rate_limit`,
  input-driven `while read` batches, and direct watches wrapped in a positive
  literal `timeout` are supported. A bounded read in the form
  `while [ $i -lt 3 ]; do gh pr view 1; i=$((i+1)); done` is also supported;
  initialize the counter before invoking the hook. Other `while` reads and
  sleeping polling loops remain blocked. Prefer harness notifications or run
  `gh pr checks <pr>` once, or run
  `timeout <seconds> gh run watch <id> --exit-status` with a positive literal
  number of seconds.

For a user-requested polling session, the operator can set
`SWARMREADY_GITHUB_POLL=user-requested` in the harness environment. It affects
polling only. Setting it inside the proposed Bash command has no effect.

The guard heuristically inspects literal shell commands, including common
wrappers, substitutions, and shell entry points. Coverage is limited to text
in the hook payload. Shell aliases, dynamic commands, external scripts, and
tools outside the Bash hook can hide behavior. Variable indirection such as
`P=pkill; $P node` or `pkill$IFS-f node` is not resolved. Use the harness smoke check to
confirm the hook is active in each configured harness.
