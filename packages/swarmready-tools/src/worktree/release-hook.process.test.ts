import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";

import { childProcess } from "../test/worktree-process.ts";
import {
  defaultRunReleaseHookCommand,
  executeReleaseHook,
  mergeStepReceipts,
  parseAndValidateReleaseHookOutput,
  releaseHookMaxDetailLength,
  releaseHookMaxOutputBytes,
  releaseHookPeerCleanupSource,
  type ReleaseHookRequest,
} from "./release-hook.ts";
import { computeClosePlanSha256, type ClosePlan, type StepReceipt } from "./release.ts";
import {
  computeCheckoutId,
  type CheckoutIdentity,
  type ResourceOwnerRecord,
} from "./resource-registry.ts";
import type { ReleaseHookConfig, SetupCommands } from "./setup-config.ts";
import { superviseProcess } from "./supervise-process.ts";

function makeScratchDir(t: TestContext, prefix = "w7-4a-hook-"): string {
  const base =
    process.env.XDG_STATE_HOME !== undefined &&
    process.env.XDG_STATE_HOME !== "" &&
    !process.env.XDG_STATE_HOME.startsWith("/tmp")
      ? process.env.XDG_STATE_HOME
      : join(homedir(), ".local", "state");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(base, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sampleCommands: Pick<SetupCommands, "releaseRetry" | "inspectResource"> = {
  releaseRetry: "swarmready worktree retire --config project.json --retry-release",
  inspectResource: "swarmready worktree resource inspect --config project.json",
};

function makeFixture(
  scratch: string,
  name = "wt-a",
): {
  readonly identity: CheckoutIdentity;
  readonly targetDir: string;
  readonly ownerRecord: ResourceOwnerRecord;
  readonly plan: ClosePlan;
  readonly planSha256: string;
} {
  const repoCommon = join(scratch, "repo", ".git");
  const targetDir = join(scratch, "worktrees", name);
  const adminDir = join(repoCommon, "worktrees", name);
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  mkdirSync(adminDir, { recursive: true, mode: 0o700 });
  const checkoutId = computeCheckoutId(targetDir, repoCommon);
  const identity: CheckoutIdentity = {
    projectId: "demo-app",
    checkoutId,
    repoCommon,
    canonicalTarget: targetDir,
    adminDir,
  };
  const ownerRecord: ResourceOwnerRecord = {
    version: 1,
    projectId: "demo-app",
    checkoutId,
    repoCommon,
    canonicalTarget: targetDir,
    adminDir,
    slot: 3,
    ports: { api: 4003, web: 5003 },
    configDigest: "a".repeat(64),
    status: "active",
    createdAt: "2026-12-19T10:00:00.000Z",
    updatedAt: "2026-12-19T10:00:00.000Z",
    allocatedBy: "worktree-resource",
  };
  const plan: ClosePlan = {
    ownerTarget: targetDir,
    steps: [
      { id: "stop-container", ownerTarget: targetDir },
      { id: "remove-volume", ownerTarget: targetDir },
      { id: "release-ports", ownerTarget: targetDir },
    ],
  };
  const planSha256 = computeClosePlanSha256(plan);
  return { identity, targetDir, ownerRecord, plan, planSha256 };
}

function makeNodeHook(scriptBody: string, timeoutMs = 5000): ReleaseHookConfig {
  return {
    command: [process.execPath, "-e", scriptBody],
    outputFormat: "json",
    timeoutMs,
  };
}

void test("WL-owned-resource-release: real hook releases container/volume/port by default and preserves volume + owner record with preserveVolumes", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-owned");
  const requestLog = join(scratch, "requests.jsonl");
  const hookScript = `
    const fs = require("node:fs");
    const raw = fs.readFileSync(0, "utf8");
    const req = JSON.parse(raw);
    fs.appendFileSync(${JSON.stringify(requestLog)}, JSON.stringify(req) + "\\n");
    const steps = req.outstandingStepIds.map((id) => {
      if (id === "remove-volume" && req.preserveVolumes) {
        return { id, status: "preserved by policy", detail: "volume retained by explicit flag" };
      }
      return { id, status: "completed", detail: "released " + id };
    });
    const preserved = steps.some((s) => s.status === "preserved by policy");
    const out = {
      schema: 1,
      planSha256: req.planSha256,
      status: preserved ? "preserved-by-policy" : "released",
      steps,
      remainingStepIds: [],
    };
    process.stdout.write(JSON.stringify(out) + "\\n");
  `;
  const hook = makeNodeHook(hookScript);
  const fixedNow = () => new Date("2026-12-19T12:00:00.000Z");

  // Default: preserveVolumes = false releases all 3 and allows dropping owner record.
  const released = await executeReleaseHook({
    hook,
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: false,
    ownerRecord: fixture.ownerRecord,
    hasLiveOwnership: () => true,
    commands: sampleCommands,
    now: fixedNow,
  });
  assert.equal(released.ok, true);
  assert.equal(released.status, "released");
  assert.equal(released.retainOwnerRecord, false);
  assert.equal(released.mutated, true);
  assert.deepEqual(released.remainingStepIds, []);
  assert.deepEqual(
    released.stepReceipts.map((r) => [r.id, r.status]),
    [
      ["stop-container", "completed"],
      ["remove-volume", "completed"],
      ["release-ports", "completed"],
    ],
  );

  // Explicit preserveVolumes = true retains volume AND owner record.
  const preserved = await executeReleaseHook({
    hook,
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: true,
    ownerRecord: fixture.ownerRecord,
    hasLiveOwnership: () => true,
    commands: sampleCommands,
    now: fixedNow,
  });
  assert.equal(preserved.ok, true);
  assert.equal(preserved.status, "preserved-by-policy");
  assert.equal(preserved.retainOwnerRecord, true);
  assert.equal(preserved.nextOwnerStatus, "preserved-by-policy");
  assert.equal(preserved.mutated, true);
  assert.deepEqual(
    preserved.stepReceipts.map((r) => [r.id, r.status]),
    [
      ["stop-container", "completed"],
      ["remove-volume", "preserved by policy"],
      ["release-ports", "completed"],
    ],
  );

  // Verify JSON requests passed via stdin matched expected schema and flags.
  const logged = readFileSync(requestLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as ReleaseHookRequest);
  assert.equal(logged.length, 2);
  assert.ok(logged[0] !== undefined);
  assert.ok(logged[1] !== undefined);
  assert.equal(logged[0].schema, 1);
  assert.equal(logged[0].planSha256, fixture.planSha256);
  assert.equal(logged[0].preserveVolumes, false);
  assert.equal(logged[1].preserveVolumes, true);
});

void test("WL-incomplete-resource-release: partial failure persists receipts and retry resumes only outstanding steps", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-partial");
  const plan: ClosePlan = {
    ownerTarget: fixture.targetDir,
    steps: [
      { id: "step-a", ownerTarget: fixture.targetDir },
      { id: "step-b", ownerTarget: fixture.targetDir },
    ],
  };
  const planSha256 = computeClosePlanSha256(plan);
  const attemptMarker = join(scratch, "attempt-count.txt");
  const invokedLog = join(scratch, "invoked-steps.jsonl");

  const hookScript = `
    const fs = require("node:fs");
    const req = JSON.parse(fs.readFileSync(0, "utf8"));
    const countPath = ${JSON.stringify(attemptMarker)};
    const prev = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, "utf8")) : 0;
    const attempt = prev + 1;
    fs.writeFileSync(countPath, String(attempt));
    fs.appendFileSync(${JSON.stringify(invokedLog)}, JSON.stringify(req.outstandingStepIds) + "\\n");
    if (attempt === 1) {
      process.stdout.write(JSON.stringify({
        schema: 1,
        planSha256: req.planSha256,
        status: "retryable-failure",
        steps: [
          { id: "step-a", status: "completed", detail: "step-a released" },
          { id: "step-b", status: "blocked", detail: "step-b busy" },
        ],
        remainingStepIds: ["step-b"],
        retryable: true,
      }) + "\\n");
    } else {
      const steps = req.outstandingStepIds.map((id) => ({ id, status: "completed", detail: "retry ok" }));
      process.stdout.write(JSON.stringify({
        schema: 1,
        planSha256: req.planSha256,
        status: "released",
        steps,
        remainingStepIds: [],
      }) + "\\n");
    }
  `;
  const hook = makeNodeHook(hookScript);

  // Attempt 1: completes step-a and blocks step-b.
  const attempt1 = await executeReleaseHook({
    hook,
    plan,
    expectedPlanSha256: planSha256,
    identity: fixture.identity,
    preserveVolumes: false,
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
    now: () => new Date("2026-12-19T12:00:00.000Z"),
  });
  assert.equal(attempt1.ok, false);
  assert.equal(attempt1.status, "retryable-failure");
  assert.equal(attempt1.reason, "release-failed");
  assert.equal(attempt1.retainOwnerRecord, true);
  assert.equal(attempt1.mutated, true);
  assert.deepEqual(attempt1.remainingStepIds, ["step-b"]);
  assert.equal(attempt1.retryCommand, sampleCommands.releaseRetry);
  assert.ok(attempt1.diagnostic.includes(sampleCommands.releaseRetry));
  assert.deepEqual(
    attempt1.stepReceipts.map((r) => [r.id, r.status]),
    [
      ["step-a", "completed"],
      ["step-b", "blocked"],
    ],
  );

  // Attempt 2: passes priorReceipts; only step-b is sent to hook and completes cleanly.
  const attempt2 = await executeReleaseHook({
    hook,
    plan,
    expectedPlanSha256: planSha256,
    identity: fixture.identity,
    preserveVolumes: false,
    priorReceipts: attempt1.stepReceipts,
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
    now: () => new Date("2026-12-19T12:05:00.000Z"),
  });
  assert.equal(attempt2.ok, true);
  assert.equal(attempt2.status, "released");
  assert.equal(attempt2.retainOwnerRecord, false);
  assert.equal(attempt2.mutated, true);
  assert.deepEqual(attempt2.remainingStepIds, []);
  assert.deepEqual(
    attempt2.stepReceipts.map((r) => [r.id, r.status, r.updatedAt]),
    [
      ["step-a", "completed", "2026-12-19T12:00:00.000Z"],
      ["step-b", "completed", "2026-12-19T12:05:00.000Z"],
    ],
  );

  // Attempt 3: all steps already completed -> zero hook execution.
  const attempt3 = await executeReleaseHook({
    hook,
    plan,
    expectedPlanSha256: planSha256,
    identity: fixture.identity,
    preserveVolumes: false,
    priorReceipts: attempt2.stepReceipts,
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
  });
  assert.equal(attempt3.ok, true);
  assert.equal(attempt3.status, "released");
  assert.equal(attempt3.mutated, false);

  const calls = readFileSync(invokedLog, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as string[]);
  assert.deepEqual(calls, [["step-a", "step-b"], ["step-b"]]);
});

void test("mergeStepReceipts is idempotent and prevents completed steps from regressing", () => {
  const prior: StepReceipt[] = [
    { id: "step-a", status: "completed", updatedAt: "2026-12-19T10:00:00.000Z", detail: "done" },
    { id: "step-b", status: "blocked", updatedAt: "2026-12-19T10:00:00.000Z", detail: "busy" },
  ];
  const next: StepReceipt[] = [
    {
      id: "step-a",
      status: "blocked",
      updatedAt: "2026-12-19T11:00:00.000Z",
      detail: "attempted regression",
    },
    {
      id: "step-b",
      status: "completed",
      updatedAt: "2026-12-19T11:00:00.000Z",
      detail: "now released",
    },
  ];
  const merged = mergeStepReceipts(prior, next);
  assert.deepEqual(merged, [
    { id: "step-a", status: "completed", updatedAt: "2026-12-19T10:00:00.000Z", detail: "done" },
    {
      id: "step-b",
      status: "completed",
      updatedAt: "2026-12-19T11:00:00.000Z",
      detail: "now released",
    },
  ]);
  // Re-applying is strictly idempotent.
  assert.deepEqual(mergeStepReceipts(merged, next), merged);
});

void test("parseAndValidateReleaseHookOutput rejects digest mismatch, unknown/duplicate IDs, bad JSON, prototype keys, oversize, and status contradictions", () => {
  const digest = "b".repeat(64);
  const opts = {
    expectedPlanSha256: digest,
    knownStepIds: ["step-a", "step-b"],
    outstandingStepIds: ["step-a", "step-b"],
    preserveVolumes: false,
  };

  // Digest mismatch
  const badDigest = parseAndValidateReleaseHookOutput(
    JSON.stringify({
      schema: 1,
      planSha256: "c".repeat(64),
      status: "released",
      steps: [
        { id: "step-a", status: "completed" },
        { id: "step-b", status: "completed" },
      ],
      remainingStepIds: [],
    }),
    opts,
  );
  assert.equal(badDigest.ok, false);
  assert.equal(badDigest.reason, "release-plan-invalid");

  // Unknown step ID
  const unknownStep = parseAndValidateReleaseHookOutput(
    JSON.stringify({
      schema: 1,
      planSha256: digest,
      status: "released",
      steps: [
        { id: "step-a", status: "completed" },
        { id: "step-unknown", status: "completed" },
      ],
      remainingStepIds: [],
    }),
    opts,
  );
  assert.equal(unknownStep.ok, false);

  // Duplicate step ID
  const dupStep = parseAndValidateReleaseHookOutput(
    JSON.stringify({
      schema: 1,
      planSha256: digest,
      status: "released",
      steps: [
        { id: "step-a", status: "completed" },
        { id: "step-a", status: "completed" },
      ],
      remainingStepIds: [],
    }),
    opts,
  );
  assert.equal(dupStep.ok, false);

  // Invalid JSON
  const badJson = parseAndValidateReleaseHookOutput("{not-valid-json", opts);
  assert.equal(badJson.ok, false);
  assert.equal(badJson.reason, "release-plan-invalid");

  // Unknown root key & prototype-pollution key
  const protoKey = parseAndValidateReleaseHookOutput(
    '{"schema":1,"planSha256":"' +
      digest +
      '","status":"released","steps":[{"id":"step-a","status":"completed"},{"id":"step-b","status":"completed"}],"remainingStepIds":[],"__proto__":{"polluted":true}}',
    opts,
  );
  assert.equal(protoKey.ok, false);

  const extraKey = parseAndValidateReleaseHookOutput(
    JSON.stringify({
      schema: 1,
      planSha256: digest,
      status: "released",
      steps: [
        { id: "step-a", status: "completed" },
        { id: "step-b", status: "completed" },
      ],
      remainingStepIds: [],
      unexpected: true,
    }),
    opts,
  );
  assert.equal(extraKey.ok, false);

  // Oversize output (> 64 KiB)
  const huge = Buffer.alloc(releaseHookMaxOutputBytes + 1, 0x20);
  const oversize = parseAndValidateReleaseHookOutput(huge, opts);
  assert.equal(oversize.ok, false);
  assert.equal(oversize.reason, "release-plan-invalid");

  // Contradictory "released" with blocked step
  const releasedWithBlocked = parseAndValidateReleaseHookOutput(
    JSON.stringify({
      schema: 1,
      planSha256: digest,
      status: "released",
      steps: [
        { id: "step-a", status: "completed" },
        { id: "step-b", status: "blocked" },
      ],
      remainingStepIds: [],
    }),
    opts,
  );
  assert.equal(releasedWithBlocked.ok, false);

  // Contradictory "released" with preserved-by-policy step
  const releasedWithPreserved = parseAndValidateReleaseHookOutput(
    JSON.stringify({
      schema: 1,
      planSha256: digest,
      status: "released",
      steps: [
        { id: "step-a", status: "completed" },
        { id: "step-b", status: "preserved by policy" },
      ],
      remainingStepIds: [],
    }),
    opts,
  );
  assert.equal(releasedWithPreserved.ok, false);

  // Contradictory "released" with non-empty remainingStepIds
  const releasedWithRemaining = parseAndValidateReleaseHookOutput(
    JSON.stringify({
      schema: 1,
      planSha256: digest,
      status: "released",
      steps: [
        { id: "step-a", status: "completed" },
        { id: "step-b", status: "completed" },
      ],
      remainingStepIds: ["step-b"],
    }),
    opts,
  );
  assert.equal(releasedWithRemaining.ok, false);

  // Contradictory "preserved-by-policy" without any preserved step
  const preservedWithoutStep = parseAndValidateReleaseHookOutput(
    JSON.stringify({
      schema: 1,
      planSha256: digest,
      status: "preserved-by-policy",
      steps: [
        { id: "step-a", status: "completed" },
        { id: "step-b", status: "completed" },
      ],
      remainingStepIds: [],
    }),
    { ...opts, preserveVolumes: true },
  );
  assert.equal(preservedWithoutStep.ok, false);

  // Contradictory "retryable-failure" with empty remainingStepIds and no blocked step
  const retryableWithoutReason = parseAndValidateReleaseHookOutput(
    JSON.stringify({
      schema: 1,
      planSha256: digest,
      status: "retryable-failure",
      steps: [{ id: "step-a", status: "completed" }],
      remainingStepIds: [],
    }),
    opts,
  );
  assert.equal(retryableWithoutReason.ok, false);

  // Detail sanitization (control chars, URL credentials, bounded length)
  const sanitized = parseAndValidateReleaseHookOutput(
    JSON.stringify({
      schema: 1,
      planSha256: digest,
      status: "released",
      steps: [
        {
          id: "step-a",
          status: "completed",
          detail: "ok\u001b[31m\nhttps://fixture:topsecret@localhost/db " + "x".repeat(600),
        },
        { id: "step-b", status: "completed" },
      ],
      remainingStepIds: [],
    }),
    opts,
  );
  assert.equal(sanitized.ok, true);
  const detail = sanitized.output.steps[0]?.detail ?? "";
  assert.equal(detail.includes("topsecret"), false);
  assert.equal(/[\r\n\p{Cc}]/u.test(detail), false);
  assert.ok(detail.length <= releaseHookMaxDetailLength);
});

void test("executeReleaseHook fails closed on foreign/missing ownerRecord or failing/throwing hasLiveOwnership without invoking hook", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-own-fail");
  const foreign = makeFixture(scratch, "wt-foreign");
  let hookCalled = false;
  const spyRunner = () => {
    hookCalled = true;
    return Promise.resolve({ ok: true as const, stdout: "{}" });
  };
  const hook = makeNodeHook("process.exit(0)");

  // Missing ownerRecord
  const missingRec = await executeReleaseHook({
    hook,
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: false,
    ownerRecord: undefined,
    commands: sampleCommands,
    runCommand: spyRunner,
  });
  assert.equal(missingRec.ok, false);
  assert.equal(missingRec.reason, "resource-ownership-unknown");
  assert.equal(missingRec.retainOwnerRecord, true);
  assert.equal(hookCalled, false);

  // Foreign ownerRecord
  const foreignRec = await executeReleaseHook({
    hook,
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: false,
    ownerRecord: foreign.ownerRecord,
    commands: sampleCommands,
    runCommand: spyRunner,
  });
  assert.equal(foreignRec.ok, false);
  assert.equal(foreignRec.reason, "resource-ownership-unknown");
  assert.equal(foreignRec.retainOwnerRecord, true);
  assert.equal(hookCalled, false);

  // hasLiveOwnership returns false
  const liveFalse = await executeReleaseHook({
    hook,
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: false,
    ownerRecord: fixture.ownerRecord,
    hasLiveOwnership: () => false,
    commands: sampleCommands,
    runCommand: spyRunner,
  });
  assert.equal(liveFalse.ok, false);
  assert.equal(liveFalse.reason, "resource-ownership-unknown");
  assert.equal(hookCalled, false);

  // hasLiveOwnership throws
  const liveThrow = await executeReleaseHook({
    hook,
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: false,
    ownerRecord: fixture.ownerRecord,
    hasLiveOwnership: () => {
      throw new Error("socket down");
    },
    commands: sampleCommands,
    runCommand: spyRunner,
  });
  assert.equal(liveThrow.ok, false);
  assert.equal(liveThrow.reason, "resource-ownership-unknown");
  assert.equal(liveThrow.retainOwnerRecord, true);
  assert.equal(hookCalled, false);
});

void test("executeReleaseHook rejects oversize real-process stdout and leaks zero secrets on nonzero exit", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-secrets");
  const priorReceipts: StepReceipt[] = [
    { id: "stop-container", status: "completed", updatedAt: "2026-12-19T10:00:00.000Z" },
  ];

  // Real process flooding > 64 KiB on stdout
  const floodHook = makeNodeHook('process.stdout.write("A".repeat(80000));', 5000);
  const flooded = await executeReleaseHook({
    hook: floodHook,
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: false,
    priorReceipts,
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
  });
  assert.equal(flooded.ok, false);
  assert.equal(flooded.reason, "release-plan-invalid");
  assert.equal(flooded.retainOwnerRecord, true);
  assert.deepEqual(flooded.stepReceipts, priorReceipts);

  // Real process exiting nonzero while printing secrets to stdout & stderr
  const secretFailHook = makeNodeHook(
    'process.stdout.write("SECRET_STDOUT_TOKEN_999\\n"); process.stderr.write("SECRET_STDERR_TOKEN_888\\n"); process.exit(2);',
    5000,
  );
  const failed = await executeReleaseHook({
    hook: secretFailHook,
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: false,
    priorReceipts,
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "release-failed");
  assert.equal(failed.retainOwnerRecord, true);
  assert.deepEqual(failed.stepReceipts, priorReceipts);
  assert.ok(failed.diagnostic.includes(sampleCommands.releaseRetry));
  assert.equal(failed.diagnostic.includes("SECRET_STDOUT_TOKEN_999"), false);
  assert.equal(failed.diagnostic.includes("SECRET_STDERR_TOKEN_888"), false);
});

void test("defaultRunReleaseHookCommand fails closed when /proc/self/fd or /proc/self/fdinfo is not procfs", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-procfs");
  const fakeMountinfo =
    "1 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n" +
    "2 1 0:4 / /proc rw,relatime - proc proc rw\n" +
    "3 2 0:25 / /proc/self/fdinfo rw,relatime - tmpfs tmpfs rw\n";

  const result = await defaultRunReleaseHookCommand({
    command: [process.execPath, "-e", "process.exit(0)"],
    cwd: fixture.targetDir,
    timeoutMs: 5000,
    request: {
      schema: 1,
      repoCommon: fixture.identity.repoCommon,
      canonicalTarget: fixture.targetDir,
      adminDir: fixture.identity.adminDir,
      planSha256: fixture.planSha256,
      preserveVolumes: false,
      outstandingStepIds: ["stop-container"],
    },
    requestJson: "{}\n",
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin", AGENT_EVIDENCE_ROOT_WITHIN: scratch },
    monotonic: () => performance.now(),
    readMountinfo: () => fakeMountinfo,
  });

  assert.equal(result.ok, false);
  assert.ok((result.detail ?? "").includes("/proc/self/fdinfo"));
});

void test("defaultRunReleaseHookCommand kills spawned child and grandchild process group on timeout", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-tmo");
  const pidFile = join(fixture.targetDir, "grandchild.pid");
  let gcPid: number | undefined;
  t.after(() => {
    if (gcPid !== undefined) {
      try {
        process.kill(gcPid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
  });

  const result = await defaultRunReleaseHookCommand({
    command: [
      process.execPath,
      "-e",
      `const cp = require("node:child_process"); const fs = require("node:fs"); const c = cp.spawn(process.execPath, ["-e", "setTimeout(()=>{}, 30000)"], { stdio: "ignore" }); fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); process.stderr.write("SECRET_TIMEOUT_STDERR\\n"); setTimeout(()=>{}, 30000);`,
    ],
    cwd: fixture.targetDir,
    timeoutMs: 600,
    request: {
      schema: 1,
      repoCommon: fixture.identity.repoCommon,
      canonicalTarget: fixture.targetDir,
      adminDir: fixture.identity.adminDir,
      planSha256: fixture.planSha256,
      preserveVolumes: false,
      outstandingStepIds: ["stop-container"],
    },
    requestJson: "{}\n",
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin", AGENT_EVIDENCE_ROOT_WITHIN: scratch },
    monotonic: () => performance.now(),
  });

  assert.equal(result.ok, false);
  assert.equal((result.detail ?? "").includes("SECRET_TIMEOUT_STDERR"), false);
  assert.equal(existsSync(pidFile), true);
  gcPid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isSafeInteger(gcPid) && gcPid > 0);

  // Brief settle window for kernel reaping after SIGKILL to process group.
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.throws(() => process.kill(gcPid as number, 0), /ESRCH/u);
});

void test("defaultRunReleaseHookCommand enforces umask 077, closes inherited non-CLOEXEC FDs 4/42/142, keeps witness lock held, and strips SWARMREADY_WITNESS_LOCK", (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-fds");
  const sentinel4 = join(scratch, "inherited-sentinel-fd4.txt");
  const sentinel42 = join(scratch, "inherited-sentinel-fd42.txt");
  const sentinel142 = join(scratch, "inherited-sentinel-fd142.txt");
  const witnessLockFile = join(scratch, "witness.lock");
  const umaskProbeFile = join(fixture.targetDir, "umask-probe.txt");
  writeFileSync(sentinel4, "SECRET_FD4\n", { mode: 0o600 });
  writeFileSync(sentinel42, "SECRET_FD42\n", { mode: 0o600 });
  writeFileSync(sentinel142, "SECRET_FD142\n", { mode: 0o600 });
  writeFileSync(witnessLockFile, "", { mode: 0o600 });

  const flockBin = existsSync("/usr/bin/flock")
    ? "/usr/bin/flock"
    : existsSync("/bin/flock")
      ? "/bin/flock"
      : undefined;

  const inspectChildScript = `
    const fs = require("node:fs");
    const cp = require("node:child_process");
    const req = JSON.parse(fs.readFileSync(0, "utf8"));
    fs.writeFileSync(${JSON.stringify(umaskProbeFile)}, "probe");
    const openFds = [];
    const targets = [];
    for (const entry of fs.readdirSync("/proc/self/fd")) {
      const n = Number(entry);
      if (Number.isInteger(n)) openFds.push(n);
      try { targets.push(fs.readlinkSync("/proc/self/fd/" + entry)); } catch {}
    }
    const readable = {};
    for (const fd of [4, 42, 142]) {
      try {
        const buf = Buffer.alloc(64);
        const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
        readable[fd] = buf.subarray(0, bytes).toString("utf8");
      } catch (err) {
        readable[fd] = "ERR:" + (err && err.code ? err.code : "unknown");
      }
    }
    const flockBin = ${JSON.stringify(flockBin ?? null)};
    const witnessLockHeld = flockBin === null
      ? null
      : cp.spawnSync(flockBin, ["-n", ${JSON.stringify(witnessLockFile)}, "/bin/true"]).status === 1;
    process.stdout.write(JSON.stringify({
      receivedSchema: req.schema,
      openFds,
      targets,
      readable,
      witnessLockHeld,
      witnessEnv: process.env.SWARMREADY_WITNESS_LOCK ?? null,
    }));
  `;

  const outFile = join(fixture.targetDir, "fd-result.json");
  const driver = [
    `import { writeFileSync } from "node:fs";`,
    `import { defaultRunReleaseHookCommand } from ${JSON.stringify(new URL("./release-hook.ts", import.meta.url).href)};`,
    `import { flockProgram } from ${JSON.stringify(new URL("./git-program.ts", import.meta.url).href)};`,
    `import { runWithWitnessContext } from ${JSON.stringify(new URL("./witness-context.ts", import.meta.url).href)};`,
    `const flockBin = ${JSON.stringify(flockBin ?? null)};`,
    `const witnessFile = ${JSON.stringify(witnessLockFile)};`,
    `const req = ${JSON.stringify({
      schema: 1,
      repoCommon: fixture.identity.repoCommon,
      canonicalTarget: fixture.targetDir,
      adminDir: fixture.identity.adminDir,
      planSha256: fixture.planSha256,
      preserveVolumes: false,
      outstandingStepIds: ["stop-container"],
    })};`,
    "const run = () => defaultRunReleaseHookCommand({",
    `  command: [process.execPath, "-e", ${JSON.stringify(inspectChildScript)}],`,
    `  cwd: ${JSON.stringify(fixture.targetDir)},`,
    "  timeoutMs: 5000,",
    "  request: req,",
    '  requestJson: JSON.stringify(req) + "\\n",',
    '  env: { LC_ALL: "C", PATH: "/usr/bin:/bin", SWARMREADY_WITNESS_LOCK: witnessFile },',
    "  monotonic: () => performance.now(),",
    "});",
    "const r = flockBin === null ? await run() : await runWithWitnessContext({",
    '  scope: "test",',
    "  prepareHelper: () => Promise.resolve({ action: 'launch', launch: { program: flockProgram(flockBin), args: ['-n', '-F', '--', witnessFile], file: witnessFile } }),",
    "  finishHelper: () => Promise.resolve(),",
    "}, run);",
    "if (!r.ok) { console.error(JSON.stringify(r)); process.exit(2); }",
    `writeFileSync(${JSON.stringify(outFile)}, Buffer.isBuffer(r.stdout) ? r.stdout.toString("utf8") : r.stdout);`,
  ].join("\n");

  const child = childProcess.spawnSync(
    "/bin/bash",
    [
      "-c",
      'exec 4<"$3" 42<"$4" 142<"$5"; exec "$1" -e "$2"',
      "fd-test",
      process.execPath,
      driver,
      sentinel4,
      sentinel42,
      sentinel142,
    ],
    { encoding: "utf8" },
  );
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.equal(existsSync(outFile), true);
  assert.equal(existsSync(umaskProbeFile), true);
  // umask 077 ensures newly created files have no group/other permission bits.
  assert.equal(Number(lstatSync(umaskProbeFile, { bigint: true }).mode & 0o077n), 0);

  const observed = JSON.parse(readFileSync(outFile, "utf8")) as {
    receivedSchema: number;
    openFds: number[];
    targets: string[];
    readable: Record<string, string>;
    witnessLockHeld: boolean | null;
    witnessEnv: string | null;
  };
  assert.equal(observed.receivedSchema, 1);
  for (const sentinel of [sentinel4, sentinel42, sentinel142]) {
    assert.equal(observed.targets.includes(sentinel), false, `leaked sentinel ${sentinel}`);
  }
  for (const fd of [4, 42, 142]) {
    assert.equal(
      observed.readable[String(fd)]?.includes("SECRET_FD"),
      false,
      `fd ${String(fd)} remained readable`,
    );
  }
  if (flockBin !== undefined) {
    assert.equal(observed.witnessLockHeld, true);
    assert.equal(childProcess.spawnSync(flockBin, ["-n", witnessLockFile, "/bin/true"]).status, 0);
  }
  assert.equal(observed.witnessEnv, null);
});

void test("B1: native scriptc temp-file request handoff delivers stdin without argv leak, cleans up on success/failure/timeout, and fails fast when launcher is unavailable", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-native-handoff");
  const tempBase = join(scratch, "native-tmp");
  mkdirSync(tempBase, { recursive: true, mode: 0o700 });

  const request: ReleaseHookRequest = {
    schema: 1,
    repoCommon: fixture.identity.repoCommon,
    canonicalTarget: fixture.targetDir,
    adminDir: fixture.identity.adminDir,
    planSha256: fixture.planSha256,
    preserveVolumes: false,
    outstandingStepIds: ["stop-container"],
  };
  const requestJson = JSON.stringify(request) + "\n";

  // Exercise the native request-file protocol on Node. The linked binaries
  // cover the native transport independently.
  const supervise: typeof superviseProcess = (program, args, timeout, _native, options) =>
    superviseProcess(program, args, timeout, false, options);

  // 1. Success path under nativeRuntime: true
  const okScript = `
    const fs = require("node:fs");
    const raw = fs.readFileSync(0, "utf8");
    const req = JSON.parse(raw);
    const argvJoined = process.argv.join(" ");
    const remainingFiles = fs.readdirSync(${JSON.stringify(tempBase)})
      .flatMap((d) => {
        try { return fs.readdirSync(${JSON.stringify(tempBase)} + "/" + d); } catch { return []; }
      });
    process.stdout.write(JSON.stringify({
      planSha256: req.planSha256,
      argvHasPlan: argvJoined.includes(req.planSha256),
      remainingFiles,
    }));
  `;
  const okRes = await defaultRunReleaseHookCommand({
    command: [process.execPath, "-e", okScript],
    cwd: fixture.targetDir,
    timeoutMs: 5000,
    request,
    requestJson,
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin", AGENT_EVIDENCE_ROOT_WITHIN: scratch },
    monotonic: () => performance.now(),
    nativeRuntime: true,
    requestTempBaseDir: tempBase,
    supervise,
  });
  assert.equal(okRes.ok, true, okRes.ok ? "" : okRes.detail);
  const parsed = JSON.parse(
    Buffer.isBuffer(okRes.stdout) ? okRes.stdout.toString("utf8") : okRes.stdout,
  ) as { planSha256: string; argvHasPlan: boolean; remainingFiles: string[] };
  assert.equal(parsed.planSha256, fixture.planSha256);
  assert.equal(parsed.argvHasPlan, false);
  // Launcher must unlink the 0600 request file before spawning child.
  assert.deepEqual(parsed.remainingFiles, []);
  // Parent finally must remove the private 0700 directory.
  assert.deepEqual(readdirSync(tempBase), []);

  // 2. Non-zero failure cleans up temp file and dir.
  const failRes = await defaultRunReleaseHookCommand({
    command: [process.execPath, "-e", "process.exit(2);"],
    cwd: fixture.targetDir,
    timeoutMs: 5000,
    request,
    requestJson,
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin", AGENT_EVIDENCE_ROOT_WITHIN: scratch },
    monotonic: () => performance.now(),
    nativeRuntime: true,
    requestTempBaseDir: tempBase,
    supervise,
  });
  assert.equal(failRes.ok, false);
  assert.deepEqual(readdirSync(tempBase), []);

  // 3. Timeout cleans up temp file and dir.
  let elapsed = 0;
  const tmoRes = await defaultRunReleaseHookCommand({
    command: [process.execPath, "-e", "setTimeout(() => {}, 10000);"],
    cwd: fixture.targetDir,
    timeoutMs: 300,
    request,
    requestJson,
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin", AGENT_EVIDENCE_ROOT_WITHIN: scratch },
    monotonic: () => elapsed,
    nativeRuntime: true,
    requestTempBaseDir: tempBase,
    supervise: () => {
      assert.equal(readdirSync(tempBase).length, 1);
      elapsed = 300;
      return Promise.resolve(undefined);
    },
  });
  assert.equal(tmoRes.ok, false);
  assert.equal(tmoRes.timedOut, true);
  assert.deepEqual(readdirSync(tempBase), []);

  // 4. Unsupported runtime (no Node launcher) fails fast with clear diagnostic.
  const noLauncherRes = await defaultRunReleaseHookCommand({
    command: [process.execPath, "-e", "process.exit(0);"],
    cwd: fixture.targetDir,
    timeoutMs: 5000,
    request,
    requestJson,
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin", AGENT_EVIDENCE_ROOT_WITHIN: scratch },
    monotonic: () => performance.now(),
    nativeRuntime: true,
    requestTempBaseDir: tempBase,
    resolveLauncher: () => Promise.resolve(undefined),
  });
  assert.equal(noLauncherRes.ok, false);
  assert.match(noLauncherRes.detail ?? "", /unsupported|runtime/iu);
  assert.equal((noLauncherRes.detail ?? "").includes("exceeded its timeout"), false);
  assert.deepEqual(readdirSync(tempBase), []);
});

void test("B3 + M8 + M9: enforce ReleaseStep.preserveByPolicy, preservedStepIds, preserveVolumes retry skip, and boolean preserveVolumes guard", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-b3");
  const digest = "b".repeat(64);

  // Kill M9: non-boolean preserveVolumes must be rejected.
  const nonBoolPreserve = parseAndValidateReleaseHookOutput(
    JSON.stringify({
      schema: 1,
      planSha256: digest,
      status: "released",
      steps: [{ id: "step-a", status: "completed" }],
      remainingStepIds: [],
    }),
    {
      expectedPlanSha256: digest,
      knownStepIds: ["step-a"],
      outstandingStepIds: ["step-a"],
      preserveVolumes: "true" as unknown as boolean,
    },
  );
  assert.equal(nonBoolPreserve.ok, false);
  assert.equal(nonBoolPreserve.reason, "release-plan-invalid");

  // parseAndValidateReleaseHookOutput rejects "completed" on preservedStepIds and "released" when preserved step is outstanding.
  const completedPreserved = parseAndValidateReleaseHookOutput(
    JSON.stringify({
      schema: 1,
      planSha256: digest,
      status: "released",
      steps: [
        { id: "stop-container", status: "completed" },
        { id: "remove-volume", status: "completed" },
      ],
      remainingStepIds: [],
    }),
    {
      expectedPlanSha256: digest,
      knownStepIds: ["stop-container", "remove-volume"],
      outstandingStepIds: ["stop-container"],
      preserveVolumes: true,
      preservedStepIds: ["remove-volume"],
    },
  );
  assert.equal(completedPreserved.ok, false);
  assert.equal(completedPreserved.reason, "release-plan-invalid");

  // Plan with preserveByPolicy: true on remove-volume.
  const planWithPolicy: ClosePlan = {
    ownerTarget: fixture.targetDir,
    steps: [
      { id: "stop-container", ownerTarget: fixture.targetDir },
      { id: "remove-volume", ownerTarget: fixture.targetDir, preserveByPolicy: true },
      { id: "release-ports", ownerTarget: fixture.targetDir },
    ],
  };
  const policySha = computeClosePlanSha256(planWithPolicy);

  // Case 1: Well-behaved hook only sees non-preserved steps; executeReleaseHook forces preserved-by-policy + retainOwnerRecord: true.
  const observedOutstanding: string[][] = [];
  const policyOk = await executeReleaseHook({
    hook: makeNodeHook("process.exit(0)"),
    plan: planWithPolicy,
    expectedPlanSha256: policySha,
    identity: fixture.identity,
    preserveVolumes: false,
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
    now: () => new Date("2026-12-19T12:00:00.000Z"),
    runCommand: (ctx) => {
      observedOutstanding.push([...ctx.request.outstandingStepIds]);
      return Promise.resolve({
        ok: true as const,
        stdout: JSON.stringify({
          schema: 1,
          planSha256: policySha,
          status: "released",
          steps: ctx.request.outstandingStepIds.map((id) => ({ id, status: "completed" })),
          remainingStepIds: [],
        }),
      });
    },
  });
  assert.deepEqual(observedOutstanding, [["stop-container", "release-ports"]]);
  assert.equal(policyOk.ok, true);
  assert.equal(policyOk.status, "preserved-by-policy");
  assert.equal(policyOk.retainOwnerRecord, true);
  assert.equal(policyOk.nextOwnerStatus, "preserved-by-policy");
  assert.deepEqual(
    policyOk.stepReceipts.map((r) => [r.id, r.status]),
    [
      ["stop-container", "completed"],
      ["remove-volume", "preserved by policy"],
      ["release-ports", "completed"],
    ],
  );

  // Case 2: Buggy hook claiming "completed" on policy-preserved step is rejected!
  const policyRejected = await executeReleaseHook({
    hook: makeNodeHook("process.exit(0)"),
    plan: planWithPolicy,
    expectedPlanSha256: policySha,
    identity: fixture.identity,
    preserveVolumes: true,
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
    runCommand: () =>
      Promise.resolve({
        ok: true as const,
        stdout: JSON.stringify({
          schema: 1,
          planSha256: policySha,
          status: "released",
          steps: [
            { id: "stop-container", status: "completed" },
            { id: "remove-volume", status: "completed" },
            { id: "release-ports", status: "completed" },
          ],
          remainingStepIds: [],
        }),
      }),
  });
  assert.equal(policyRejected.ok, false);
  assert.equal(policyRejected.reason, "release-plan-invalid");
  assert.equal(policyRejected.retainOwnerRecord, true);

  // Case 3 (Kill M8): Retry with preserveVolumes: true after a prior "preserved by policy" receipt skips that step!
  const m8Calls: string[][] = [];
  const priorPreserved: StepReceipt[] = [
    { id: "stop-container", status: "blocked", updatedAt: "2026-12-19T11:00:00.000Z" },
    { id: "remove-volume", status: "preserved by policy", updatedAt: "2026-12-19T11:00:00.000Z" },
    { id: "release-ports", status: "completed", updatedAt: "2026-12-19T11:00:00.000Z" },
  ];
  const m8Retry = await executeReleaseHook({
    hook: makeNodeHook("process.exit(0)"),
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: true,
    priorReceipts: priorPreserved,
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
    runCommand: (ctx) => {
      m8Calls.push([...ctx.request.outstandingStepIds]);
      return Promise.resolve({
        ok: true as const,
        stdout: JSON.stringify({
          schema: 1,
          planSha256: fixture.planSha256,
          status: "released",
          steps: [{ id: "stop-container", status: "completed" }],
          remainingStepIds: [],
        }),
      });
    },
  });
  assert.deepEqual(m8Calls, [["stop-container"]]);
  assert.equal(m8Retry.ok, true);
  assert.equal(m8Retry.status, "preserved-by-policy");
  assert.equal(m8Retry.retainOwnerRecord, true);
});

void test("B4: executeReleaseHook fails closed when identity.checkoutId does not match canonicalTarget/repoCommon digest", async (t) => {
  const scratch = makeScratchDir(t);
  const victim = makeFixture(scratch, "wt-victim");
  const other = makeFixture(scratch, "wt-other");
  let hookCalled = false;

  const forgedIdentity: CheckoutIdentity = {
    ...other.identity,
    checkoutId: victim.ownerRecord.checkoutId,
  };
  const forgedRecord: ResourceOwnerRecord = {
    ...other.ownerRecord,
    checkoutId: victim.ownerRecord.checkoutId,
  };

  const res = await executeReleaseHook({
    hook: makeNodeHook("process.exit(0)"),
    plan: other.plan,
    expectedPlanSha256: other.planSha256,
    identity: forgedIdentity,
    preserveVolumes: false,
    ownerRecord: forgedRecord,
    commands: sampleCommands,
    runCommand: () => {
      hookCalled = true;
      return Promise.resolve({ ok: true as const, stdout: "{}" });
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "resource-ownership-unknown");
  assert.equal(res.retainOwnerRecord, true);
  assert.equal(hookCalled, false);
});

void test("F1 + F2: reject retryable-failure with retryable: false and cap remainingStepIds diagnostic length", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-f1-f2");
  const digest = "b".repeat(64);

  // F1: retryable-failure with retryable: false must be rejected.
  const retryableFalse = parseAndValidateReleaseHookOutput(
    JSON.stringify({
      schema: 1,
      planSha256: digest,
      status: "retryable-failure",
      retryable: false,
      steps: [{ id: "step-a", status: "blocked" }],
      remainingStepIds: ["step-a"],
    }),
    {
      expectedPlanSha256: digest,
      knownStepIds: ["step-a"],
      outstandingStepIds: ["step-a"],
      preserveVolumes: false,
    },
  );
  assert.equal(retryableFalse.ok, false);
  assert.equal(retryableFalse.reason, "release-plan-invalid");

  // F2: 25 remaining steps keep all 25 in remainingStepIds while capping diagnostic string.
  const manySteps = Array.from({ length: 25 }, (_, i) => ({
    id: "step-" + String(i).padStart(2, "0"),
    ownerTarget: fixture.targetDir,
  }));
  const bigPlan: ClosePlan = { ownerTarget: fixture.targetDir, steps: manySteps };
  const bigSha = computeClosePlanSha256(bigPlan);
  const bigRes = await executeReleaseHook({
    hook: makeNodeHook("process.exit(0)"),
    plan: bigPlan,
    expectedPlanSha256: bigSha,
    identity: fixture.identity,
    preserveVolumes: false,
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
    runCommand: () =>
      Promise.resolve({
        ok: true as const,
        stdout: JSON.stringify({
          schema: 1,
          planSha256: bigSha,
          status: "retryable-failure",
          steps: [{ id: "step-00", status: "blocked" }],
          remainingStepIds: manySteps.map((s) => s.id),
        }),
      }),
  });
  assert.equal(bigRes.ok, false);
  assert.equal(bigRes.status, "retryable-failure");
  assert.equal(bigRes.remainingStepIds.length, 25);
  assert.ok(bigRes.diagnostic.includes("(+15 more)"), bigRes.diagnostic);
  assert.equal(bigRes.diagnostic.includes("step-24"), false);
  assert.ok(bigRes.diagnostic.includes(sampleCommands.releaseRetry));
});

void test("F3: stdout overflow kills grandchild promptly without timeout and preserves non-zero exit status", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-f3");
  const pidFile = join(fixture.targetDir, "overflow-gc.pid");
  let gcPid: number | undefined;
  t.after(() => {
    if (gcPid !== undefined) {
      try {
        process.kill(gcPid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
  });

  // Grandchild holding stdout open on overflow must be reaped promptly, not timed out.
  const gcScript = `
    const cp = require("node:child_process");
    const fs = require("node:fs");
    const c = cp.spawn(process.execPath, ["-e", "setTimeout(()=>{}, 15000)"], { stdio: ["ignore", 1, "ignore"] });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
    process.stdout.write("A".repeat(70000));
  `;
  const gcRes = await executeReleaseHook({
    hook: makeNodeHook(gcScript, 3000),
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: false,
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
  });
  assert.equal(gcRes.ok, false);
  assert.equal(gcRes.reason, "release-plan-invalid");
  assert.equal(existsSync(pidFile), true);
  gcPid = Number(readFileSync(pidFile, "utf8").trim());
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.throws(() => process.kill(gcPid as number, 0), /ESRCH/u);

  // Overflow + exit(2) must preserve non-zero failure as release-failed.
  const exit2Res = await executeReleaseHook({
    hook: makeNodeHook('process.stdout.write("A".repeat(70000)); process.exit(2);', 5000),
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: false,
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
  });
  assert.equal(exit2Res.ok, false);
  assert.equal(exit2Res.reason, "release-failed");
});

void test("F4: relative command symlink escape and symlink-to-git targets are rejected", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-f4");
  const outsideDir = join(scratch, "outside");
  mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
  const outsideScript = join(outsideDir, "hook.sh");
  writeFileSync(outsideScript, "#!/bin/sh\necho '{}'\n", { mode: 0o700 });
  chmodSync(outsideScript, 0o700);
  symlinkSync(outsideScript, join(fixture.targetDir, "hook-link.sh"));

  const fakeGit = join(fixture.targetDir, "git");
  writeFileSync(fakeGit, "#!/bin/sh\necho '{}'\n", { mode: 0o700 });
  chmodSync(fakeGit, 0o700);
  symlinkSync(fakeGit, join(fixture.targetDir, "not-git"));

  const outsideGit = join(outsideDir, "git");
  writeFileSync(outsideGit, "#!/bin/sh\necho '{}'\n", { mode: 0o700 });
  chmodSync(outsideGit, 0o700);
  const absNotGit = join(outsideDir, "not-git-abs");
  symlinkSync(outsideGit, absNotGit);

  const baseCtx = {
    cwd: fixture.targetDir,
    timeoutMs: 5000,
    request: {
      schema: 1 as const,
      repoCommon: fixture.identity.repoCommon,
      canonicalTarget: fixture.targetDir,
      adminDir: fixture.identity.adminDir,
      planSha256: fixture.planSha256,
      preserveVolumes: false,
      outstandingStepIds: ["stop-container"],
    },
    requestJson: "{}\n",
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin", AGENT_EVIDENCE_ROOT_WITHIN: scratch },
    monotonic: () => performance.now(),
  };

  // Relative symlink escaping cwd
  const escapeRes = await defaultRunReleaseHookCommand({
    ...baseCtx,
    command: ["./hook-link.sh"],
  });
  assert.equal(escapeRes.ok, false);
  assert.match(escapeRes.detail ?? "", /escapes|symlink/iu);

  // Relative symlink inside cwd pointing to basename "git"
  const relGitRes = await defaultRunReleaseHookCommand({
    ...baseCtx,
    command: ["./not-git"],
  });
  assert.equal(relGitRes.ok, false);
  assert.match(relGitRes.detail ?? "", /git/iu);

  // Absolute symlink pointing to basename "git"
  const absGitRes = await defaultRunReleaseHookCommand({
    ...baseCtx,
    command: [absNotGit],
  });
  assert.equal(absGitRes.ok, false);
  assert.match(absGitRes.detail ?? "", /git/iu);
});

void test("R3-1: empty or partial outstandingStepIds never returns released while plan steps remain pending", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-r3-1");

  // Case 1a: empty outstandingStepIds with no prior receipts must NOT invoke hook or return released.
  let invokedEmpty = false;
  const emptyRes = await executeReleaseHook({
    hook: makeNodeHook("process.exit(0)"),
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: false,
    outstandingStepIds: [],
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
    runCommand: () => {
      invokedEmpty = true;
      return Promise.resolve({ ok: true as const, stdout: "{}" });
    },
  });
  assert.equal(invokedEmpty, false);
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.status, "retryable-failure");
  assert.equal(emptyRes.retainOwnerRecord, true);
  assert.equal(emptyRes.mutated, false);
  assert.deepEqual(emptyRes.stepReceipts, []);
  assert.deepEqual(emptyRes.remainingStepIds, ["stop-container", "remove-volume", "release-ports"]);
  assert.ok(emptyRes.diagnostic.includes(sampleCommands.releaseRetry));

  // Case 1b: partial outstandingStepIds=["stop-container"] with hook confirming only stop-container
  // must retain owner record as retryable-failure with omitted steps remaining.
  const partialHook = makeNodeHook(`
    const fs = require("node:fs");
    const req = JSON.parse(fs.readFileSync(0, "utf8"));
    process.stdout.write(JSON.stringify({
      schema: 1,
      planSha256: req.planSha256,
      status: "released",
      steps: req.outstandingStepIds.map((id) => ({ id, status: "completed" })),
      remainingStepIds: [],
    }) + "\\n");
  `);
  const partialRes = await executeReleaseHook({
    hook: partialHook,
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: false,
    outstandingStepIds: ["stop-container"],
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
    now: () => new Date("2026-12-19T12:00:00.000Z"),
  });
  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.status, "retryable-failure");
  assert.equal(partialRes.retainOwnerRecord, true);
  assert.equal(partialRes.mutated, true);
  assert.deepEqual(
    partialRes.stepReceipts.map((r) => [r.id, r.status]),
    [["stop-container", "completed"]],
  );
  assert.deepEqual(partialRes.remainingStepIds, ["remove-volume", "release-ports"]);
  assert.ok(partialRes.diagnostic.includes(sampleCommands.releaseRetry));

  // Case 1c: plan with preserveByPolicy + partial selection omitting release-ports must NOT return ok/preserved-by-policy.
  const policyPlan: ClosePlan = {
    ownerTarget: fixture.targetDir,
    steps: [
      { id: "stop-container", ownerTarget: fixture.targetDir },
      { id: "remove-volume", ownerTarget: fixture.targetDir, preserveByPolicy: true },
      { id: "release-ports", ownerTarget: fixture.targetDir },
    ],
  };
  const policySha = computeClosePlanSha256(policyPlan);
  const partialPolicyRes = await executeReleaseHook({
    hook: partialHook,
    plan: policyPlan,
    expectedPlanSha256: policySha,
    identity: fixture.identity,
    preserveVolumes: false,
    outstandingStepIds: ["stop-container"],
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
    now: () => new Date("2026-12-19T12:01:00.000Z"),
  });
  assert.equal(partialPolicyRes.ok, false);
  assert.equal(partialPolicyRes.status, "retryable-failure");
  assert.equal(partialPolicyRes.retainOwnerRecord, true);
  assert.deepEqual(partialPolicyRes.remainingStepIds, ["release-ports"]);

  // Case 1d: resuming with priorReceipts from partialRes finishes the full plan and returns released.
  const completedRes = await executeReleaseHook({
    hook: partialHook,
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: false,
    priorReceipts: partialRes.stepReceipts,
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
    now: () => new Date("2026-12-19T12:02:00.000Z"),
  });
  assert.equal(completedRes.ok, true);
  assert.equal(completedRes.status, "released");
  assert.equal(completedRes.retainOwnerRecord, false);
  assert.deepEqual(completedRes.remainingStepIds, []);
  assert.deepEqual(
    completedRes.stepReceipts.map((r) => [r.id, r.status]),
    [
      ["stop-container", "completed"],
      ["remove-volume", "completed"],
      ["release-ports", "completed"],
    ],
  );
});

void test("R3-2: prior preserved-by-policy receipt cannot be overwritten or re-requested while preserveVolumes is active", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-r3-2");
  const priorPreserved: StepReceipt[] = [
    {
      id: "remove-volume",
      status: "preserved by policy",
      updatedAt: "2026-12-19T11:00:00.000Z",
      detail: "volume retained",
    },
  ];

  // Case 2a: automatic selection omits remove-volume, but rogue hook returns completed for all three.
  const observedAuto: string[][] = [];
  const rogueCompleted = await executeReleaseHook({
    hook: makeNodeHook("process.exit(0)"),
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: true,
    priorReceipts: priorPreserved,
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
    runCommand: (ctx) => {
      observedAuto.push([...ctx.request.outstandingStepIds]);
      return Promise.resolve({
        ok: true as const,
        stdout: JSON.stringify({
          schema: 1,
          planSha256: fixture.planSha256,
          status: "released",
          steps: [
            { id: "stop-container", status: "completed" },
            { id: "remove-volume", status: "completed" },
            { id: "release-ports", status: "completed" },
          ],
          remainingStepIds: [],
        }),
      });
    },
  });
  assert.deepEqual(observedAuto, [["stop-container", "release-ports"]]);
  assert.equal(rogueCompleted.ok, false);
  assert.equal(rogueCompleted.reason, "release-plan-invalid");
  assert.equal(rogueCompleted.retainOwnerRecord, true);
  assert.equal(rogueCompleted.mutated, false);
  assert.deepEqual(
    rogueCompleted.stepReceipts.map((r) => [r.id, r.status]),
    [["remove-volume", "preserved by policy"]],
  );

  // Case 2b: rogue hook attempts to overwrite preserved receipt with blocked.
  const rogueBlocked = await executeReleaseHook({
    hook: makeNodeHook("process.exit(0)"),
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: true,
    priorReceipts: priorPreserved,
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
    runCommand: () =>
      Promise.resolve({
        ok: true as const,
        stdout: JSON.stringify({
          schema: 1,
          planSha256: fixture.planSha256,
          status: "retryable-failure",
          steps: [
            { id: "stop-container", status: "completed" },
            { id: "remove-volume", status: "blocked" },
          ],
          remainingStepIds: ["release-ports"],
        }),
      }),
  });
  assert.equal(rogueBlocked.ok, false);
  assert.equal(rogueBlocked.reason, "release-plan-invalid");
  assert.equal(rogueBlocked.retainOwnerRecord, true);
  assert.deepEqual(
    rogueBlocked.stepReceipts.map((r) => [r.id, r.status]),
    [["remove-volume", "preserved by policy"]],
  );

  // Case 2c: explicit outstandingStepIds naming remove-volume must still exclude it when preserveVolumes=true.
  const observedExplicit: string[][] = [];
  const explicitRes = await executeReleaseHook({
    hook: makeNodeHook("process.exit(0)"),
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: true,
    priorReceipts: priorPreserved,
    outstandingStepIds: ["stop-container", "remove-volume", "release-ports"],
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
    now: () => new Date("2026-12-19T12:00:00.000Z"),
    runCommand: (ctx) => {
      observedExplicit.push([...ctx.request.outstandingStepIds]);
      return Promise.resolve({
        ok: true as const,
        stdout: JSON.stringify({
          schema: 1,
          planSha256: fixture.planSha256,
          status: "released",
          steps: ctx.request.outstandingStepIds.map((id) => ({ id, status: "completed" })),
          remainingStepIds: [],
        }),
      });
    },
  });
  assert.deepEqual(observedExplicit, [["stop-container", "release-ports"]]);
  assert.equal(explicitRes.ok, true);
  assert.equal(explicitRes.status, "preserved-by-policy");
  assert.equal(explicitRes.retainOwnerRecord, true);
  assert.equal(explicitRes.nextOwnerStatus, "preserved-by-policy");
  assert.deepEqual(
    explicitRes.stepReceipts.map((r) => [r.id, r.status]),
    [
      ["remove-volume", "preserved by policy"],
      ["stop-container", "completed"],
      ["release-ports", "completed"],
    ],
  );

  // Case 2d: explicit outstandingStepIds=["remove-volume"] while other steps are still pending
  // must neither invoke hook nor return preserved-by-policy/released.
  let invokedPreservedOnly = false;
  const preservedOnlyPending = await executeReleaseHook({
    hook: makeNodeHook("process.exit(0)"),
    plan: fixture.plan,
    expectedPlanSha256: fixture.planSha256,
    identity: fixture.identity,
    preserveVolumes: true,
    priorReceipts: priorPreserved,
    outstandingStepIds: ["remove-volume"],
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
    runCommand: () => {
      invokedPreservedOnly = true;
      return Promise.resolve({ ok: true as const, stdout: "{}" });
    },
  });
  assert.equal(invokedPreservedOnly, false);
  assert.equal(preservedOnlyPending.ok, false);
  assert.equal(preservedOnlyPending.status, "retryable-failure");
  assert.equal(preservedOnlyPending.retainOwnerRecord, true);
  assert.deepEqual(preservedOnlyPending.remainingStepIds, ["stop-container", "release-ports"]);

  // Case 2e: mergeStepReceipts refuses to overwrite protected preserved-by-policy receipts.
  const protectedMerged = mergeStepReceipts(
    priorPreserved,
    [
      {
        id: "remove-volume",
        status: "completed",
        updatedAt: "2026-12-19T12:00:00.000Z",
        detail: "attempted overwrite",
      },
    ],
    { protectedPreservedStepIds: ["remove-volume"] },
  );
  assert.deepEqual(
    protectedMerged.map((r) => [r.id, r.status, r.detail]),
    [["remove-volume", "preserved by policy", "volume retained"]],
  );
});

void test("R4-1: raw preserved prior receipts and first-insertion merge protection hold across contradictory histories, orderings, and selections", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-r4-1");
  const ts = "2026-12-19T11:00:00.000Z";
  const preservedReceipt: StepReceipt = {
    id: "remove-volume",
    status: "preserved by policy",
    updatedAt: ts,
    detail: "volume retained",
  };
  const blockedReceipt: StepReceipt = {
    id: "remove-volume",
    status: "blocked",
    updatedAt: ts,
    detail: "transient block",
  };
  const completedReceipt: StepReceipt = {
    id: "remove-volume",
    status: "completed",
    updatedAt: ts,
    detail: "claimed deleted",
  };

  // 1. mergeStepReceipts rejects blocked and completed as first receipt for protected IDs
  // and keeps preserved-by-policy regardless of input ordering.
  const protectedOpts = { protectedPreservedStepIds: ["remove-volume"] };
  assert.deepEqual(mergeStepReceipts([], [completedReceipt], protectedOpts), []);
  assert.deepEqual(mergeStepReceipts([], [blockedReceipt], protectedOpts), []);
  assert.deepEqual(mergeStepReceipts([completedReceipt], [], protectedOpts), []);
  assert.deepEqual(mergeStepReceipts([blockedReceipt], [], protectedOpts), []);
  assert.deepEqual(
    mergeStepReceipts([], [preservedReceipt], protectedOpts).map((r) => [r.id, r.status]),
    [["remove-volume", "preserved by policy"]],
  );
  for (const ordering of [
    [preservedReceipt, blockedReceipt],
    [blockedReceipt, preservedReceipt],
    [preservedReceipt, completedReceipt],
    [completedReceipt, preservedReceipt],
  ]) {
    assert.deepEqual(
      mergeStepReceipts(ordering, [], protectedOpts).map((r) => [r.id, r.status, r.detail]),
      [["remove-volume", "preserved by policy", "volume retained"]],
    );
  }

  // 2. executeReleaseHook with [preserved, blocked] and [blocked, preserved] under preserveVolumes=true
  // preserves remove-volume across both automatic and explicit outstandingStepIds selections.
  const selections: readonly (readonly string[] | undefined)[] = [
    undefined,
    ["stop-container", "remove-volume", "release-ports"],
  ];
  for (const priorReceipts of [
    [preservedReceipt, blockedReceipt],
    [blockedReceipt, preservedReceipt],
  ]) {
    for (const outstandingStepIds of selections) {
      const requested: string[][] = [];
      const res = await executeReleaseHook({
        hook: makeNodeHook("process.exit(0)"),
        plan: fixture.plan,
        expectedPlanSha256: fixture.planSha256,
        identity: fixture.identity,
        preserveVolumes: true,
        priorReceipts,
        ...(outstandingStepIds === undefined ? {} : { outstandingStepIds }),
        ownerRecord: fixture.ownerRecord,
        commands: sampleCommands,
        now: () => new Date("2026-12-19T12:00:00.000Z"),
        runCommand: (ctx) => {
          requested.push([...ctx.request.outstandingStepIds]);
          return Promise.resolve({
            ok: true as const,
            stdout: JSON.stringify({
              schema: 1,
              planSha256: ctx.request.planSha256,
              status: "released",
              steps: ctx.request.outstandingStepIds.map((id) => ({ id, status: "completed" })),
              remainingStepIds: [],
            }),
          });
        },
      });
      assert.deepEqual(requested, [["stop-container", "release-ports"]]);
      assert.equal(res.ok, true);
      assert.equal(res.status, "preserved-by-policy");
      assert.equal(res.retainOwnerRecord, true);
      assert.equal(res.nextOwnerStatus, "preserved-by-policy");
      assert.deepEqual(res.remainingStepIds, []);
      assert.deepEqual(
        res.stepReceipts.map((r) => [r.id, r.status]),
        [
          ["remove-volume", "preserved by policy"],
          ["stop-container", "completed"],
          ["release-ports", "completed"],
        ],
      );

      // A rogue hook reporting completed or blocked for remove-volume is still rejected.
      for (const rogueStatus of ["completed", "blocked"] as const) {
        const rogue = await executeReleaseHook({
          hook: makeNodeHook("process.exit(0)"),
          plan: fixture.plan,
          expectedPlanSha256: fixture.planSha256,
          identity: fixture.identity,
          preserveVolumes: true,
          priorReceipts,
          ...(outstandingStepIds === undefined ? {} : { outstandingStepIds }),
          ownerRecord: fixture.ownerRecord,
          commands: sampleCommands,
          runCommand: () =>
            Promise.resolve({
              ok: true as const,
              stdout: JSON.stringify({
                schema: 1,
                planSha256: fixture.planSha256,
                status: rogueStatus === "completed" ? "released" : "retryable-failure",
                steps: [
                  { id: "stop-container", status: "completed" },
                  { id: "remove-volume", status: rogueStatus },
                  { id: "release-ports", status: "completed" },
                ],
                remainingStepIds: [],
              }),
            }),
        });
        assert.equal(rogue.ok, false);
        assert.equal(rogue.reason, "release-plan-invalid");
        assert.equal(rogue.retainOwnerRecord, true);
        assert.deepEqual(
          rogue.stepReceipts.map((r) => [r.id, r.status]),
          [["remove-volume", "preserved by policy"]],
        );
      }
    }
  }

  // 3. executeReleaseHook rejects irreconcilable completed + preserved-by-policy prior history
  // before invoking the hook across both orderings and both selection modes.
  for (const priorReceipts of [
    [completedReceipt, preservedReceipt],
    [preservedReceipt, completedReceipt],
  ]) {
    for (const outstandingStepIds of selections) {
      let hookCalled = false;
      const res = await executeReleaseHook({
        hook: makeNodeHook("process.exit(0)"),
        plan: fixture.plan,
        expectedPlanSha256: fixture.planSha256,
        identity: fixture.identity,
        preserveVolumes: true,
        priorReceipts,
        ...(outstandingStepIds === undefined ? {} : { outstandingStepIds }),
        ownerRecord: fixture.ownerRecord,
        commands: sampleCommands,
        runCommand: () => {
          hookCalled = true;
          return Promise.resolve({ ok: true as const, stdout: "{}" });
        },
      });
      assert.equal(hookCalled, false);
      assert.equal(res.ok, false);
      assert.equal(res.status, "error");
      assert.equal(res.reason, "release-plan-invalid");
      assert.equal(res.retainOwnerRecord, true);
      assert.equal(res.mutated, false);
      assert.deepEqual(
        res.stepReceipts.map((r) => [r.id, r.status]),
        [["remove-volume", "preserved by policy"]],
      );
      assert.ok(res.diagnostic.includes(sampleCommands.inspectResource));
    }
  }

  // 4. Plan preserveByPolicy: true also rejects prior completed receipts before the hook
  // and resolves prior blocked receipts in favor of preservation across both selection modes.
  const policyPlan: ClosePlan = {
    ownerTarget: fixture.targetDir,
    steps: [
      { id: "stop-container", ownerTarget: fixture.targetDir },
      { id: "remove-volume", ownerTarget: fixture.targetDir, preserveByPolicy: true },
      { id: "release-ports", ownerTarget: fixture.targetDir },
    ],
  };
  const policySha = computeClosePlanSha256(policyPlan);
  for (const outstandingStepIds of selections) {
    let hookCalled = false;
    const rejected = await executeReleaseHook({
      hook: makeNodeHook("process.exit(0)"),
      plan: policyPlan,
      expectedPlanSha256: policySha,
      identity: fixture.identity,
      preserveVolumes: false,
      priorReceipts: [completedReceipt],
      ...(outstandingStepIds === undefined ? {} : { outstandingStepIds }),
      ownerRecord: fixture.ownerRecord,
      commands: sampleCommands,
      runCommand: () => {
        hookCalled = true;
        return Promise.resolve({ ok: true as const, stdout: "{}" });
      },
    });
    assert.equal(hookCalled, false);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.status, "error");
    assert.equal(rejected.reason, "release-plan-invalid");
    assert.equal(rejected.retainOwnerRecord, true);
    assert.equal(rejected.mutated, false);

    const requested: string[][] = [];
    const preserved = await executeReleaseHook({
      hook: makeNodeHook("process.exit(0)"),
      plan: policyPlan,
      expectedPlanSha256: policySha,
      identity: fixture.identity,
      preserveVolumes: false,
      priorReceipts: [blockedReceipt],
      ...(outstandingStepIds === undefined ? {} : { outstandingStepIds }),
      ownerRecord: fixture.ownerRecord,
      commands: sampleCommands,
      now: () => new Date("2026-12-19T12:00:00.000Z"),
      runCommand: (ctx) => {
        requested.push([...ctx.request.outstandingStepIds]);
        return Promise.resolve({
          ok: true as const,
          stdout: JSON.stringify({
            schema: 1,
            planSha256: policySha,
            status: "released",
            steps: ctx.request.outstandingStepIds.map((id) => ({ id, status: "completed" })),
            remainingStepIds: [],
          }),
        });
      },
    });
    assert.deepEqual(requested, [["stop-container", "release-ports"]]);
    assert.equal(preserved.ok, true);
    assert.equal(preserved.status, "preserved-by-policy");
    assert.equal(preserved.retainOwnerRecord, true);
    assert.equal(preserved.nextOwnerStatus, "preserved-by-policy");
    assert.deepEqual(
      preserved.stepReceipts.map((r) => [r.id, r.status]),
      [
        ["stop-container", "completed"],
        ["remove-volume", "preserved by policy"],
        ["release-ports", "completed"],
      ],
    );
  }

  // Zero-outstanding path on preserveByPolicy plan with prior blocked receipt still synthesizes
  // preserved-by-policy without invoking hook.
  let zeroHookCalled = false;
  const zeroOut = await executeReleaseHook({
    hook: makeNodeHook("process.exit(0)"),
    plan: policyPlan,
    expectedPlanSha256: policySha,
    identity: fixture.identity,
    preserveVolumes: false,
    priorReceipts: [
      { id: "stop-container", status: "completed", updatedAt: ts },
      blockedReceipt,
      { id: "release-ports", status: "completed", updatedAt: ts },
    ],
    ownerRecord: fixture.ownerRecord,
    commands: sampleCommands,
    now: () => new Date("2026-12-19T12:00:00.000Z"),
    runCommand: () => {
      zeroHookCalled = true;
      return Promise.resolve({ ok: true as const, stdout: "{}" });
    },
  });
  assert.equal(zeroHookCalled, false);
  assert.equal(zeroOut.ok, true);
  assert.equal(zeroOut.status, "preserved-by-policy");
  assert.equal(zeroOut.retainOwnerRecord, true);
  assert.deepEqual(
    zeroOut.stepReceipts.map((r) => [r.id, r.status]),
    [
      ["stop-container", "completed"],
      ["release-ports", "completed"],
      ["remove-volume", "preserved by policy"],
    ],
  );
});

void test("R3-4: validation diagnostics never echo untrusted stdout keys or unknown step/remaining IDs", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-r3-4");

  const cases: readonly {
    readonly name: string;
    readonly marker: string;
    readonly buildPayload: (planSha256: string) => Record<string, unknown>;
    readonly expectedLocation: RegExp;
  }[] = [
    {
      name: "root unknown key",
      marker: "SYNTHETIC_PRIVATE_MARKER_ROOT",
      buildPayload: () => ({ SYNTHETIC_PRIVATE_MARKER_ROOT: 1 }),
      expectedLocation: /unknown/iu,
    },
    {
      name: "nested step unknown key",
      marker: "SYNTHETIC_PRIVATE_MARKER_NESTED",
      buildPayload: (planSha256) => ({
        schema: 1,
        planSha256,
        status: "released",
        steps: [
          {
            id: "stop-container",
            status: "completed",
            SYNTHETIC_PRIVATE_MARKER_NESTED: 1,
          },
        ],
        remainingStepIds: [],
      }),
      expectedLocation: /steps\[0\]/u,
    },
    {
      name: "unknown steps[].id",
      marker: "SYNTHETIC_PRIVATE_MARKER_STEP_ID",
      buildPayload: (planSha256) => ({
        schema: 1,
        planSha256,
        status: "released",
        steps: [{ id: "SYNTHETIC_PRIVATE_MARKER_STEP_ID", status: "completed" }],
        remainingStepIds: [],
      }),
      expectedLocation: /steps\[0\]\.id/u,
    },
    {
      name: "unknown remainingStepIds[]",
      marker: "SYNTHETIC_PRIVATE_MARKER_REM_ID",
      buildPayload: (planSha256) => ({
        schema: 1,
        planSha256,
        status: "retryable-failure",
        steps: [],
        remainingStepIds: ["SYNTHETIC_PRIVATE_MARKER_REM_ID"],
      }),
      expectedLocation: /remainingStepIds\[0\]/u,
    },
  ];

  for (const tc of cases) {
    const payload = JSON.stringify(tc.buildPayload(fixture.planSha256));

    // Direct parser check
    const parsed = parseAndValidateReleaseHookOutput(payload, {
      expectedPlanSha256: fixture.planSha256,
      knownStepIds: ["stop-container", "remove-volume", "release-ports"],
      outstandingStepIds: ["stop-container", "remove-volume", "release-ports"],
      preserveVolumes: false,
    });
    assert.equal(parsed.ok, false, tc.name);
    assert.equal(parsed.reason, "release-plan-invalid", tc.name);
    assert.equal(parsed.detail.includes(tc.marker), false, `${tc.name}: leaked in parser detail`);
    assert.match(parsed.detail, tc.expectedLocation, tc.name);

    // Real-runner check (consumes stdin, prints payload, exits 0)
    const realHook = makeNodeHook(
      `const fs = require("node:fs"); fs.readFileSync(0, "utf8"); process.stdout.write(${JSON.stringify(payload)} + "\\n");`,
    );
    const res = await executeReleaseHook({
      hook: realHook,
      plan: fixture.plan,
      expectedPlanSha256: fixture.planSha256,
      identity: fixture.identity,
      preserveVolumes: false,
      ownerRecord: fixture.ownerRecord,
      commands: sampleCommands,
    });
    assert.equal(res.ok, false, tc.name);
    assert.equal(res.reason, "release-plan-invalid", tc.name);
    assert.equal(res.retainOwnerRecord, true, tc.name);
    assert.equal(res.diagnostic.includes(tc.marker), false, `${tc.name}: leaked in diagnostic`);
    assert.match(res.diagnostic, tc.expectedLocation, tc.name);
  }
});

void test("#676 N1+N2+N3+N5+N6: timeout clamp, stacked /dev/shm rejection, native stdin EPIPE parity, zombie peer skip, and pre-launch deadline fail-fast", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch, "wt-676");
  const request: ReleaseHookRequest = {
    schema: 1,
    repoCommon: fixture.identity.repoCommon,
    canonicalTarget: fixture.targetDir,
    adminDir: fixture.identity.adminDir,
    planSha256: fixture.planSha256,
    preserveVolumes: false,
    outstandingStepIds: ["stop-container"],
  };
  const requestJson = JSON.stringify(request) + "\n";

  // N1: fixed monotonic clock keeps remaining === 2147483647 through resolution so
  // Math.ceil(remaining) + 1 would overflow to 2147483648 without the clamp.
  let observedSuperviseTimeoutMs: number | undefined;
  const n1Res = await defaultRunReleaseHookCommand({
    command: [
      process.execPath,
      "-e",
      'const fs = require("node:fs"); fs.readFileSync(0, "utf8"); process.stdout.write("{\\"ok\\":true}\\n");',
    ],
    cwd: fixture.targetDir,
    timeoutMs: 2147483647,
    request,
    requestJson,
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin", AGENT_EVIDENCE_ROOT_WITHIN: scratch },
    monotonic: () => 1000,
    supervise: (executable, args, timeout, native, opts) => {
      observedSuperviseTimeoutMs = timeout;
      return superviseProcess(executable, args, timeout, native, opts);
    },
  });
  assert.equal(observedSuperviseTimeoutMs, 2147483647);
  assert.equal(n1Res.ok, true, n1Res.ok ? "" : n1Res.detail);

  // N2: stacked /dev/shm mountinfo is rejected by requireTmpfs when falling back to /dev/shm.
  const prevXdg = process.env.XDG_STATE_HOME;
  const prevHome = process.env.HOME;
  const stackedMountinfo = [
    "22 1 0:21 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
    "24 1 0:22 / /dev/shm rw,nosuid,nodev - tmpfs tmpfs rw",
    "25 24 0:23 / /dev/shm rw,nosuid,nodev - tmpfs tmpfs rw",
  ].join("\n");
  try {
    process.env.XDG_STATE_HOME = "/tmp/blocked";
    process.env.HOME = "/tmp/blocked";
    const n2Res = await defaultRunReleaseHookCommand({
      command: [process.execPath, "-e", "process.exit(0);"],
      cwd: fixture.targetDir,
      timeoutMs: 5000,
      request,
      requestJson,
      env: { LC_ALL: "C", PATH: "/usr/bin:/bin", AGENT_EVIDENCE_ROOT_WITHIN: scratch },
      monotonic: () => performance.now(),
      nativeRuntime: true,
      readMountinfo: () => stackedMountinfo,
    });
    assert.equal(n2Res.ok, false);
    assert.match(n2Res.detail ?? "", /private directory/iu);
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }

  // N3: native launcher propagates child.stdin write errors (EPIPE) when child closes stdin without reading large input.
  const tempBase = join(scratch, "n3-tmp");
  mkdirSync(tempBase, { recursive: true, mode: 0o700 });
  const largePayload = JSON.stringify({ ...request, pad: "x".repeat(512 * 1024) }) + "\n";
  const closeStdinScript =
    'const fs = require("node:fs"); try { fs.closeSync(0); } catch {} process.stdout.write("{\\"early\\":true}\\n"); process.exit(0);';
  const n3Res = await defaultRunReleaseHookCommand({
    command: [process.execPath, "-e", closeStdinScript],
    cwd: fixture.targetDir,
    timeoutMs: 5000,
    request,
    requestJson: largePayload,
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin", AGENT_EVIDENCE_ROOT_WITHIN: scratch },
    monotonic: () => performance.now(),
    nativeRuntime: true,
    requestTempBaseDir: tempBase,
  });
  assert.equal(n3Res.ok, false);
  assert.deepEqual(readdirSync(tempBase), []);

  // N5: deterministically verify the launcher's exact killGroupPeers implementation
  // against controlled /proc data: skips zombie (state === "Z"), pid <= 1, self, ppid,
  // other pgrps, and guards selfStat.pgrp <= 1, signaling ONLY live same-group peers.
  const runKillGroupPeers = (
    procStats: Record<string, string>,
    selfPid = 200,
    selfPpid = 100,
  ): { readonly found: boolean; readonly killed: readonly [number, string][] } => {
    const killed: [number, string][] = [];
    const fakeFs = {
      readdirSync(dir: string): string[] {
        assert.equal(dir, "/proc");
        return [...Object.keys(procStats), "meminfo"];
      },
      readFileSync(path: string): string {
        const match = /^\/proc\/([^/]+)\/stat$/u.exec(path);
        const key = match?.[1];
        if (key === undefined || !Object.hasOwn(procStats, key)) {
          throw new Error("ENOENT");
        }
        const statLine = procStats[key];
        if (statLine === undefined) {
          throw new Error("ENOENT");
        }
        return statLine;
      },
    };
    const fakeProcess = {
      platform: "linux",
      pid: selfPid,
      ppid: selfPpid,
      kill(pid: number, signal: string): void {
        killed.push([pid, signal]);
      },
    };
    const found = runInNewContext(`${releaseHookPeerCleanupSource}\nkillGroupPeers();`, {
      fs: fakeFs,
      process: fakeProcess,
    }) as boolean;
    return { found, killed };
  };

  // Same-group live peer (302) is signaled; zombie peer (301, with parens/spaces in comm),
  // pid <= 1 (0, 1), ppid (100), self (200), and other-pgrp live peer (303) are skipped.
  const n5Mixed = runKillGroupPeers({
    self: "200 (node) S 100 500 500 0 -1 0",
    "0": "0 (swapper) S 0 500 500 0 -1 0",
    "1": "1 (init) S 0 500 500 0 -1 0",
    "100": "100 (parent) S 1 500 500 0 -1 0",
    "200": "200 (node) S 100 500 500 0 -1 0",
    "301": "301 (zombie (peer)) Z 200 500 500 0 -1 0",
    "302": "302 (live-peer) S 200 500 500 0 -1 0",
    "303": "303 (other-group) S 1 600 600 0 -1 0",
  });
  assert.equal(n5Mixed.found, true);
  assert.deepEqual(n5Mixed.killed, [[302, "SIGKILL"]]);

  // Once only the zombie peer remains in the same group, killGroupPeers returns false with zero signals.
  const n5ZombieOnly = runKillGroupPeers({
    self: "200 (node) S 100 500 500 0 -1 0",
    "301": "301 (zombie (peer)) Z 200 500 500 0 -1 0",
  });
  assert.equal(n5ZombieOnly.found, false);
  assert.deepEqual(n5ZombieOnly.killed, []);

  // selfStat.pgrp <= 1 guard refuses to signal any peers when pgrp is 1 or 0.
  for (const unsafePgrp of [0, 1] as const) {
    const n5Guard = runKillGroupPeers({
      self: `200 (node) S 100 ${String(unsafePgrp)} ${String(unsafePgrp)} 0 -1 0`,
      "302": `302 (live-peer) S 200 ${String(unsafePgrp)} ${String(unsafePgrp)} 0 -1 0`,
    });
    assert.equal(n5Guard.found, false, `pgrp=${String(unsafePgrp)} must bail out`);
    assert.deepEqual(n5Guard.killed, [], `pgrp=${String(unsafePgrp)} must kill nothing`);
  }

  // End-to-end overflow sentinel check with a real subprocess.
  const n5Res = await defaultRunReleaseHookCommand({
    command: [
      process.execPath,
      "-e",
      'const fs = require("node:fs"); fs.readFileSync(0, "utf8"); process.stdout.write("B".repeat(70000));',
    ],
    cwd: fixture.targetDir,
    timeoutMs: 5000,
    request,
    requestJson,
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin", AGENT_EVIDENCE_ROOT_WITHIN: scratch },
    monotonic: () => performance.now(),
  });
  assert.equal(n5Res.ok, true, n5Res.ok ? "" : n5Res.detail);
  const n5Bytes = Buffer.isBuffer(n5Res.stdout)
    ? n5Res.stdout.byteLength
    : Buffer.byteLength(n5Res.stdout, "utf8");
  assert.ok(n5Bytes > releaseHookMaxOutputBytes);

  // N6: pre-launch deadline exhaustion fails fast with timedOut: true instead of outside("real", ..., 1).
  // Relative executable path case:
  const relScript = join(fixture.targetDir, "hook.sh");
  writeFileSync(relScript, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  let ticks = 0;
  const n6Rel = await defaultRunReleaseHookCommand({
    command: ["./hook.sh"],
    cwd: fixture.targetDir,
    timeoutMs: 100,
    request,
    requestJson,
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin", AGENT_EVIDENCE_ROOT_WITHIN: scratch },
    monotonic: () => {
      ticks += 1;
      return ticks === 1 ? 1000 : 2000;
    },
  });
  assert.equal(n6Rel.ok, false);
  assert.equal(n6Rel.timedOut, true);
  assert.equal(n6Rel.detail, "release hook timed out before launch");

  // Absolute executable path case (deadline expires before realResolvedProg):
  let absTicks = 0;
  const n6Abs = await defaultRunReleaseHookCommand({
    command: [process.execPath, "-e", "process.exit(0);"],
    cwd: fixture.targetDir,
    timeoutMs: 100,
    request,
    requestJson,
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin", AGENT_EVIDENCE_ROOT_WITHIN: scratch },
    monotonic: () => {
      absTicks += 1;
      return absTicks === 1 ? 1000 : 2000;
    },
  });
  assert.equal(n6Abs.ok, false);
  assert.equal(n6Abs.timedOut, true);
  assert.equal(n6Abs.detail, "release hook timed out before launch");
});

void test("beforeSpawn rejects false and exceptions, cleans native requests and charges callback time", async (t) => {
  const scratch = makeScratchDir(t);
  const fixture = makeFixture(scratch);
  const tempBase = join(scratch, "requests");
  mkdirSync(tempBase, { mode: 0o700 });
  const request: ReleaseHookRequest = {
    schema: 1,
    repoCommon: fixture.identity.repoCommon,
    canonicalTarget: fixture.targetDir,
    adminDir: fixture.identity.adminDir,
    planSha256: fixture.planSha256,
    preserveVolumes: false,
    outstandingStepIds: ["stop-container"],
  };
  const timeouts: Array<number | undefined> = [];
  for (const outcome of ["deny", "throw", "expire", "allow"]) {
    let clock = 100;
    let stagedRequest: string | undefined;
    const result = await defaultRunReleaseHookCommand({
      command: [process.execPath, "-e", "process.exit(0)"],
      cwd: fixture.targetDir,
      timeoutMs: 5000,
      deadlineMs: 1100,
      request,
      requestJson: JSON.stringify(request),
      env: { PATH: "/usr/bin:/bin", AGENT_EVIDENCE_ROOT_WITHIN: scratch },
      monotonic: () => clock,
      nativeRuntime: true,
      requestTempBaseDir: tempBase,
      beforeSpawn: async () => {
        const [dir] = readdirSync(tempBase);
        if (dir !== undefined) {
          const [file] = readdirSync(join(tempBase, dir));
          if (file !== undefined) stagedRequest = readFileSync(join(tempBase, dir, file), "utf8");
        }
        if (outcome === "throw") throw new Error("verification failed");
        await Promise.resolve();
        clock = outcome === "expire" ? 1100 : 800;
        return outcome !== "deny";
      },
      supervise: (_executable, _args, timeout) => {
        timeouts.push(timeout);
        return Promise.resolve(Buffer.from("ok"));
      },
    });
    assert.equal(stagedRequest, JSON.stringify(request));
    assert.deepEqual(readdirSync(tempBase), []);
    if (outcome === "allow") {
      assert.equal(result.ok, true);
      assert.deepEqual(timeouts, [301]);
    } else {
      assert.equal(result.ok, false);
      assert.deepEqual(timeouts, []);
      if (outcome === "expire") assert.equal(result.timedOut, true);
      else
        assert.match(
          result.detail ?? "",
          outcome === "throw" ? /pre-spawn check failed/u : /aborted before spawn/u,
        );
    }
  }
});

void test("deadlineMs prevents late launch, caps the command timeout and makes timeout retryable", async (t) => {
  const { identity, ownerRecord, plan } = makeFixture(makeScratchDir(t));
  const calls: Array<[number, number | undefined]> = [];
  for (const deadlineMs of [100, 350.75, 10000]) {
    const result = await executeReleaseHook({
      hook: makeNodeHook("process.exit(0)", 5000),
      plan,
      identity,
      ownerRecord,
      commands: sampleCommands,
      preserveVolumes: false,
      monotonic: () => 100,
      deadlineMs,
      runCommand: (ctx) => {
        calls.push([ctx.timeoutMs, ctx.deadlineMs]);
        return Promise.resolve({ ok: false, timedOut: true });
      },
    });
    assert.equal(result.status, "retryable-failure");
    assert.equal(result.reason, "release-failed");
    assert.equal(result.mutated, false);
    assert.equal(result.retainOwnerRecord, true);
    assert.deepEqual(
      result.remainingStepIds,
      plan.steps.map((step) => step.id),
    );
    if (deadlineMs === 100) assert.deepEqual(calls, []);
  }
  assert.deepEqual(calls, [
    [250, 350.75],
    [5000, 10000],
  ]);
});
