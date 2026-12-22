import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { JobStep } from "./classifier.ts";
import { recover } from "./github.ts";

const stepTime = "2026-01-01T00:00:00Z";
const cleanup = "2026-01-01T00:00:05.0000000Z Cleaning up orphan processes\n";
const step = {
  name: "Run example-command",
  number: 2,
  status: "completed",
  conclusion: "failure",
  started_at: stepTime,
  completed_at: "2026-01-01T00:00:04Z",
} satisfies JobStep;

const run = {
  id: 42,
  workflow_id: 7,
  run_number: 12,
  created_at: "2026-01-01T00:00:00Z",
  run_attempt: 1,
  status: "completed",
  conclusion: "failure",
  path: ".github/workflows/ci.yml",
  event: "push",
  head_branch: "main",
  head_sha: "a".repeat(40),
  head_repository: { full_name: "example/sample" },
  pull_requests: [{ number: 5 }],
};

const options = {
  runId: run.id,
  repository: "example/sample",
  defaultBranch: "main",
  workflowPaths: [run.path],
};

function log(name: string): Buffer {
  const body = readFileSync(
    new URL(`../test/fixtures/ci-recovery/${name}.log`, import.meta.url),
    "utf8",
  );
  return Buffer.from(body + cleanup);
}

interface Scenario {
  readonly run?: Partial<typeof run>;
  readonly current?: Partial<typeof run>;
  readonly count?: number;
  readonly steps?: readonly JobStep[] | null;
  readonly headSha?: string;
  readonly missingBranch?: boolean;
  readonly newerRun?: boolean;
  readonly issues?: readonly object[];
  readonly retryClasses?: (typeof options & Parameters<typeof recover>[0])["retryClasses"];
}

async function simulate(logs: readonly (Buffer | null)[], scenario: Scenario = {}) {
  const writes: { path: string; data: object }[] = [];
  const reads: string[] = [];
  const downloaded: number[] = [];
  const summaries: string[] = [];
  const source = "/actions/runs/42";
  let checked = false;
  await recover(
    { ...options, ...(scenario.retryClasses && { retryClasses: scenario.retryClasses }) },
    (path, data) => {
      if (data !== undefined) {
        writes.push({ path, data });
        return Promise.resolve(new Response(null, { status: 201 }));
      }
      reads.push(path);
      if (path === source) {
        const current = checked ? scenario.current : undefined;
        checked = true;
        return Promise.resolve(Response.json({ ...run, ...scenario.run, ...current }));
      }
      if (path === `${source}/attempts/1/jobs?per_page=100&page=1`) {
        return Promise.resolve(
          Response.json({
            total_count: scenario.count ?? logs.length,
            jobs: logs.map((_, id) => ({
              id: id + 1,
              status: "completed",
              conclusion: "failure",
              steps: scenario.steps === undefined ? [step] : scenario.steps,
            })),
          }),
        );
      }
      const sha = scenario.headSha ?? run.head_sha;
      const branch = scenario.run?.head_branch ?? run.head_branch;
      if (path === `/branches/${encodeURIComponent(branch)}`) {
        if (scenario.missingBranch === true) throw new Error("Branch not found");
        return Promise.resolve(Response.json({ commit: { sha } }));
      }
      if (path === "/pulls/5") {
        return Promise.resolve(
          Response.json({
            state: "open",
            head: { sha, ref: "main", repo: run.head_repository },
          }),
        );
      }
      if (path.startsWith("/actions/workflows/7/runs?")) {
        const query = new URLSearchParams(path.split("?")[1]);
        assert.equal(query.get("branch"), branch);
        assert.equal(query.get("created"), `>=${run.created_at}`);
        const candidate = { ...run, ...scenario.run };
        const runs =
          scenario.newerRun === true
            ? [
                { ...candidate, id: 43, run_number: 13, status: "queued", conclusion: null },
                candidate,
              ]
            : [candidate];
        return Promise.resolve(Response.json({ total_count: runs.length, workflow_runs: runs }));
      }
      assert.match(path, /^\/issues\?state=open&per_page=100&page=\d+$/u);
      return Promise.resolve(Response.json(path.endsWith("page=1") ? (scenario.issues ?? []) : []));
    },
    (id) => {
      downloaded.push(id);
      return Promise.resolve(logs[id - 1] ?? null);
    },
    (line) => summaries.push(line),
  );
  return { writes, reads, downloaded, summaries };
}

await test("mixed infrastructure and test failures retry once without issue reporting", async () => {
  const { writes, reads, downloaded, summaries } = await simulate([
    log("intermittent-test"),
    log("infrastructure"),
  ]);
  assert.deepEqual(downloaded, [1, 2]);
  assert.match(summaries[0] ?? "", /infrastructure/u);
  assert.deepEqual(writes, [{ path: "/actions/runs/42/rerun-failed-jobs", data: {} }]);
  assert.ok(reads.every((path) => !path.startsWith("/issues")));
});

await test("skips a pull request run whose head moved", async () => {
  const headSha = "b".repeat(40);
  const { writes, summaries } = await simulate([log("infrastructure")], {
    run: { event: "pull_request" },
    headSha,
  });
  assert.deepEqual(writes, []);
  assert.equal(summaries.length, 1);
  assert.match(summaries[0] ?? "", new RegExp(`PR #5.*${headSha}`, "u"));
});

await test("skips a newer workflow run on the same branch even at the same head", async () => {
  const { writes, summaries } = await simulate([log("infrastructure")], { newerRun: true });
  assert.deepEqual(writes, []);
  assert.equal(summaries.length, 1);
  assert.match(summaries[0] ?? "", /newer.*run 43/u);
});

await test("skips a push run whose branch moved", async () => {
  const headSha = "b".repeat(40);
  const { writes, summaries } = await simulate([log("infrastructure")], { headSha });
  assert.deepEqual(writes, []);
  assert.equal(summaries.length, 1);
  assert.match(summaries[0] ?? "", new RegExp(`branch.*${headSha}`, "u"));
});

await test("retries a run only after checking its current head and workflow runs", async () => {
  const { reads, writes } = await simulate([log("infrastructure")]);
  assert.deepEqual(reads.slice(0, 4), [
    "/actions/runs/42",
    "/actions/runs/42/attempts/1/jobs?per_page=100&page=1",
    "/actions/runs/42",
    "/branches/main",
  ]);
  assert.match(reads[4] ?? "", /^\/actions\/workflows\/7\/runs\?/u);
  assert.deepEqual(writes, [{ path: "/actions/runs/42/rerun-failed-jobs", data: {} }]);
});

await test("only complete samples from selected first failures may retry", async () => {
  const infra = log("infrastructure");
  const cases: readonly [readonly (Buffer | null)[], Scenario][] = [
    [[infra, null], {}],
    [[infra], { count: 2 }],
    [[infra], { steps: null }],
    [[infra], { steps: [{ ...step, name: "Run another-command" }] }],
    [[infra], { steps: [{ ...step, started_at: "2026-01-01T00:00:01Z" }] }],
    [[infra], { run: { path: ".github/workflows/other.yml" } }],
    [[infra], { run: { run_attempt: 2 } }],
    [[infra], { run: { head_repository: { full_name: "fork/sample" } } }],
    [[infra], { current: { head_repository: { full_name: "fork/sample" } } }],
    [[infra], { current: { run_attempt: 2 } }],
    [[infra], { run: { event: "pull_request", pull_requests: [] } }],
    [[infra, log("functional-defect")], {}],
    [[log("functional-defect")], {}],
    [[infra], { retryClasses: ["environment"] }],
  ];
  for (const [logs, scenario] of cases) {
    assert.deepEqual((await simulate(logs, scenario)).writes, []);
  }
});

await test("a runner shutdown annotation cannot turn a job failure or cancellation into a retry", async () => {
  const shutdown =
    "##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.\n";
  const body = log("functional-defect").toString("utf8");
  for (const sample of [body + shutdown, body.replace(cleanup, shutdown + cleanup)]) {
    assert.deepEqual((await simulate([Buffer.from(sample)])).writes, []);
  }

  const { reads, writes } = await simulate([Buffer.from(shutdown)], {
    run: { conclusion: "cancelled" },
  });
  assert.deepEqual(reads, ["/actions/runs/42"]);
  assert.deepEqual(writes, []);
});

await test("reports accepted test IDs from a default-branch push and deduplicates across open issues", async () => {
  const testId = "checkout.test.ts::loads-cart";
  const hash = createHash("sha256").update(testId).digest("hex");
  const issue = { body: `<!-- swarmready-ci-test:${hash} -->` };
  const flaky = log("intermittent-test");
  const { writes } = await simulate([flaky, flaky]);
  assert.deepEqual(
    writes.map(({ path }) => path),
    ["/actions/runs/42/rerun-failed-jobs", "/issues"],
  );
  assert.match(JSON.stringify(writes[1]?.data), new RegExp(hash, "u"));
  assert.match(JSON.stringify(writes[1]?.data), /Flaky test: checkout\.test\.ts::loads-cart/u);
  const existing = await simulate([flaky], { issues: [issue] });
  assert.deepEqual(
    existing.writes.map(({ path }) => path),
    ["/actions/runs/42/rerun-failed-jobs"],
  );

  const pr = await simulate([flaky], { run: { event: "pull_request" } });
  assert.equal(pr.writes.length, 1);
  assert.ok(pr.reads.every((path) => !path.startsWith("/issues")));
});

for (const event of ["merge_group", "schedule", "workflow_dispatch"]) {
  await test(`retries a current ${event} run and skips a superseded one`, async () => {
    const eventRun = {
      event,
      head_branch: event === "merge_group" ? "gh-readonly-queue/main/pr-5-abcdef" : "main",
    };
    const current = await simulate([log("infrastructure")], { run: eventRun });
    assert.deepEqual(current.writes, [{ path: "/actions/runs/42/rerun-failed-jobs", data: {} }]);
    const superseded = await simulate([log("infrastructure")], { run: eventRun, newerRun: true });
    assert.deepEqual(superseded.writes, []);
    assert.match(superseded.summaries[0] ?? "", /newer.*run 43/u);
    if (event !== "merge_group") {
      assert.ok(current.reads.every((path) => !path.startsWith("/branches/")));
    }
  });
}

await test("a superseded default-branch test failure neither retries nor opens an issue", async () => {
  const { writes, reads } = await simulate([log("intermittent-test")], { newerRun: true });
  assert.deepEqual(writes, []);
  assert.ok(reads.every((path) => !path.startsWith("/issues")));
});

await test("a successful step's error annotations cannot supply transient evidence", async () => {
  const body =
    "2026-01-01T00:00:00.0000000Z ##[group]Run pnpm install\n##[endgroup]\n" +
    "##[error]Error: ERR_PNPM_META_FETCH_FAIL\n" +
    "  ╰─▶ ERR_PNPM_NO_OFFLINE_META: Failed to resolve example-package in package mirror\n" +
    "Offline install failed. Retrying with --prefer-offline.\n" +
    "Error: ERR_PNPM_FETCH_503\nInstalled after retry\n" +
    "2026-01-01T00:00:01.0000000Z ##[group]Run reporter\n##[endgroup]\n" +
    "test diagnostic: read ECONNRESET\n##[error]3 tests failed\nUploading report\n";
  const steps = [
    { ...step, name: "Run pnpm install", conclusion: "success" },
    { ...step, name: "Publish report", number: 3, started_at: "2026-01-01T00:00:01Z" },
  ];
  const { writes, summaries } = await simulate([Buffer.from(body + cleanup)], { steps });
  assert.deepEqual(writes, []);
  assert.match(summaries[0] ?? "", /functional-defect/u);
});

await test("conclusions delimit errors followed by normal output and ignore successful step annotations", async () => {
  const body =
    "2026-01-01T00:00:00.0000000Z ##[group]Run unit tests\n##[endgroup]\n" +
    "##[error]AssertionError: failed before an isolated retry\n" +
    "2026-01-01T00:00:01.0000000Z ##[group]Run npm ci\n##[endgroup]\n" +
    "##[error]npm error code ECONNRESET\nUploading report\n" +
    "2026-01-01T00:00:04.0000000Z Post job cleanup.\n";
  const steps = [
    { ...step, name: "Unit tests", conclusion: "success" },
    { ...step, name: "Install packages", number: 3, started_at: "2026-01-01T00:00:01Z" },
    { ...step, name: "Post Install packages", number: 8, conclusion: "success" },
  ];
  const { writes } = await simulate([Buffer.from(body + cleanup)], { steps });
  assert.deepEqual(writes, [{ path: "/actions/runs/42/rerun-failed-jobs", data: {} }]);
});

await test("a Run group inside a failing step causes disagreement with the jobs API", async () => {
  const body =
    "2026-01-01T00:00:00.0000000Z ##[group]Run example-command\n##[endgroup]\n" +
    "AssertionError: wrong result\n" +
    "2026-01-01T00:00:01.0000000Z ##[group]Run diagnostics\n##[endgroup]\n" +
    "npm error code ECONNRESET\nProcess completed with exit code 1.\n";
  const { writes } = await simulate([Buffer.from(body + cleanup)]);
  assert.deepEqual(writes, []);
});

await test("a merge-group run whose queue branch moved is stale", async () => {
  const { writes, summaries } = await simulate([log("infrastructure")], {
    run: { event: "merge_group" },
    headSha: "b".repeat(40),
  });
  assert.deepEqual(writes, []);
  assert.match(summaries[0] ?? "", /branch now has head/u);
  const removed = await simulate([log("infrastructure")], {
    run: { event: "merge_group", head_branch: "gh-readonly-queue/main/pr-5-abcdef" },
    missingBranch: true,
  });
  assert.deepEqual(removed.writes, []);
  assert.match(removed.summaries[0] ?? "", /could not be verified/u);
});
