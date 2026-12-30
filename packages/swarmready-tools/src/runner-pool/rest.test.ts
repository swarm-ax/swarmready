import assert from "node:assert/strict";
import { test } from "node:test";

import { ToolError } from "../shared/output.ts";
import { decidePoolBudget } from "./budget.ts";
import { parseRunnerPoolConfig } from "./config.ts";
import { measureRunnerPool } from "./rest.ts";

const selfRepo = "example/a";
const peer = "example/b";
const config = parseRunnerPoolConfig({
  schema: "runner-pool-v1",
  poolCapacity: 60,
  burstReserve: 10,
  maxRunsPerRepo: 15,
  requestTimeoutMs: 4000,
  totalTimeoutMs: 8000,
  repos: [selfRepo, peer].map((repo) => ({ repo, weight: 0.5 })),
});
const options = { selfRepo, apiBaseUrl: "https://example.org/api/v3", token: "private-value" };
function runs(ids: number[], total_count = ids.length) {
  return Response.json({ total_count, workflow_runs: ids.map((id) => ({ id })) });
}
function jobs(statuses: string[], total_count = statuses.length) {
  return Response.json({
    total_count,
    jobs: statuses.map((status, id) => ({ status, id: id + 1, name: "build" })),
  });
}
const active = ["in_progress", "queued", "in_progress", "completed", "waiting"];
void test("deduplicates transitioning runs and excludes one self job only", async () => {
  for (const [exclude, progress, queued] of [
    [{}, 2, 1],
    [{ excludeJobId: 2 }, 2, 0],
    [{ excludeRunId: 7, excludeJobName: "build" }, 1, 1],
    [{ excludeRunId: 7, excludeSelfSlot: true }, 1, 1],
    [{ excludeRunId: 7, excludeSelfSlot: false }, 2, 1],
    [{ excludeRunId: 7, excludeJobId: 2, excludeJobName: "build" }, 2, 0],
  ] as const) {
    const urls: string[] = [];
    const snapshot = await measureRunnerPool(config, {
      ...options,
      ...exclude,
      fetch: async (url, init) => {
        urls.push(url);
        assert.equal(init.redirect, "error");
        assert.equal(new Headers(init.headers).get("Accept"), "application/vnd.github+json");
        assert.equal(new Headers(init.headers).get("X-GitHub-Api-Version"), "2022-11-28");
        assert.equal(new Headers(init.headers).get("Authorization"), "Bearer private-value");
        return url.includes("/jobs?") ? jobs(active) : runs([7]);
      },
    });
    assert.equal(snapshot.restCalls, 6);
    assert.ok(
      urls.includes(
        options.apiBaseUrl + "/repos/example/a/actions/runs/7/jobs?filter=latest&per_page=100",
      ),
    );
    assert.deepEqual(
      [
        snapshot.ownInProgress,
        snapshot.ownQueued,
        snapshot.ownDemand,
        snapshot.peerInProgress,
        snapshot.peerQueued,
        snapshot.peerDemand,
      ],
      [progress, queued, progress + queued, 2, 1, 3],
    );
  }
});

void test("idle repositories use two calls each and simultaneous bursts converge to fair share", async () => {
  let demand = 0;
  const fetch = async (url: string) =>
    url.includes("/jobs?")
      ? jobs(Array.from({ length: demand }, () => "in_progress"))
      : runs(demand ? [1] : []);
  for (demand of [0, 20]) {
    for (const repo of [selfRepo, peer]) {
      const snapshot = await measureRunnerPool(config, { ...options, selfRepo: repo, fetch });
      assert.equal(snapshot.restCalls, demand ? 6 : 4);
      const decision = decidePoolBudget(config, snapshot, {
        idealShards: 6,
        minShards: 2,
        maxShards: 8,
        fixedLaneJobs: 6,
        maxTwoLaneShards: 6,
        firstLanePending: true,
      });
      assert.deepEqual([decision.targetCap, decision.allowSecondLane], [demand ? 30 : 50, !demand]);
    }
  }
});

void test("validates only the list for the requested REST phase", async () => {
  const snapshot = await measureRunnerPool(config, {
    ...options,
    fetch: async (url) =>
      url.includes("/jobs?")
        ? Response.json({ total_count: 1, jobs: [{ id: 1, status: "queued" }] })
        : Response.json({ total_count: 1, workflow_runs: [{ id: 1 }] }),
  });
  assert.equal(snapshot.ownDemand, 1);
  assert.equal(snapshot.peerDemand, 1);
  assert.equal(snapshot.selfFailure, null);
  assert.deepEqual(snapshot.failedPeers, []);
});

void test("preserves observed demand on truncated runs and jobs", async () => {
  const snapshot = await measureRunnerPool(
    { ...config, maxRunsPerRepo: 1 },
    {
      ...options,
      fetch: async (input) => {
        const url = input;
        const own = url.includes(selfRepo);
        if (url.includes("/jobs?"))
          return own
            ? jobs(["queued"])
            : jobs(
                Array.from({ length: 100 }, () => "in_progress"),
                101,
              );
        if (url.includes("status=queued")) return runs([]);
        return own ? runs([1, 2], 3) : runs([2]);
      },
    },
  );
  assert.deepEqual(
    [snapshot.selfReadOk, snapshot.peerReadOk, snapshot.ownDemand, snapshot.peerDemand],
    [false, false, 1, 100],
  );
  assert.equal(snapshot.repos[0]?.omittedRuns, 2);
  assert.equal(snapshot.selfFailure?.reason, "runs-truncated");
  assert.equal(snapshot.failedPeers[0]?.reason, "jobs-truncated");
});

void test("isolates failures, rejects redirects and never echoes untrusted text", async () => {
  for (const [reason, reply] of [
    ...[401, 403, 404, 429, 500].map(
      (status) =>
        [
          status === 500 ? "http-5xx" : "http-" + status,
          () => new Response(options.token, { status }),
        ] as const,
    ),
    [
      "network-error",
      () => {
        throw new Error("Authorization: Bearer private-value");
      },
    ],
    ["http-error", () => Response.redirect("https://example.org/elsewhere")],
    ["invalid-json", () => new Response(options.token)],
    ["invalid-json", () => Response.json({})],
    ["response-too-large", () => new Response("é".repeat(4 * 1024 * 1024 + 1))],
  ] as const) {
    const snapshot = await measureRunnerPool(config, {
      ...options,
      fetch: async (url, init) => {
        if (init.redirect !== "error") return runs([]);
        return url.includes(peer) ? reply() : runs([]);
      },
    });
    assert.ok(snapshot.selfReadOk && !snapshot.peerReadOk);
    assert.equal(snapshot.failedPeers[0]?.reason, reason);
    assert.doesNotMatch(JSON.stringify(snapshot), /Authorization|private-value/u);
  }
  for (const apiBaseUrl of [
    "https://user:private-value@localhost",
    "http://example.org",
    "private-value",
  ])
    await assert.rejects(
      measureRunnerPool(config, { ...options, apiBaseUrl, fetch: async () => runs([]) }),
      (error: unknown) =>
        error instanceof ToolError &&
        error.nextAction.startsWith("action:") &&
        !JSON.stringify(error).includes(options.token) &&
        !error.message.includes(options.token),
    );
  const missing = await measureRunnerPool(config, {
    ...options,
    token: "",
    fetch: async () => runs([]),
  });
  assert.deepEqual(
    [missing.restCalls, missing.selfFailure?.reason, missing.peerReadOk],
    [0, "missing-token", false],
  );
});

void test("aborts at the request or remaining total deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const elapsed of [0, 7000]) {
    let first = true;
    const result = measureRunnerPool(config, {
      ...options,
      now: () => (first ? ((first = false), 0) : elapsed),
      fetch: async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    t.mock.timers.tick(elapsed ? 1000 : 4000);
    const snapshot = await result;
    assert.equal(snapshot.selfFailure?.reason, elapsed ? "total-timeout" : "request-timeout");
  }
});

void test("bounds fan-out and skips pending jobs after a repository fails", async () => {
  let activeCount = 0;
  let peak = 0;
  let peerCalls = 0;
  const snapshot = await measureRunnerPool(config, {
    ...options,
    fetch: async (url) => {
      activeCount++;
      peak = Math.max(peak, activeCount);
      await Promise.resolve();
      activeCount--;
      if (!url.includes("/jobs?")) return runs([1, 2, 3, 4, 5, 6]);
      if (url.includes(peer)) {
        peerCalls++;
        return new Response(null, { status: 403 });
      }
      return jobs(["queued"]);
    },
  });
  assert.equal(peak, 4);
  assert.ok(peerCalls > 0 && peerCalls <= 4);
  assert.equal(snapshot.ownDemand, 6);
  assert.equal(snapshot.failedPeers[0]?.phase, "jobs");
});

void test("rejects invalid configuration before sending requests", async () => {
  let calls = 0;
  for (const invalid of [
    { maxConcurrency: 0 },
    { maxConcurrency: NaN },
    { maxRunsPerRepo: 101 },
    { requestTimeoutMs: 99 },
    { totalTimeoutMs: 3999 },
    { repos: [{ repo: "example/..", weight: 1 }] },
  ]) {
    await assert.rejects(
      measureRunnerPool(
        { ...config, ...invalid },
        {
          ...options,
          fetch: async () => {
            calls++;
            return runs([]);
          },
        },
      ),
      (error: unknown) =>
        error instanceof ToolError &&
        error.code === "RUNNER_POOL_CONFIG" &&
        error.nextAction.startsWith("action:"),
    );
  }
  assert.equal(calls, 0);
});

void test("cancels unread bodies and releases locks on early returns", async () => {
  for (const [status, bytes, reason] of [
    [200, new Uint8Array(8 * 1024 * 1024 + 1), "response-too-large"],
    [200, Uint8Array.of(255), "invalid-json"],
    [403, Uint8Array.of(1), "http-403"],
  ] as const) {
    let cancelled = 0;
    const bodies: ReadableStream<Uint8Array>[] = [];
    const snapshot = await measureRunnerPool(config, {
      ...options,
      fetch: async () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
          },
          cancel() {
            cancelled++;
          },
        });
        bodies.push(body);
        return new Response(body, { status });
      },
    });
    assert.equal(snapshot.selfFailure?.reason, reason);
    assert.equal(cancelled, snapshot.restCalls);
    assert.ok(bodies.every((body) => !body.locked));
  }
});

void test("classifies a mid-stream transport failure separately from invalid JSON", async () => {
  const snapshot = await measureRunnerPool(config, {
    ...options,
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Uint8Array.of(123));
          },
          pull() {
            throw new TypeError("terminated");
          },
        }),
      ),
  });
  assert.equal(snapshot.selfFailure?.reason, "network-error");
});

void test("recognizes rate limits on forbidden responses without retrying", async () => {
  for (const header of ["x-ratelimit-remaining", "retry-after"]) {
    const snapshot = await measureRunnerPool(config, {
      ...options,
      fetch: async () => new Response(null, { status: 403, headers: { [header]: "0" } }),
    });
    assert.equal(snapshot.selfFailure?.reason, "rate-limited");
    assert.equal(snapshot.selfFailure.httpStatus, 403);
    assert.equal(snapshot.restCalls, 4);
  }
});
