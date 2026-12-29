import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";

import { first, idleProcessMount, makeFixture } from "../test/retire-e2e-fixture.ts";
import {
  adminAdmissionKey,
  createLinuxAdmissionProvider,
  pathAdmissionKey,
  probeAdmissionHeld,
} from "./admission.ts";
import { containerMounts } from "./containers.ts";
import { reasonExit, rowsError } from "./contract.ts";
import { gitProgram } from "./git-program.ts";
import { lookupIdentities } from "./identity-batch.ts";
import {
  createDispatchRecord,
  terminalRecordPath,
  utf8PathBytes,
  writeDispatchRecord,
} from "./journal.ts";
import { platformSeams } from "./platform.ts";
import { alias, extendedAcl, privacyFixture } from "./process-privacy.test.ts";
import { captureCheckoutPins } from "./recovery.ts";
import { executeRetire, parseRetireArgs } from "./retire-run.ts";
import { retire } from "./retire.ts";
import { createLinuxStallWitness, StalledWitnessError } from "./stall-witness.ts";

void test("retire uses the platform snapshot before and after resource release", async (t) => {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-platform");
  const idle = idleProcessMount();
  const linux = platformSeams("linux");
  assert.ok(linux.admission.supported);
  const events: string[] = [];
  const processes = () => [];
  const monotonic = () => performance.now();
  let released = false;
  const result = await retire(fx.baseFlags(["--apply", "--path", target]), true, fx.env, {
    lockDir: fx.lockDir,
    journalDir: fx.journalDir,
    advisoryDir: fx.advisoryDir,
    processes,
    monotonic,
    seams: {
      ...linux,
      stallWitness: {
        supported: true,
        create(options) {
          events.push("witness");
          assert.equal(options.witnessDir, join(fx.lockDir, "witness"));
          return createLinuxStallWitness(options);
        },
      },
      admission: {
        ...linux.admission,
        create(options) {
          events.push("admission");
          assert.equal(options.lockDir, fx.lockDir);
          return createLinuxAdmissionProvider(options);
        },
      },
      processMount: {
        supported: true,
        create(options) {
          assert.equal(options.processSource, processes);
          assert.equal(options.monotonic, monotonic);
          events.push("create");
          return {
            ...idle,
            async scanBatchWithSnapshot(candidates, allowlist) {
              events.push("scan");
              const scan = await idle.scanBatchWithSnapshot(candidates, allowlist);
              return {
                ...scan,
                view: { ...scan.view, match: () => ({ active: released, exposed: false }) },
              };
            },
          };
        },
      },
    },
    onAfterRelease() {
      events.push("release");
      released = true;
    },
  });
  assert.deepEqual(events, ["witness", "create", "admission", "scan", "release", "scan"]);
  const row = first(result.rows);
  assert.equal(row.verdict, "keep");
  assert.equal(row.reason, "checkout-process");
  assert.ok(existsSync(target));
});

void test("WL-process-container-revalidation keeps a checkout when a runtime reports a new bind", async (t) => {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-runtime-revalidation");
  const socket = join(fx.root, "runtime.sock");
  let mounted = false;
  let listRequests = 0;
  const server = createServer((req, res) => {
    if (req.url === "/containers/json") {
      listRequests++;
      res.end(JSON.stringify(mounted ? [{ Id: "c1" }] : []));
    } else if (req.url === "/containers/c1/json") {
      res.end(JSON.stringify({ Mounts: [{ Type: "bind", Source: target }] }));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const idle = idleProcessMount();
  const res = await retire(
    fx.baseFlags(["--apply", "--path", target]),
    true,
    fx.env,
    fx.baseOverrides({
      processMount: {
        ...idle,
        async scanBatchWithSnapshot(candidates, allowlist) {
          const scan = await idle.scanBatchWithSnapshot(candidates, allowlist);
          const overlaps = await containerMounts([socket]);
          return {
            ...scan,
            view: {
              ...scan.view,
              match(path) {
                const container = overlaps(path);
                return { active: false, exposed: container, container };
              },
            },
          };
        },
      },
      onAfterRelease() {
        assert.equal(listRequests, 1);
        mounted = true;
      },
    }),
  );
  const row = first(res.rows);
  assert.equal(row.verdict, "keep");
  assert.equal(row.reason, "container-mount");
  assert.equal(listRequests, 2);
  assert.ok(existsSync(target));
});

void test("WL-process-privacy-revalidation keeps a checkout when privacy is lost after release", async (t) => {
  const changes = [
    { name: "directory mode", settings: () => ({ mode: 0o755 }) },
    { name: "directory owner", settings: (owner: number) => ({ owner: owner + 1 }) },
    { name: "extended ACL", settings: () => ({ acl: extendedAcl }) },
    {
      name: "overlapping bind mount",
      settings: (_owner: number, target: string) => ({ mounts: alias(target) }),
    },
    { name: "failed ACL inspection", settings: () => ({ aclStatus: 1 }) },
  ];
  for (const change of changes) {
    await t.test(change.name, async (subtest) => {
      const fx = makeFixture(subtest);
      const { target } = fx.addDetached("wt-privacy-revalidation");
      const idle = idleProcessMount();
      let scans = 0;
      let privacyChecks = 0;
      let settings: Partial<ReturnType<typeof privacyFixture>["settings"]> = {};
      const result = await retire(
        fx.baseFlags(["--apply", "--path", target]),
        true,
        fx.env,
        fx.baseOverrides({
          processMount: {
            ...idle,
            async scanBatchWithSnapshot(candidates, allowlist) {
              scans++;
              const privacy = privacyFixture(subtest, target);
              Object.assign(privacy.settings, settings);
              const scan = await idle.scanBatchWithSnapshot(candidates, allowlist);
              return {
                ...scan,
                view: {
                  ...scan.view,
                  match(path, allow, admin) {
                    assert.equal(path, target);
                    privacyChecks++;
                    return privacy.check(allow, admin);
                  },
                },
              };
            },
          },
          onAfterRelease() {
            assert.equal(scans, 1);
            assert.equal(privacyChecks, 1);
            settings = change.settings(process.getuid?.() ?? 1000, target);
          },
        }),
      );
      const row = first(result.rows);
      assert.equal(scans, 2);
      assert.equal(privacyChecks, 2);
      assert.equal(row.verdict, "keep");
      assert.equal(row.reason, "unknown-checkout-process");
      if (change.name !== "failed ACL inspection") assert.ok(row.next.endsWith(' # "worker"'));
      assert.ok(existsSync(target));
    });
  }
});

// =========================================================================
// 4. WL-revalidation-race (state/HEAD/file changed during release or between Steps 5 and 6 -> kept!)
// =========================================================================
void test("WL-revalidation-race keeps checkout when file, lock, or HEAD changes between Steps 4, 5, and 6", async (t) => {
  // Variant A: tracked edit injected right after Step 4 release, before Step 5 revalidation.
  {
    const fx = makeFixture(t);
    const { target } = fx.addDetached("wt-race-step5");
    const res = await retire(
      fx.baseFlags(["--apply", "--path", target]),
      true,
      fx.env,
      fx.baseOverrides({
        onAfterRelease: () => {
          writeFileSync(join(target, "README.md"), "race-during-release\n");
        },
      }),
    );
    assert.equal(res.rows.length, 1);
    const row = first(res.rows);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "tracked-edits");
    assert.equal(existsSync(target), true);
  }

  // Variant B: worktree locked right after Step 4 release, before Step 5 revalidation.
  {
    const fx = makeFixture(t);
    const { target } = fx.addDetached("wt-race-lock");
    const res = await retire(
      fx.baseFlags(["--apply", "--path", target]),
      true,
      fx.env,
      fx.baseOverrides({
        onAfterRelease: () => {
          fx.git(fx.repo, "worktree", "lock", target);
        },
      }),
    );
    assert.equal(res.rows.length, 1);
    const row = first(res.rows);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "worktree-lock");
    assert.equal(existsSync(target), true);
  }

  // Variant C: tracked file edited between Step 5 and Step 6 (caught by Step 6.2 nsec check!).
  {
    const fx = makeFixture(t);
    const { target } = fx.addDetached("wt-race-step6");
    const res = await retire(
      fx.baseFlags(["--apply", "--path", target]),
      true,
      fx.env,
      fx.baseOverrides({
        onBeforeSeal: () => {
          writeFileSync(join(target, "README.md"), "race-before-seal\n");
        },
      }),
    );
    assert.equal(res.rows.length, 1);
    const row = first(res.rows);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "tracked-edits");
    assert.equal(existsSync(target), true);
  }
});

// =========================================================================
// 5. WL-concurrent-retirement (live holder -> admission-timeout -> R; completed -> already-retired)
// =========================================================================
void test("WL-concurrent-retirement returns admission-timeout -> R when contender holds lock, and already-retired after release", async (t) => {
  const fx = makeFixture(t);
  const { target, admin } = fx.addDetached("wt-contended");
  const admission = createLinuxAdmissionProvider({ lockDir: fx.lockDir });
  const keys = [pathAdmissionKey(fx.common, target), adminAdmissionKey(fx.common, admin)];
  const hold = await admission.acquire(keys, "exclusive", performance.now() + 2000);
  assert.ok(hold);
  t.after(() => admission.release(hold));

  // Contender holds lock past admitBudgetMs -> admission-timeout -> R + fuser diagnostic, untouched!
  const timedOut = await retire(
    fx.baseFlags(["--apply", "--path", target]),
    true,
    fx.env,
    fx.baseOverrides({ admitBudgetMs: 80 }),
  );
  assert.equal(timedOut.rows.length, 1);
  const timedOutRow = first(timedOut.rows);
  assert.equal(timedOutRow.verdict, "keep");
  assert.equal(timedOutRow.reason, "admission-timeout");
  assert.match(timedOutRow.next, /swarmready worktree retire .* --path /u);
  assert.match(timedOutRow.diagnostic ?? "", /^fuser -v /u);
  assert.equal(existsSync(target), true);

  // Release lock, retire once -> retired, then second invocation on same path -> already-retired or registration-missing!
  await admission.release(hold);
  const firstRes = await retire(
    fx.baseFlags(["--apply", "--path", target]),
    true,
    fx.env,
    fx.baseOverrides(),
  );
  assert.equal(first(firstRes.rows).verdict, "retired");
  assert.equal(existsSync(target), false);
  const second = await retire(
    fx.baseFlags(["--apply", "--path", target]),
    true,
    fx.env,
    fx.baseOverrides(),
  );
  const secondRow = first(second.rows);
  assert.equal(secondRow.verdict, "keep");
  assert.equal(secondRow.reason, "registration-missing");
});

// =========================================================================
// 6. WL-git-removal-failed (unforced removal failure -> remove-failed exit 1, B13 Branch 1 & 3, F19 batchHalted)
// =========================================================================
void test("WL-git-removal-failed classifies Branch 1, Branch 3 orphan -> recovery-required, and halts batch on F19", async (t) => {
  // Branch 1: dirty file injected right before Step 7 spawn -> unforced git remove fails (exit 128), checkout intact.
  {
    const fx = makeFixture(t);
    const { target } = fx.addDetached("wt-fail-b1");
    const res = await retire(
      fx.baseFlags(["--apply", "--path", target]),
      true,
      fx.env,
      fx.baseOverrides({
        onBeforeRemove: () => {
          writeFileSync(join(target, "untracked-last-second.txt"), "keep\n");
        },
      }),
    );
    assert.equal(res.rows.length, 1);
    const row = first(res.rows);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "remove-failed");
    assert.equal(reasonExit(row.reason, row.mutated), 1);
    assert.ok(
      rowsError(
        res.rows.map((r) =>
          r.mutated === undefined
            ? { reason: r.reason, next: r.next }
            : { reason: r.reason, next: r.next, mutated: r.mutated },
        ),
      ) !== null,
    );
    assert.match(row.next, /swarmready worktree retire /u);
    assert.equal(existsSync(target), true);
  }

  // F19 surviving mutator -> batchHalted: second sibling is immediately halted (batch-halted -> R) and locks released!
  {
    const fx = makeFixture(t);
    const first = fx.addDetached("wt-f19-a");
    const second = fx.addDetached("wt-f19-b");
    const res = await retire(
      fx.baseFlags(["--apply", "--path", first.target, "--path", second.target]),
      true,
      fx.env,
      fx.baseOverrides({
        groupAlive: () => true,
        graceMs: 10,
      }),
    );
    assert.equal(res.rows.length, 2);
    const byPath = new Map(res.rows.map((r) => [r.path, r]));
    const firstRow = byPath.get(first.target);
    const secondRow = byPath.get(second.target);
    assert.ok(firstRow !== undefined);
    assert.ok(secondRow !== undefined);
    assert.equal(firstRow.reason, "remove-failed");
    assert.equal(reasonExit(firstRow.reason, firstRow.mutated), 1);
    assert.equal(secondRow.reason, "batch-halted");
    assert.match(secondRow.next, /swarmready worktree retire /u);
    // Untouched sibling still exists and its admission locks are free!
    assert.equal(existsSync(second.target), true);
    const secondLockState = await probeAdmissionHeld(
      [pathAdmissionKey(fx.common, second.target), adminAdmissionKey(fx.common, second.admin)],
      { lockDir: fx.lockDir },
    );
    assert.equal(secondLockState, "free");
  }

  // Branch 3 (B12 partial-removal orphan): target remains after registration/admin deleted ->
  // run 1 gives remove-failed -> H (exit 1); run 2 (explicit & unfiltered preview) gives recovery-required -> H (exit 1)!
  {
    const fx = makeFixture(t);
    const { target } = fx.addDetached("wt-orphan-b3");
    const res1 = await retire(
      fx.baseFlags(["--apply", "--path", target]),
      true,
      fx.env,
      fx.baseOverrides({
        lstatPath: (p) =>
          p === target
            ? { status: "present", kind: "dir", dev: "1", ino: "2", birthtimeNs: "3" }
            : { status: "missing" },
      }),
    );
    const row1 = first(res1.rows);
    assert.equal(row1.reason, "remove-failed");
    assert.equal(reasonExit(row1.reason, row1.mutated), 1);
    // Recreate an orphan dir at target (simulating partial deletion where git dropped registration & admin).
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "leftover.txt"), "orphan\n");

    const res2Explicit = await retire(
      fx.baseFlags(["--apply", "--path", target]),
      true,
      fx.env,
      fx.baseOverrides(),
    );
    const row2Explicit = first(res2Explicit.rows);
    assert.equal(row2Explicit.reason, "recovery-required");
    assert.equal(reasonExit(row2Explicit.reason), 1);

    const res2Preview = await retire(fx.baseFlags(), true, fx.env, fx.baseOverrides());
    assert.ok(
      res2Preview.rows.some((r) => r.reason === "recovery-required" && r.path === target),
      "unfiltered preview must surface B12 orphan as recovery-required",
    );
  }
});

// =========================================================================
// rev662-r1 B1: stall witness respects lockDir/env.env.XDG_STATE_HOME over process.env
// and maps StalledWitnessError to admission-unavailable / inspection-timeout preserving diagnostic
// =========================================================================
void test("rev662-r1 B1: lockDir and env.env.XDG_STATE_HOME override /tmp process.env.XDG_STATE_HOME and preserve witness diagnostics", async (t) => {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-b1-tmp");
  const prevXdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = "/tmp/swarmready-b1-tmp-test";
  try {
    // 1. lockDir + env.env.XDG_STATE_HOME outside /tmp must override process.env.XDG_STATE_HOME=/tmp/...
    const res = await retire(
      fx.baseFlags(["--apply", "--path", target]),
      true,
      fx.env,
      fx.baseOverrides(),
    );
    assert.equal(first(res.rows).verdict, "retired", JSON.stringify(res.rows));
    assert.equal(existsSync(target), false);

    // 2. Also without overrides.lockDir: env.env.XDG_STATE_HOME alone must override process.env.XDG_STATE_HOME=/tmp/...
    const wt2 = fx.addDetached("wt-b1-env-only");
    const envOnlyOverrides = fx.baseOverrides();
    const { lockDir: _dropLockDir, ...withoutLockDir } = envOnlyOverrides;
    const resEnv = await retire(
      fx.baseFlags(["--apply", "--path", wt2.target]),
      true,
      fx.env,
      withoutLockDir,
    );
    assert.equal(first(resEnv.rows).verdict, "retired", JSON.stringify(resEnv.rows));
    assert.equal(existsSync(wt2.target), false);
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
  }

  // 3. Unusable witness/flock/mountinfo (witnessPath === undefined) -> admission-unavailable (never discovery-failed), preserving diagnostic.
  const wt3 = fx.addDetached("wt-b1-unusable");
  const unavailDiag = "Stall witness directory or flock is unavailable.";
  const unavailRes = await retire(
    fx.baseFlags(["--apply", "--path", wt3.target]),
    true,
    fx.env,
    fx.baseOverrides({
      stallWitness: {
        probeStalled: () => Promise.resolve("unknown"),
        gcStaleActive: () => Promise.resolve(),
        handleTimeout: () => Promise.resolve(),
        wrapHelper: () =>
          Promise.reject(new StalledWitnessError("path-abc", undefined, unavailDiag)),
      },
    }),
  );
  const unavailRow = first(unavailRes.rows);
  assert.equal(unavailRow.verdict, "keep");
  assert.equal(unavailRow.reason, "admission-unavailable");
  assert.equal(unavailRow.diagnostic, unavailDiag);
  assert.equal(unavailRow.message?.includes(unavailDiag), true, unavailRow.message);

  // 4. Stalled witness (witnessPath !== undefined) -> inspection-timeout (never discovery-failed), preserving diagnostic.
  const stalledPath = join(fx.lockDir, "witness", "stalled-path-abc.lock");
  const stalledDiag = "fuser -v " + stalledPath;
  const stalledRes = await retire(
    fx.baseFlags(["--apply", "--path", wt3.target]),
    true,
    fx.env,
    fx.baseOverrides({
      stallWitness: {
        probeStalled: () => Promise.resolve("stalled"),
        gcStaleActive: () => Promise.resolve(),
        handleTimeout: () => Promise.resolve(),
        wrapHelper: () =>
          Promise.reject(new StalledWitnessError("path-abc", stalledPath, stalledDiag)),
      },
    }),
  );
  const stalledRow = first(stalledRes.rows);
  assert.equal(stalledRow.verdict, "keep");
  assert.equal(stalledRow.reason, "inspection-timeout");
  assert.equal(stalledRow.diagnostic, stalledDiag);
  assert.equal(stalledRow.message?.includes(stalledDiag), true, stalledRow.message);
});

// =========================================================================
// rev662-r1 F6: containers: "none" skips runtimeSockets() / containerMounts()
// =========================================================================
void test("rev662-r1 F6: containers none actually skips container runtime socket queries and emits skipped-by-config", async (t) => {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-f6-containers");
  const sockPath = join(fx.root, "docker.sock");
  let socketRequests = 0;
  const server = createServer((req, res) => {
    socketRequests++;
    res.setHeader("content-type", "application/json");
    if (req.url === "/containers/json") {
      res.end(JSON.stringify([{ Id: "c1" }]));
      return;
    }
    if (req.url === "/containers/c1/json") {
      res.end(JSON.stringify({ Mounts: [{ Type: "bind", Source: target }] }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const userCfg = join(fx.configDir, "worktree.json");
  writeFileSync(userCfg, JSON.stringify({ retire: "advise", containers: "none" }) + "\n", {
    mode: 0o600,
  });

  const prevDockerHost = process.env.DOCKER_HOST;
  process.env.DOCKER_HOST = "unix://" + sockPath;
  try {
    // Pass real processMount (no processSource mock, only reading host mountinfo) to exercise observation.ts!
    const overrides = fx.baseOverrides();
    const { processMount: _dropMockPM, ...realMountOverrides } = overrides;
    const res = await retire(
      fx.baseFlags(["--user-config", userCfg]),
      true,
      fx.env,
      realMountOverrides,
    );
    const row = res.rows.find((r) => r.path === target);
    assert.ok(row !== undefined, JSON.stringify(res.rows));
    assert.equal(row.container_inspection, "skipped-by-config");
    assert.notEqual(
      row.reason,
      "container-mount",
      "containers: none must skip container runtime sockets",
    );
    assert.equal(socketRequests, 0, "containers: none must make 0 container socket requests");
  } finally {
    if (prevDockerHost === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = prevDockerHost;
  }
});

// =========================================================================
// rev662-r1 F7: buildCandidateItem !pinRes.ok early Keep, Step 4.1 !== true, and haltState before Pass 2
// =========================================================================
void test("rev662-r1 F7: !pinRes.ok returns early Keep, Step 4.1 rejects unset autoRetireEnabled, and Step 3 halt aborts Pass 2", async (t) => {
  // 1. buildCandidateItem returns early Keep row on !pinRes.ok (missing .git file) without entering Step 2.5/4/6.
  {
    const fx = makeFixture(t);
    const { target } = fx.addDetached("wt-f7-nopins");
    let step3Ran = false;
    let deletedGitFile = false;
    const basePM = idleProcessMount();
    const res = await retire(
      fx.baseFlags(["--apply", "--path", target]),
      true,
      fx.env,
      fx.baseOverrides({
        stallWitness: {
          probeStalled: () => Promise.resolve("clear"),
          gcStaleActive: () => Promise.resolve(),
          handleTimeout: () => Promise.resolve(),
          wrapHelper: async (scope, run) => {
            if (scope.startsWith("repo-") && !deletedGitFile) {
              deletedGitFile = true;
              rmSync(join(target, ".git"), { force: true });
            }
            return run();
          },
        },
        processMount: {
          ...basePM,
          scanBatchWithSnapshot: (...args) => {
            step3Ran = true;
            return basePM.scanBatchWithSnapshot(...args);
          },
        },
      }),
    );
    const row = first(res.rows);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "checkout-changed");
    assert.equal(step3Ran, false, "buildCandidateItem !pinRes.ok must return early before Step 3");
  }

  // 2. Step 4.1 under --mode auto rejects mid-run unset autoRetireEnabled (not just explicit false).
  {
    const fx = makeFixture(t);
    const { target } = fx.addDetached("wt-f7-auto-unset");
    const userCfg = join(fx.configDir, "worktree.json");
    writeFileSync(userCfg, JSON.stringify({ retire: "auto", autoRetireEnabled: true }) + "\n", {
      mode: 0o600,
    });
    const basePM = idleProcessMount();
    let scanCalls = 0;
    let beforeSealCalled = false;
    const flipOnStep3PM: typeof basePM = {
      ...basePM,
      scanBatchWithSnapshot: async (candidates, allowlist) => {
        scanCalls++;
        if (scanCalls === 1) {
          // Remove autoRetireEnabled key (undefined, not false!)
          writeFileSync(userCfg, JSON.stringify({ retire: "advise" }) + "\n", { mode: 0o600 });
        }
        return basePM.scanBatchWithSnapshot(candidates, allowlist);
      },
    };
    const res = await retire(
      fx.baseFlags(["--mode", "auto", "--path", target, "--user-config", userCfg]),
      true,
      fx.env,
      fx.baseOverrides({
        processMount: flipOnStep3PM,
        onBeforeSeal: () => {
          beforeSealCalled = true;
        },
      }),
    );
    const row = first(res.rows);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "unverified-policy");
    assert.equal(scanCalls, 1, "Step 4.1 must stop before Step 5 when autoRetireEnabled is unset");
    assert.equal(beforeSealCalled, false);
    assert.equal(existsSync(target), true);
  }

  // 3. When Step 2.5 sets haltState.halted and remaining Pass 1 candidates fail Step 3 (step4Candidates.length === 0),
  // Pass 2 contended groups must immediately receive batch-halted instead of waiting for admitBudgetMs.
  {
    const fx = makeFixture(t);
    const wt2 = fx.addDetached("wt-f7-halt-0-dirty");
    const wt1 = fx.addDetached("wt-f7-halt-1-recfail");
    const wt3 = fx.addDetached("wt-f7-halt-2-pass2");
    // wt1 has an intact Branch 1 dispatch record -> Step 2.5 tries to write aborted terminal record -> fails with record-failed when journalDir is 0500!
    const pin1 = await captureCheckoutPins(utf8PathBytes(wt1.target), utf8PathBytes(wt1.admin));
    assert.equal(pin1.ok, true);
    const disp1 = createDispatchRecord({
      commonBytes: utf8PathBytes(fx.common),
      canonicalTargetBytes: utf8PathBytes(wt1.target),
      rawTargetBytes: utf8PathBytes(wt1.target),
      canonicalAdminBytes: utf8PathBytes(wt1.admin),
      branch: null,
      headOid: fx.head,
      pins: pin1.pins,
    });
    assert.equal(writeDispatchRecord(fx.journalDir, disp1).ok, true);
    // wt2 is dirty -> survives Step 2.5, fails Step 3 -> step4Candidates.length === 0!
    writeFileSync(join(wt2.target, "README.md"), "dirty-wt2\n");
    // Hold lock on wt3 so wt3 is contended for Pass 2!
    const adm = createLinuxAdmissionProvider({ lockDir: fx.lockDir });
    const hold3 = await adm.acquire(
      [pathAdmissionKey(fx.common, wt3.target), adminAdmissionKey(fx.common, wt3.admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold3);
    // Block only wt1's aborted terminal record write (EISDIR on rename) while keeping repo journal dir 0700
    // so wt2 passes Step 2.5 ("clear") into Step 3, wt1 fails Step 2.5 with record-failed (haltState.halted = true),
    // wt2 fails Step 3 with tracked-edits (step4Candidates.length === 0), and Pass 2 contender wt3 halts immediately!
    const blockedAbortedPath = terminalRecordPath(
      fx.journalDir,
      utf8PathBytes(fx.common),
      utf8PathBytes(wt1.target),
      "aborted",
    );
    mkdirSync(blockedAbortedPath, { recursive: true, mode: 0o700 });
    writeFileSync(join(blockedAbortedPath, "blocker"), "x");
    try {
      const res = await retire(
        fx.baseFlags(["--apply", "--path", wt2.target, "--path", wt1.target, "--path", wt3.target]),
        true,
        fx.env,
        fx.baseOverrides({ admitBudgetMs: 3000 }),
      );
      const byPath = new Map(res.rows.map((r) => [r.path, r]));
      assert.equal(byPath.get(wt1.target)?.reason, "record-failed");
      assert.equal(byPath.get(wt2.target)?.reason, "tracked-edits");
      assert.equal(
        byPath.get(wt3.target)?.reason,
        "batch-halted",
        "Pass 2 contender must receive batch-halted immediately, not admission-timeout",
      );
    } finally {
      rmSync(blockedAbortedPath, { recursive: true, force: true });
      await adm.release(hold3);
    }
  }
});

for (const change of ["", "writable", "config"])
  void test(
    "WL-process-container-revalidation read-only exception at removal, changed=" + String(change),
    async (t) => {
      const fx = makeFixture(t);
      const { target } = fx.addDetached("wt-scoped");
      const socket = join(fx.root, "runtime.sock");
      const config = join(fx.configDir, "worktree.json");
      writeFileSync(
        config,
        JSON.stringify({
          containerMountAllowlist: [
            { source: "/", destination: "/host", image: "prom/node-exporter", readOnly: true },
          ],
        }),
        { mode: 0o600 },
      );
      let writable = false;
      const server = createServer((req, res) =>
        res.end(
          JSON.stringify(
            req.url === "/containers/json"
              ? [{ Id: "c1", Image: "prom/node-exporter", Names: ["/metrics"] }]
              : { Mounts: [{ Type: "bind", Source: "/", Destination: "/host", RW: writable }] },
          ),
        ),
      );
      await new Promise<void>((resolve) => server.listen(socket, resolve));
      t.after(() => server.close());
      const idle = idleProcessMount();
      const result = await retire(
        fx.baseFlags(["--apply", "--path", target, "--user-config", config]),
        true,
        fx.env,
        fx.baseOverrides({
          processMount: {
            ...idle,
            async scanBatchWithSnapshot(candidates, allow, options) {
              const scan = await idle.scanBatchWithSnapshot(candidates, allow);
              const mounts = await containerMounts(
                [socket],
                undefined,
                options?.containerMountAllowlist,
              );
              return {
                ...scan,
                view: {
                  ...scan.view,
                  match(path) {
                    return {
                      active: false,
                      exposed: mounts(path),
                      container: mounts(path),
                      containerMounts: mounts.matches([path]),
                    };
                  },
                },
              };
            },
          },
          onBeforeRemove() {
            writable = change === "writable";
            if (change === "config") writeFileSync(config, "{}");
          },
        }),
      );
      const row = first(result.rows);
      assert.equal(row.reason, change ? "container-mount" : "retired", JSON.stringify(row));
      if (change) assert.match(row.next, change === "config" ? /"ro"/u : /"rw"/u);
      assert.equal(existsSync(target), Boolean(change));
    },
  );

// Exercise Darwin selector handling with the fixture's Linux inspection providers.
for (const platform of ["linux", "darwin"] as const)
  void test(
    "initial classifier timeout keeps a checkout even when eligibility later passes on " + platform,
    async (t) => {
      const fx = makeFixture(t);
      const { target } = fx.addDetached("wt-classifier");
      const parsed = parseRetireArgs(
        fx.baseFlags([
          "--apply",
          "--path",
          target,
          ...(platform === "darwin" ? ["--process-visibility", "same-uid-visible"] : []),
        ]),
        fx.env.cwd,
        platform,
      );
      let lookups = 0;
      parsed.options.identityLookup = (data) => {
        if (++lookups > 1) return lookupIdentities(data, gitProgram() ?? null);
        return {
          status: 0,
          signal: null,
          error: undefined,
          stderr: Buffer.alloc(0),
          stdout: Buffer.from(
            "SR1 BEGIN 0\nSR1 TIMEOUT 0 " + Buffer.from(fx.repo).toString("hex") + "\nSR1 END 1\n",
          ),
        };
      };
      const request = {
        parsed,
        env: {
          ...fx.env,
          env: { ...fx.env.env, AGENT_EVIDENCE_ROOT_WITHIN: fx.root },
        },
        json: true,
      };
      const result = await executeRetire({ ...request, overrides: fx.baseOverrides() });
      const row = first(result.rows);
      assert.equal(lookups, 2);
      assert.equal(row.verdict, "keep");
      assert.ok(existsSync(target));
      assert.equal(row.reason, "inspection-timeout");
      assert.equal(reasonExit(row.reason), 0);
      assert.ok(row.next.includes("--apply --path " + target));
      if (platform === "darwin") {
        assert.match(row.next, /--process-visibility same-uid-visible/u);
        rmSync(join(target, ".git"));
        const missing = await executeRetire({ ...request, overrides: fx.baseOverrides() });
        assert.equal(first(missing.rows).reason, "platform-unsupported");
      }
    },
  );
