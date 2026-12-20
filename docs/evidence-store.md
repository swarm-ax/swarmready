# Evidence store contract

Use the evidence store for artifacts that must survive worktree removal, process failure, change-request closure, and agent handoff. The library is the ESM export `@swarm-ax/swarmready-tools/evidence` for Node.js 22.17 or later and Bun. The shared package lives in `packages/swarmready-tools` and has zero runtime and peer dependencies.

Support Linux and macOS on local filesystems. Fail initialization on unsupported platforms and reject network filesystems where detectable. On Linux, reject the `statfs` filesystem types for NFS (`0x6969`), SMB (`0x517b`), CIFS (`0xff534d42`), SMB2 (`0xfe534d42`), AFS (`0x5346414f`), Ceph (`0x00c36400`), and 9P (`0x01021997`). On macOS, network filesystem detection is best-effort using available mount metadata. A store serves one user in one PID namespace. Use an owner-only root (`0o700`) outside all Git worktrees.

## Classify producer output

| Class               | Storage                                 | Lifecycle                                                                                                                       |
| ------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `runtime-state`     | Worktree or externally leased resources | Release running services and leases before worktree removal. Use the host reaper as a backstop where configured.                |
| `regenerable-cache` | Worktree or host cache                  | Discard worktree caches at removal. Bound host caches with their own eviction policy.                                           |
| `ephemeral`         | Worktree                                | Keep debugging and iteration artifacts until worktree removal. Retirement may discard them.                                     |
| `durable`           | Evidence store from the first write     | Use for acceptance proofs, audit artifacts, benchmarks, and other records needed after retirement. Link existing runs at merge. |

Producers declare the class. Consumers declare runtime and cache paths in `declaredNonEvidenceDirs` and supply their ephemeral root to `ephemeralEvidenceDir({ worktree, ephemeralRoot, producer })`. The helper allocates `<worktree>/<ephemeralRoot>/<producer>/<uuidv7>` and needs no store or host ID. Select durable storage with `withDurableRun`, `putFiles`, or `swarmready evidence put`.

Consumers own retirement checks. Treat undeclared ignored worktree files as ephemeral if the safety check passes. Refuse retirement for a dirty or unpushed nested Git repository (including a bare repository), raw database or production-data signatures, or more than 50 MiB combined outside the declared runtime, cache, and ephemeral paths.

## Locate the store

Resolve the root from `AGENT_EVIDENCE_ROOT`, then the configured `root`, then the OS default.

| OS    | Default root                                                          |
| ----- | --------------------------------------------------------------------- |
| Linux | `${XDG_STATE_HOME:-$HOME/.local/state}/agent-evidence`                |
| macOS | `${XDG_STATE_HOME:-$HOME/Library/Application Support}/agent-evidence` |

Set `AGENT_EVIDENCE_ROOT_WITHIN` to an existing directory to restrict the library and CLI to store roots beneath it. The check compares directory identities after resolving symlinks and can validate a root that still needs to be created. It rejects an outside or unresolvable root with `EVIDENCE_ROOT_OUTSIDE_BOUNDARY` before any write, including when opening the store for a read. Set `AGENT_EVIDENCE_ROOT` to a path inside the boundary or adjust the configured root.

Setting `XDG_STATE_HOME` alone does not isolate a store when a user config sets `root`: the configured `root` takes precedence over `XDG_STATE_HOME`, so writes and reads still target the configured store. When running under a test runner (`NODE_TEST_CONTEXT`, `NODE_TEST_WORKER_ID`, `VITEST`, `JEST_WORKER_ID`, `NODE_ENV=test` as set by `bun test`, `BUN_ENV=test`, or `BUN_TEST`) with `AGENT_EVIDENCE_ROOT_WITHIN` unset, the library and CLI refuse any root resolved from a config file or from the OS `HOME` default with `EVIDENCE_ROOT_OUTSIDE_BOUNDARY` before any write or read, including read-only commands such as `list --source-digest`. Set `AGENT_EVIDENCE_ROOT_WITHIN` and `AGENT_EVIDENCE_ROOT` to a temporary directory, or use `isolateEvidenceEnv()` from `@swarm-ax/swarmready-tools/evidence` to confine `AGENT_EVIDENCE_ROOT`, `AGENT_EVIDENCE_ROOT_WITHIN`, `XDG_STATE_HOME`, and `XDG_CONFIG_HOME` to one temporary directory and clear `AGENT_EVIDENCE_CONFIG`:

```ts
import { isolateEvidenceEnv } from "@swarm-ax/swarmready-tools/evidence";

const isolated = isolateEvidenceEnv();
// Call isolated.cleanup() in t.after / afterEach to restore process.env and remove the temp dir.
```

Pass `{ apply: false }` to get `isolated.env` for child processes without mutating `process.env`, or `{ dir }` to isolate inside a caller-owned directory that `cleanup()` leaves in place. For tests that genuinely target an unbounded configured or default root, set `AGENT_EVIDENCE_ALLOW_UNBOUNDED_IN_TESTS=1`.

When both `HOME` and `XDG_STATE_HOME` are absent, supply an explicit store root in the environment or config. When both `HOME` and `XDG_CONFIG_HOME` are absent, use `AGENT_EVIDENCE_CONFIG` to load a config file. A fresh environment such as `env -i` drops the boundary. Pass it explicitly, including in scheduler environments. With only `HOME` set, the store can open its default root under that home.

Use `git rev-parse --show-toplevel`, `git rev-parse --git-common-dir`, and `git worktree list` to discover the checkout root, common directory, and worktrees. By default, derive the repository key from `remote.origin.url`. Accept HTTPS, HTTP, SSH URLs and SCP-style SSH remotes. Drop user info, port, URL query and fragment, leading and trailing path slashes, and a trailing `.git` suffix. Normalize the host and every path segment to lowercase. The canonical key is `<host>/<path...>`. Preserve all remote path segments, including subgroup and `_git` segments. Each nonempty segment matches `[a-z0-9._-]+` and differs from `.` and `..`. Reject unrepresentable remote URLs and direct callers to pass an explicit key. When the origin is absent, use `local-<sha12>`, with the first 12 lowercase hex digits of SHA-256 of `realpath(git-common-dir)`.

Normalize explicit repo keys using the same case and segment rules. Take `local-<sha12>` and canonical keys of three or more segments literally. For a two-segment explicit repo key, treat the first segment as a host if it contains a dot. Otherwise expand `owner/repo` using the configured default host (`github.com` by default). Resolve shorthand without consulting store contents. A dotless, two-segment remote key such as `gitserver/repo` from `git@gitserver:repo` is ambiguous in shorthand, so derive it from the worktree. A dotted owner on a custom `defaultHost` would be read as a host in shorthand. Pass the full `<host>/<owner>/<repo>` key for that owner. Remote-derived keys always retain their own host and full path. `--repo` can be omitted when a checkout supplies the key. For host-wide operations, discover repo roots by `.repo.json` at any canonical key depth and require its key to match its path. Confine each repo to its designated subtree and keep repo metadata paths separate from nested repo roots.

### On-disk layout

```text
<storeRoot>/
├── host-id                                  # Persistent host identity (0o600)
├── host-eviction.lock.sqlite                # Host-wide eviction lock
├── host-eviction.lock.sqlite.owner.json     # Diagnostic owner record
└── v2/
    └── <repo-key>/
        ├── .repo.json                       # repo
        ├── store.lock.sqlite                # Per-repo maintenance lock
        ├── store.lock.sqlite.owner.json     # Diagnostic owner record
        ├── status.json                      # Atomic snapshot and partial rebuild state
        ├── status-deltas/<run-id>.json      # Unfolded pointer and accounting metadata
        ├── diagnostics/<event-id>.json      # Counter increments awaiting snapshot fold
        ├── prune-requests/<sequence>.json   # Detached-prune rate-limit markers
        ├── prune-cursor.json                # Resume position and last blob sweep
        ├── gc.pending.json                  # Stamp-verified deletion journal
        ├── idempotency/<sha256(key)>.json    # Mutation receipt
        ├── link-intents/<sha256(pair)>.json  # Pending change-request link owner
        ├── incoming/                        # Private staging (0o700)
        │   └── stage-<uuid>/
        │       ├── .owner.json              # pid, processToken, startedAt, producer, agentRunId?
        │       ├── .intent.json             # runId, planned pin and remaining publication effects
        │       ├── files/<relpath>           # Producer output
        │       └── committed/               # Run prepared for publish
        ├── quarantine/                      # Private refusal diagnostics (0o700)
        │   └── refused-<uuid>/.refused.json  # createdAt, rule, path
        ├── trash/                           # Unique rename targets before deletion
        ├── blobs/
        │   └── sha256/<2-hex>/<64-hex>       # Non-empty payload, sharded by digest prefix
        ├── runs/
        │   └── <run-id>/
        │       ├── manifest.json
        │       └── files/<relpath>           # Regular file, normally hardlinked to its blob
        ├── import/<sourceDigest>.json       # Durable import index: runId, createdAt, importedAt, prunedAt
        ├── links/
        │   ├── branch/<sha256(branch)>/<run-id>.json
        │   ├── worktree/<sha256(realpath)>/
        │   │   ├── .worktree.json           # path, goneObservedAt
        │   │   └── <run-id>.json
        │   ├── commit/<headSha>/<run-id>.json
        │   ├── producer/<producer>/<run-id>.json
        │   ├── agent/<sha256(agentRunId)>/<run-id>.json
        │   ├── by-day/<YYYY-MM-DD>/<run-id>.json
        │   └── change-request/<encoded-id>/
        │       ├── .cr-state.json
        │       └── <run-id>.json
        └── pins/<pin-id>.json
```

Use `version: 1` for JSON records defined by this layout and `version: 2` for manifests. These versions govern store metadata, independent of the package version. Ignore extra fields on supported versions and preserve them on rewrites. Report unrecognized versions or malformed records. Maintenance must preserve those records and any data whose deletion depends on interpreting them. For example, a pin that cannot be parsed must never make a run eligible for deletion. An unreadable protection record with unknown scope protects the whole repo until it can be read. This rule applies to store metadata, including receipts and caches, separately from producer payloads or CLI output. Move unreadable pins outside `pins/` as directed by `nextAction`. Maintenance reports each preserved `*.invalid` record once per scan.

Generate a persistent random 16-byte host ID encoded as 32 lowercase hex digits. Publish a flushed private temp file as `host-id` with atomic no-clobber creation and read the winner if it already exists. Use `<YYYYMMDDTHHMMSSZ>-<uuidv7>-<hostId8>` for run IDs and `<uuidv7>-<hostId8>` for pin IDs. At the publish step, take `createdAt` and derive both the run ID timestamp and the day bucket from that UTC publish time. An import takes the bounded source time instead (see [Import existing evidence](#import-existing-evidence)). Use the first eight hex digits of the host ID for `hostId8`.

Each link stores `{ version, ...RunSummary }`. Change-request links add `linkedAt` (UTC). The pre-publish by-day pointer includes `stage`, the basename `stage-<uuid>` under `incoming/`. Resolve the run path from the ID. Treat a pointer as a query result only when the run exists under `runs/`. Link a published run to a change request by adding a pointer. Its run ID, manifest, and directory remain immutable.

### Manifest version 2

Timestamps are ISO 8601 UTC strings. File paths use `/`, are relative to `files/`, and are confined to it. Sizes and counts are nonnegative integers. Digests are lowercase 64-digit hex SHA-256 strings, including for empty files.

```ts
export interface EvidenceManifestV2 {
  version: 2;
  runId: string;
  originHostId: string;
  repo: string;
  producer: string;
  class: "durable";
  createdAt: string;
  actor: ActorMetadata;
  source: {
    worktree: string | null;
    branch: string | null;
    headSha: string | null;
    initialChangeRequest: string | null;
  };
  retention: { policy: "default"; maxBytesOverride: number | null };
  sensitivityOverride: { approved: boolean; reason: string | null };
  dedupMode: "hardlink" | "copy-fallback";
  summary: { fileCount: number; logicalBytes: number };
  files: Array<
    {
      path: string;
      bytes: number;
      sha256: string;
      sourcePath: string | null;
    } & ({ kind: "file" } | { kind: "link"; target: string })
  >;
  extensions: Record<string, JsonValue>;
  import?: { sourceDigest: string; importedAt: string };
}
```

Record the per-call byte cap in `maxBytesOverride` or use `null` for the configured default cap. Record `false` and `null` without a sensitivity approval. Use `copy-fallback` if a file needed the `EPERM` or `ENOTSUP` copy path. Store empty files directly. New runs contain regular files with `kind: "file"`. An import records each link entry as `kind: "link"` with the `target` the source gave and stores the target's bytes like a file. Imported runs also record `import` with the source digest and the actual publish time. Put consumer metadata in `extensions`. For an explicit repo key without a worktree, leave `source.worktree`, `source.branch`, and `source.headSha` null. Keep an explicitly supplied change request in `source.initialChangeRequest` and link it through the publication intent. Infer no source fields from the current directory in that case.

For `putFiles`, resolve inputs against `base`, defaulting to the selected worktree or the current directory. When that base is inside the selected worktree, store `sourcePath` relative to the checkout root using POSIX separators. Keep `path` relative to the import base. Outside the selected worktree, retain the real source path. Producer-created files have no source path.

### Hardlink hazards

| Hazard                                                    | Required mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared-inode mutation affects several runs.               | Producers close all writers. Seal staged files at `0o400` before inspection and check file stamps as described in the commit protocol. `verify` checks SHA-256. `extract` creates independent, writable `0o600` copies.                                                                                                                                                                                                                                                          |
| Read-only directories prevent recursive unlink.           | Keep directories at `0o700` and regular evidence files at `0o400`.                                                                                                                                                                                                                                                                                                                                                                                                               |
| `EXDEV` defeats atomic links or renames.                  | Require identical `stat().dev` for `incoming/`, `blobs/`, `runs/`, `quarantine/`, and `trash/`.                                                                                                                                                                                                                                                                                                                                                                                  |
| A link count limit returns `EMLINK`.                      | Keep empty files out of `blobs/`. On `EMLINK`, rename the verified staged inode into `committed/files/`; keep `dedupMode: "hardlink"` and increment `agent_evidence_emlink_fallback_total`.                                                                                                                                                                                                                                                                                      |
| GC can move a blob before the writer links it.            | Keep the staged link until the committed link exists. If linking blob to committed file fails with `ENOENT`, retry from staged file to shard. GC checks link count after its trash rename and uses the grace period defined under Blob collection.                                                                                                                                                                                                                               |
| `EEXIST` can identify an invalid blob.                    | Require a regular file of the expected size with mode `0o400`. Check its digest up to 1 MiB or with `verifyOnReuse: true`. On mismatch, recheck under the repo lock, link the verified staged file to a private temp name in the shard, rename the temp atomically over the bad blob, fsync the shard, and increment `agent_evidence_invalid_blob_repairs_total`. Keep the staged link until the committed link exists. Existing run links still reference their original inode. |
| A filesystem can forbid hardlinks (`EPERM` or `ENOTSUP`). | Fall back to a standalone `0o400` copy and record `dedupMode: "copy-fallback"`.                                                                                                                                                                                                                                                                                                                                                                                                  |

### Multi-host boundary

Treat blobs, runs, link pointers, and pin records as the immutable data plane. Future replication can set-union missing objects in the order blobs, runs, links and pins, then reconcile the destination. Preserve or rebuild destination hardlinks before using link counts for GC. Expiry and unpin remove local objects. Replicated deletion is outside this contract.

Keep the host identity, repo marker, locks and their owner records, status and its deltas, diagnostics fragments, prune marker and cursor, maintenance journal, receipts, link intents, staging, quarantine, trash, `.cr-state.json`, and `.worktree.json` local.

## Commit a durable run

1. **Reserve the retry key.** If supplied, reserve or recover its receipt using the idempotency rules below.
2. **Preflight.** Check root ownership, mode, and device invariants. Check the pending-marker threshold and use the accounting read algorithm below for logical watermarks. Use `statfs` for physical headroom. Apply the limit layers below. Read run manifests by direct existence check from markers and avoid scanning the run or blob directories.
3. **Stage.** Create a unique private `incoming/stage-<uuid>/` with a versioned `.owner.json`. Get the process start token from `/proc/<pid>/stat` on Linux or `ps -o lstart=` on macOS. Run the producer with `dir` pointing at `files/`. Require it to close every writer before settling, including writers in child processes. On failure, discard staging unless `commitOnError` requests committing the diagnostics. Surface the producer error and include the committed `runId` when diagnostics were published.
4. **Inspect, hash, and ingest.** Walk staged directories without following links. Open each regular file with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`. Reject symlinks, FIFOs, sockets and device nodes with their path. Verify device and inode, set `0o400`, and record the file's `fstat` size, mtime and ctime before inspection. Enforce the byte cap and stream to the guard and SHA-256 in one pass. Restamp after hashing and refuse changes to device, inode, size, mtime or ctime. After installing the committed file, compare `(dev, ino, size, mtime_ns)` with the stamp of the verified inode. Ignore post-link ctime because link operations by any writer can change it. Fsync the verified bytes before publication. Move empty files directly to `committed/files/`; for other files, install or reuse a shard blob, fsync its shard, then link into `committed/files/` before removing the staged link. Apply the fallback and retry rules in the hazard table. Abort on refusal and discard staging, or quarantine private refusal diagnostics when enabled.
5. **Publish.** Choose the publish timestamp and ID. Exclusively write `committed/manifest.json` at `0o400`. Fsync the manifest and prepared directories bottom-up. Before publishing the run, durably write its `.intent.json` with run ID, any planned pin and change-request link, and any receipt reference. Durably write its local status delta and public by-day pointer, both naming the publishing stage. Atomically rename `committed/` to `runs/<run-id>/`, then fsync `runs/` and `incoming/`. The rename is the visibility boundary. A by-day pointer for a still-live stage is pending until that boundary.
6. **Index.** Publish the remaining pointers and any pin, finish the receipt, then remove the stage. Put immutable records in place with an exclusive temp file (`0o600`), fsync, atomic no-clobber publication, and parent fsync. Use fsync and atomic replacement for mutable local records whose update protocol allows replacement. Use the repair rules below if the process stops after publication. Writers never rewrite `status.json`.

For `putFiles`, resolve inputs against a declared base (`base`, defaulting to the selected worktree or current directory). Absolute arguments must resolve inside the base too. Recurse into directories and copy regular files into fresh staging inodes at their base-relative paths. Reject out-of-base paths, non-regular entries, and any two inputs that yield the same destination. Open components and files without following symlinks. Keep caller files and metadata untouched. Use the same staging and inspection path for each copy.

### Idempotency

Scope keys to one canonical repository. When a caller supplies a key, durably install a versioned pending receipt at `idempotency/<sha256(key)>.json` using atomic no-clobber creation. Use `link`, Linux `RENAME_NOREPLACE`, or macOS `renamex_np(RENAME_EXCL)`. Record the command, request fingerprint, owner PID and process token, and start time. An existing receipt for another fingerprint yields `EVIDENCE_IDEMPOTENCY_MISMATCH`. A matching pending receipt with a live owner yields `EVIDENCE_IN_PROGRESS`.

Hash canonical JSON of the normalized operation, repo and semantic inputs. Sort object keys and unordered selector or ID sets, resolve aliases and effective defaults, and omit format flags, caller signals, and the retry key itself.

| Operation        | Additional fingerprint inputs                                                                                                                                        | Completed receipt data                                                            |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `put`            | Producer, source options, relative input paths and base, change request, cap, pin options, approval, and extensions. Reuse a key only for the same intended capture. | `CommittedRun`                                                                    |
| `withDurableRun` | Effective durable run options. The caller supplies a new key for a different callback or intended result.                                                            | `CommittedRun` and JSON callback result, or failure carrying the committed run ID |
| `import`         | Source digest only. The store sets the key `import:<sourceDigest>` for each written entry.                                                                           | `CommittedRun`                                                                    |
| `link`           | Change-request ID and explicit state, branch, canonical worktree, and explicit run IDs.                                                                              | `LinkResult`                                                                      |
| `pin`            | Run IDs, reference, reason, creator and expiry policy.                                                                                                               | `PinRecord`                                                                       |
| `unpin`          | Pin ID.                                                                                                                                                              | `UnpinResult`                                                                     |
| `prune`          | Apply mode, explicit time override (if any), resolver selection, and work budget. A caller-supplied resolver callback must keep the same semantics on a retry.       | `PruneReport` for the completed invocation                                        |

For `put` and `withDurableRun`, actor metadata is recorded in the manifest (preserving the first writer's actor on replay) but not fingerprinted, while source identity (`branch`, `HEAD`, `worktree`) is fingerprinted. Receipts written before actor was removed from the fingerprint mismatch once with `EVIDENCE_IDEMPOTENCY_MISMATCH`; retry with a new idempotency key.

Persist the planned effect (such as a run ID, pin ID, selected links, or journal operation and cursor) before publishing it. For keyed callbacks, require a JSON-serializable result and persist it before committing. When the operation can recover from recorded effects (currently `putFiles`, `withDurableRun` and `import`), check a dead owner's recorded effects under the repo lock and complete or roll back that attempt before retrying. If the owner is dead and the operation requires reconciliation (including standalone pin, unpin and link), preserve the pending receipt and return `EVIDENCE_RECOVERY_REQUIRED` with `swarmready evidence reconcile --apply` as `nextAction`. Reuse the recorded IDs and completion data for already-applied effects. Use the recorded operation and deletion journal to recover interrupted prune; never start a second pass for an already completed key. Apply a host-wide prune key per repo.

A matching completed receipt replays its result. If the reported run has since been pruned, return `EVIDENCE_RUN_NOT_FOUND`. Sweep completed and safely recovered receipts after the configured TTL (seven days by default). Keep unrecovered pending receipts until their effects are resolved. Receipt timestamps, including `owner.startedAt` and `completedAt`, must be exact `toISOString()` UTC strings. Require the parsed time to round-trip to the stored string. Report and preserve receipts with any other timestamp value as unreadable, and exclude them from sweeps.

### Import existing evidence

Use `repo.import(options)` or `swarmready evidence import` to move evidence from an older store or a leftover worktree into a repo. Consumers keep their own format readers: a reader turns each source record into one `ImportEntry`, and each entry becomes one run. The types are in the [TypeScript API](#typescript-api).

Resolve `root` first. Every input and link target must resolve inside it after following symlinks. Resolve an entry's `base` against `root` (default `root`) and its `files` against `base` exactly as `put` resolves inputs, storing each file at its base-relative path. A link stores the bytes of its `target` at `path`, a nonempty relative path. Resolve a relative target from the directory that holds `path` under `base`, as a symbolic link does. Reject a link whose target is missing, is not a regular file, or resolves outside `root`; nothing of that entry is stored. Record the real target path as `sourcePath`.

Without `apply: true` (CLI `--apply`), import only plans. The dry run reads every input through the same guard and byte cap as a write, without staging. It writes no run, blob, pointer, import record or receipt. Opening the repo can create its `.repo.json` marker, as reads do. The report holds one row per entry, in entry order:

| `action`         | Meaning and fields                                                                                                                                                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `import`         | The entry is written, or would be. `createdAt` is the time the run keeps, `expiresAt` its scheduled expiry (`null` when indefinite), `prunable` is `expiresAt <= now`. With apply, `runId` names the new run.                                   |
| `skip-duplicate` | The source was imported and its run is in the store: `runId` names it and `present` is `true`. An earlier entry of this call with the same digest also gives this row, with `runId` once that entry is written. Nothing is written.             |
| `skip-pruned`    | The source was imported as `runId` and prune has since removed that run: `present` is `false` and `prunedAt`, once recorded, is the removal time. The entry is never imported again, even with `--apply`: its evidence completed its lifecycle. |
| `reject`         | The entry fails validation, the guard, a link check, or the byte cap. `code`, `reason` and `nextAction` come from the error. Nothing is written.                                                                                                |

`changes` counts the runs this call published, so a repeated `--apply` reports `0`. Without `--json` the CLI prints one line per entry and a summary line.

Bound `createdAt` as follows. It never gets a fresh clock.

- **Source time.** `createdAt` is the time the source recorded, in ISO 8601 with `Z` or an offset. Reject a zoneless or unparsable value.
- **Never in the future.** Reject a `createdAt` later than the import.
- **Never earlier than the source time.** Keep the entry's `createdAt` exactly. Round digits past the millisecond up, never down. Never substitute file modification times or a fresh clock. Reject a time before 1970.
- **Retention.** The run keeps the bounded `createdAt`, derives its run ID and day bucket from it, and records the publish time in `import.importedAt`. Retention counts from `createdAt` as for any run, so an entry already past retention imports as `prunable: true` and the next `prune --apply` can remove it. `expiresAt` uses the prune schedule at plan time with the entry's change request and no pins.

Each written entry goes through the `put` path: validation, the core, configured and policy guard on the stored path, the real source path and the content, the byte cap, and capacity admission. Imports have no sensitivity override. `source.worktree`, `source.branch` and `source.headSha` stay null; put provenance in `extensions`. A change request is linked as with `put --cr`.

Make import idempotent by `sourceDigest`, whatever the entry's paths. The run records the digest in `import.sourceDigest`. Publication also creates the durable record `import/<sourceDigest>.json` with `version`, `runId`, `createdAt` and `importedAt`. The record outlives the import receipt and the run:

- **Prune** writes `prunedAt` when it removes the run. The deletion journal carries the digest and time, so a recovered prune finishes the record.
- **Reconcile** recreates a missing record from a live run's manifest. It adds `prunedAt` to a record whose run left the store without a finished prune, and completes a dead import's recorded effects.
- **Nothing deletes a record while the repo exists.** The index holds one record of under 200 bytes per distinct source ever imported into the repo. Its size is bounded by the imported corpus: repeating an import adds nothing. Lookups and the plan read a record by path and never list the directory. Only reconcile lists it, within its work budget.

The plan reads the record first: a present run gives `skip-duplicate` and a removed one `skip-pruned`. For each write the store reserves the receipt key `import:<sourceDigest>`, so concurrent imports of one source publish one run. The other attempt reports `reject` with `EVIDENCE_IN_PROGRESS`, and a rerun skips the entry.

Look up where sources stand with `repo.findImports(sourceDigests)` or `swarmready evidence list --source-digest <digest>`. The flag repeats and accepts a comma list. For each distinct digest, in request order, the lookup returns `{ digest, runId, present, prunedAt? }`:

| Result                          | Meaning                                       |
| ------------------------------- | --------------------------------------------- |
| `runId` set, `present: true`    | The run is in the store. `verify` it by ID.   |
| `runId` set, `present: false`   | Prune removed the run at `prunedAt`.          |
| `runId: null`, `present: false` | The source was never imported into this repo. |

The lookup is read-only. It reads each digest's record and checks its run directory, without scanning runs. A consumer that retires a source after import checks `present: true`, or accepts `prunedAt` as a completed lifecycle.

The codes `EVIDENCE_USAGE`, `EVIDENCE_INVALID_INPUT`, `EVIDENCE_RESTRICTED`, `EVIDENCE_RUN_TOO_LARGE`, `EVIDENCE_IN_PROGRESS`, `EVIDENCE_IDEMPOTENCY_MISMATCH` and `EVIDENCE_RECOVERY_REQUIRED` reject one entry. Any other failure, such as `EVIDENCE_DISK_HEADROOM`, stops the import with that error. Fix the cause and rerun the same import; entries already written are skipped.

## Inspect sensitive data at the write boundary

Apply the core guard to staged files before ingest, including direct producer writes and existing blob matches. Compare extensions case-insensitively. Match binary magic only at byte offset 0, except tar's `ustar` at offset 257. Binary OpenPGP requires a valid encrypted packet header. Scan the whole stream only for text markers, including PEM and message armor, dump headers, SQL statements, URIs, and consumer text matches. Detect supported signatures even when split across chunks.

| Category                                     | Reject on these paths or signatures                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Environment and secrets                      | A component starting with `.env` or named `.secrets`, or an extension `.key`, `.pem`, `.p12`, `.pfx`, `.jks`, or `.keystore`. Also reject PEM private-key begin markers.                                                                                                                                                                                                                                                                |
| Raw databases and dumps                      | `PG_VERSION`, `pg_wal`, `WiredTiger`, `mongod.lock`, filenames matching `*.sqlite*`, and suffixes `.db-wal`, `.dump`, `.bak`, `.sql`, and `.bson`. Also reject `PGDMP`, `SQLite format 3\0`, PostgreSQL and MySQL database and cluster dump headers, bulk SQL data statements (`COPY ... FROM stdin;`, `INSERT INTO ... VALUES (`), and database connection URIs.                                                                       |
| Opaque archive, compressed or encrypted data | Suffixes `.zip`, `.tar`, `.gz`, `.bz2`, `.xz`, `.zst`, `.7z`, `.rar`, `.age`, and `.gpg`. Recognize ZIP signatures (`50 4b 03 04`, `50 4b 05 06`, `50 4b 07 08`), tar `ustar` at offset 257, gzip `1f 8b`, bzip2 `BZh`, XZ `fd 37 7a 58 5a 00`, Zstandard `28 b5 2f fd`, 7-Zip `37 7a bc af 27 1c`, RAR `52 61 72 21 1a 07`, age `age-encryption.org/v1` and armored age, and OpenPGP message armor or binary encrypted packet headers. |

PNG, JPEG, WebP, GIF, MP4, WebM, and PDF are allowed media formats unless another guard rule matches. ZIP-based Office files and Playwright `trace.zip` are opaque archives. Submit their unpacked files.

Apply consumer policy additively. Match path globs and run `inspectPath` against the stored key, relative to the put base or the producer directory. In the supported minimatch-style subset, `*` and `?` match characters within a segment, `**` as an entire segment matches zero or more directories across segments (or any trailing path when last), and other characters are literal. Dot-prefixed names participate. Compile content patterns as ECMAScript `RegExp(source, "i")`, without regex delimiters or caller-supplied flags. Match configured hostnames case-insensitively against complete hostname tokens, ignoring a trailing root dot and requiring equality of every DNS label. Match database names as complete identifiers. A custom content inspector receives the stored key and streamed bytes. For put inputs, the core guard also checks the real source path. A custom policy can opt into that scope with `inspectSourcePath`, which receives the absolute real source path.

Move rules that previously checked the source path in `inspectPath` to `inspectSourcePath`. Use `relative("/", sourcePath)` to recover the previous root-relative form. Configured `blockedPathGlobs` see only the stored key. A `--base` within a blocked directory, including a base resolved through a symlink, can put that directory outside the key and prevent the glob from matching. A follow-up will cover source-path rules in JSON configuration.

Apply configured content regexes to every decoded line, including the final line without a newline. Use a streaming, non-fatal `TextDecoder` so malformed UTF-8 becomes U+FFFD and the rest of the line is still scanned. For long lines, scan successive windows of up to 64 KiB of decoded text, measured in UTF-8 bytes. Align window boundaries to code points. The maximum supported match span is 4 KiB, including context required by assertions. Use an overlap of at least 8 KiB and strictly less than 60 KiB (64 KiB minus the 4 KiB maximum span). This lets each window advance and gives a match at an artificial boundary enough context in an adjacent window. Use logical line boundaries for anchors and ignore matches that depend on an artificial edge.

On refusal, raise `RestrictedEvidenceError` with the path, rule, and the rule's recovery guidance as `nextAction`, such as unpacking an archive. Fall back to submitting a sanitized copy or omitting the file. Append the callback's trimmed `alternative` to that fallback, keeping punctuation such as apostrophes, colons, slashes, parentheses, exclamation points, and question marks. Use the fallback alone when the alternative is empty, is not a string, or contains `--allow-sensitive` after Unicode NFKC, case, and dash normalization. Apply the same flag check to the callback's `ruleId` and use `consumer` when it matches.

Before overriding a refusal in a manual `put`, obtain the owner's explicit approval for that specific regular file and cite that approval in the reason recorded in the manifest. Automated producers use the standard gate.

## Retain and reclaim

### Expiry defaults

| Class or state                                    | Default                                                  | Anchor                                                                                             |
| ------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `runtime-state`, `regenerable-cache`, `ephemeral` | Worktree lifetime for worktree-owned data                | Worktree removal, after releasing runtime leases. Host caches have a separate lifecycle.           |
| Durable, merged change request                    | 30 days                                                  | Later of `createdAt` and `mergedAt`.                                                               |
| Durable, closed unmerged change request           | 14 days                                                  | Later of `createdAt` and `closedAt`.                                                               |
| Durable, open change request                      | 21 days of inactivity                                    | Later of `createdAt` and change-request `updatedAt`. Use creation time if activity is unavailable. |
| Durable, unlinked                                 | 14 days and at least 7 days after observed worktree loss | Later of `createdAt + 14d` and `worktreeGoneObservedAt + 7d` when that observation exists.         |
| Leftover stage                                    | 10 minutes                                               | Use `startedAt` for a dead owner. For a missing or malformed owner, see below.                     |
| Quarantine                                        | 24 hours                                                 | Refusal creation time.                                                                             |
| Pin                                               | 180 days by default                                      | Pin creation time. Emit `EVIDENCE_PIN_NO_EXPIRY` on `--no-expiry`.                                 |

Preserve stages with a live owner. If `.owner.json` is missing or malformed, measure the stage directory’s `mtime` against the earlier of the system clock and the maintenance clock. If the owner version is unsupported or a read fails with an I/O error, report the problem and preserve the stage and its intended run.

Use the latest expiry across all applicable change-request links and pins. An active pin also exempts the run from eviction. `expiresAt: null` gives an indefinite pin. Renew by creating a new pin before unpinning the previous one. Prune removes expired pin records.

Write `links/worktree/<sha256(realpath)>/.worktree.json` with `{ version: 1, path, goneObservedAt }`. Store the canonical path and set `goneObservedAt` on the first observation that it disappeared, clearing it if the path is present again. Use the local observation as `worktreeGoneObservedAt` without changing any pointer or manifest.

### Change-request resolution

Accept IDs matching `^(pr|mr|cr)-[0-9]+$` or the extensible `<kind>-<url-safe>` form. The kind matches `[a-z][a-z0-9]*`. The suffix starts with an ASCII letter or digit and otherwise permits letters, digits, dots, underscores, and hyphens. Require decimal suffixes for reserved kinds `pr`, `mr`, and `cr`. Reject IDs outside the grammar. Lowercase accepted IDs and strip leading zeros from reserved numeric suffixes before storing them, keeping one digit for zero. Use the canonical ID as the encoded path segment because this alphabet is already URL- and path-safe.

Resolve a batch of `{ repo, id }` references with the library callback or the configured command outside the repo lock. Key results by `JSON.stringify([repo, id])`. For an external command, pass the reference array as JSON on stdin and read a JSON object with the same keys on stdout. Execute an argv array without a shell. Enforce the configured timeout and batch size. Treat missing or unresolved references as `unknown`. Preserve usable cache entries on `unknown` or failure. Validate each answer separately and normalize UTC timestamps ending in `Z` or `+00:00` to ISO strings with milliseconds. On resolver failure, report `EVIDENCE_RESOLVER_FAILED` with the cause and set `hasMore`. For that pass, defer TTL deletion of runs linked to a failed or deferred reference without usable cached state. Continue local maintenance and use valid answers from the same batch. With `--offline` or no resolver configured, use the cached state or the inactivity fallback from `createdAt`.

Atomically cache `{ version: 1, state, updatedAt?, mergedAt?, closedAt?, checkedAt }` in `links/change-request/<encoded-id>/.cr-state.json`. Refresh nonterminal entries. Reuse terminal timestamps when available. Recheck a cached `closed` entry when a newer change-request link arrives, because it may have reopened. A successful explicit `link --state` replaces the cached state even when the previous state was terminal. Capture the cache file stamp (or its absence) when issuing the resolver query. Under the repo lock, apply its result only if the current file still matches that stamp. On a mismatch, keep the current cached state. This compare-and-set preserves an explicit update made during a resolver call. Clear timestamps incompatible with a new state. Use a supplied timestamp where available, or the observation time for a terminal state whose event timestamp is unknown. When offline, use usable cached information. For a linked run with no known state, use the inactivity policy from `createdAt`. Consumers supply forge adapters and credentials.

### Locks and run deletion

Use SQLite locks only (`BEGIN IMMEDIATE` with `node:sqlite` or `bun:sqlite`). Use only the repo lock for repo-local maintenance, including corrupted-blob repair, stale receipt cleanup, and cache updates. Use the host lock only for cross-repo eviction. Acquire it before any repo lock, release each repo lock before changing repos, and never upgrade from a repo lock to the host lock. Ordinary unkeyed run publication takes neither lock. Preflight may attempt a bounded accounting fold with zero wait. A holder with more than one work unit folds one batch on acquire and between work units. Keep each lock-held work unit local to the filesystem and SQLite. A single-work-unit holder, such as an explicit `link --state` cache update or receipt recovery, performs only its own work.

The lock holder writes `<lock>.owner.json` with `version: 1`, PID (`pid`), the process boot token (`processToken`), and lock start time (`startedAt`). Use this record only to explain contention. SQLite determines lock ownership, so the record cannot block acquisition. Map the shared lock's `LOCK_BUSY` to `EVIDENCE_LOCK_TIMEOUT` and retain the lock path and holder details when available.

Use this two-sided protocol for run protection and deletion. A versioned journal has an `entries` array. Each entry stores `kind` (`"run"` or `"blob"`), `source`, `trash`, `stamp: { dev, ino, size, mtime_ns }`, and `phase` (`"prepared"`, `"moved"`, `"delete-pointers"`, or `"unlink"`). Encode stamp fields as decimal strings to preserve the full filesystem values. Run entries also record `runId`, observed protection records, and the planned pointer removals for rollback or replay.

1. **Publish protection.** For pin or link, install the record first and then re-check `runs/<id>/manifest.json` for every affected run. If any run is absent, remove records created by this attempt and fail with `EVIDENCE_RUN_NOT_FOUND`. Preserve preexisting records. For competing writes of the same link, reserve a no-clobber intent keyed by `sha256(JSON.stringify([changeRequest, runId]))` before installing the pointer. Record the owner and whether this attempt creates the pointer so recovery can finish or remove it. A contender must return `EVIDENCE_IN_PROGRESS` while the live owner has yet to complete its recheck. A link with explicit state applies that state before returning success.
2. **Journal and move.** Under the repo lock, verify eligibility and durably journal the run in `gc.pending.json`. Include the source and unique trash path, run ID, `(dev, ino, size, mtime_ns)` stamp, observed pin and change-request records, and pointers planned for removal. While the manifest is still live, fold its accounting marker if it has not been folded. Journal the logical bytes to subtract, verify the stamp, and atomically rename the run directory into `trash/`. Flush both parent directories.
3. **Recheck and decide.** After the move and before removing any pointer, freshly read pins and re-enumerate `links/change-request/*/<run-id>.json`, including pointers in newly created change-request directories. On any change to either set, or if a record cannot be interpreted, restore the run atomically and clear the deletion intent. Otherwise persist the deletion decision and remove the run's pointers. Before irreversible unlink, persist the `unlink` phase for the verified trash inode, then delete the run in trash. Subtract its logical usage once, recording the deletion entry's ID in the replacement snapshot. Keep that ID until the journal entry has been durably removed.
4. **Recover.** Recheck each journal entry under the lock before rolling forward. Verify stamps at the original or trash path and repeat the protection checks. Account for pointer removals already recorded for that entry, and persist their planned paths and stamps before unlinking. If protections changed before the `unlink` phase, restore the run and any pointers removed by the attempt. Once `unlink` is durable, the manifest has been absent from `runs/` since the protection check, so no new protection could have passed its existence check. Recheck that absence and the trash device and inode before resuming unlink. Partial recursive deletion can change the trash directory's size and mtime. If unlink already completed, finish the subtraction if its ID is absent from the snapshot, then clean up the journal. Report unexplained stamp changes or unsupported versions and preserve the affected data.

**Failure sequence → why the protocol prevents it.** Prune observes no pin on a run. A pin is published and its writer rechecks the live manifest successfully before prune moves the run. Prune must reread the pin after the move, see the change, and restore the run before deleting pointers or files. If the move precedes the writer's recheck, the writer must roll back and fail instead. Apply the same sequence to a change-request link arriving during eviction of an unlinked run.

### Blob collection and repair

Collect unreferenced blobs after deleting runs. For a blob orphaned by that locked pass, verify that the shard path still names the recorded inode, and `nlink === 1`. Journal it, move it to trash, then recheck the stamp and link count before unlinking. For orphans of unknown origin, also require ctime older than ten minutes before the move. If a recheck fails, preserve the inode and restore the shard name only when it will not overwrite a replacement. A writer still holding its staged file retries publication from that file if the move removed its shard path.

**Failure sequence → why the protocol prevents it.** Removing a run's last file link leaves a shard blob with `nlink === 1` and a fresh ctime. A pass that applies the grace period to that known orphan cannot reclaim its bytes before rechecking physical headroom. The pass must run blob collection after deleting the run and may collect that inode immediately after the locked trash and link-count rechecks. A writer whose link loses the trash-rename race must retry from its still-linked staged file. Logical eviction targets are independent of that physical reclaim.

### Reconciliation

`prune --apply` runs bounded reconciliation as part of its work budget. Explicit `reconcile` can inspect both published runs and pointers. Recover journaled work, regenerate missing manifest-derived pointers and local worktree metadata, recover recorded but unfinished pin/link and receipt effects, and repair accounting. For a dead stage with a published run, complete its recorded effects before reaping the stage. Report invalid manifests or missing and invalid blobs or payloads, preserving any records that cannot be interpreted. Prune a pre-publish by-day pointer only if the run is absent, the stage named by the pointer is dead or absent, and the deletion journal cannot restore the run. Only accounting folds discard stale delta markers. A live pending pointer remains eligible for reconciliation after its run appears.

Use a default work budget of 10 seconds per repo for prune, reconcile, and `size --refresh`. Charge accounting rebuilds and folds to the same budget. Start no new work unit after the budget is spent and finish any in-flight atomic update. Limit resolution to one third of the repo budget. Resume at the next request on a later pass and skip directories with no run pointers. Persist a versioned resume cursor in apply mode when the budget is exhausted. Record phase, index or shard, last completed key, and last completed periodic blob sweep. Carry newly orphaned blob work in the deletion journal across budget boundaries. Use a fixed per-phase key order and resume at the next key. Once per 24 hours of caller-scheduled maintenance, start a full orphan-blob sweep if no sweep is already in progress. A pass can collect its newly orphaned blobs without scanning every shard. Report-only invocations leave maintenance state untouched.

Finish journal recovery before each rebuild pass and persist partial totals with the resume cursor. Traverse by-day pointers in ascending run-ID order for the rebuild. Store the rebuild cursor and its partial totals in `status.json` so updates to them and to the live snapshot commit in one atomic replacement. Add live runs already represented in the snapshot as the scan passes them. Leave live runs with unfolded markers for the fold or the accounting read. While a rebuild is unfinished, apply every fold and committed deletion of a run at or before the cursor to the partial totals as well as the snapshot. At replacement, take cumulative counters and folded-ID sets from the current snapshot.

### Watermarks

Use logical bytes for repo and host watermarks, pin warnings, and Layer 3 target calculations. Use physical filesystem availability only for Layer 5 admission. Let `GB = 10^9` bytes, `roundGB(x) = round(x / GB) * GB`, `fsTotal` and `fsAvail` be capacity and available bytes from `statfs`, and `storePhysicalBytes` be the aggregate physical footprint of the store. Use explicit byte settings where supplied.

| Setting                             | Default derivation                                                                                             |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `diskHeadroomBytes`                 | `clamp(roundGB(fsTotal * 0.05), 2 GB, 20 GB)`                                                                  |
| `hostHighBytes`                     | `min(clamp(roundGB(fsTotal * 0.015), 4 GB, 25 GB), max(4 GB, roundGB((fsAvail + storePhysicalBytes) * 0.25)))` |
| `hostSoftBytes`, `hostLowBytes`     | `round(hostHighBytes * 0.80)`, `round(hostHighBytes * 0.60)`                                                   |
| `repoHighBytes`                     | `clamp(roundGB(hostHighBytes * 0.40), 2 GB, 10 GB)`                                                            |
| `repoSoftBytes`, `repoLowBytes`     | `round(repoHighBytes * 0.80)`, `round(repoHighBytes * 0.60)`                                                   |
| `repoPinnedWarnBytes`               | `round(repoHighBytes * 0.50)`                                                                                  |
| `maxRunBytes`, `maxRunCeilingBytes` | 128 MiB default, 1 GiB default ceiling. A per-call cap must fit the configured ceiling.                        |

### Five limit layers

1. **Capacity and caching.** Deduplicate by content and use caller-scheduled `swarmready evidence prune --all --apply`. The caller installs any schedule.
2. **Soft watermark.** Admit the write and ask for detached `swarmready evidence prune --repo <key> --apply` unless `AGENT_EVIDENCE_NO_BACKGROUND_PRUNE=1`. Rate-limit per repo via versioned marker files without taking a lock. Read the latest retained request marker and atomically claim the next sequence with no-clobber creation only if at least five minutes elapsed. Only the winner whose marker is still the latest sequence may spawn. Use the same request mechanism for an over-threshold accounting backlog. Maintenance may remove older valid markers, preserving the newest valid request. Report malformed markers and move them aside with an `.invalid` suffix on apply. The write does not wait for this pass.
3. **High watermark.** Attempt synchronous eviction to the applicable logical low watermark within 10 seconds. Skip busy repo and host locks for logical eviction. Scan each repo at most once per admission. After a scan with no eligible runs, skip logical eviction there for five minutes. Emergency eviction bypasses this delay. Reclaim stale stages and expired quarantine, then eligible unpinned expired runs. For early eviction, reclaim the oldest unpinned merged or closed runs, then unlinked runs older than 48 hours. Protect active pins and all runs linked to an open change request in this layer, including those eligible by inactivity. Scheduled TTL pruning still applies. Protect unresolved links from early eviction. Collect eligible blobs after run eviction.
4. **Elastic burst.** Admit writes above the high watermark while physical headroom is sufficient. Report `overCap: true` and emit a warning and metric based on logical usage.
5. **Physical headroom.** Require `freeBytes >= writeBytes * 1.5 + diskHeadroomBytes`, using the estimated write size at preflight. Share a 30-second emergency budget across host lock acquisition, repo lock waits and eviction. Recheck available bytes after acquiring the host lock and before admitting the write. After ordinary candidates, emergency eviction may include unpinned open-change-request runs idle for more than seven days. Measure idleness from the later of creation and change-request `updatedAt`, with creation as the fallback. Reclaim known orphan bytes in the same pass. If the recheck still fails the physical admission test, report `EVIDENCE_DISK_HEADROOM` with free and required GB and a runnable `swarmready evidence prune --all --apply` recovery action.

For host-wide eviction, apply each candidate priority across repos before advancing. Process repos by descending logical bytes above their repo low watermark, then by canonical key, and candidates of equal priority within a repo by oldest run first. Recheck the host target between candidates. For physical emergency reclaim, recheck filesystem availability after collecting their blobs.

## Observe usage and bound work

Only maintenance under the repo lock writes `status.json`. Keep `asOf` as the newest run ID counted in the snapshot (or `null`) for reporting. Use one accounting read for preflight and `size`: start with the snapshot and add each unfolded `status-deltas/` marker once by run ID when its run's manifest is live. The marker locates its repo's by-day pointer and summary. The value of `asOf` is informational. Compute `overCap` and bounded producer and 24-hour rollups from that total. Count shared blob storage once in physical totals. Physical, incoming, pinned, and eviction totals may reflect the last maintenance snapshot. Use `statfs` for physical admission.

Write each marker before its by-day pointer. When folding a live run, add its contribution and marker ID to the replacement snapshot before removing the marker. Retain the ID until the removal is durable. Use the same fold-then-delete order for diagnostics fragments, adding each event increment to its cumulative counter and tracking folded event IDs separately. Readers skip folded IDs and recheck the snapshot fingerprint after reading outstanding records, retrying if the snapshot changed. Rebuild accounting through reconciliation when a snapshot or marker coverage is missing or invalid. Count each live run once using the rebuild cursor and the same fold protocol. Retire only the markers whose bytes are included. Fold a run's marker before moving it out of `runs/` and subtract only when deletion commits. Discard an unfolded marker for an absent run only when its publishing stage is dead or absent and the journal cannot restore the run.

**Failure sequence → why the protocol prevents it.** Two writers read the same snapshot and then publish. If both replaced it with their own increment, the later rename would lose the first writer's increment. Writers must leave the snapshot untouched and publish distinct per-run contributions. Preflight and size must add both until maintenance folds them under the repo lock. A lower-ID writer delayed past a fold still contributes through its unfolded marker.

**Failure sequence → why the protocol prevents it.** A writer publishes a run that sorts after `asOf`. Its by-day pointer qualifies for a date-based scan, and its unfolded marker names the same run. Adding both would double the logical bytes and could trigger early eviction. A reader must add that run only through its marker until the snapshot includes it.

Before reading usage for a write, probe at most `pendingMarkerThreshold + 1` marker names. If the count exceeds the threshold (default 256), try the repo lock with zero wait and fold at most `pendingMarkerThreshold` markers. If the lock is busy, request a prune through `prune-requests/` even below the soft watermark. Use the same detached-prune rate limit and honor the opt-out for spawning. Each batch examines at most `pendingMarkerThreshold` records from each of the two queues. If a pre-existing foldable backlog exceeds the threshold after a batch, spend subsequent work units draining it before other maintenance, within the work budget. Once the ready backlog is at the threshold or below, the pending-marker count during a filesystem work unit is bounded by `p <= pendingMarkerThreshold + writes during one work unit`, counting writes still in flight at the start of the unit. Usage reads remain `O(p)` while a backlog is being drained.

A version 1 snapshot records `repo`, `generation`, `runs`, `logicalBytes`, `byProducer`, `asOf`, `folded`, `counters` and `foldedEvents`. A refresh persists a fold and updates cached `physicalBytes`, `incomingBytes` and `pinnedBytes` when the scan completes. These totals default to zero before refresh. With `since`, filter logical totals and attribution by creation time. Physical and pinned totals remain repository-wide.

Treat `status.json` as internal. Use `swarmready evidence size --all --by-producer --json` for producer attribution and `swarmready evidence size --repo <key> --by-agent --since 24h --json` for on-demand agent attribution from agent and day indexes. Use `swarmready evidence metrics --all` for OpenMetrics or append `--json` for typed samples.

| Metric                                                                                                                          | Type    | Labels and value                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------- |
| `agent_evidence_physical_bytes`, `agent_evidence_logical_bytes`, `agent_evidence_incoming_bytes`, `agent_evidence_pinned_bytes` | Gauge   | `{repo}`, size in bytes by family                                                                                |
| `agent_evidence_producer_logical_bytes`                                                                                         | Gauge   | `{repo,producer}`, logical bytes in the bounded producer breakdown                                               |
| `agent_evidence_runs`                                                                                                           | Gauge   | `{repo,state}`, state is `valid` or `invalid`                                                                    |
| `agent_evidence_evictions_total`                                                                                                | Counter | `{repo,reason}`, reason is `ttl`, `repo_high`, `host_high`, or `disk_headroom`                                   |
| `agent_evidence_over_cap`                                                                                                       | Gauge   | `{repo}`, 1 above the applicable logical high watermark, otherwise 0                                             |
| `agent_evidence_pending_markers`                                                                                                | Gauge   | `{repo}`, unfolded usage markers, including those for in-flight publications. Use it to detect a stalled holder. |
| `agent_evidence_prune_last_success_timestamp_seconds`                                                                           | Gauge   | `{repo}`, UTC Unix seconds or 0 before the first successful apply pass                                           |
| `agent_evidence_invalid_blob_repairs_total`, `agent_evidence_emlink_fallback_total`                                             | Counter | `{repo}`, repairs and committed file fallbacks respectively                                                      |

Use fixed state and reason values and a bounded producer breakdown. Keep agent run IDs, run IDs, branches and change-request IDs out of labels. In each repo, persist at most one versioned `diagnostics/<event-id>.json` fragment per operation and counter. Record the metric name and sum its increments by label values other than the bound repo. For example, multiple `EMLINK` fallbacks in one write produce one fragment with their total increment. Publish each fragment with no clobber. Maintenance folds these increments into cumulative counters in `status.json`. `metrics` reads those counters plus the unfolded fragments using the snapshot fingerprint check. Keep alert rules in the consumer.

| Operation               | Work bound                                                                                                                                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `withDurableRun`, `put` | `O(runBytes)` streaming work plus per-file metadata and the accounting read. Probe at most `pendingMarkerThreshold + 1` marker names and fold at most `pendingMarkerThreshold` records per queue per foreground attempt.                               |
| `import`                | `O(entries)` import-index reads. Each written entry costs as `put`; a dry run reads each input once without staging. `list --source-digest` reads one record and one run directory per digest.                                                         |
| `link`, `pin`, `unpin`  | `O(k)` for the runs to link or pin. Use the selected index to resolve implicit link targets.                                                                                                                                                           |
| `query`, `list`         | `O(k)` over candidates in the selected index directories. Use compact pointers and file-existence checks without opening manifests. Order fixed-width IDs in linear work. When filtering by pin, include the cost of reading the relevant pin records. |
| `size`                  | `O(1)` per cached repo snapshot plus `O(p)` for the bounded marker queue above. On-demand attribution reads the relevant indexes. `--refresh` uses the work budget under the repo lock.                                                                |
| `metrics`               | `O(1)` per cached repo snapshot plus `O(p + d)` for outstanding usage markers and diagnostics fragments.                                                                                                                                               |
| `prune`, `reconcile`    | Walk day buckets, repair indexes and account for work within the apply budget. Collect known orphan blobs after run deletion and scan all shards only for periodic sweep or explicit repair.                                                           |

## Verify a complete run

Run `swarmready evidence verify <run-id> --full` or call `repo.verifyRun(runId)` to check every manifest member, its companion blob, the absence of stray files, publication pointers, change-request links and current sensitivity rules. The result includes live retention. A successful integrity check alone does not guarantee retention. Pin the run through the end of the operation that depends on it. The existing `verify` and `verifyRef` checks keep their original scope.

The API returns `ok: false` with a reason and a safe relative path when available. Restore the affected run from a trusted copy or export it again. The default limits are 256 MiB of payload reads (including independently stored companion blobs) and 10,000 manifest members or walked entries. Set `maxBytes`, `maxEntries` or an abort `signal` for a different budget. The API checks links, sensitivity and extra files unless the corresponding `checkLinks`, `checkSensitivity` or `checkExtraFiles` option is false. Set `requireChangeRequestLink: true` to require a link. Only `allowSensitivityOverride: true` accepts an approved single-file override with a valid reason.

`setDigest` covers stored paths. `sourceSetDigest` covers checkout-relative paths, including the prefix omitted by a subdirectory base. It is null when a source path is missing, unsafe or repeated. Both use SHA-256 over `swarmready-evidence-set-v1\n` followed by one `<sha256> <bytes> <path-byte-length>:<path>\n` per file in UTF-8 byte order. Counts are decimal and each `\n` denotes a line feed. Empty sets cannot prove an export.

## TypeScript API

Import these types and functions from `@swarm-ax/swarmready-tools/evidence`. `createEvidenceStore(config)` opens a host-scoped store. Use `store.openRepo(key)` to bind an explicit repo key, or `store.openRepo({ worktree })` to derive the key and capture worktree provenance. Use a bound handle for repo operations. Call `createEvidenceStore()` to load the configuration below. Pass `sensitivityPolicy` (or its alias `policy`) to add checks to the core guard. Host operations with `all: true` work outside a checkout.

```ts
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };
export type ChangeRequestStatus = "open" | "merged" | "closed" | "unknown";

export interface ChangeRequestState {
  state: ChangeRequestStatus;
  updatedAt?: string;
  mergedAt?: string;
  closedAt?: string;
}

export type ChangeRequestResolver = (
  refs: ReadonlyArray<{ repo: string; id: string }>,
) => Promise<ReadonlyMap<string, ChangeRequestState>>;

export interface SensitivityRefusal {
  ok: false;
  version: 1;
  file: string;
  ruleId: string;
  /** Plain-text recovery guidance to append to the default, or an empty string. */
  alternative: string;
}
export type Inspection = void | { ok: true } | SensitivityRefusal;

export interface SensitivityPolicy {
  /** Inspect the stored key, relative to the put base or the producer directory. */
  inspectPath(storedPath: string): Inspection;
  /** Inspect the absolute real source path of a put input. */
  inspectSourcePath?(sourcePath: string): Inspection;
  inspector(storedPath: string): { update(chunk: Uint8Array): Inspection; finish(): Inspection };
}

export interface ActorMetadata {
  agentRunId?: string;
  sessionId?: string;
  harness?: string;
  role?: string;
}

export interface DurableRunOptions {
  worktree?: string;
  producer: string;
  actor?: ActorMetadata;
  changeRequest?: string;
  pr?: number;
  idempotencyKey?: string;
  maxBytes?: number;
  pin?: { ref: string; reason: string; days?: number | null };
  commitOnError?: boolean;
  extensions?: Record<string, JsonValue>;
  signal?: AbortSignal;
}

export type PutOptions = DurableRunOptions & {
  base?: string;
  approveSensitive?: boolean;
  approvalReason?: string;
};

export interface CommittedRun {
  overCap?: boolean;
  warnings: Array<{ code: string; message: string; path?: string; nextAction?: string }>;
  runId: string;
  directory: string;
  manifest: EvidenceManifestV2;
}

export interface ImportEntry {
  /** Lowercase hex SHA-256 of the source record: the entry's idempotency key. */
  sourceDigest: string;
  /** The source's own recorded creation time, ISO 8601 with Z or an offset. */
  createdAt: string;
  producer: string;
  /** Directory inside the import root; defaults to the root. */
  base?: string;
  /** Files or directories relative to base, stored at their base-relative paths. */
  files?: string[];
  /** Stored at path with the bytes of target, a regular file inside the import root. */
  links?: Array<{ path: string; target: string }>;
  changeRequest?: string;
  extensions?: Record<string, JsonValue>;
}

export interface ImportOptions {
  /** Every input and link target must resolve inside this directory. */
  root: string;
  /** ImportEntry values; each one is checked, and a malformed one is rejected alone. */
  entries: readonly unknown[];
  /** Write the runs. Omitted, report the plan only. */
  apply?: boolean;
  actor?: ActorMetadata;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface ImportPlanEntry {
  index: number;
  sourceDigest: string;
  action: "import" | "skip-duplicate" | "skip-pruned" | "reject";
  createdAt?: string;
  expiresAt?: string | null;
  prunable?: boolean;
  runId?: string;
  /** For a skip, whether the run is in the store. */
  present?: boolean;
  /** For skip-pruned, when prune removed the run. */
  prunedAt?: string;
  code?: EvidenceErrorCode;
  reason?: string;
  nextAction?: string;
}

export interface ImportStatus {
  digest: string;
  /** null when the source was never imported into this repo. */
  runId: string | null;
  present: boolean;
  prunedAt?: string;
}

export interface ImportReport {
  repo: string;
  applied: boolean;
  /** Runs published by this call. */
  changes: number;
  entries: ImportPlanEntry[];
  warnings: Array<{ code: string; message: string; path?: string; nextAction?: string }>;
}

export interface RunSummary {
  runId: string;
  producer: string;
  agentRunId?: string;
  createdAt: string;
  logicalBytes: number;
  fileCount: number;
}

export interface LinkOptions {
  changeRequest: string;
  state?: Exclude<ChangeRequestStatus, "unknown">;
  branch?: string;
  worktree?: string;
  runIds?: string[];
  idempotencyKey?: string;
}

export interface LinkResult {
  linkedRunIds: string[];
}

export interface PinOptions {
  runIds: string[];
  ref: string;
  reason: string;
  days?: number | null;
  createdBy?: string;
  idempotencyKey?: string;
}

export interface PinRecord {
  version: 1;
  pinId: string;
  runIds: string[];
  ref: string;
  reason: string;
  createdBy: string | null;
  createdAt: string;
  expiresAt: string | null;
}

export interface UnpinResult {
  pinId: string;
}

export interface RunFilter {
  changeRequest?: string;
  branch?: string;
  worktree?: string;
  commit?: string;
  producer?: string;
  agentRunId?: string;
  pinned?: boolean;
  since?: string;
  limit?: number;
  cursor?: string;
}

export interface PagedRunSummaries {
  runs: RunSummary[];
  nextCursor: string | null;
}

export interface VerifyResult {
  runId: string;
  valid: boolean;
  checkedFiles: number;
  issues: Array<{ path: string; reason: "missing" | "digest" | "mode" | "invalid" }>;
}

export interface SizeOptions {
  byProducer?: boolean;
  byAgent?: boolean;
  since?: string;
  refresh?: boolean;
}

export interface StoreSizeReport {
  repo: string;
  asOf: string | null;
  runs: number;
  physicalBytes: number;
  logicalBytes: number;
  incomingBytes: number;
  pinnedBytes: number;
  overCap: boolean;
  byProducer?: Record<string, { runs: number; logicalBytes: number; evictions: number }>;
  byAgent?: Record<string, { runs: number; logicalBytes: number }>;
}

export interface HostSizeReport {
  repos: StoreSizeReport[];
  totals: Pick<
    StoreSizeReport,
    "runs" | "physicalBytes" | "logicalBytes" | "incomingBytes" | "pinnedBytes" | "overCap"
  >;
}

export type MetricLabels =
  | { repo: string }
  | { repo: string; producer: string }
  | { repo: string; state: "valid" | "invalid" }
  | { repo: string; reason: "ttl" | "repo_high" | "host_high" | "disk_headroom" };

export interface MetricsReport {
  samples: Array<{ name: string; type: "counter" | "gauge"; labels: MetricLabels; value: number }>;
}

export interface MaintenanceIssue {
  nextAction?: string;
  path: string;
  code: EvidenceErrorCode;
  message: string;
}

export interface PruneOptions {
  apply?: boolean;
  now?: Date;
  resolver?: ChangeRequestResolver | Partial<ResolverConfig>;
  maxWorkMs?: number;
  idempotencyKey?: string;
}

export interface PruneReport {
  repo: string;
  applied: boolean;
  removedRuns: number;
  removedBlobs: number;
  removedStages: number;
  removedQuarantineEntries: number;
  removedPins: number;
  removedReceipts: number;
  reclaimedLogicalBytes: number;
  reclaimedPhysicalBytes: number;
  hasMore: boolean;
  issues: MaintenanceIssue[];
}

export interface ReconcileOptions {
  apply: boolean;
  maxWorkMs?: number;
}

export interface ReconcileReport {
  removedStages: number;
  removedBlobs: number;
  repo: string;
  applied: boolean;
  repairedPointers: number;
  removedPointers: number;
  repairedReceipts: number;
  recoveredJournalEntries: number;
  refreshedStatus: boolean;
  hasMore: boolean;
  issues: MaintenanceIssue[];
}

export type RepoEvidenceHandle = RepoEvidenceStore;
export interface EvidenceRef {
  version: 1;
  repo: string;
  runId: string;
  path: string;
  sha256: string;
  headSha?: string;
}
export interface RefFilter {
  worktree: string;
  path: string;
  headSha?: string;
  sha256?: string;
}
export interface Retention {
  pins: Pick<PinRecord, "pinId" | "expiresAt">[];
  changeRequest: ChangeRequestStatus | null;
  earliestPruneAt: string | null;
}
export type RefResult =
  | { ok: true; ref: EvidenceRef; bytes: number; retention: Retention }
  | {
      ok: false;
      ref: EvidenceRef;
      reason:
        | "repo-mismatch"
        | "run-not-found"
        | "path-not-found"
        | "digest"
        | "head-mismatch"
        | "invalid";
    };

export interface RepoEvidenceStore {
  readonly repo: string;
  findRefs(filter: RefFilter): Promise<EvidenceRef[]>;
  verifyRef(ref: EvidenceRef): Promise<RefResult>;
  withDurableRun<T>(
    options: DurableRunOptions,
    produce: (session: {
      dir: string;
      addExtension: (key: string, value: JsonValue) => void;
    }) => Promise<T>,
  ): Promise<CommittedRun & { result: T }>;
  putFiles(options: PutOptions, paths: string[]): Promise<CommittedRun>;
  import(options: ImportOptions): Promise<ImportReport>;
  findImports(sourceDigests: readonly string[]): Promise<ImportStatus[]>;
  linkChangeRequest(options: LinkOptions): Promise<LinkResult>;
  pin(options: PinOptions): Promise<PinRecord>;
  unpin(pinId: string, options?: { idempotencyKey?: string }): Promise<UnpinResult>;
  query(filter: RunFilter): Promise<PagedRunSummaries>;
  verify(runId: string): Promise<VerifyResult>;
  verifyRun(runId: string, options?: VerifyRunOptions): Promise<RunVerificationResult>;
  extract(runId: string, destDir: string): Promise<void>;
  size(options?: SizeOptions): Promise<StoreSizeReport>;
  prune(options: PruneOptions): Promise<PruneReport>;
  reconcile(options: ReconcileOptions): Promise<ReconcileReport>;
}

export interface EvidenceStore {
  findRefs(filter: RefFilter): Promise<EvidenceRef[]>;
  openRepo(selector: string | { worktree: string }): RepoEvidenceStore;
  size(options: SizeOptions & { all: true }): Promise<HostSizeReport>;
  metrics(options: { all: true } | { repo: string } | { worktree: string }): Promise<MetricsReport>;
  prune(options: PruneOptions & { all: true }): Promise<{ repos: PruneReport[] }>;
  reconcile(options: ReconcileOptions & { all: true }): Promise<{ repos: ReconcileReport[] }>;
}

export interface IsolateEvidenceEnvOptions {
  dir?: string;
  apply?: boolean;
}

export interface IsolatedEvidenceEnv {
  dir: string;
  root: string;
  env: {
    AGENT_EVIDENCE_ROOT: string;
    AGENT_EVIDENCE_ROOT_WITHIN: string;
    XDG_STATE_HOME: string;
    XDG_CONFIG_HOME: string;
    AGENT_EVIDENCE_CONFIG: string;
  };
  cleanup(): void;
}

export declare function createEvidenceStore(config?: StoreConfig): EvidenceStore;
export declare function isolateEvidenceEnv(
  options?: IsolateEvidenceEnvOptions,
): IsolatedEvidenceEnv;
export declare function ephemeralEvidenceDir(options: {
  worktree: string;
  ephemeralRoot: string;
  producer: string;
}): Promise<string>;

export declare function printPruneSchedule(scheduler: "systemd" | "launchd" | "cron"): string;
export declare function printAgentsMd(): string;
```

Use `findRefs` with a worktree-relative source path. Resolve the checkout key and use the worktree index, or the commit index when given a full `headSha`. Filter by `sha256` if supplied. Results are newest first. Each ref names the stored file by manifest path. `verifyRef` checks the repo, manifest entry, optional commit and stored bytes without opening the checkout. It reports `head-mismatch` only for an explicit mismatched SHA. `verifyRun` (and `swarmready evidence verify <run-id> --full`) checks the complete run manifest, canonical set digests, all stored payloads and blobs, stray files, store index and change-request links, sensitivity rules, and active pins. For CLI worktree checks, `swarmready worktree inventory` and `swarmready worktree retire` accept `--evidence-proof off|file|set`, `--evidence-root <dir>`, and `--evidence-repo <key>` (and `retire --config` honors `retire.evidence.verify: "set-v2" | "sha256"`) via a deadline-supervised read-only helper subprocess.

Retention lists active pins and reports the state of the link with the latest scheduled expiry (first canonical ID on a tie). An unresolved link gives `unknown`. No links gives `null`. The latest applicable expiry including pins is `earliestPruneAt`, or `null` for indefinite or unreadable protection. A pin with duplicate run IDs or an expiry at or before creation protects the whole repo until repaired. For a terminal request without an event timestamp, count from `checkedAt`. Apply the worktree grace period only while the worktree is absent. This is advisory. Disk pressure can evict unpinned runs earlier. Pin evidence before relying on its availability.

Require a kebab-case `producer` without leading or trailing hyphens. Map the `pr` alias to `pr-<number>`. Reject conflicting change-request IDs. A per-run `worktree` sets capture provenance. Derive its repo key and require it to match the handle's key, otherwise fail with `EVIDENCE_USAGE` before staging. Resolve `HEAD` to the selected worktree's current branch. For `linkChangeRequest`, use the union of the explicitly named run IDs and indexed branch or worktree matches. If no selector is supplied, use the current worktree. Leave provenance fields absent when neither the caller nor the configured actor environment supplies a value. Use `null` for an unknown pin creator or an explicit pin without expiry (`days: null`).

Return candidate and estimated byte counts in report-only maintenance, and performed counts for apply mode. For `prune`, omitted `apply` defaults to report-only. Keep per-repo results in canonical key order in host-wide reports. `verify` checks each distinct inode once and reports per-file mismatches. Extraction requires a destination outside the store without symlinks, hashes bytes while copying, validates output paths, copies only confined regular files, and refuses to replace an existing destination file.

## CLI

Invoke `swarmready evidence <command>` or the argv[0] alias `swarmready-evidence <command>`. Every command accepts `--json`. For repo-scoped operations, bind `--repo <key>` or derive the repo from the selected checkout. For host-scoped commands, `--all` is exclusive with `--repo`. Route `metrics` through the host handle with its requested scope. Map the other commands to the corresponding repo or host API operations.

```text
put <path...> --producer <name> [--worktree <path>] [--base <path>] [--cr <id>|--pr <number>] [--agent-run-id <id>] [--session-id <id>] [--harness <name>] [--role <name>] [--extensions <json-object>] [--max-bytes <n>] [--idempotency-key <key>] [--pin-ref <ref> --pin-reason <text> [--pin-days <n>|--no-expiry]] [--allow-sensitive --reason <text>]
import --root <dir> --entries <file> [--apply] [--max-bytes <n>]
link --cr <id> [--state open|merged|closed] [--branch <branch|HEAD>] [--worktree <path>] [--run <id>...] [--idempotency-key <key>]
list [--cr <id>] [--branch <branch>] [--worktree <path>] [--commit <sha>] [--producer <name>] [--agent-run-id <id>] [--since <duration|iso>] [--pinned] [--limit <n>] [--cursor <run-id>]
list --source-digest <digest>[,<digest>...] [--source-digest <digest>...]
verify <run-id> [--full]
extract <run-id> <dest>
pin <run-id...> --ref <ref> --reason <text> [--created-by <actor>] [--days <n>|--no-expiry] [--idempotency-key <key>]
unpin <pin-id> [--idempotency-key <key>]
size [--all] [--by-producer] [--by-agent] [--since <duration|iso>] [--refresh]
metrics [--all]
prune [--all] [--apply] [--resolver-cmd <json-argv>|--offline] [--max-work-ms <ms>] [--idempotency-key <key>]
prune --print-schedule systemd|launchd|cron
reconcile [--all] [--apply] [--max-work-ms <ms>]
init --print-agents-md
schema
```

The CLI uses the same configuration loader and core sensitivity policy as `createEvidenceStore`. `swarmready evidence schema` returns the evidence tool schema. Use `swarmready schema` and `swarmready help evidence --json` to discover the machine-readable schema and flags. `init --print-agents-md` emits a short routing snippet for consumers. `prune --print-schedule` prints a schedule without installing it. For example, `--resolver-cmd '["resolve-change-requests","--batch"]'` passes an argv array without shell interpretation. Run `prune`, `reconcile` and `import` in report-only mode unless `--apply` is present. `import --entries` names a JSON file, at most 64 MiB, that holds the array of entries.

When `put` runs from a checkout with neither `--base` nor `--worktree`, it resolves relative inputs from the current directory and records their paths relative to the checkout root. With `--worktree`, relative inputs resolve from that checkout's root by default. Use `--base <path>` to set both the input base and the root for recorded paths.

List results by descending run ID. Default to 50 results, with integer limits from 1 to 500. The cursor is the last run ID returned if another page exists, or `null` at the end. Resume strictly below the cursor. Accept an ISO 8601 UTC timestamp or a positive integer with suffix `m`, `h`, or `d` for `--since`. Include runs at or after that instant.

### Embed the evidence CLI

Import `runEvidenceCli` from `@swarm-ax/swarmready-tools/evidence` to expose the evidence commands from a consumer CLI.

```ts
import { runEvidenceCli } from "@swarm-ax/swarmready-tools/evidence";

const { envelope, exitCode } = await runEvidenceCli(process.argv.slice(2), {
  config: { policy: consumerPolicy },
  commandName: "example evidence",
});

console.log(JSON.stringify(envelope));
process.exitCode = exitCode;
```

Pass the arguments after the command prefix, such as `["put", "report.txt", "--producer", "test"]`. The runner returns the JSON envelope and exit code regardless of `--json`. The caller prints the result and sets its own exit status. Without options, the runner uses the built-in store configuration and command names.

Pass either `{ config: StoreConfig }` or `{ store: EvidenceStore }`. The config option goes through `createEvidenceStore`, so programmatic sensitivity rules compose with the core and file-configured rules. An existing store is used as supplied, with policy owned by its caller. Build it with `createEvidenceStore` to retain the core policy.

Set `commandName` to the invocation the wrapper exposes, including any prefix words. It replaces the schema name, the envelope's command prefix, and references to the built-in invocation in the init snippet and the envelope's error recovery action. Support `--help` on that invocation to serve the same discovery schema as `schema`. The schedule templates target the built-in executable. They use the default store root or the explicit `AGENT_EVIDENCE_ROOT`. With `AGENT_EVIDENCE_ROOT_WITHIN` set or under a test runner, they also consider the configured root and verify containment before printing.

### Results and errors

With `--json`, emit exactly one compact envelope on stdout, including on failure. Use the API result as `data`, or `null` when there is no result. Use `error: null` on success. Without `--json`, emit concise human-readable success output on stdout or one diagnostic with the recovery action on stderr. Multi-line text is allowed for OpenMetrics, printed artifacts, the import plan and `list --source-digest`. Use zero prompts and no pager, and omit ANSI escapes in JSON and non-TTY output.

```ts
export type EvidenceErrorCode =
  | "EVIDENCE_USAGE"
  | "EVIDENCE_CONFIG"
  | "EVIDENCE_UNSUPPORTED_OS"
  | "EVIDENCE_UNSAFE_ROOT"
  | "EVIDENCE_ROOT_OUTSIDE_BOUNDARY"
  | "EVIDENCE_DEVICE_MISMATCH"
  | "EVIDENCE_UNSUPPORTED_FILESYSTEM"
  | "EVIDENCE_RESTRICTED"
  | "EVIDENCE_INVALID_INPUT"
  | "EVIDENCE_RUN_TOO_LARGE"
  | "EVIDENCE_RUN_NOT_FOUND"
  | "EVIDENCE_PIN_NOT_FOUND"
  | "EVIDENCE_INVALID_RUN"
  | "EVIDENCE_IDEMPOTENCY_MISMATCH"
  | "EVIDENCE_IN_PROGRESS"
  | "EVIDENCE_RECOVERY_REQUIRED"
  | "EVIDENCE_LOCK_TIMEOUT"
  | "EVIDENCE_RESOLVER_FAILED"
  | "EVIDENCE_DISK_HEADROOM"
  | "EVIDENCE_CANCELLED"
  | "EVIDENCE_PRODUCER_FAILED"
  | "EVIDENCE_IO";

export interface EvidenceDiagnostic {
  code: EvidenceErrorCode;
  message: string;
  nextAction: string;
}

export interface Envelope<T = unknown> {
  schema: 1;
  ok: boolean;
  command: string;
  data: T | null;
  warnings: Array<{ code: string; message: string }>;
  error: EvidenceDiagnostic | null;
}

export declare class EvidenceError extends Error implements EvidenceDiagnostic {
  code: EvidenceErrorCode;
  nextAction: string;
  runId?: string;
}

export declare class RestrictedEvidenceError extends EvidenceError {
  code: "EVIDENCE_RESTRICTED";
  path: string;
  rule: string;
}
```

At the CLI boundary map `LOCK_BUSY` to `EVIDENCE_LOCK_TIMEOUT`, `UNSUPPORTED_PLATFORM` to `EVIDENCE_UNSUPPORTED_OS`, and `SQLITE_UNAVAILABLE` to `EVIDENCE_UNSUPPORTED_FILESYSTEM`. A lost reservation gives `EVIDENCE_IN_PROGRESS`. Map other unexpected failures, including `UNREADABLE_RECORD`, `UNSUPPORTED_RECORD` and `INVALID_HOST_ID`, to `EVIDENCE_IO`. For generated repo commands pass `--repo <key>` unless a two-segment dotless host makes the key ambiguous. In that case run from the source checkout without `--repo`.

Set `command` to the canonical invocation name, such as `swarmready evidence put`, regardless of alias. Set `nextAction` to an exact runnable recovery command where one exists. Otherwise name the admissible alternative, such as unpacking an archive for `EVIDENCE_RESTRICTED`, running on Linux or macOS for `EVIDENCE_UNSUPPORTED_OS`, or rerunning without a cancelled signal for `EVIDENCE_CANCELLED`. Expose a producer failure as the cause of `EVIDENCE_PRODUCER_FAILED`. When `verify` returns an invalid result, use its report as `data` with `EVIDENCE_INVALID_RUN`.

| Exit | Code                              | Trigger                                                                                                                          |
| ---- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 0    | —                                 | Success, with optional warnings.                                                                                                 |
| 2    | `EVIDENCE_USAGE`                  | Unknown command, missing or conflicting flags, or invalid argument syntax.                                                       |
| 2    | `EVIDENCE_CONFIG`                 | Invalid config contents or incompatible configuration.                                                                           |
| 1    | `EVIDENCE_UNSUPPORTED_OS`         | Platform outside Linux and macOS.                                                                                                |
| 1    | `EVIDENCE_UNSAFE_ROOT`            | Unsafe ownership, mode, location, or path escape in the store.                                                                   |
| 1    | `EVIDENCE_ROOT_OUTSIDE_BOUNDARY`  | Store root outside the boundary, containment could not be verified, or unbounded configured or default root under a test runner. |
| 1    | `EVIDENCE_DEVICE_MISMATCH`        | Store siblings are on different devices.                                                                                         |
| 1    | `EVIDENCE_UNSUPPORTED_FILESYSTEM` | Network filesystem or unavailable required local filesystem primitive.                                                           |
| 1    | `EVIDENCE_RESTRICTED`             | Core or consumer guard refused a file.                                                                                           |
| 1    | `EVIDENCE_INVALID_INPUT`          | Non-regular, changed, colliding, or out-of-base input.                                                                           |
| 1    | `EVIDENCE_RUN_TOO_LARGE`          | Output exceeds the effective run byte cap.                                                                                       |
| 1    | `EVIDENCE_RUN_NOT_FOUND`          | Requested run is absent at the required validation point.                                                                        |
| 1    | `EVIDENCE_PIN_NOT_FOUND`          | Requested pin is absent.                                                                                                         |
| 1    | `EVIDENCE_INVALID_RUN`            | Manifest or stored payload fails validation.                                                                                     |
| 1    | `EVIDENCE_IDEMPOTENCY_MISMATCH`   | Key was reserved for a different request.                                                                                        |
| 1    | `EVIDENCE_IN_PROGRESS`            | An attempt already owns the key or a conflicting pending record.                                                                 |
| 1    | `EVIDENCE_RECOVERY_REQUIRED`      | A matching pending receipt belongs to a dead owner and requires a store reconciliation.                                          |
| 1    | `EVIDENCE_LOCK_TIMEOUT`           | A required lock could not be acquired within the operation's wait budget.                                                        |
| 0    | `EVIDENCE_RESOLVER_FAILED`        | Report an issue and set `hasMore`. Defer affected runs without usable cache.                                                     |
| 1    | `EVIDENCE_DISK_HEADROOM`          | Physical admission test still fails after emergency reclaim.                                                                     |
| 1    | `EVIDENCE_CANCELLED`              | Caller aborted the operation.                                                                                                    |
| 1    | `EVIDENCE_PRODUCER_FAILED`        | Producer callback failed, optionally after diagnostics were committed.                                                           |
| 1    | `EVIDENCE_IO`                     | Other filesystem or storage failure.                                                                                             |

## Configuration

The base file and each fragment must declare `schemaVersion: 1` and stay within 1 MiB. The config directory, `config.d`, and every config file must be owned by the current user with group and other write bits clear. The loader opens each of them without following symlinks and refuses links. For links or foreign entries, stop and ask the configuration owner to restore the trusted settings in place. The loader checks the config directory and `config.d`, not their ancestors. A user who can write an ancestor can rename or replace the config directory, so keep every ancestor writable only by you or root. Under umask `0002`, new files get mode `0664`, which the loader refuses. Create them under `umask 077`, or run `chmod go-w -- <path>`. The loader skips `config.d` entries whose names start with a dot, such as editor lock files.

A missing default config file, config directory, or `config.d` is allowed. A missing file named by `AGENT_EVIDENCE_CONFIG` fails with `EVIDENCE_CONFIG`, so a typo cannot drop sensitivity rules. Start a new configuration as a deliberate step, for example `(set -C && umask 077 && mkdir -p -- ~/.config/agent-evidence && printf '%s\n' '{"schemaVersion":1}' > ~/.config/agent-evidence/config.json)`. Empty config path variables select the default paths. A `root` in a file must be an absolute path. Keys under `repos` take the forms `store.openRepo(key)` accepts, and `owner/repo` expands with the final `defaultHost`. Programmatic settings override file settings at the same scope. An invalid setting fails with `EVIDENCE_CONFIG`, naming the file, the key path, and the admissible values. Use `loadEvidenceConfig(options)` to inspect the merged settings without opening a store.

Read `AGENT_EVIDENCE_CONFIG` if set, otherwise `${XDG_CONFIG_HOME:-$HOME/.config}/agent-evidence/config.json`. Merge `config.d/*.json` from the same directory in lexical filename order after reading the base file. Fragments may contain any subset of settings and must declare `schemaVersion: 1`. Merge objects by key. Union and deduplicate all arrays under `sensitivity` across the base file, fragments, and programmatic options, including arrays under `repos.<key>.sensitivity`. Apply the same union when combining the shared and repo sensitivity settings. Replace other arrays and scalars by precedence. Validate the merged config. `AGENT_EVIDENCE_ROOT` takes precedence for the root.

**Failure sequence → why the protocol prevents it.** One fragment blocks `service-a.example.invalid`. A later fragment for the same scope blocks `service-b.example.invalid`. Array replacement would silently allow the first hostname. The merge must keep both entries, including when the fragments target the same repo override.

```ts
export interface QuotaConfig {
  strategy: "host-derived" | "explicit";
  hostLowBytes: number | null;
  hostSoftBytes: number | null;
  hostHighBytes: number | null;
  repoLowBytes: number | null;
  repoSoftBytes: number | null;
  repoHighBytes: number | null;
  repoPinnedWarnBytes: number | null;
  diskHeadroomBytes: number | null;
  maxRunBytes: number;
  maxRunCeilingBytes: number;
}

export interface RetentionConfig {
  mergedDays: number;
  closedDays: number;
  openInactiveDays: number;
  unlinkedDays: number;
  minWorktreeGoneDays: number;
  incomingStaleMinutes: number;
  quarantineHours: number;
  defaultPinDays: number;
  receiptDays: number;
}

export interface ResolverConfig {
  mode: "offline" | "command";
  command: string[] | null;
  timeoutMs: number;
  batchSize: number;
}

export interface SensitivityConfig {
  blockedHostnames: string[];
  blockedDatabaseNames: string[];
  blockedPathGlobs: string[];
  blockedContentPatterns: string[];
}

export interface RepoConfig {
  quotas?: Partial<
    Pick<
      QuotaConfig,
      | "repoLowBytes"
      | "repoSoftBytes"
      | "repoHighBytes"
      | "repoPinnedWarnBytes"
      | "maxRunBytes"
      | "maxRunCeilingBytes"
    >
  >;
  retention?: Partial<RetentionConfig>;
  changeRequestResolver?: Partial<ResolverConfig>;
  sensitivity?: Partial<SensitivityConfig>;
}

export interface EvidenceConfigFile {
  schemaVersion: 1;
  root: string | null;
  defaultHost: string;
  quotas: QuotaConfig;
  retention: RetentionConfig;
  changeRequestResolver: ResolverConfig;
  sensitivity: SensitivityConfig;
  actorEnv: { agentRunId: string[]; sessionId: string[] };
  verifyOnReuse: boolean;
  quarantineRefusals: boolean;
  pendingMarkerThreshold: number;
  ephemeralRoot: string;
  repos: Record<string, RepoConfig>;
}

export interface StoreConfig extends Partial<
  Omit<EvidenceConfigFile, "quotas" | "retention" | "changeRequestResolver" | "sensitivity">
> {
  quotas?: Partial<QuotaConfig>;
  retention?: Partial<RetentionConfig>;
  changeRequestResolver?: Partial<ResolverConfig> | ChangeRequestResolver;
  sensitivity?: Partial<SensitivityConfig>;
  sensitivityPolicy?: SensitivityPolicy;
}
```

The following JSON shows the generic defaults. An explicit in-process resolver configures a callback. For `prune`, an explicit resolver callback replaces the selected repo's resolver. A resolver settings object overrides the provided fields. Repo or invocation overrides of only timeout or batch size keep a shared callback. An explicit mode selects offline or command resolution. `--offline` passes `{ mode: "offline" }` to disable resolution for that invocation.

```json
{
  "schemaVersion": 1,
  "root": null,
  "defaultHost": "github.com",
  "quotas": {
    "strategy": "host-derived",
    "hostLowBytes": null,
    "hostSoftBytes": null,
    "hostHighBytes": null,
    "repoLowBytes": null,
    "repoSoftBytes": null,
    "repoHighBytes": null,
    "repoPinnedWarnBytes": null,
    "diskHeadroomBytes": null,
    "maxRunBytes": 134217728,
    "maxRunCeilingBytes": 1073741824
  },
  "retention": {
    "mergedDays": 30,
    "closedDays": 14,
    "openInactiveDays": 21,
    "unlinkedDays": 14,
    "minWorktreeGoneDays": 7,
    "incomingStaleMinutes": 10,
    "quarantineHours": 24,
    "defaultPinDays": 180,
    "receiptDays": 7
  },
  "changeRequestResolver": {
    "mode": "offline",
    "command": null,
    "timeoutMs": 5000,
    "batchSize": 50
  },
  "sensitivity": {
    "blockedHostnames": [],
    "blockedDatabaseNames": [],
    "blockedPathGlobs": [],
    "blockedContentPatterns": []
  },
  "actorEnv": {
    "agentRunId": ["AGENT_EVIDENCE_RUN_ID", "AO_RUN_ID"],
    "sessionId": ["AGENT_EVIDENCE_SESSION_ID", "T3CODE_THREAD_ID"]
  },
  "verifyOnReuse": false,
  "quarantineRefusals": false,
  "pendingMarkerThreshold": 256,
  "ephemeralRoot": ".evidence/ephemeral",
  "repos": {}
}
```

Key `repos` by canonical repo key. Inherit quota, retention, and resolver fields from the shared defaults and apply the selected repo's overrides. The strategy `host-derived` derives only `null` limits. The strategy `explicit` requires all watermark, pinned-warning, and headroom byte values. Validate `low <= soft <= high` for the effective repo and host limits, nonnegative byte counts, and `0 < maxRunBytes <= maxRunCeilingBytes`. Use positive integers for durations, timeout, batch size, and `pendingMarkerThreshold`. In `command` mode, require a nonempty argv array with an executable in its first element. Use the first nonempty configured environment value per missing actor field. Require `ephemeralRoot` to be confined to the selected worktree. Keep config and consumer policy outside the evidence data plane.
