# CI failure classification and recovery

The classifier scans **all failed jobs from one attempt**, including failed matrix jobs. For automatic recovery, it uses the jobs API's step conclusions and checks that executed steps line up with log headers in order and within their recorded time windows. This keeps error annotations from successful steps out of the evidence and includes failed steps that keep logging after an error. A missing timeline, extra `##[group]Run …` header, or other mismatch suppresses retries.

Every failed job must have identifiable failing steps, and every such step must match a transient signature for the run to be eligible for retry. Otherwise the result is `functional-defect`. When all failures are transient, the first class with a match wins in this order: `infrastructure`, `environment`, `intermittent-test`. Missing, empty, unreadable, and invalid UTF-8 logs make a sample incomplete. If a complete sample has no recognizable failing step in a job, the result is still `functional-defect` and `complete` remains `true`.

The CLI, classifier, and workflow files come from `@swarm-ax/swarmready-tools`, which runs on Linux and macOS. The copies in `@swarm-ax/swarmready` are deprecated; see [the migration notes](adopt.md#move-to-the-cli-tools-package).

```sh
pnpm add -DE @swarm-ax/swarmready-tools@0.9.1
```

## Validate a sample locally

Save each failed job's full log as a separate file. With logs alone, a nonzero process exit or any `##[error]` line is evidence that a step failed. An unmarked `Run` group makes the sample ambiguous because its conclusion is unknown. Local validation can therefore suppress retries that the workflow can safely classify with its timeline. Use `--complete` only when you have every failed job's full log. Omit it when inspecting excerpts or when GitHub reports truncated logs.

```sh
pnpm exec swarmready ci-classify --complete job-build.log job-tests.log > result.json
```

The CLI writes one JSON record to stdout and one human summary to stderr. The record includes `classification`, `complete`, the winning class's signature IDs, and sorted, unique `testIds`. Test IDs are present only when `intermittent-test` wins. The classification is available to JavaScript via `import { classifyFailure } from "@swarm-ax/swarmready-tools/ci-recovery"`. Pass `{ complete, logs }` with one string per failed job and `null` for unavailable logs. The classifier operates on these inputs alone. To use the same evidence as the workflow, pass `jobSteps` with the jobs API's ordered steps for each corresponding log.

The built-in patterns cover explicit runner or package network failures, Docker registry failures, Git remote failures (including curl diagnostics from Git RPCs), disk exhaustion, container memory exhaustion, and an explicit test-runner marker. A recognized assertion or test failure after a transient signature in the same failing step takes precedence over the transient match.

The classifier strips ANSI terminal control sequences, including SGR colors, before checking for test-failure markers. It recognizes lines starting with `AssertionError`, `not ok` followed by a TAP test number, `FAIL` followed by whitespace, and `N test(s) failed`. It also recognizes standalone `ℹ fail N` and `N failed` lines with positive counts, as reported by the Node.js spec reporter and Playwright. For pytest, it recognizes `E` followed by whitespace and `assert` or `AssertionError` (including `--tb=short`), `FAILED path::test` or `FAILED path.py` entries, and summaries starting with a positive failure count such as `=== 3 failed, 1 passed in 0.01s ===` or `3 failed, 1 passed in 0.01s` (including `-q -rN`).

A passing pytest rerun can still veto a retry when a traceback or captured output includes a recognized failure marker. This can occur with `--rerun-show-tracebacks` or when `-rA` or `-rP` displays captured output from a passing test. Commands that recover and then report failures in other formats can still look transient, so use separate steps for setup and tests when possible.

Emit the marker only when the test runner has evidence for an individual test, such as a failed test passing on its own in-process retry while the job still fails:

```text
SWARMREADY_INTERMITTENT_TEST tests/cart.test.ts::loads-cart
```

Use a permanent ID independent of attempt, worker, and matrix configuration. It may contain up to 120 ASCII characters from letters, digits, periods, underscores, colons, slashes, and hyphens, starting with a letter or digit. An assertion failure or a passing workflow rerun alone supplies no test ID.

### Network and runner signatures

- `pnpm-connection` recognizes registry and tarball HTTP 5xx errors, the resolver network error code on a headline or a continuation line, and explicit connection failures in metadata fetch errors. pnpm also emits `ERR_PNPM_RESOLVING_NPM_RESOLVER_NETWORK_ERROR` for refused connections, nonexistent DNS names, and misconfigured TLS. Those failures are eligible for one automatic retry. HTTP 401 and 404 remain `functional-defect`. A bare `ERR_PNPM_META_FETCH_FAIL` or an offline cache miss supplies no transient evidence. The pnpm 12 headline omits the registry host. A 5xx response from a pnpm registry started by the job can also trigger one automatic retry.
- `git-remote-transient` recognizes HTTP 500, 502, 503, and 504 in Git remote access and RPC errors, as well as resets or timeouts in both contexts. Git RPC errors can omit the host, so a matching failure against a Git server started by the job can also trigger one automatic retry. Run tests of the job's Git server under a reporter that emits a recognized failure marker after the Git output to suppress that retry.

Both signatures recognize diagnostics with ANSI terminal colors.

GitHub Actions emits `The runner has received a shutdown signal` as a job-level annotation. The job log and step timeline cannot reliably attribute it to a failed step, so the shutdown notice alone does not qualify for a retry. The GitHub adapter skips cancelled runs before downloading logs.

### Tools validation

On pull requests and merge groups, the tools build and matrix repeat failed Node, Bun, and pnpm setup and tools artifact downloads once. Zig installation gets a second invocation after a failure, with pip and APT using their normal network retry defaults. Tests and smoke checks run once. Tag builds and manual releases use their original setup behavior.

For tool changes, pull requests build every target, including the `darwin-arm64` package on Ubuntu, and merge groups build only the Linux targets. Both run only the Linux runtime smokes, so a busy hosted macOS pool cannot block them. One `macos-15` job runs the three macOS runtime smokes after every push to main, daily, and on manual dispatch; a later merge never cancels it. When main reuses a verified merge-group run of the same commit, it builds only the macOS targets before that job. The main workflow reports every matrix result other than success or skipped, including `abandoned`, which GitHub reports when no runner acquires a leg. It posts macOS step failures, execution timeouts, and failures it cannot classify to one open issue, with one report per commit. A macOS job with a confirmed runner failure gets a rerun command in the workflow summary. Tag releases still require Linux and macOS.

A runner that never starts or loses its connection can only be recovered after the workflow reports its result. Review the job annotations and logs. For a confirmed infrastructure failure that qualifies for automatic recovery, let the adapter rerun the failed jobs once. If the adapter cannot classify the failure and the run is still current, use `gh run rerun <run-id> --failed` once. If a required check already ejected the merge group, re-queue the PR to validate a fresh merge group. A runner failure can cost one queue entry, as it can for `validate` today.

### Add consumer signatures

Keep a JSON signature file in the consumer repository and pass it with `--signatures ci-signatures.json`. The entries extend the built-ins. Each has a unique kebab-case `id`, a `classification` from the four classes above, and a JavaScript regular expression string `pattern`. Patterns use Unicode mode and match one line at a time after removing the GitHub Actions timestamp and `##[error]` prefix. An intermittent test pattern must extract the stable ID in a named group `testId`. Keep patterns narrow and test them with sanitized matching and non-matching samples.

Opt into `curl-connection` only when the classified workflows use curl exclusively against external hosts. The signature applies to every failed step in those workflows. A curl error line can omit the host and look identical for an external download and a smoke test of the job's own service. The example matches HTTP 500, 502, 503, and 504, connection resets, and timeouts.

```json
[
  {
    "id": "curl-connection",
    "classification": "infrastructure",
    "pattern": "^curl: \\((?:22\\) The requested URL returned error: 50[0234]\\s*$|(?:28|35|56)\\) [^\\r\\n]*(?:[Cc]onnection reset by peer|\\b(?:ECONNRESET|ETIMEDOUT)\\b|[Tt]imed out))"
  }
]
```

JavaScript callers can pass the result of `parseSignatures(json)` as the optional second argument to `classifyFailure`. For the workflow, append the path to the trusted signature file to the `node .github/swarmready/ci-recovery/github.js` command.

## Enable recovery in GitHub Actions

Take the workflow template and runtime files from the same pinned installation. These commands assume a root installation of `@swarm-ax/swarmready-tools`. Copy the runtime files, both for a new setup and to move an existing one:

```sh
pkg=node_modules/@swarm-ax/swarmready-tools
mkdir -p .github/swarmready/ci-recovery
cp "$pkg/dist/ci-recovery/classifier.js" "$pkg/dist/ci-recovery/github.js" .github/swarmready/ci-recovery/
printf '%s\n' '{"type":"module"}' > .github/swarmready/ci-recovery/package.json
```

For a new setup only, copy the workflow template:

```sh
mkdir -p .github/workflows
cp "$pkg/templates/ci-recovery.yml" .github/workflows/ci-recovery.yml
```

If `.github/workflows/ci-recovery.yml` already exists, do not copy over it: that discards your `workflows: [...]` triggers and other settings. Compare it with the template and merge any changes into your file:

```sh
diff -u .github/workflows/ci-recovery.yml "$pkg/templates/ci-recovery.yml"
```

The template is unchanged between `@swarm-ax/swarmready@0.8.0` and `@swarm-ax/swarmready-tools@0.9.1`, so moving from the former to the latter needs no workflow change.

1. In a new `ci-recovery.yml`, replace `workflows: [CI]` with the selected workflow names and set `SWARMREADY_CI_WORKFLOW_PATHS` to their exact, comma-separated paths, for example `.github/workflows/ci.yml,.github/workflows/windows.yml`. Leave the recovery workflow itself out of the list.
2. Commit the workflow, runtime files, and any consumer signature file to the default branch. Under **Settings → Secrets and variables → Actions → Variables**, set the repository variable `SWARMREADY_CI_RECOVERY` to `true`. It defaults to disabled. Remove the variable or set it to `false` to disable recovery.
3. The default retry classes are infrastructure, environment, and intermittent test. To limit them, set the job step's `SWARMREADY_CI_RETRY_CLASSES` environment variable in the workflow to a comma-separated subset, for example `infrastructure`.

The workflow reads the runtime files from the default-branch commit that triggered it. It reads plain-text job logs from the GitHub API without downloading candidate artifacts or using caches. A missing log, failed download, or sample over 16 MiB suppresses recovery. Before requesting a retry, the adapter checks that the run is still a completed first failure and that its head SHA matches the branch head for a push, the merge queue branch head for `merge_group`, or the head of its associated open pull request. It checks for a newer run of the same workflow on the same head branch for all supported events, including `schedule` and `workflow_dispatch` and newer runs at the same commit. A moved head, a removed queue branch, a newer run, or unverifiable freshness skips the retry with one summary line. GitHub runs any accepted retry with the original workflow's permissions and commit.

The adapter opens issues only for test evidence from a same-repository push to the default branch, after GitHub accepts the rerun. On a busy default branch this rarely opens issues because newer pushes usually supersede failed runs before GitHub accepts a rerun. Pull request logs from branches in the same repository can qualify their run for a retry. Runs whose head repository is a fork are skipped before any log is read, because their logs are attacker-controlled and the recovery job holds write permissions. Reports include a stable ID and run number and deduplicate against all open issues carrying the same ID marker. Each run considers up to 10 test IDs. Recovery jobs eligible to report share a concurrency group so two jobs cannot create the same issue at once. GitHub keeps one pending job in that group and may replace it with a newer completion. A higher-priority classification suppresses all test reports for the sample.

Lint the installed workflow with `actionlint .github/workflows/ci-recovery.yml`. Before enabling it, use the local command on samples from the workflows you selected to verify the classes and test IDs.
