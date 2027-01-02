import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { schema as worktreeSchema } from "../tools/worktree.ts";
import {
  adaptivePassBudgetMs,
  defaultPassBudgetMs,
  defaultProcessScanBudgetMs,
  evaluateEligibility,
} from "./eligibility.ts";
import type { Forge, Observation, ResolvedPull } from "./forge.ts";
import { emptyOptions } from "./gate.ts";
import { withGitSelection } from "./git-program.ts";
import { inspectionTimeout, type GitInspection } from "./git.ts";
import {
  classifyAll,
  identityBatchBudgetMs,
  identityBatchCount,
  identitySupervisorBudgetMs,
  identityWorkerArgs,
  type Lookup,
} from "./identity-batch.ts";
import { gateWaveSize } from "./inventory.ts";
import { ownershipPass } from "./ownership.ts";
import { noopStallWitness } from "./platform.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";

const maxAdaptiveBudgetMs = 2_147_483_647;
const noopWitness = noopStallWitness;
const idleMountProvider = createLinuxProcessMountProvider({
  readMountinfo: () => "20 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n",
  processSource: () => ({ paths: [], complete: true, partial: false }),
  witness: noopWitness,
  monotonic: () => 0,
  containersConfig: "none",
});

function makePrForge(repoSlug: string, headSha: string, prIds: readonly number[]): Forge {
  return {
    repository: repoSlug,
    maxAgeMs: 60_000,
    now: () => 1_700_000_000_000,
    lookup: () => ({
      pulls: [],
      complete: true,
      observedAt: 1_700_000_000_000,
      expiresAt: 1_700_000_060_000,
      upstream: "present",
    }),
    lookupPulls: (numbers) => {
      const pulls = new Map<number, ResolvedPull>();
      const known = new Set(prIds);
      for (const num of numbers) {
        if (known.has(num)) {
          pulls.set(num, {
            number: num,
            branch: `pr-${num}`,
            state: "OPEN",
            head: headSha,
            isCrossRepository: false,
          });
        }
      }
      return {
        pulls,
        complete: true,
        observedAt: 1_700_000_000_000,
        expiresAt: 1_700_000_060_000,
      };
    },
  };
}

void test("F3: adaptivePassBudgetMs saturates overflow and Infinity summands at 2,147,483,647 ms", () => {
  // 13 active candidates => 2 waves of 12; 2 * 1e308 overflows to Infinity and must saturate.
  assert.equal(
    adaptivePassBudgetMs({
      identityBatches: 1,
      activeCount: 13,
      walkBudgetMs: 1e308,
      hasForge: false,
      uniqueAttachedBranches: 0,
      trustedRemoteCount: 0,
    }),
    maxAdaptiveBudgetMs,
  );
  assert.equal(
    adaptivePassBudgetMs({
      identityBatches: 1,
      activeCount: 12,
      walkBudgetMs: 1e308,
      hasForge: false,
      uniqueAttachedBranches: 0,
      trustedRemoteCount: 0,
    }),
    maxAdaptiveBudgetMs,
  );
  assert.equal(
    adaptivePassBudgetMs({
      identityBatches: 1,
      activeCount: 1,
      walkBudgetMs: Number.POSITIVE_INFINITY,
      hasForge: false,
      uniqueAttachedBranches: 0,
      trustedRemoteCount: 0,
    }),
    maxAdaptiveBudgetMs,
  );
  assert.equal(
    adaptivePassBudgetMs({
      identityBatches: 1,
      ownershipMode: "file",
      ownershipPendingPrCount: 1e308,
      activeCount: 0,
      hasForge: true,
      uniqueAttachedBranches: 0,
      trustedRemoteCount: 0,
      lookupTimeoutMs: 15_000,
    }),
    maxAdaptiveBudgetMs,
  );
  assert.equal(
    adaptivePassBudgetMs({
      identityBatches: 1e308,
      activeCount: 0,
      hasForge: false,
      uniqueAttachedBranches: 0,
      trustedRemoteCount: 0,
    }),
    maxAdaptiveBudgetMs,
  );
});

void test("F2: adaptivePassBudgetMs scales 50-PR batches and stage budgets explicitly", () => {
  const basePending = adaptivePassBudgetMs({
    identityBatches: 1,
    ownershipMode: "file",
    activeCount: 0,
    hasForge: true,
    uniqueAttachedBranches: 0,
    trustedRemoteCount: 0,
    lookupTimeoutMs: 15_000,
  });
  const pending50 = adaptivePassBudgetMs({
    identityBatches: 1,
    ownershipMode: "file",
    ownershipPendingPrCount: 50,
    activeCount: 0,
    hasForge: true,
    uniqueAttachedBranches: 0,
    trustedRemoteCount: 0,
    lookupTimeoutMs: 15_000,
  });
  const pending51 = adaptivePassBudgetMs({
    identityBatches: 1,
    ownershipMode: "file",
    ownershipPendingPrCount: 51,
    activeCount: 0,
    hasForge: true,
    uniqueAttachedBranches: 0,
    trustedRemoteCount: 0,
    lookupTimeoutMs: 15_000,
  });
  const pending101 = adaptivePassBudgetMs({
    identityBatches: 1,
    ownershipMode: "file",
    ownershipPendingPrCount: 101,
    activeCount: 0,
    hasForge: true,
    uniqueAttachedBranches: 0,
    trustedRemoteCount: 0,
    lookupTimeoutMs: 15_000,
  });
  assert.equal(pending50 - basePending, 15_000, "50 unique PRs = 1 batch of 50");
  assert.equal(pending51 - basePending, 30_000, "51 unique PRs = 2 batches of 50");
  assert.equal(pending101 - basePending, 45_000, "101 unique PRs = 3 batches of 50");

  // Fallback boolean flag without explicit count reserves 1 lookup batch.
  const pendingFlagOnly = adaptivePassBudgetMs({
    identityBatches: 1,
    ownershipMode: "file",
    ownershipHasPendingPrs: true,
    activeCount: 0,
    hasForge: true,
    uniqueAttachedBranches: 0,
    trustedRemoteCount: 0,
    lookupTimeoutMs: 15_000,
  });
  assert.equal(pendingFlagOnly - basePending, 15_000);

  // Full-fleet stage-aware formula matches every stage sum.
  const fullFleet = adaptivePassBudgetMs({
    identityBatches: 18,
    identityEntries: 1096,
    ownershipMode: "command",
    ownershipTimeoutMs: 60_000,
    ownershipPendingPrCount: 51,
    activeCount: 40,
    walkBudgetMs: 1_000,
    hasForge: true,
    forgeHasBatchLookup: true,
    uniqueAttachedBranches: 40,
    trustedRemoteCount: 1,
    remoteReachability: "trusted-remote",
    branchPublication: "remote-reachable",
    lookupTimeoutMs: 15_000,
  });
  assert.equal(
    fullFleet,
    defaultPassBudgetMs +
      18 * 46_000 +
      60_000 +
      2 * 15_000 +
      defaultProcessScanBudgetMs +
      Math.ceil(40 / gateWaveSize) * (2 * inspectionTimeout) +
      40 * 1_000 +
      Math.ceil(40 / 25) * 15_000 +
      2 * 15_000,
  );
});

void test("R1 F1: adaptivePassBudgetMs budgets synchronous tree walks sequentially (active * walkBudgetMs)", () => {
  // 12 active candidates fit in 1 async gate wave (gateWaveSize = 12), but tree walks run
  // sequentially on the main thread: 12 * 60_000 ms = 720_000 ms (not 1 * 60_000 ms).
  const twelveWalks = adaptivePassBudgetMs({
    identityBatches: 1,
    activeCount: 12,
    walkBudgetMs: 60_000,
    hasForge: false,
    uniqueAttachedBranches: 0,
    trustedRemoteCount: 0,
  });
  assert.equal(
    twelveWalks,
    defaultPassBudgetMs +
      inspectionTimeout +
      defaultProcessScanBudgetMs +
      Math.ceil(12 / gateWaveSize) * (2 * inspectionTimeout) +
      12 * 60_000,
  );
  assert.ok(twelveWalks >= 720_000, "12 x 60 s sequential tree walks must not be clipped");

  // 3 sequential 50 s walks also scale by active * walkBudgetMs while async waves stay 1.
  const threeWalks = adaptivePassBudgetMs({
    identityBatches: 1,
    activeCount: 3,
    walkBudgetMs: 50_000,
    hasForge: false,
    uniqueAttachedBranches: 0,
    trustedRemoteCount: 0,
  });
  assert.equal(
    threeWalks,
    defaultPassBudgetMs +
      inspectionTimeout +
      defaultProcessScanBudgetMs +
      2 * inspectionTimeout +
      3 * 50_000,
  );
  assert.ok(threeWalks >= 150_000, "3 x 50 s sequential tree walks must fit cleanly");

  // 13 active candidates => 2 async gate waves + 13 sequential walks.
  const thirteenWalks = adaptivePassBudgetMs({
    identityBatches: 1,
    activeCount: 13,
    walkBudgetMs: 60_000,
    hasForge: false,
    uniqueAttachedBranches: 0,
    trustedRemoteCount: 0,
  });
  assert.equal(
    thirteenWalks,
    defaultPassBudgetMs +
      inspectionTimeout +
      defaultProcessScanBudgetMs +
      2 * (2 * inspectionTimeout) +
      13 * 60_000,
  );
});

void test("R1 F2: adaptivePassBudgetMs scales forge lookups by 25 when lookupBranches exists and 5 when absent", async (t) => {
  const noBranches = adaptivePassBudgetMs({
    identityBatches: 1,
    activeCount: 12,
    walkBudgetMs: 1_000,
    hasForge: true,
    forgeHasBatchLookup: false,
    uniqueAttachedBranches: 0,
    trustedRemoteCount: 0,
    remoteReachability: "local-tracking",
    lookupTimeoutMs: 15_000,
  });
  const batched12 = adaptivePassBudgetMs({
    identityBatches: 1,
    activeCount: 12,
    walkBudgetMs: 1_000,
    hasForge: true,
    forgeHasBatchLookup: true,
    uniqueAttachedBranches: 12,
    trustedRemoteCount: 0,
    remoteReachability: "local-tracking",
    lookupTimeoutMs: 15_000,
  });
  const batched26 = adaptivePassBudgetMs({
    identityBatches: 1,
    activeCount: 26,
    walkBudgetMs: 1_000,
    hasForge: true,
    forgeHasBatchLookup: true,
    uniqueAttachedBranches: 26,
    trustedRemoteCount: 0,
    remoteReachability: "local-tracking",
    lookupTimeoutMs: 15_000,
  });
  const batched26Base = adaptivePassBudgetMs({
    identityBatches: 1,
    activeCount: 26,
    walkBudgetMs: 1_000,
    hasForge: true,
    forgeHasBatchLookup: true,
    uniqueAttachedBranches: 0,
    trustedRemoteCount: 0,
    remoteReachability: "local-tracking",
    lookupTimeoutMs: 15_000,
  });
  const fallback12 = adaptivePassBudgetMs({
    identityBatches: 1,
    activeCount: 12,
    walkBudgetMs: 1_000,
    hasForge: true,
    forgeHasBatchLookup: false,
    uniqueAttachedBranches: 12,
    trustedRemoteCount: 0,
    remoteReachability: "local-tracking",
    lookupTimeoutMs: 15_000,
  });
  assert.equal(batched12 - noBranches, 15_000, "12 branches with lookupBranches = 1 batch of 25");
  assert.equal(
    batched26 - batched26Base,
    30_000,
    "26 branches with lookupBranches = 2 batches of 25",
  );
  assert.equal(
    fallback12 - noBranches,
    45_000,
    "12 branches without lookupBranches = 3 concurrency-5 rounds",
  );

  // Verify evaluateEligibility wires forgeHasBatchLookup from options.forge?.lookupBranches.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sr-p6a-forge-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const common = join(repo, ".git");
  const headSha = "c".repeat(40);
  mkdirSync(common, { recursive: true });
  const wts = Array.from({ length: 12 }, (_, i) => {
    const wt = join(root, `wt-${String(i).padStart(2, "0")}`);
    const admin = join(common, "worktrees", `wt-${String(i).padStart(2, "0")}`);
    mkdirSync(wt, { recursive: true });
    mkdirSync(admin, { recursive: true });
    return { wt, admin, branch: `topic-${String(i).padStart(2, "0")}` };
  });
  const porcelain =
    `worktree ${repo}\0HEAD ${headSha}\0branch refs/heads/main\0\0` +
    wts
      .map(({ wt, branch }) => `worktree ${wt}\0HEAD ${headSha}\0branch refs/heads/${branch}\0\0`)
      .join("");
  const mockRunner: GitInspection = (_cwd, args) => {
    if (args.includes("worktree") && args.includes("list"))
      return Promise.resolve(Buffer.from(porcelain, "latin1"));
    if (args.includes("--git-common-dir"))
      return Promise.resolve(Buffer.from(common + "\n", "utf8"));
    if (args.includes("show-ref") || args.includes("rev-parse"))
      return Promise.resolve(Buffer.from(headSha + "\n", "utf8"));
    return Promise.resolve(Buffer.alloc(0));
  };
  const mockIdentityLookup: Lookup = (data) => {
    const headerCount = data[1] === "peer-git" ? 2 : 1;
    const entries = data.slice(headerCount);
    const lines: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const token = entries[i] as string;
      const hex = token.startsWith("p:") ? token.slice(2) : token;
      const adminPath = i === 0 ? common : (wts[i - 1]?.admin ?? common);
      const adminHex = Buffer.from(adminPath).toString("hex");
      lines.push(`SR1 BEGIN ${i}`);
      lines.push(`SR1 FOUND ${i} ${hex} ${adminHex} 1 ${200 + i}`);
    }
    lines.push(`SR1 END ${entries.length}`);
    return {
      status: 0,
      signal: null,
      error: undefined,
      stdout: Buffer.from(lines.join("\n") + "\n", "latin1"),
      stderr: Buffer.alloc(0),
    };
  };
  const singleForge: Forge = {
    repository: "org/p6a-forge",
    maxAgeMs: 60_000,
    now: () => 1_700_000_000_000,
    lookup: () => ({
      pulls: [],
      complete: true,
      observedAt: 1_700_000_000_000,
      expiresAt: 1_700_000_060_000,
      upstream: "present",
    }),
  };
  const batchForge: Forge = {
    ...singleForge,
    lookupBranches: (branches) => {
      const map = new Map<string, Observation>();
      for (const b of branches) {
        map.set(b, {
          pulls: [],
          complete: true,
          observedAt: 1_700_000_000_000,
          expiresAt: 1_700_000_060_000,
          upstream: "present",
        });
      }
      return map;
    },
  };
  const selectedTargets = new Set(wts.map((w) => w.wt));
  await withGitSelection(async () => {
    const commonOpts = {
      ...emptyOptions(repo, repo),
      defaultBranch: "main",
      ownership: "none",
      lookupTimeoutMs: 15_000,
      minIdleHours: 1,
      remoteReachability: "local-tracking" as const,
      monotonic: () => 1_000,
      stallWitness: noopWitness,
      processMount: idleMountProvider,
      runner: mockRunner,
      identityLookup: mockIdentityLookup,
      selectedTargets,
    };
    const batchedRes = await evaluateEligibility({ ...commonOpts, forge: batchForge });
    const fallbackRes = await evaluateEligibility({ ...commonOpts, forge: singleForge });
    assert.equal(
      fallbackRes.deadlineMs - batchedRes.deadlineMs,
      30_000,
      "12 attached branches: 3 concurrency-5 rounds (45 s) vs 1 25-branch batch (15 s)",
    );
  });
});

void test("F2: ownershipPass exposes deduplicated unique pendingPrCount on OwnershipBudgetInfo", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sr-p6a-own-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const noneResult = await ownershipPass(
    { ...emptyOptions(root, root), ownership: "none" },
    40,
    noopWitness,
  );
  assert.deepEqual(noneResult.budget, { mode: "none" });

  const now = 1_700_000_000_000;
  const headSha = "a".repeat(40);
  const prIds = Array.from({ length: 51 }, (_, i) => i + 1);
  const claims = [
    ...prIds.map((id) => ({
      owner_ref: `owner-${id}`,
      state: "active" as const,
      pr: { forge: "github", repo: "github.com/org/p6a-repo", id },
    })),
    // Duplicate PR #1 claim must deduplicate to 51 unique pending PRs.
    {
      owner_ref: "owner-dup-1",
      state: "active" as const,
      pr: { forge: "github", repo: "github.com/org/p6a-repo", id: 1 },
    },
  ];
  const snapPath = join(root, "snapshot.json");
  const cfgPath = join(root, "ownership.json");
  writeFileSync(
    snapPath,
    JSON.stringify({
      repo: "github.com/org/p6a-repo",
      observed_at: new Date(now).toISOString(),
      valid_until: new Date(now + 600_000).toISOString(),
      complete: true,
      sources: [{ id: "harness", status: "ok" }],
      claims,
    }),
  );
  writeFileSync(
    cfgPath,
    JSON.stringify({
      repo: "github.com/org/p6a-repo",
      requiredSources: ["harness"],
      maxAgeMs: 600_000,
      file: snapPath,
    }),
  );

  const pass = await ownershipPass(
    {
      ...emptyOptions(root, root),
      ownership: cfgPath,
      now: () => now,
      forge: makePrForge("org/p6a-repo", headSha, prIds),
    },
    40,
    noopWitness,
  );
  assert.equal(pass.mode, "snapshot");
  assert.deepEqual(pass.budget, {
    mode: "file",
    hasPendingPrs: true,
    pendingPrCount: 51,
  });
});

void test("F4: identityBatchBudgetMs and identitySupervisorBudgetMs preserve #898 two-level scaling", () => {
  const common = "/tmp/repo/.git";

  // Two-level worker budget formula: min(45_000, max(5_000, git*1500 + peer*250)) + 1_000 headroom.
  assert.equal(identityBatchBudgetMs(1, 40), 12_500);
  assert.equal(identityBatchBudgetMs(41, 0), 46_000);
  assert.equal(identityBatchBudgetMs(1, 2), 6_000);
  assert.equal(identityBatchBudgetMs(0, 0), 6_000);

  // identityWorkerArgs keeps #898's exact call:5000, budget, and 1000 ms headroom.
  const rootHex = Buffer.from(common).toString("hex");
  const oneGit40Peers = [
    rootHex,
    Buffer.from("/tmp/repo/wt-00", "latin1").toString("hex"),
    ...Array.from(
      { length: 40 },
      (_, i) => "p:" + Buffer.from(`/tmp/repo/wt-${i + 1}`, "latin1").toString("hex"),
    ),
  ];
  const workerArgs = identityWorkerArgs(oneGit40Peers);
  assert.equal(workerArgs.effectiveWorkerMs, 11_500);
  assert.equal(workerArgs.effectiveCallMs, 5_000);
  assert.equal(workerArgs.effectiveTimeoutMs, 12_500);
  assert.ok(workerArgs.workerData.includes("budget:11500"));
  assert.ok(workerArgs.workerData.includes("call:5000"));

  // Supervisor budgets across single-batch and multi-batch selections.
  const raw41 = Array.from({ length: 41 }, (_, i) => `/tmp/repo/wt-${String(i).padStart(2, "0")}`);
  assert.equal(
    identitySupervisorBudgetMs(raw41, common, { selectedIndices: new Set([1]) }),
    12_500,
  );
  assert.equal(identitySupervisorBudgetMs(raw41, common), 46_000);
  assert.equal(
    identitySupervisorBudgetMs(raw41.slice(0, 3), common, { selectedIndices: new Set([1]) }),
    6_000,
  );
  const raw70 = Array.from({ length: 70 }, (_, i) => `/tmp/repo/wt-${String(i).padStart(2, "0")}`);
  assert.equal(
    identitySupervisorBudgetMs(raw70, common, { selectedIndices: new Set([1]) }),
    24_250,
    "batch 0 (1 git + 63 peers = 18,250 ms) + batch 1 (6 peers = 6,000 ms)",
  );
  assert.equal(identitySupervisorBudgetMs([], common), 0);

  // Live warm-fleet regression (1,061 registrations = 17 batches): identity stage budget uses
  // #898's identitySupervisorBudgetMs instead of 17 * inspectionTimeout (34,000 ms).
  const raw1061 = Array.from(
    { length: 1061 },
    (_, i) => `/tmp/repo/wt-${String(i).padStart(4, "0")}`,
  );
  assert.equal(identityBatchCount(raw1061, common), 17);
  const allSelected1061Budget = identitySupervisorBudgetMs(raw1061, common);
  assert.equal(allSelected1061Budget, 17 * 46_000);
  assert.equal(
    adaptivePassBudgetMs({
      identityBatches: 17,
      identityBudgetMs: allSelected1061Budget,
      activeCount: 0,
      hasForge: false,
      uniqueAttachedBranches: 0,
      trustedRemoteCount: 0,
    }),
    defaultPassBudgetMs + 17 * 46_000,
  );
  assert.equal(
    identitySupervisorBudgetMs(raw1061, common, { selectedIndices: new Set([1]) }),
    18_250 + 15 * 17_000 + 10_250,
  );
});

void test("F7 (#900): 9-byte peer-git header forces a second batch in both classifyAll and identitySupervisorBudgetMs", async () => {
  // 30-byte common => 60-byte hex root (+1 separator = 61 bytes).
  // 64 paths of 511 bytes each => 64 * (1022 + 1) = 65,472 bytes.
  // Without peer-git: 61 + 65,472 = 65,533 <= 65,536 (1 batch of 64 => 46,000 ms).
  // With peer-git (+9 bytes): 70 + 65,472 = 65,542 > 65,536 (2 batches: 63 + 1 => 46,000 + 6,000 = 52,000 ms).
  const common = "/tmp/" + "c".repeat(20) + "/.git";
  assert.equal(Buffer.byteLength(common, "utf8"), 30);
  const paths64 = Array.from({ length: 64 }, (_, i) => {
    const suffix = `/wt-${String(i).padStart(2, "0")}`;
    const padLen = 511 - "/tmp/".length - suffix.length;
    return "/tmp/" + "a".repeat(padLen) + suffix;
  });
  for (const p of paths64) assert.equal(Buffer.byteLength(p, "latin1"), 511);

  assert.equal(identityBatchCount(paths64, common), 1);
  assert.equal(identityBatchCount(paths64, common, { capturePeerGit: true }), 2);
  assert.equal(identitySupervisorBudgetMs(paths64, common), 46_000);
  assert.equal(identitySupervisorBudgetMs(paths64, common, { capturePeerGit: true }), 52_000);

  // Run real classifyAll and verify exact chunk and budget parity.
  const dispatchedBatches: string[][] = [];
  const spyLookup: Lookup = (data) => {
    dispatchedBatches.push([...data]);
    const headerCount = data[1] === "peer-git" ? 2 : 1;
    const entryTokens = data.slice(headerCount);
    const lines: string[] = [];
    for (let i = 0; i < entryTokens.length; i++) {
      const token = entryTokens[i] as string;
      const hex = token.startsWith("p:") ? token.slice(2) : token;
      const adminHex = Buffer.from(`${common}/worktrees/w-${i}`).toString("hex");
      lines.push(`SR1 BEGIN ${i}`);
      lines.push(`SR1 FOUND ${i} ${hex} ${adminHex} 1 ${100 + i}`);
      if (headerCount === 2) lines.push(`SR1 PEER ${i} missing`);
    }
    lines.push(`SR1 END ${entryTokens.length}`);
    return {
      status: 0,
      signal: null,
      error: undefined,
      stdout: Buffer.from(lines.join("\n") + "\n", "latin1"),
      stderr: Buffer.alloc(0),
    };
  };

  const result = await classifyAll(paths64, common, spyLookup, { capturePeerGit: true });
  assert.equal(result.failed, false);
  assert.equal(result.rows.length, 64);
  assert.equal(
    dispatchedBatches.length,
    2,
    "9-byte peer-git header must split 64 paths into 2 batches",
  );
  const [firstBatch, secondBatch] = dispatchedBatches;
  assert.ok(firstBatch !== undefined && secondBatch !== undefined);
  assert.equal(firstBatch[1], "peer-git");
  assert.equal(secondBatch[1], "peer-git");
  assert.equal(firstBatch.length - 2, 63);
  assert.equal(secondBatch.length - 2, 1);

  const actualBatchBudgetSum = dispatchedBatches.reduce(
    (sum, data) => sum + identityWorkerArgs(data).effectiveTimeoutMs,
    0,
  );
  assert.equal(actualBatchBudgetSum, 52_000);
  assert.equal(
    identitySupervisorBudgetMs(paths64, common, { capturePeerGit: true }),
    actualBatchBudgetSum,
  );
});

void test("F1: explicit programmatic passBudgetMs/deadlineMs are honored verbatim and worktree.schema stays 1,015 B with 0 new CLI flags", async (t) => {
  const schemaBytes = Buffer.byteLength(JSON.stringify(worktreeSchema), "utf8");
  assert.ok(schemaBytes <= 1024);
  assert.equal(schemaBytes, 1015);
  assert.equal(
    worktreeSchema.flags.some((flag) => flag.includes("budget") && !flag.includes("walk-budget")),
    false,
    "no new budget CLI flag may be added",
  );

  // Build a lightweight in-process eligibility harness (no git subprocesses) with
  // a 51-PR ownership snapshot to prove adaptive expansion vs verbatim explicit budgets.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sr-p6a-elig-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const common = join(repo, ".git");
  const wt = join(root, "wt-1");
  const admin = join(common, "worktrees", "wt-1");
  const headSha = "b".repeat(40);
  const now = 1_700_000_000_000;
  const prIds = Array.from({ length: 51 }, (_, i) => i + 1);
  const snapPath = join(root, "snapshot.json");
  const cfgPath = join(root, "ownership.json");
  writeFileSync(
    snapPath,
    JSON.stringify({
      repo: "github.com/org/p6a-elig",
      observed_at: new Date(now).toISOString(),
      valid_until: new Date(now + 600_000).toISOString(),
      complete: true,
      sources: [{ id: "harness", status: "ok" }],
      claims: prIds.map((id) => ({
        owner_ref: `owner-${id}`,
        state: "active",
        pr: { forge: "github", repo: "github.com/org/p6a-elig", id },
      })),
    }),
  );
  writeFileSync(
    cfgPath,
    JSON.stringify({
      repo: "github.com/org/p6a-elig",
      requiredSources: ["harness"],
      maxAgeMs: 600_000,
      file: snapPath,
    }),
  );

  const porcelain =
    `worktree ${repo}\0HEAD ${headSha}\0branch refs/heads/main\0\0` +
    `worktree ${wt}\0HEAD ${headSha}\0detached\0\0`;
  const mockRunner: GitInspection = (_cwd, args) => {
    if (args.includes("worktree") && args.includes("list")) {
      return Promise.resolve(Buffer.from(porcelain, "latin1"));
    }
    if (args.includes("--git-common-dir")) {
      return Promise.resolve(Buffer.from(common + "\n", "utf8"));
    }
    if (args.includes("show-ref") || args.includes("rev-parse")) {
      return Promise.resolve(Buffer.from(headSha + "\n", "utf8"));
    }
    return Promise.resolve(Buffer.alloc(0));
  };
  const mockIdentityLookup: Lookup = (data) => {
    const headerCount = data[1] === "peer-git" ? 2 : 1;
    const entries = data.slice(headerCount);
    const lines: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const token = entries[i] as string;
      const hex = token.startsWith("p:") ? token.slice(2) : token;
      const adminHex = Buffer.from(i === 0 ? common : admin).toString("hex");
      lines.push(`SR1 BEGIN ${i}`);
      lines.push(`SR1 FOUND ${i} ${hex} ${adminHex} 1 ${10 + i}`);
    }
    lines.push(`SR1 END ${entries.length}`);
    return {
      status: 0,
      signal: null,
      error: undefined,
      stdout: Buffer.from(lines.join("\n") + "\n", "latin1"),
      stderr: Buffer.alloc(0),
    };
  };

  // Create real directories so outside("real", ...) resolves repo & common.
  mkdirSync(admin, { recursive: true });
  mkdirSync(wt, { recursive: true });

  const baseInput = {
    ...emptyOptions(repo, repo),
    defaultBranch: "main",
    ownership: cfgPath,
    forge: makePrForge("org/p6a-elig", headSha, prIds),
    lookupTimeoutMs: 15_000,
    minIdleHours: 1,
    remoteReachability: "local-tracking" as const,
    now: () => now,
    stallWitness: noopWitness,
    processMount: idleMountProvider,
    runner: mockRunner,
    identityLookup: mockIdentityLookup,
    selectedTarget: wt,
  };

  await withGitSelection(async () => {
    // 1. Default (no override) expands deadline to include 2 PR lookup batches (30,000 ms) + identity + process scan.
    const adaptiveRes = await evaluateEligibility({
      ...baseInput,
      monotonic: () => 1_000,
    });
    assert.equal(adaptiveRes.ownership.budget?.pendingPrCount, 51);
    assert.ok(
      adaptiveRes.deadlineMs >= 1_000 + defaultPassBudgetMs + 6_000 + inspectionTimeout + 30_000,
      `expected adaptive deadline to include 2x15s PR batches, got ${adaptiveRes.deadlineMs}`,
    );

    // 2. Explicit passBudgetMs: 5_000 is honored verbatim without expansion.
    let passBudgetClock = 1_000;
    const passBudgetRes = await evaluateEligibility({
      ...baseInput,
      passBudgetMs: 5_000,
      monotonic: () => passBudgetClock,
      identityLookup: (data) => {
        passBudgetClock += 6_000;
        return mockIdentityLookup(data);
      },
    });
    assert.equal(passBudgetRes.deadlineMs, 6_000);
    const passBudgetCand = passBudgetRes.candidates.find((c) => c.target === wt);
    assert.ok(passBudgetCand !== undefined && passBudgetCand.decision.verdict === "keep");
    assert.equal(passBudgetCand.decision.reason, "inspection-timeout");

    // 3. Explicit deadlineMs: 6_000 is honored verbatim without expansion.
    const deadlineRes = await evaluateEligibility({
      ...baseInput,
      deadlineMs: 6_000,
      monotonic: () => 1_000,
    });
    assert.equal(deadlineRes.deadlineMs, 6_000);
  });
});
