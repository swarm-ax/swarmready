import assert from "node:assert/strict";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createEvidenceStore } from "../evidence/create.ts";
import { ageTree, first, idleProcessMount, makeFixture } from "../test/retire-e2e-fixture.ts";
import { childProcess, withTestGit } from "../test/worktree-process.ts";
import {
  adaptivePassBudgetMs,
  defaultPassBudgetMs,
  defaultProcessScanBudgetMs,
  evaluateEligibility,
} from "./eligibility.ts";
import { gitProgram } from "./git-program.ts";
import { inspectionTimeout } from "./git.ts";
import { identityBatchCount, lookupIdentities } from "./identity-batch.ts";
import { defaultWitnessDir } from "./lock-dir.ts";
import { retire } from "./retire.ts";
import { createLinuxStallWitness, repoWitnessScope } from "./stall-witness.ts";

const { spawn } = childProcess;

void test("identityBatchCount and adaptivePassBudgetMs scale with registrations, active scope, and configured budgets", () => {
  const common = "/repo/.git";
  assert.equal(identityBatchCount([], common), 0);
  assert.equal(identityBatchCount(["/repo/wt-0"], common), 1);
  assert.equal(
    identityBatchCount(
      Array.from({ length: 64 }, (_, i) => `/repo/wt-${i}`),
      common,
    ),
    1,
  );
  assert.equal(
    identityBatchCount(
      Array.from({ length: 65 }, (_, i) => `/repo/wt-${i}`),
      common,
    ),
    2,
  );
  assert.equal(
    identityBatchCount(
      Array.from({ length: 840 }, (_, i) => `/repo/worktrees/wt-${i}`),
      common,
    ),
    14,
  );
  // Byte cap (64 KiB hex) forces extra batches before 64 rows when paths are long.
  const longPaths = Array.from({ length: 20 }, (_, i) => `/repo/${"a".repeat(2000)}/wt-${i}`);
  assert.ok(identityBatchCount(longPaths, common) > 1);

  const singleOnLargeRepo = adaptivePassBudgetMs({
    identityBatches: 14,
    activeCount: 1,
    walkBudgetMs: 240_000,
    hasForge: true,
    uniqueAttachedBranches: 1,
    trustedRemoteCount: 0,
    remoteReachability: "local-tracking",
    lookupTimeoutMs: 60_000,
  });
  assert.equal(
    singleOnLargeRepo,
    defaultPassBudgetMs +
      14 * inspectionTimeout +
      defaultProcessScanBudgetMs +
      2 * inspectionTimeout +
      240_000 +
      60_000,
  );

  const capped = adaptivePassBudgetMs({
    identityBatches: 100,
    activeCount: 100_000,
    walkBudgetMs: 540_000,
    hasForge: true,
    uniqueAttachedBranches: 100_000,
    trustedRemoteCount: 10,
    lookupTimeoutMs: 60_000,
  });
  assert.equal(capped, 2_147_483_647);
});

void test("worktree retire preview and single-path apply succeed across 300+ worktrees without spurious inspection-timeout", async (t) => {
  const fx = makeFixture(t);
  const wtRoot = join(fx.root, "scale-worktrees");
  mkdirSync(wtRoot);
  const count = 300;
  const targets: string[] = [];
  for (let i = 0; i < count; i++) {
    const name = `wt-${String(i).padStart(3, "0")}`;
    const wt = join(wtRoot, name);
    fx.git(fx.repo, "worktree", "add", "-q", "--detach", wt, "HEAD");
    const admin = join(fx.common, "worktrees", name);
    ageTree(wt, admin);
    targets.push(wt);
  }
  const dirtyTarget = first(targets, "dirty target");
  const cleanTarget = targets[1];
  assert.ok(cleanTarget !== undefined);
  writeFileSync(join(dirtyTarget, "README.md"), "local change\n");

  const flags = fx.baseFlags(["--remote-reachability", "local-tracking"]);
  const trustedIdx = flags.indexOf("--trusted-remote");
  if (trustedIdx >= 0) flags.splice(trustedIdx, 2);

  // 1. Real wall-clock unfiltered preview across 301 registrations (5 identity batches),
  //    with NO passBudgetMs override.
  const wallPreview = await retire(flags, true, fx.env, fx.baseOverrides());
  assert.equal(wallPreview.rows.length, count + 1);
  assert.equal(
    wallPreview.rows.filter((r) => r.reason === "inspection-timeout").length,
    0,
    "unfiltered preview must not emit spurious inspection-timeout at 300+ worktrees",
  );
  assert.equal(wallPreview.rows.find((r) => r.path === fx.repo)?.reason, "primary-checkout");
  assert.equal(wallPreview.rows.find((r) => r.path === dirtyTarget)?.reason, "tracked-edits");
  assert.equal(
    wallPreview.rows.filter((r) => r.verdict === "retire" && r.reason === "eligible").length,
    count - 1,
  );

  // 2. Real wall-clock single-path preview (--path <one>) across 301 registrations.
  const wallSingle = await retire(
    [...flags, "--path", cleanTarget],
    true,
    fx.env,
    fx.baseOverrides(),
  );
  assert.equal(wallSingle.rows.length, 1);
  const wallSingleRow = first(wallSingle.rows, "wall single row");
  assert.equal(wallSingleRow.verdict, "retire");
  assert.equal(wallSingleRow.reason, "eligible");

  // 3. Deterministic simulation of >5000 ms identity resolution (5 batches * 1500 ms = 7500 ms)
  //    directly inside evaluateEligibility — proving both unfiltered and single-target passes
  //    succeed under the adaptive budget, whereas explicit passBudgetMs: 5000 still times out.
  const witnessDir = join(fx.root, "scale-witness");
  mkdirSync(witnessDir, { mode: 0o700 });
  const witness = createLinuxStallWitness({ witnessDir });
  await withTestGit(async () => {
    const program = gitProgram();
    let clock = 1000;
    let batches = 0;
    const slowIdentityLookup = (data: string[]) => {
      batches++;
      clock += 1500;
      return lookupIdentities(data, program ?? null);
    };
    const elig = await evaluateEligibility({
      repo: fx.repo,
      cwd: fx.repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 1,
      remoteReachability: "local-tracking",
      monotonic: () => clock,
      stallWitness: witness,
      processMount: idleProcessMount(),
      identityLookup: slowIdentityLookup,
      selectedTarget: cleanTarget,
    });
    assert.equal(batches, 5, "301 registrations must run 5 identity batches");
    assert.equal(clock, 8500, "simulated identity resolution must exceed 5000 ms");
    const cleanCand = elig.candidates.find((c) => c.target === cleanTarget);
    assert.equal(cleanCand?.decision.verdict, "pass");

    // Same 7500 ms identity resolution with explicit passBudgetMs: 5000 must still fail closed.
    let tightClock = 1000;
    const tightElig = await evaluateEligibility({
      repo: fx.repo,
      cwd: fx.repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 1,
      remoteReachability: "local-tracking",
      passBudgetMs: 5000,
      monotonic: () => tightClock,
      stallWitness: witness,
      processMount: idleProcessMount(),
      identityLookup: (data) => {
        tightClock += 1500;
        return lookupIdentities(data, program ?? null);
      },
      selectedTarget: cleanTarget,
    });
    const tightCand = tightElig.candidates.find((c) => c.target === cleanTarget);
    assert.ok(tightCand !== undefined && tightCand.decision.verdict === "keep");
    assert.equal(tightCand.decision.reason, "inspection-timeout");
  });

  // 4. Single-path --apply across 301 registrations with simulated >5000 ms Step 3 and Step 5
  //    passes proves both eligibility and revalidation scale cleanly and retire the worktree.
  let applyClock = 1000;
  let scanCalls = 0;
  const baseMount = idleProcessMount();
  const slowMount: typeof baseMount = {
    ...baseMount,
    async scanBatchWithSnapshot(candidates, allowlist, scanOptions) {
      scanCalls++;
      // Advance >5000 ms during Step 3 and Step 5 passes (not during Step 6's 5 s seal window).
      if (scanCalls <= 2) applyClock += 7500;
      const res = await baseMount.scanBatchWithSnapshot(candidates, allowlist, scanOptions);
      return { ...res, observedAt: applyClock };
    },
  };
  const applyRes = await retire(
    [...flags, "--apply", "--path", cleanTarget],
    true,
    fx.env,
    fx.baseOverrides({
      monotonic: () => applyClock,
      processMount: slowMount,
    }),
  );
  assert.equal(scanCalls, 2, "Step 3 and Step 5 must each run one process/mount scan");
  assert.ok(applyClock >= 16_000, "both Step 3 and Step 5 must advance past 5000 ms");
  assert.equal(applyRes.rows.length, 1);
  const appliedRow = first(applyRes.rows, "applied row");
  assert.equal(appliedRow.verdict, "retired", appliedRow.reason);
  assert.equal(existsSync(cleanTarget), false);
});

void test("retire honors --walk-budget-ms above 5000 ms and fails closed on explicit passBudgetMs expiry or stalled witness", async (t) => {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-clean");
  const flags = fx.baseFlags(["--remote-reachability", "local-tracking", "--path", target]);
  const trustedIdx = flags.indexOf("--trusted-remote");
  if (trustedIdx >= 0) flags.splice(trustedIdx, 2);

  // 1. --walk-budget-ms 120000 allows a tree walk exceeding 5000 ms without clipping.
  const witnessDir = join(fx.root, "walk-witness");
  mkdirSync(witnessDir, { mode: 0o700 });
  const witness = createLinuxStallWitness({ witnessDir });
  await withTestGit(async () => {
    let walkClock = 1000;
    let walked = false;
    const walkElig = await evaluateEligibility({
      repo: fx.repo,
      cwd: fx.repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 1,
      walkBudgetMs: 120_000,
      remoteReachability: "local-tracking",
      monotonic: () => walkClock,
      stallWitness: witness,
      processMount: idleProcessMount(),
      selectedTarget: target,
      treeLstat: (p) => {
        if (!walked) {
          walked = true;
          walkClock += 10_000;
        }
        const st = lstatSync(p);
        return { isDir: st.isDirectory(), uid: st.uid, mode: st.mode, mtimeMs: st.mtimeMs };
      },
    });
    assert.equal(walked, true, "treeLstat must run during tree-walk gate");
    assert.equal(walkClock, 11_000);
    const walkCand = walkElig.candidates.find((c) => c.target === target);
    assert.equal(walkCand?.decision.verdict, "pass");
  });

  // 2. Explicit passBudgetMs override is still strictly enforced (fails closed).
  let tightClock = 1000;
  const baseMount = idleProcessMount();
  const slowMount: typeof baseMount = {
    ...baseMount,
    async scanBatchWithSnapshot(candidates, allowlist, scanOptions) {
      tightClock += 9000;
      return baseMount.scanBatchWithSnapshot(candidates, allowlist, scanOptions);
    },
  };
  const expiredRes = await retire(
    flags,
    true,
    fx.env,
    fx.baseOverrides({
      passBudgetMs: 5000,
      monotonic: () => tightClock,
      processMount: slowMount,
    }),
  );
  assert.ok(tightClock >= 10_000, "simulated clock must exceed explicit passBudgetMs");
  assert.equal(expiredRes.rows.length, 1);
  const expiredRow = first(expiredRes.rows, "expired row");
  assert.equal(expiredRow.verdict, "keep");
  assert.ok(
    expiredRow.reason === "inspection-timeout" || expiredRow.reason === "inspection-incomplete",
    `expected fail-closed timeout/incomplete reason, got ${expiredRow.reason}`,
  );

  // 3. Active stalled witness still fails closed immediately with inspection-timeout.
  const lockWitnessDir = defaultWitnessDir(fx.lockDir, fx.env.env);
  assert.ok(lockWitnessDir !== undefined);
  mkdirSync(lockWitnessDir, { recursive: true, mode: 0o700 });
  const scope = repoWitnessScope(fx.common);
  const stalledFile = join(lockWitnessDir, `stalled-${scope}-test.lock`);
  const fd = openSync(stalledFile, "w", 0o600);
  closeSync(fd);
  const holder = spawn("flock", ["-x", stalledFile, "sh", "-c", "printf ready; exec sleep 30"], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  t.after(() => {
    holder.kill("SIGKILL");
  });
  await new Promise<void>((resolve, reject) => {
    holder.once("error", reject);
    holder.stdout.once("data", () => resolve());
  });
  const stalledRes = await retire(flags, true, fx.env, fx.baseOverrides());
  assert.equal(stalledRes.rows.length, 1);
  const stalledRow = first(stalledRes.rows, "stalled row");
  assert.equal(stalledRow.verdict, "keep");
  assert.equal(stalledRow.reason, "inspection-timeout");
  assert.equal(
    stalledRow.diagnostic?.includes(stalledFile),
    true,
    "stalled witness diagnostic must reference the stalled lock file",
  );
});

void test("retire --apply with --evidence-proof set refreshes pin horizon after >5s Step 5 and keeps genuinely short pins", async (t) => {
  const fx = makeFixture(t);
  const storeRoot = join(fx.root, "evidence-store");
  const previousWithin = process.env.AGENT_EVIDENCE_ROOT_WITHIN;
  process.env.AGENT_EVIDENCE_ROOT_WITHIN = fx.root;
  t.after(() => {
    if (previousWithin === undefined) delete process.env.AGENT_EVIDENCE_ROOT_WITHIN;
    else process.env.AGENT_EVIDENCE_ROOT_WITHIN = previousWithin;
  });

  const makeEvidenceWorktree = async (name: string) => {
    const { target, admin } = fx.addDetached(name);
    writeFileSync(join(target, ".gitignore"), "evidence/\n");
    fx.git(target, "add", ".gitignore");
    fx.git(
      target,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=fixture@localhost",
      "commit",
      "-q",
      "-m",
      "Ignore evidence",
    );
    const head = fx.git(target, "rev-parse", "HEAD");
    fx.git(target, "push", "-q", "origin", head + ":refs/heads/pub-" + name);
    mkdirSync(join(target, "evidence"), { recursive: true });
    writeFileSync(join(target, "evidence", "report.txt"), `report-${name}\n`);
    ageTree(target, admin);

    const repoStore = createEvidenceStore({
      root: storeRoot,
      quotas: { diskHeadroomBytes: 0 },
    }).openRepo({ worktree: target });
    const { runId } = await repoStore.putFiles({ producer: "scale-test" }, ["evidence/report.txt"]);
    const pinned = await repoStore.pin({
      runIds: [runId],
      ref: "scale-" + name,
      reason: "scale proof test",
      days: 1,
    });
    const expiresAt = pinned.expiresAt;
    assert.ok(expiresAt !== null, "1-day pin must have an explicit expiry timestamp");
    return { target, repo: repoStore.repo, pinExpiresMs: Date.parse(expiresAt) };
  };

  const validShortPin = await makeEvidenceWorktree("wt-ev-valid");
  const expiringPin = await makeEvidenceWorktree("wt-ev-short");

  const envWithWithin = {
    ...fx.env,
    env: { ...fx.env.env, AGENT_EVIDENCE_ROOT_WITHIN: fx.root },
  };
  const baseEvFlags = (target: string, repoKey: string) => {
    const flags = fx.baseFlags([
      "--apply",
      "--path",
      target,
      "--remote-reachability",
      "local-tracking",
      "--ignored-evidence",
      "evidence/*",
      "--evidence-proof",
      "set",
      "--evidence-root",
      storeRoot,
      "--evidence-repo",
      repoKey,
    ]);
    const trustedIdx = flags.indexOf("--trusted-remote");
    if (trustedIdx >= 0) flags.splice(trustedIdx, 2);
    return flags;
  };

  // 1. Valid 10-minute pin survives a 7.5 s Step 5 pass (exceeding D_seal = 5000 ms)
  //    and retires cleanly through Step 6.1 and Step 6.4.
  let validMono = 1000;
  let validNow = validShortPin.pinExpiresMs - 600_000;
  let validScans = 0;
  const baseMount = idleProcessMount();
  const slowValidMount: typeof baseMount = {
    ...baseMount,
    async scanBatchWithSnapshot(candidates, allowlist, scanOptions) {
      validScans++;
      // Step 3 (call 1) is fast; Step 5 (call 2) takes 7.5 s (> D_seal = 5000 ms).
      if (validScans === 2) {
        validMono += 7500;
        validNow += 7500;
      }
      const res = await baseMount.scanBatchWithSnapshot(candidates, allowlist, scanOptions);
      return { ...res, observedAt: validMono };
    },
  };
  const validRes = await retire(
    baseEvFlags(validShortPin.target, validShortPin.repo),
    true,
    envWithWithin,
    fx.baseOverrides({
      now: () => validNow,
      monotonic: () => validMono,
      processMount: slowValidMount,
    }),
  );
  assert.equal(validScans, 2, "Step 3 and Step 5 must each run one scan");
  assert.equal(validRes.rows.length, 1);
  const validRow = first(validRes.rows, "valid pin row");
  assert.equal(validRow.verdict, "retired", validRow.reason + ": " + (validRow.message ?? ""));
  assert.equal(existsSync(validShortPin.target), false);

  // 2. Genuinely short pin (covers D_seal + D_commit = 305 s at Step 5 start with 1 s margin,
  //    but after a 7.5 s Step 5 only 298.5 s remain < D_commit = 300 s) MUST fail closed.
  let shortMono = 1000;
  let shortNow = expiringPin.pinExpiresMs - 306_000;
  let shortScans = 0;
  const slowShortMount: typeof baseMount = {
    ...baseMount,
    async scanBatchWithSnapshot(candidates, allowlist, scanOptions) {
      shortScans++;
      if (shortScans === 2) {
        shortMono += 7500;
        shortNow += 7500;
      }
      const res = await baseMount.scanBatchWithSnapshot(candidates, allowlist, scanOptions);
      return { ...res, observedAt: shortMono };
    },
  };
  const shortRes = await retire(
    baseEvFlags(expiringPin.target, expiringPin.repo),
    true,
    envWithWithin,
    fx.baseOverrides({
      now: () => shortNow,
      monotonic: () => shortMono,
      processMount: slowShortMount,
    }),
  );
  assert.equal(shortScans, 2, "Step 3 and Step 5 must each run one scan");
  assert.equal(shortRes.rows.length, 1);
  const shortRow = first(shortRes.rows, "short pin row");
  assert.equal(shortRow.verdict, "keep");
  assert.equal(shortRow.reason, "evidence-export-proof");
  assert.equal(existsSync(expiringPin.target), true);
});
