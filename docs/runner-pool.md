# Budget a shared GitHub Actions runner pool

Commit `.github/runner-pool.json` in each participating repository with the same
capacity, reserve, and repository weights. Weights must sum to one. This example
shares 60 runners equally and reserves 10 slots.

```json
{
  "schema": "runner-pool-v1",
  "poolCapacity": 60,
  "burstReserve": 10,
  "maxRunsPerRepo": 15,
  "requestTimeoutMs": 4000,
  "totalTimeoutMs": 8000,
  "maxConcurrency": 4,
  "repos": [
    { "repo": "example-org/repo-a", "weight": 0.5 },
    { "repo": "example-org/repo-b", "weight": 0.5 }
  ]
}
```

Run `swarmready runner-pool check` to validate the file offline. Both commands
accept `--config FILE` and use `--self OWNER/REPO` or `GITHUB_REPOSITORY` to
identify the current repository. For `budget`, that repository must be set and
listed in `repos`.

## Size a workflow

Call `budget` before sizing a matrix or opening a second lane.

```sh
swarmready runner-pool budget --ideal-shards 12 --min-shards 2 \
  --fixed-lane-jobs 1 --max-two-lane-shards 12 --first-lane-pending \
  --github-output "$GITHUB_OUTPUT"
```

The outputs are `recommended_shards`, `allow_second_lane`, and `degraded`.
Use `--json` to inspect the full snapshot, decision, and warnings.

Set `permissions: { actions: read }` on the workflow or job and pass its token
through `GITHUB_TOKEN`. For repositories that token cannot read, supply a token
with **Actions: read** access to every configured repository. The CLI uses
`--token-env VAR` when present. Otherwise the first nonempty value wins in
this order, `RUNNER_POOL_TOKEN`, `ACTIONS_TOKEN`, `GITHUB_TOKEN`, then `GH_TOKEN`.

The measurement sums queued and in-progress jobs. To exclude the budgeting job
in the current repository, use `--exclude-job-id` (`excludeJobId`). Otherwise
use `--exclude-job-name` (`excludeJobName`) with `--exclude-run-id` or
`GITHUB_RUN_ID` to match one job in that run. By default the run ID alone
excludes at most one in-progress job. Disable that fallback with
`--no-exclude-self-slot` (`excludeSelfSlot: false`) to count the full run.

## Burst, yield, and degradation

Usable capacity is capacity minus reserve. A repository's fair share is
`floor(poolCapacity × weight + 1e-9)` clamped from one to usable capacity.
The target is `min(usablePool, max(fairShare, usablePool - peerDemand))`.
Either repo in the example can burst to 50 when its peer is idle and yields
to 30 once its peer has demand of 20 or more. After subtracting its own demand
and fixed jobs, the first lane retains its minimum shard count even at zero
available slots. The second lane requires sufficient slots and a shard count
within `--max-two-lane-shards`. When `--first-lane-pending` is set, the
first lane's cost is subtracted before deciding whether to allow the second.

The command takes one bounded REST snapshot. A run sample that omits active
runs or a jobs page that omits jobs is treated as a failed read. Missing
credentials, rate limits, timeouts, and other read failures also degrade the
decision. It uses the fair-share cap, disables the second lane, and exits zero
with `RUNNER_POOL_DEGRADED`. If the current repository's read failed, available
slots are zero and the first lane keeps its minimum.

## Import the library

```ts
import {
  decidePoolBudget,
  loadRunnerPoolConfig,
  measureRunnerPool,
} from "@swarm-ax/swarmready-tools/runner-pool";

const config = loadRunnerPoolConfig();
const snapshot = await measureRunnerPool(config, {
  selfRepo: "example-org/repo-a",
  token: process.env.RUNNER_POOL_TOKEN ?? "",
});
const decision = decidePoolBudget(config, snapshot, {
  idealShards: 12,
  minShards: 2,
  maxShards: 12,
  fixedLaneJobs: 1,
});
```

Use `parseRunnerPoolConfig` for already parsed JSON. To run the command in
process, pass a subcommand and its options to `runRunnerPoolCli`, for example
`runRunnerPoolCli(["check", "--self", "example-org/repo-a"])`. The caller
formats the returned result and handles the exit status.
