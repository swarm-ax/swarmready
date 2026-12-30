# @swarm-ax/swarmready-tools

Shared CLI for concurrent agent workflows on Linux and macOS with Node.js 22.17 or later.

After publication, install with `npm install -g @swarm-ax/swarmready-tools`.
Run `swarmready schema` to discover tools or `swarmready help evidence --json`
for machine-readable help. The alias `swarmready-evidence --help` opens the same help.

The `swarmready` launcher runs the native binary from the optional platform
package. Without it, the launcher normally runs `dist/cli.js` with Node or Bun
and prints a notice. Worktree commands have these runtime requirements.

- `worktree inventory` runs natively on Linux and macOS.
- [Worktree retire](#worktree-retire) runs natively on Linux and macOS arm64.
- `worktree setup`, `resource`, and `recover` require Node.js 22.17.0 or later.
  On macOS, other worktree commands except help, inventory, and retire also
  use Node.js when the native package is installed.

### Standalone binaries (without npm)

Every `tools-v*` GitHub Release attaches the five standalone native
executables alongside `SHA256SUMS` and SLSA provenance attestations:

- `swarmready-tools-linux-x64-gnu`
- `swarmready-tools-linux-x64-musl`
- `swarmready-tools-linux-arm64-gnu`
- `swarmready-tools-linux-arm64-musl`
- `swarmready-tools-darwin-arm64`

To install a pinned release without npm, `pnpm`, or `node_modules`, download
the matching binary and `SHA256SUMS`, verify both the checksum and the GitHub
build attestation, and only then install the executable. The `&&` chain stops
before installing if download or either verification fails (on macOS without
`sha256sum`, it falls back to `shasum -a 256 -c -`):

```sh
VERSION=0.9.1
ASSET=swarmready-tools-linux-x64-gnu
DEST="$HOME/.local/bin"
gh release download "tools-v$VERSION" --repo swarm-ax/swarmready \
  --pattern SHA256SUMS --pattern "$ASSET" &&
  checksum=$(grep "  $ASSET\$" SHA256SUMS) &&
  { if command -v sha256sum >/dev/null 2>&1; then
    printf '%s\n' "$checksum" | sha256sum --check -
  else
    printf '%s\n' "$checksum" | shasum -a 256 -c -
  fi; } &&
  gh attestation verify "$ASSET" --repo swarm-ax/swarmready \
    --signer-workflow swarm-ax/swarmready/.github/workflows/tools-release.yml \
    --source-ref "refs/tags/tools-v$VERSION" &&
  mkdir -p "$DEST" &&
  install -m 0755 "$ASSET" "$DEST/swarmready"
```

Add `"$HOME/.local/bin"` to `PATH` if it is not already present (for example,
`export PATH="$HOME/.local/bin:$PATH"`). The standalone binary dispatches tool
aliases by basename: symlink `swarmready-agent-guard`, `swarmready-ci-classify`,
`swarmready-config-ratchet`, `swarmready-evidence`, `swarmready-hotspots`, or
`swarmready-token-audit` to the installed `swarmready` binary.

No Node.js runtime is required for `schema`, `help`, `agent-guard`,
`ci-classify`, `config-ratchet`, `design-criteria`, `evidence`, `hotspots`, `runner-pool`, `token-audit`,
`worktree contract`, `worktree inventory`, or `worktree retire`. The standalone
binary has no
`dist/cli.js` fallback. For `worktree setup`, `resource`, and `recover`, install
the npm package and Node.js 22.17.0 or later.

## Design acceptance criteria

Use `swarmready design-criteria scaffold` to start a matrix and
`swarmready design-criteria check FILE` to validate it. The package includes the
`skills/design-criteria/SKILL.md` skill and the `templates/design-criteria.yml`
GitHub Actions workflow. See the [design criteria guide](https://github.com/swarm-ax/swarmready/blob/main/docs/design-criteria.md)
for configuration, hook input, and workflow setup.

Import `resolveCriteria` and `checkDesignMarkdown` from
`@swarm-ax/swarmready-tools/design-criteria` to validate Markdown in process.

## Shared runner budgets

Validate `.github/runner-pool.json` offline with `swarmready runner-pool check`.
In GitHub Actions, run `swarmready runner-pool budget --github-output "$GITHUB_OUTPUT"`
to size a matrix and decide whether to start a second lane. Use `--json` to
inspect the job counts and decision.

Import `loadRunnerPoolConfig`, `measureRunnerPool`, and `decidePoolBudget`
from `@swarm-ax/swarmready-tools/runner-pool` to calculate the budget in
process. See the [runner-pool guide](https://github.com/swarm-ax/swarmready/blob/main/docs/runner-pool.md)
for the configuration, token access, and behavior when a read fails.

## Durable evidence

Import `createEvidenceStore` from `@swarm-ax/swarmready-tools/evidence` and call it
to load the evidence configuration. An optional `sensitivityPolicy` adds checks to the core guard. Bind a repo with `store.openRepo(key)` or
`store.openRepo({ worktree })`, which derives the key from the origin remote.
An explicit key is canonical (`<host>/<path...>`), `local-<sha12>`, or a
two-segment shorthand: `owner/repo` expands with `defaultHost`, and a dotted
first segment is a host (`git.example.com/repo`). Keys keep every remote path
segment. A repo bound by key records no source checkout unless a write passes
`worktree`, and that worktree must derive the same key.

Use a private local filesystem outside Git worktrees and a single PID namespace;
known network filesystems are refused. Close every writer before the
`withDurableRun` producer resolves. `putFiles` copies inputs relative to `base`,
which defaults to the selected worktree or the current directory, and refuses
inputs outside it. The copy walks the real path of `base` and refuses a source
directory that changes while it runs. Directories recurse and overlapping paths
are refused. Consumer path rules see each stored key relative to the put base
or producer directory. The core guard and optional `inspectSourcePath`
callbacks also check the absolute real source path of put inputs.

Use `query` to page through indexed summaries and `findRefs` to locate a
worktree-relative input. Save a ref and call `verifyRef` on the repo handle
after checkout removal. It returns a reason on failure. Use `pin` to protect
the run and `extract` for writable copies outside the store.

Read operations report storage failures as `ToolError` with an `EVIDENCE_*`
code and a `nextAction`. Producer errors can propagate unchanged. Writes can
surface shared errors such as `UNREADABLE_RECORD` or `UNSUPPORTED_RECORD`.
Policy refusals use `EVIDENCE_RESTRICTED` and give the rule's recovery guidance
where available. The fallback is to submit a sanitized copy or omit the file.
A manual single-file override requires the owner's explicit approval for that
specific file. Cite the approval in the reason recorded in the manifest.

The core sensitivity guard exempts database URI passwords whose entire value
is a `<...>` documentation placeholder or a `${NAME}` reference, with `NAME`
matching `[A-Za-z_][A-Za-z0-9_]*`. This applies to userinfo passwords and
`?password=`, `&password=`, and `;password=` parameters. When a scan window
ends inside a parameter value, including right after `password=`, the guard
defers only a value that can still become a `<...>` placeholder or `${NAME}`
reference, and only if the URI start fits in the 4 KiB overlap. Otherwise the
guard refuses the value.

Use a fresh idempotency key for each distinct request. A retry matches the
operation, resolved source and actor, producer, pin, limits, error handling,
extensions, approval and input paths. A keyed producer must return a result
that survives JSON unchanged, free of sensitive data. A keyed `commitOnError`
failure is recorded with its run, and a retry replays it as
`EVIDENCE_PRODUCER_FAILED`. A live reservation returns `EVIDENCE_IN_PROGRESS`.
A retry after a crash, or after a failure that followed publication, finishes
the recorded pointers and pin before it replays the run. If that recovery
fails, or the deletion journal may still restore the run, the retry returns
`EVIDENCE_RECOVERY_REQUIRED` and keeps the receipt for
`swarmready evidence reconcile --apply`. If another process recovers the key
while a write runs, the write returns `EVIDENCE_IN_PROGRESS` and publishes
nothing more. The error carries `runId` when the run had already published.
Rerun the same command to replay the recovered outcome.

Each run writes a status delta and its day pointer before the publish rename.
When a write probes more than `pendingMarkerThreshold` deltas (256 by default),
it folds at most that many deltas and diagnostics fragments when the repo lock
is free, or else claims a rate-limited `prune-requests/` marker. Each operation
writes at most one `diagnostics/<event-id>.json` fragment per counter, with its
increments summed. A change-request link or pin is withdrawn if its run
disappears before the link is checked. An unkeyed write that stops after
publication leaves its stage and `.intent.json`; reconciliation in
[#401](https://github.com/swarm-ax/swarmready/issues/401) completes it.

### Capacity and maintenance

Pass `quotas` to `createEvidenceStore`. The default `host-derived` strategy uses
filesystem capacity and free space for unspecified limits. For `explicit`,
supply all repo and host low, soft and high watermarks in bytes, plus
`repoPinnedWarnBytes` and `diskHeadroomBytes`. Keep low ≤ soft ≤ high.
Set `repos[canonicalKey]` to override repo quotas, retention or resolver
settings. A timeout or batch size override keeps the shared callback.

Above a soft watermark or on a busy accounting fold, the store requests
a detached prune through this package's CLI at most once per repo every
five minutes. Set `AGENT_EVIDENCE_NO_BACKGROUND_PRUNE=1` to suppress spawning.
Use `swarmready evidence prune` to preview expiry, `swarmready evidence reconcile`
to preview repairs, and `swarmready evidence import` to plan moving older
evidence in. Add `--apply` to perform the operation. See the packaged
[agent-evidence skill](skills/agent-evidence/SKILL.md) for capture and recovery.

Above a high watermark, a write tries to evict eligible runs down to the low
watermark without waiting for locks. If protected runs keep usage high,
the write can succeed with `overCap: true` and an `EVIDENCE_OVER_CAP` warning.
Review open change requests and pin expiry before increasing quotas.
`EVIDENCE_PINNED_BYTES` flags pinned usage over the warning threshold.
`EVIDENCE_CONFIG` identifies invalid quotas in another repo. Fix that repo's
limits before writing there. Insufficient physical headroom after emergency
reclaim fails the write with `EVIDENCE_DISK_HEADROOM`.

Use `await store.metrics({ repo: canonicalKey })` or
`await store.metrics({ all: true })` to read labeled gauge and counter
samples, including logical bytes, pinned bytes, pending markers and evictions.
Physical and pinned bytes reflect the last maintenance observation.

## Worktree inventory

Run `swarmready worktree inventory --repo-dir . --default-branch main --json`
with the trusted default branch name. Repeat `--protected-ref refs/heads/stable`
and `--protected-pattern 'refs/heads/release/*'` for additional protections.
A star matches across slashes. The default branch must exist locally.
Without a verified policy the tool keeps the checkout. Both modes are
report-only. Inspection runs Git with global and system config disabled,
so repositories that rely on a global `safe.directory` exception can fail
discovery. Run as the repository owner. Each Git invocation has a two-second
timeout. Other filesystem calls and the full inventory have no overall deadline.

Inventory parses each record of `git worktree list --porcelain -z` in Git's
field order. A record with a missing, repeated or out-of-order field, or a lost
or extra NUL, fails discovery before any registration is classified.

Before any gate runs, inventory reads each registration's checkout, `.git`
pointer and admin directory in one child process per batch of up to 64
registrations, and keeps every registration that shares an admin directory
or checkout with another. The child starts with an empty environment and has
two seconds per batch. On timeout its supervisor kills it. A child stuck in
uninterruptible I/O exits when the mount responds. Only a checkout or `.git`
that is missing (`ENOENT`) or disconnected (`ENOTCONN`) counts as absent, and a
missing `.git` only when no `.git` or `HEAD` exists in the checkout or above it,
where Git would look for a repository instead. A present `.git` counts only
when Git agrees: the child runs `git --no-optional-locks rev-parse --absolute-git-dir` in the
checkout, with only `LC_ALL=C` and no global or system configuration, and its
answer must have the admin path and identity the pointer names. Git skips a
`.git` directory it rejects, for example with a broken `HEAD` or without
`commondir`, and searches above the checkout. Git calls in a checkout from
the inventory itself set `GIT_CEILING_DIRECTORIES` to its parent, so they
never look above it. Any other failure, a refused or mismatched Git answer, a
timeout, or invalid UTF-8 in any registered path keeps every registration, and
`next` names the checkout to inspect. The native binary runs its own identity worker. The JavaScript
worker requires Node.js 22.17.0 or later.
Inventory and the child use the same absolute Git executable. Git selection
and Git subprocess environments skip relative and empty `PATH` entries (such
as `./node_modules/.bin`), resolving the first executable `git` in an
absolute `PATH` directory. If no absolute `PATH` directory contains an
executable `git`, the Git selection remains unconfirmed: discovery falls back
to `git` using only the filtered absolute `PATH` entries (failing closed with
`WORKTREE_DISCOVERY` without invoking `git` when no absolute entries remain
or when no `git` is found there), and otherwise inventory keeps every
registration.

Use `swarmready worktree contract --json` to read the version, capabilities,
reason codes and invalid UTF-8 encoding. Inventory returns one row per Git
registration in `data`. Each row has `id`, `path`, `branch` (null when detached),
`head`, `verdict`, `reason` and an inspection or retry command in `next`.
Invalid path or branch bytes appear as `bytes:<hex>` for display only.
`id` is a display label unique within one listing and can change between runs.
A future retirement command must use the canonical checkout path and Git admin
directory identity, with HEAD revalidated against a fresh inspection.
Every verdict is `keep`, including `inspection-incomplete`.

The contract also lists the exit code of every reason in `exit.byReason`.
`reasons` holds every reason inventory reports, and `retire.reasons` the
reasons only retire reports. A result exits with the highest exit code of its
rows. Exit 1 sets `error.code` to `WORKTREE_ACTION_REQUIRED` and
`error.nextAction` to the first such row's `next`, with the rows still in
`data`. Gate keeps exit 0. Inventory exits 1 only when it lists a
`recovery-required` row. Any retire keep after a mutation, such as a
resource release, exits 1, whatever its reason. The reasons in `exit.success`
report a completed retirement, not a keep, and exit 0. Invalid flags and flag
combinations exit 2 with `WORKTREE_USAGE` and no rows. `exit.errors` lists every
error code and its exit code. Warnings, such as `advisory-unavailable`, never
change a verdict or the exit code.

## Worktree retire

On Linux, `swarmready worktree retire` uses the native binary even when
Node.js is installed. If the binary is missing, the launcher requires a
verified `node` on `PATH` (Node.js 22.17.0 or later) and exits 127 if none
is available. Configured release hooks still need their own interpreters.
Linux uses `--process-visibility strict` by default and rejects
`same-uid-visible`.

On macOS arm64, use the native package with one explicit `--apply --path DIR`,
`--process-visibility same-uid-visible`, and
`"darwinProcessVisibility": "same-uid-visible"` in the trusted owner file.
The checkout and Git admin directory must share the startup APFS Data volume.
Other linked checkouts stay registered. Projects with release hooks, automatic and
bulk operation, evidence discard, missing-admin cleanup, and the Node fallback
keep the checkout. Without `--apply`, native macOS returns `platform-unsupported`.
Use `swarmready worktree inventory` for a preview.

Text and JSON rows report aggregate samples of visible same-UID working directories and
readable vnode descriptors. They exclude other users, denied identities and
descriptor paths, mapping-only references, thread working directories and
Mach fileports. SIP and TCC can limit visibility. An unknown mount origin
anywhere in the table or an inaccessible ancestor can keep a checkout even
when the mount appears unrelated. A missing administrative directory also
keeps the checkout until that removal path can be verified.

On Linux, `retire` previews by default. Limit the preview with one or more
`--path DIR` selectors or one `--branch NAME`. Review the eligible rows and
run their `next` command. Only unfiltered runs can refresh the advisory cache.

- `--apply --path DIR` retires the selected checkout after live checks. Repeat
  `--path` for a batch. Manual `--discard-evidence REL=SHA256` requires exactly
  one path and `--apply`. It can delete the confirmed file before retirement.
- `--apply --branch NAME` and `--mode auto` trigger automatic retirement,
  subject to the owner switch and PR opt-out checks. Automatic mode accepts
  a branch filter without `--apply`. Configured release hooks require `--apply`.
- `--apply` alone exits with usage error 2.

For offline use in plain Git repositories, opt in with
`--remote-reachability local-tracking` on `inventory` or `retire`. This
checks detached `HEAD` and `refs/worktree/*` commits against local
`refs/remotes/*`. These refs reflect the last local update. The default
`trusted-remote` mode requires `--trusted-remote NAME=URL` and a live
`git ls-remote` lookup for those commits.

By default (`--branch-publication exact-pr`), non-detached branch checkouts
require one unambiguous same-repository merged or closed PR whose head matches
exact `HEAD`. Opt in with `--branch-publication remote-reachable` on `inventory`
or `retire` to allow clean, idle, unowned branch checkouts whose exact `HEAD`
is reachable from `origin/<default-branch>` or equals `refs/remotes/origin/<branch>`
after a fresh, complete GitHub query rules out open PRs for that branch,
including PRs from forks. Configured opt-out labels also block manual retirement
in this mode. The fetch and push URLs of `origin` must identify the same
`--github-repo` on github.com via HTTPS or Git SSH, even with `local-tracking`.
Under the default `trusted-remote` reachability mode, `origin`
must be configured with `--trusted-remote` and confirmed via live `git ls-remote`.
Retirement removes only the local checkout and leaves remote branches intact.

An external orchestrator can pass `--user-config /path/to/worktree.json`
with `--mode auto` and use its existing preference file in place of
`~/.config/swarmready/worktree.json`. Keep the file outside every repository
and checkout, set its permissions to `0600`, and include:

```json
{ "retire": "auto", "autoRetireEnabled": true }
```

Repo-controlled files, symlinks, and group- or world-writable files fail
closed with `unknown-retirement-preference` and can never enable
auto-retirement.

## Development

Add one lowercase module per gate in `src/worktree/gates/` exporting a
`gate` with its order, reason codes and check. Run `node registry.ts` from
this package before running source files directly after adding a gate.

Add one lowercase module per tool in `src/tools/` with `schema` and `run` exports.
Build, test, lint and `pnpm check:native` generate the sorted static registry.
To add an alias, add `src/aliases/<tool>.ts` and a `swarmready-<tool>` bin that
points at `./dist/aliases/<tool>.js`. pnpm installs bins as shims that hide the
invoked name, so only native links may rely on it.

`pnpm check:native` runs `scriptc coverage` with Node islands off on every
compiled `bin` and `exports` target and on each `native-*probe.ts`, and rejects
blockers and Node divergences. It checks direct Map entry loops (scriptc#5798)
in the functions that scriptc emits. Unchanged aliases share the CLI's IR
check. Changing a wrapper or the audited CLI restores separate checks.
The compiler drops uncalled exports. To guard a library function, call it
from a native probe and verify that the unsafe loop fails the check.

Use `map.values()` for values, `map.keys()` with
`map.get()` for live entries, or `Array.from(map)` for a snapshot. Moving
destructuring into the loop body still triggers the bug. A new entry point joins the gate through
`package.json`. To run the linked smoke tests, put Clang on PATH and run
`pnpm --filter @swarm-ax/swarmready-tools exec node native-smoke.ts` from the workspace root.
On Linux, pass `--stage-retirement` to that smoke command in a fresh checkout.
CI compares the linked executable with Node in separate repositories. The
package matrix repeats the comparison with the installed GNU launcher and
the standalone musl binary. Each fixture exposes Git and shell utilities
on PATH without Node. The unprivileged check requires a keep for incomplete
process visibility and for an active checkout. The strict check runs in a
disposable x64 KVM guest or on the hosted arm64 runner. It requires an
eligible preview, removal and deregistration for apply and auto, and keeps
for an active checkout and a tracked edit during revalidation.

### Evidence stress tests

The default test runs eight writers and a reader twice, with SIGKILL in the
second round. Set `SWARMREADY_STRESS_REPORT=1` to print per-round counts.
Set `SWARMREADY_STRESS_SEED` to the reported seed to replay one round per
selected width. A failure prints a command for replaying just its width.
For the longer 32- and 128-writer runs, set `TMPDIR` to a writable directory
on disk. The test rejects Linux tmpfs for these runs.

```sh
TMPDIR=/path/on/disk pnpm --filter @swarm-ax/swarmready-tools test:stress
```

Each width runs pairs of rounds for about a minute, up to 24 rounds.
Each round removes its store before the next starts. Every chaotic round covers all seven kill points. Seeds determine
which writer hits each point and the timer delay. Process scheduling can change the point at
which a timed kill lands.
