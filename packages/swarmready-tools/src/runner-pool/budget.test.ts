import assert from "node:assert/strict";
import { test } from "node:test";

import { ToolError } from "../shared/output.ts";
import { decidePoolBudget } from "./budget.ts";
import { parseRunnerPoolConfig } from "./config.ts";
import type { PoolSnapshot } from "./types.ts";

const repoA = "example-org/project-a";
const repoB = "example-org/project-b";
const raw = {
  schema: "runner-pool-v1",
  poolCapacity: 60,
  burstReserve: 10,
  maxRunsPerRepo: 15,
  requestTimeoutMs: 4000,
  totalTimeoutMs: 8000,
  repos: [repoA, repoB].map((repo) => ({ repo, weight: 0.5 })),
};
const config = parseRunnerPoolConfig(raw);
const firstLane = { idealShards: 6, minShards: 2, maxShards: 8, fixedLaneJobs: 6 };
const request = { ...firstLane, maxTwoLaneShards: 6 };

function snapshot(selfRepo: string, ownQueued: number, peerDemand: number): PoolSnapshot {
  return {
    selfRepo,
    ownQueued,
    ownInProgress: 0,
    ownDemand: ownQueued,
    peerDemand,
    peerInProgress: peerDemand,
    peerQueued: 0,
    selfReadOk: true,
    peerReadOk: true,
    repos: [],
    failedPeers: [],
    selfFailure: null,
    restCalls: 0,
    elapsedMs: 0,
  };
}

function configError(field: string) {
  return (error: unknown) =>
    error instanceof ToolError &&
    error.code === "RUNNER_POOL_CONFIG" &&
    error.message.includes(field) &&
    error.nextAction.startsWith("action: ");
}

void test("validates closed config, integer bounds, unique repo keys and weight tolerance", () => {
  assert.deepEqual(config, { ...raw, maxConcurrency: 4 });
  for (const [field, value] of Object.entries({
    schema: 1,
    poolCapacity: 60.5,
    burstReserve: 60,
    maxRunsPerRepo: 101,
    requestTimeoutMs: 99,
    totalTimeoutMs: 3999,
    maxConcurrency: null,
    repos: [],
  })) {
    assert.throws(() => parseRunnerPoolConfig({ ...raw, [field]: value }), configError(field));
  }
  assert.throws(() => parseRunnerPoolConfig({ ...raw, unexpected: 1 }), configError("config"));
  const withRepo = (entry: unknown) =>
    parseRunnerPoolConfig({ ...raw, repos: [entry, raw.repos[1]] });
  assert.throws(() => withRepo({ slug: repoA, weight: 0.5 }), configError("repos[0]"));
  assert.throws(() => withRepo({ repo: "example-org/..", weight: 0.5 }), configError(".repo"));
  assert.throws(() => withRepo({ repo: repoA, weight: Infinity }), configError(".weight"));
  assert.throws(() => withRepo({ repo: repoB.toUpperCase(), weight: 0.5 }), configError(".repo"));
  const weighted = (weight: number) => ({ ...raw, repos: [{ repo: repoA, weight }, raw.repos[1]] });
  assert.doesNotThrow(() => parseRunnerPoolConfig(weighted(0.5000009)));
  assert.throws(() => parseRunnerPoolConfig(weighted(0.5000011)), configError("repos weights"));
});

void test("own queued jobs never starve the minimum first lane", () => {
  const decision = decidePoolBudget(config, snapshot(repoA, 80, 0), request);
  assert.equal(decision.availableSlots, 0);
  assert.equal(decision.recommendedShards, request.minShards);
  assert.equal(decision.allowSecondLane, false);
});

void test("simultaneous bursts converge once both repositories observe demand", () => {
  const plan = { ...request, firstLanePending: true };
  const repos = [repoA, repoB];
  const demand = repos.map((repo) => {
    const burst = decidePoolBudget(config, snapshot(repo, 0, 0), plan);
    assert.equal(burst.targetCap, 50);
    assert.equal(burst.allowSecondLane, true);
    return 2 * (burst.recommendedShards + plan.fixedLaneJobs);
  });
  repos.forEach((repo, i) => {
    const own = demand[i];
    const peer = demand[1 - i];
    assert.ok(own !== undefined && peer !== undefined);
    const next = decidePoolBudget(config, snapshot(repo, own, peer), request);
    assert.equal(next.targetCap, next.fairShare);
    assert.equal(next.targetCap, 30);
    assert.equal(next.allowSecondLane, false);
  });
});

void test("cedes headroom to waking peers and uses aggregate demand with three repos", () => {
  assert.equal(decidePoolBudget(config, snapshot(repoA, 0, 8), request).targetCap, 42);
  assert.equal(decidePoolBudget(config, snapshot(repoB, 0, 48), request).targetCap, 30);
  assert.equal(decidePoolBudget(config, snapshot(repoA, 48, 20), request).targetCap, 30);
  const repos = [repoA, repoB, "example-org/project-c"].map((repo) => ({ repo, weight: 1 / 3 }));
  const three = parseRunnerPoolConfig({ ...raw, repos });
  assert.equal(decidePoolBudget(three, snapshot(repoA, 0, 32), request).targetCap, 20);
});

void test("checks the inclusive shard limit and reserves capacity for a pending first lane", () => {
  const plan = { ...request, firstLanePending: true };
  const allows = (req: typeof request) =>
    decidePoolBudget(config, snapshot(repoA, 27, 0), req).allowSecondLane;
  assert.equal(allows(request), true);
  assert.equal(allows({ ...request, maxTwoLaneShards: 5 }), false);
  assert.equal(allows(plan), false);
  const cheaperPlan = { ...plan, secondLaneCost: 11 };
  assert.equal(allows(cheaperPlan), true);
});

void test("read failures cap demand at fair share and preserve the observed lower bounds", () => {
  const measured = snapshot(repoA, 12, 5);
  const failure = {
    repo: repoB,
    phase: "runs",
    reason: "runs-truncated",
    httpStatus: null,
  } as const;
  const partial = { ...measured, peerReadOk: false, failedPeers: [failure] };
  const peer = decidePoolBudget(config, partial, request);
  assert.deepEqual(
    [
      peer.degradedReason,
      peer.targetCap,
      peer.peerDemand,
      peer.availableSlots,
      peer.allowSecondLane,
    ],
    ["runs-truncated", 30, 5, 18, false],
  );
  const self = decidePoolBudget(config, { ...measured, selfReadOk: false }, request);
  assert.deepEqual(
    [
      self.targetCap,
      self.ownDemand,
      self.availableSlots,
      self.recommendedShards,
      self.allowSecondLane,
    ],
    [30, 12, 0, request.minShards, false],
  );
});

void test("rounds fair share at floating-point boundaries and clamps it to usable capacity", () => {
  const repos = [
    { repo: repoA, weight: 0.29 },
    { repo: repoB, weight: 0.71 },
  ];
  const skewed = parseRunnerPoolConfig({ ...raw, poolCapacity: 100, repos });
  const measured = snapshot(repoA.toUpperCase(), 0, 0);
  const share = (burstReserve: number) =>
    decidePoolBudget({ ...skewed, burstReserve }, measured, request).fairShare;
  assert.equal(share(10), 29);
  assert.equal(share(99), 1);
});
