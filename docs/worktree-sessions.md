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

Require `data.complete === true` before using the snapshot to clear ownership.
An incomplete read exits 0 with an empty session list and a
`WORKTREE_SESSIONS_INCOMPLETE` warning. Follow the warning's retry action.
