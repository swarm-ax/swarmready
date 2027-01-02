# Export worktree sessions

```sh
swarmready worktree sessions --harness t3 --repo-dir ./example --json
```

The export reads local T3 session metadata from SQLite in read-only mode, including
committed WAL data. Use `--state PATH` to select a store. By default it uses
`statev2.sqlite` under an absolute `T3_USERDATA_DIR` or under `~/.t3/userdata`.
`--lookup-timeout-ms` sets the lookup budget (default 5000 ms).

Read the snapshot from `data` in the v1 JSON envelope. It contains `repo`,
`observed_at`, `complete`, and `sessions`. The repository ID is the lowercased
origin host and repository path, with URL credentials and the `.git` suffix
removed. Local origins or repositories without an origin use the parent of the
canonical Git common directory. Use `--repo ID` to match a consumer's explicit ID.

A session includes its ID, state, and the `settled`, `resumable`, and `retry`
flags. Linked checkout metadata can include `path` and a full `branch` ref.
`checkout: "none"` omits both fields, including for the primary checkout.
Archived or deleted threads (`archived_at`, `deleted_at`, or `payload_json`
`archivedAt` / `deletedAt`) report `state: "closed"` and ignore dormant
`snoozedUntil`, `limitRecovery.resetAt`, and `autoResume` fields unless a live
signal remains. Residual `subagents` rows in `running` or `idle` do not keep a
parent running when the parent or child is archived or deleted, except when the
child still has a direct live signal, `child_thread_id` is absent, or delivery
is `pending` or `claimed` for a non-archived parent.
A settled row on a live linked worktree whose earliest closing timestamp
(`settledAt`, `archived_at`, `deleted_at`, `payload_json.archivedAt`, or
`payload_json.deletedAt`, never `updated_at`) precedes the checkout's
`max(target.birthtimeNs, .git.birthtimeNs)` truncated to milliseconds reports
`checkout: "none"` instead of attributing the newer checkout generation.
The T3 adapter never synthesizes `checkout_pin` from live `lstat` on rows
without a persisted pin.
A linked worktree that Git still registers counts even when its directory was
moved or deleted. A settled row for an unregistered checkout proven absent
through real directories reports `checkout: "none"`; an open or active row
keeps `path`. A missing path below a symlink or an unreadable directory, or
with a `.` or `..` segment, is unresolved: it has no `path`, `branch`, or
`none`.

Repeat `--thread-id ID` to also report threads from other projects. A requested
thread with a checkout in this repository has its normal row. A requested thread
without one has only `id`, the state fields, and `checkout: "none"`, with no data
from its project. This means that T3 knows of no checkout of this repository for
the thread. It does not prove that a worktree created from a shell is free. A row
without `checkout` and without `path` has an unresolved location: treat its
checkout as unknown. Delegated children are not added; request their IDs if you
need them. An ID that T3 does not have is omitted and `complete` stays `true`, so
compare the returned IDs with the requested IDs.

Require `data.complete === true` before using the snapshot to clear ownership.
An incomplete read exits 0 with an empty session list and a
`WORKTREE_SESSIONS_INCOMPLETE` warning. Follow the warning's retry action.
