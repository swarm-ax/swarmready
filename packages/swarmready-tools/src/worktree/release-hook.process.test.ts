import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { childProcess } from "../test/worktree-process.ts";
import {
  defaultRunReleaseHookCommand,
  executeReleaseHook,
  mergeStepReceipts,
  parseAndValidateReleaseHookOutput,
  releaseHookMaxDetailLength,
  releaseHookMaxOutputBytes,
  type ReleaseHookRequest,
} from "./release-hook.ts";
import { computeClosePlanSha256, type ClosePlan, type StepReceipt } from "./release.ts";
import {
  computeCheckoutId,
  type CheckoutIdentity,
  type ResourceOwnerRecord,
} from "./resource-registry.ts";
import type { ReleaseHookConfig, SetupCommands } from "./setup-config.ts";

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
    "  prepareHelper: () => Promise.resolve({ action: 'launch', launch: { flock: flockProgram(flockBin), file: witnessFile } }),",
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
