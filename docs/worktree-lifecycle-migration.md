# Migrate a worktree lifecycle

Use this guide to replace a harness's setup and retirement code with `swarmready worktree`. Keep the existing lifecycle until the new checks and project resource adapter have been exercised on disposable checkouts. The [lifecycle cases](worktree-lifecycle-cases.md) provide adversarial scenarios.

## Prerequisites

Install `@swarm-ax/swarmready-tools` and invoke its `swarmready` executable. The package supports Linux and macOS and requires Node.js 22.17 or later. Full admission, process and mount inspection, and missing-admin recovery require Linux. Use `swarmready help worktree` and `swarmready worktree contract --json` for the installed version's interface and reasons. Git and any configured adapter executables must be available to the caller.

## Project configuration

Start with [the example](examples/worktree-setup.config.json). Pass a trusted JSON file as `--config`: it must be a regular, single-link file owned by the current user, not group- or world-writable, at most 65536 bytes. Unknown fields are rejected. Paths in steps are safe repository-relative POSIX paths; argv arrays contain nonempty strings. Required fields have no implicit default unless stated below.

Under a umask such as `0002`, Git checks out regular non-executable files with mode `0664` and executable files with mode `0775` (Git does not track arbitrary mode bits beyond executable). Trusted `--config` rejects group- or world-writable files so other local accounts or group members cannot modify commands, paths, or policy that `swarmready` trusts. Keep the config outside the checkout with `install -m 0600 <src> <dst>`, or tighten permissions on the file before running with `chmod 0600 <path>` or `chmod go-w <path>`.

- Root: `version: 1`, `projectId` (identifier), `exclude` (array of exclusion patterns), `steps` (array), and `commands` are required. `profile` and `retire` are optional. `ignored` and `protectedBranches` are not fields in this file: configure retirement policies separately through the worktree options and user policy.
- Every step has a unique identifier `id` and a `kind`. A `command` step requires `command` (argv), positive integer `timeoutMs`, and `phase` (`install` or `post-install`); optional `cwd` defaults to the target. Optional `retry` requires `maxRetries: 1` and either nonempty `onTokens` or `onAnyNonZero: true`; `withoutArgs` and `replaceArgs` are optional nonempty string arrays. Optional `fingerprint` requires nonempty path arrays `inputs` and `installedPaths`, and `toolchainCommands` (array of argv arrays).
- A `copy` step requires `from: "primary"`, nonempty `paths`, `existing` (`preserve` or `overwrite`) and `missing` (`fail` or `skip`). A `merge` step requires `from: "primary"`, `sourceDir`, `targetDir`, `missing`, `fileMode` (384 or 256), `dirMode` (448 or 320), and `symlinks: "preserve"`. Both accept optional `exclude` patterns, added to the root exclusions. These policies have no defaults.
- `profile` requires `allocate: "on-demand"`, the same `projectId`, positive `slotCount`, nonempty `ports` entries with unique `name` and positive `base`, and `cachePath`. Each entry accepts an optional positive integer `stride` (default `1`), and assigns `base + slot * stride` to slots `0` through `slotCount - 1`. Every assigned port must be unique and within `1..65535`. With 800 slots, bases `3000` and `3333` and stride `40` for both services yield disjoint allocations. Optional `sharedReservedSlots` is an array of slot numbers below `slotCount`; optional `command` is argv and `timeoutMs` is a positive integer, defaulting to 30000 ms.
- `retire` requires boolean `requiresStoppedServices`, `onFailure: "keep-worktree"`, and `removeCheckoutAfter: "recheck"`. Optional `evidence` requires `verify` (`"sha256"` or `"set-v2"`), positive `timeoutSeconds` and positive `maxMiB`; `"set-v2"` also accepts optional boolean `allowMultipleRuns`, `allowSensitivityOverride`, and `requireChangeRequestLink` (each defaults to `false`) plus positive integer `maxEntries`. Optional `releaseHook` requires argv `command`, `outputFormat: "json"` and positive `timeoutMs`. Optional `preserveVolumesDefault` is boolean and defaults to false; optional `reconciliationGraceSeconds` is a nonnegative integer, defaulting to 86400 seconds.
- `commands` contains required nonempty diagnostic strings `setup`, `allocateRetry`, `inspectResource`, `applyProfileAfterStop`, and `releaseRetry`, plus optional `repair`. These are suggested commands, not executable hook definitions. Set them to commands valid for your integration; the example's resource subcommand labels are illustrative strings, not supported `resource` syntax.

## Harness setup

After Git creates a linked checkout, invoke:

```sh
swarmready worktree setup --config /path/to/worktree-setup.config.json --target /path/to/checkout --source /path/to/primary --json
```

`--target` defaults to the current directory. Omit `--source` only when the primary can be verified from the Git common directory. `--check` inspects readiness without running setup; temporary targets require `--allow-tmp-target`. On a matching fingerprint with installed paths present, the command step can be skipped; changed inputs, toolchain or missing installation require work again.

The JSON envelope has `schema: 1`, `ok`, `command`, `data`, `warnings`, and `error` (null or an object with `code`, `message`, and `nextAction`). Its `data` contains a setup result with `ok`, `mode` (`setup`, `check`, or `primary`), `completed` step outcomes and `pending` IDs; failures can include `reason`, `failed`, `detail`, and `next`. Exit 0 means success, 1 means action is required, and 2 means invalid usage or config. Inspect both the envelope and result, rather than treating every report as readiness.

Setup records a `SetupOwnerReceipt` with schema 1, project and owner IDs, hex-encoded common, target and admin paths, `recordedAt`, and a `targetPin` identifying the target inode; `gitFilePin` is optional. Preserve this external ownership evidence. Older receipts without `targetPin` cannot authorize missing-admin recovery; arrange a verified migration while the checkout is healthy rather than fabricating a pin.

## Ownership producer

Pass `--ownership /path/to/ownership-config.json` to inventory or retirement. The config has `repo` (string), nonempty `requiredSources` (string array), positive `maxAgeMs`, and either `file` (snapshot path) or `command` (nonempty argv) with positive `timeoutMs`. A command argument exactly equal to `{repo-dir}` is replaced with the repository path. Alternatively use `--ownership none` only when the repository has no external owners to consult.

The snapshot has `repo` equal to the configured value, `complete: true`, optional `unclaimed`, timestamps `observed_at` and `valid_until`, `sources` and `claims` arrays. Each source has exactly `id` and `status: "ok"`; IDs are unique and cover all required sources. Each claim has `owner_ref`, `state` (`active`, `unknown`, or `clear`) and exactly one selector: canonical real `path`, canonical real `admin_dir`, full `branch` ref under `refs/heads/`, or `pr` with `forge`, `repo`, `id` (string or positive integer), and a full repository-length hexadecimal `head_sha`. An `active` or `unknown` path claim also covers descendants; a `clear` path claim covers only the exact checkout root. A PR claim matches repository and checkout HEAD.

Unknown fields in the snapshot or a `pr` selector invalidate it. `unclaimed` is the state of a checkout no claim matches: `clear` (default) or `unknown`, which keeps every checkout without its own claim. Under `unknown`, a `clear` claim must select by `path` or `admin_dir`. Before emitting it, require `worktree contract --json` to list the value in `ownership.unclaimed`, because releases up to 0.19.x ignore the field.

A snapshot must be observed no later than now, before its expiration, within `maxAgeMs`, and, after release, no earlier than release. Missing, invalid, stale, conflicting or unavailable ownership yields unknown and keeps the checkout. Produce a fresh complete snapshot for revalidation.

## Resources and release

Run `swarmready worktree resource --config /path/to/worktree-setup.config.json --target /path/to/checkout --json` separately from setup. `--check` checks readiness; `--apply` applies the profile, and `--slot N` selects a nonnegative slot. `--check` cannot be combined with either `--apply` or `--slot`. `--source` and `--allow-tmp-target` have the same purpose as setup. Stop services before applying a changed profile when instructed by the result.

A release hook receives JSON on stdin: `schema: 1`, `repoCommon`, `canonicalTarget`, `adminDir`, `planSha256`, boolean `preserveVolumes`, and `outstandingStepIds`. Return JSON with `schema: 1`, the same `planSha256`, `status` (`released`, `preserved-by-policy`, or `retryable-failure`), `steps` (objects with `id`, `status`, optional `detail`), `remainingStepIds`, and optional boolean `retryable`. Step statuses are `completed`, `blocked`, or `preserved by policy`. Receipts are durable; completed steps do not regress on retry. The digest binds the serialized `ClosePlan` (`ownerTarget` and ordered `steps`) including resolved program paths. Return only results consistent with the plan, outstanding steps and preservation policy.

For configured retirement and missing Git administration, the project allocator must publish a private external `close-<checkoutId>.json` beside the setup receipt before retirement or admin loss. Its schema 1 contains `bindingSha256`, `volumeStepIds`, `branch`, `head`, `recordDir`, `planSha256`, and `plan`; the binding covers the owner record, configured hook command, identity and plan digest. The close plan has `ownerTarget` and ordered steps containing only `id` and `ownerTarget`. See [the validator](../packages/swarmready-tools/src/worktree/missing-admin-release.ts) for the precise binding and file checks; a copied profile cache is not a plan.

Starting in 0.15.0, add `--apply` to manual retirement scripts using `--path` and landing scripts using `--branch`. On Linux both selectors preview by default. Keep `--mode auto` for automatic triggers. Manual evidence discard requires `--apply --path PATH --discard-evidence REL=SHA256` with exactly one path. On native macOS arm64 use `inventory` for preview and `retire --apply --path PATH --process-visibility same-uid-visible` with owner consent for removal.

Preview with `swarmready worktree retire --config FILE --path PATH --ownership CONFIG --json`. With `retire.releaseHook`, preview checks checkout eligibility only. Add `--apply` to verify the allocation and run the hook under exclusive admission. Use `--preserve-volumes` or set `retire.preserveVolumesDefault` to request preservation. A missing or mismatched plan, hook failure or invalid response keeps the checkout. Inspect the release receipt before retrying.

To verify exported durable evidence during `inventory` or `retire`, pass `--evidence-proof file|set --evidence-root DIR --evidence-repo KEY` (use `"set"` for complete set-digest and full-run verification, `"file"` for legacy per-file SHA-256 verification, or `"off"` to disable when no project config requires it). Both `--evidence-root` and `--evidence-repo` are required when `--evidence-proof file|set` is passed and rejected when proof is `off`. When `--config` sets `retire.evidence`, `retire` honors `verify` (`"set-v2"` maps to `set`, `"sha256"` maps to `file`), `timeoutSeconds`, `maxMiB`, and `"set-v2"` opt-ins; conflicting or weaker `--evidence-proof` values exit 2, and omitting `--evidence-root`/`--evidence-repo` stays fail-closed on any ignored evidence file. Store reads run in a deadline-supervised read-only helper subprocess so stalled mounts time out within the pass or seal budget without creating store files.

Run `swarmready worktree recover --config /path/to/worktree-setup.config.json --target /path/to/checkout --repo-dir /path/to/primary --ownership /path/to/ownership-config.json --json` after external admin loss. Add `--preserve-volumes` to preserve volumes; the configured default also applies. Recovery releases only verified resources, keeps the directory for repair, and reports action required. Missing evidence or an identity mismatch prevents release.

## Migration order

1. Inventory existing registrations and ownership, ignored-file, protected-ref, process, mount, forge and user retirement policies. Review every Keep and its `next` action.
2. Add the project config and setup hook. Exercise `--check`, failure and retry; confirm owner receipts and pins on new checkouts.
3. Integrate resource allocation and the release hook, including external close plans and durable receipts. Test partial failure, retries and volume preservation.
4. Replace caller preview with `inventory` and guarded `retire` preview; use `retire --apply` only after reviewing results and supplying the required policy. Retirement revalidates before removal and keeps on uncertainty. Consult the contract for reason-specific exits: a Keep can exit 0 before mutation, so inspect each verdict.
5. Exercise `recover` for external admin loss with valid and invalid evidence. Address older unpinned receipts while their checkouts remain healthy.
6. Remove custom lifecycle scripts only after the harness consumes the JSON results, repair commands and durable records and the lifecycle cases pass.
