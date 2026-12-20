import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { execFileSync } from "../test/worktree-process.ts";
import {
  acquireResourcePool,
  adminAdmissionKey,
  createLinuxAdmissionProvider,
  pathAdmissionKey,
  resourcePoolAdmissionKey,
} from "./admission.ts";
import { emptyOptions } from "./gate.ts";
import { inventoryWithResources } from "./inventory.ts";
import { utf8PathBytes } from "./journal.ts";
import {
  computeClosePlanSha256,
  executeResourceReleaseWithHook,
  type ClosePlan,
} from "./release.ts";
import {
  computeCheckoutId,
  listProjectResources,
  writeResourceRecord,
  type CheckoutIdentity,
  type ResourceOwnerRecord,
} from "./resource-registry.ts";
import { loadSetupConfig, parseSetupConfig, type ReleaseHookConfig } from "./setup-config.ts";
import { runWorktreeSetup } from "./setup.ts";

const repoRoot = join(import.meta.dirname, "..", "..", "..", "..");
const committedSampleConfigPath = join(repoRoot, "docs", "examples", "worktree-setup.config.json");

function makeWorkDir(t: TestContext, prefix: string): string {
  const base =
    process.env.XDG_STATE_HOME !== undefined &&
    process.env.XDG_STATE_HOME !== "" &&
    !process.env.XDG_STATE_HOME.startsWith("/tmp")
      ? process.env.XDG_STATE_HOME
      : join(homedir(), ".local", "state");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = realpathSync(mkdtempSync(join(base, prefix)));
  t.after(() => {
    const restore = (p: string) => {
      try {
        const st = lstatSync(p);
        if (st.isDirectory()) {
          chmodSync(p, 0o700);
          for (const name of readdirSync(p)) restore(join(p, name));
        }
      } catch {
        // Ignore cleanup errors.
      }
    };
    restore(dir);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function isolatedGitEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    AGENT_EVIDENCE_ROOT_WITHIN: home,
    XDG_STATE_HOME: join(home, "state"),
    XDG_CONFIG_HOME: join(home, "config"),
    TMPDIR: "/tmp",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "fixture@localhost",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "fixture@localhost",
  };
}

function makeNodeHook(scriptBody: string, timeoutMs = 5000): ReleaseHookConfig {
  return {
    command: [process.execPath, "-e", scriptBody],
    outputFormat: "json",
    timeoutMs,
  };
}

function initTempGitRepo(t: TestContext, prefix: string) {
  const root = makeWorkDir(t, prefix);
  const home = join(root, "home");
  const stateHome = join(home, "state");
  const configHome = join(home, "config");
  const lockDir = join(root, "locks");
  const journalDir = join(root, "journal");
  const primary = join(root, "primary");
  for (const d of [home, stateHome, configHome, lockDir, journalDir, primary]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  const env = isolatedGitEnv(home);
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, {
      cwd,
      env: { ...env, AGENT_EVIDENCE_ROOT_WITHIN: home },
      stdio: ["ignore", "pipe", "pipe"],
    })
      .toString("utf8")
      .trim();

  git(primary, "init", "-b", "main");
  writeFileSync(join(primary, "README.md"), "# sample-app\n");
  writeFileSync(join(primary, "package.json"), '{"name":"sample-app","version":"1.0.0"}\n');
  writeFileSync(join(primary, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  mkdirSync(join(primary, "scripts"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(primary, "scripts", "worktree-install.mjs"),
    [
      'import { mkdirSync, appendFileSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'const marker = join(process.cwd(), "node_modules");',
      "mkdirSync(marker, { recursive: true, mode: 0o700 });",
      'writeFileSync(join(marker, ".installed"), JSON.stringify(process.argv.slice(2)) + "\\n");',
      "const logPath = process.env.SAMPLE_INSTALL_LOG;",
      'if (logPath) appendFileSync(logPath, process.cwd() + "\\n");',
    ].join("\n") + "\n",
    { mode: 0o700 },
  );
  git(primary, "add", ".");
  git(primary, "commit", "-m", "initial commit");
  const common = realpathSync(
    git(primary, "rev-parse", "--path-format=absolute", "--git-common-dir"),
  );
  return { root, home, stateHome, configHome, lockDir, journalDir, primary, common, env, git };
}

void test("WL-setup-dispatch: committed docs/examples/worktree-setup.config.json loads cleanly and drives runWorktreeSetup end-to-end", async (t) => {
  const { root, home, stateHome, primary, env, git } = initTempGitRepo(t, "w7-4b-setup-");

  // Read the ACTUAL committed sample config without mutating it.
  const committedBytes = readFileSync(committedSampleConfigPath);
  const parsedRaw = parseSetupConfig(JSON.parse(committedBytes.toString("utf8")), {
    configPath: committedSampleConfigPath,
  });
  assert.equal(parsedRaw.ok, true, parsedRaw.ok ? "" : parsedRaw.detail);
  assert.equal(parsedRaw.config.version, 1);
  assert.equal(parsedRaw.config.projectId, "sample-app");
  assert.ok(parsedRaw.config.retire?.releaseHook?.outputFormat === "json");
  assert.ok(parsedRaw.config.profile?.allocate === "on-demand");

  // Materialize exact committed bytes with 0600 permissions so loadSetupConfig passes
  // regardless of git checkout umask (0002 vs 0022), without altering a single byte.
  const cfgCopyPath = join(root, "worktree-setup.config.json");
  writeFileSync(cfgCopyPath, committedBytes, { mode: 0o600 });
  const loaded = loadSetupConfig(cfgCopyPath);
  assert.equal(loaded.ok, true, loaded.ok ? "" : loaded.detail);
  assert.deepEqual(loaded.config, parsedRaw.config);

  // Seed primary-only local files, merge tree, symlink, and excluded owner records.
  writeFileSync(join(primary, ".env.local"), "API_TOKEN=primary-fixture\n", { mode: 0o600 });
  mkdirSync(join(primary, "config"), { recursive: true, mode: 0o700 });
  writeFileSync(join(primary, "config", "local-defaults.json"), '{"mode":"primary"}\n', {
    mode: 0o600,
  });
  mkdirSync(join(primary, ".worktree", "notes"), { recursive: true, mode: 0o700 });
  mkdirSync(join(primary, ".worktree", "records"), { recursive: true, mode: 0o700 });
  writeFileSync(join(primary, ".worktree", "notes", "shared.txt"), "SHARED_NOTE\n", {
    mode: 0o600,
  });
  symlinkSync("notes/shared.txt", join(primary, ".worktree", "shared-link"));
  writeFileSync(join(primary, ".worktree", "records", "owner.json"), '{"owner":"primary"}\n', {
    mode: 0o600,
  });
  writeFileSync(join(primary, ".worktree", "ephemeral.secret"), "DO_NOT_COPY\n", { mode: 0o600 });

  // Create two linked checkouts (create + attach equivalents).
  const wtCreate = join(root, "wt-create");
  const wtAttach = join(root, "wt-attach");
  git(primary, "worktree", "add", "-b", "feat/create", wtCreate);
  git(primary, "worktree", "add", "-b", "feat/attach", wtAttach);

  // Pre-seed local edit & stale overwrite target on wtCreate.
  writeFileSync(join(wtCreate, ".env.local"), "API_TOKEN=local-preserved\n", { mode: 0o600 });
  mkdirSync(join(wtCreate, "config"), { recursive: true, mode: 0o700 });
  writeFileSync(join(wtCreate, "config", "local-defaults.json"), '{"mode":"stale"}\n', {
    mode: 0o600,
  });

  const installLog = join(root, "install-runs.log");
  const setupEnv: NodeJS.ProcessEnv = { ...env, SAMPLE_INSTALL_LOG: installLog };

  const resCreate = await runWorktreeSetup({
    configPath: cfgCopyPath,
    target: wtCreate,
    env: { ...setupEnv, AGENT_EVIDENCE_ROOT_WITHIN: home },
    stateHome,
  });
  assert.equal(resCreate.ok, true, resCreate.detail ?? resCreate.reason ?? "setup failed");
  assert.equal(readFileSync(join(wtCreate, ".env.local"), "utf8"), "API_TOKEN=local-preserved\n");
  assert.equal(
    readFileSync(join(wtCreate, "config", "local-defaults.json"), "utf8"),
    '{"mode":"primary"}\n',
  );
  assert.equal(
    readFileSync(join(wtCreate, ".worktree", "notes", "shared.txt"), "utf8"),
    "SHARED_NOTE\n",
  );
  assert.equal(readlinkSync(join(wtCreate, ".worktree", "shared-link")), "notes/shared.txt");
  assert.equal(existsSync(join(wtCreate, ".worktree", "records")), false);
  assert.equal(existsSync(join(wtCreate, ".worktree", "ephemeral.secret")), false);
  assert.equal(existsSync(join(wtCreate, "node_modules", ".installed")), true);

  // Second run on wtCreate must skip install via fresh fingerprint.
  const checkCreate = await runWorktreeSetup({
    configPath: cfgCopyPath,
    target: wtCreate,
    check: true,
    env: { ...setupEnv, AGENT_EVIDENCE_ROOT_WITHIN: home },
    stateHome,
  });
  assert.equal(checkCreate.ok, true, checkCreate.detail ?? checkCreate.reason ?? "check failed");

  const resAttach = await runWorktreeSetup({
    configPath: cfgCopyPath,
    target: wtAttach,
    source: primary,
    env: { ...setupEnv, AGENT_EVIDENCE_ROOT_WITHIN: home },
    stateHome,
  });
  assert.equal(resAttach.ok, true, resAttach.detail ?? resAttach.reason ?? "attach setup failed");
  assert.equal(readFileSync(join(wtAttach, ".env.local"), "utf8"), "API_TOKEN=primary-fixture\n");
  assert.equal(
    readFileSync(join(wtAttach, "config", "local-defaults.json"), "utf8"),
    '{"mode":"primary"}\n',
  );
  assert.equal(existsSync(join(wtAttach, ".worktree", "records")), false);
  assert.equal(existsSync(join(wtAttach, ".worktree", "ephemeral.secret")), false);

  // Verify install ran exactly once per checkout and committed example file is unchanged.
  const runs = readFileSync(installLog, "utf8").trim().split("\n");
  assert.equal(runs.length, 2);
  assert.deepEqual(readFileSync(committedSampleConfigPath), committedBytes);
});

void test("WL-owned-resource-release: release.ts + release-hook.ts with real held admission releases by default and retains owner record on preserveVolumes or lost admission", async (t) => {
  const { root, stateHome, configHome, lockDir, journalDir, primary, common, git } =
    initTempGitRepo(t, "w7-4b-owned-");
  const wt = join(root, "wt-owned");
  git(primary, "worktree", "add", "-b", "feat/owned", wt);
  const canonicalTarget = realpathSync(wt);
  const adminDir = realpathSync(git(wt, "rev-parse", "--path-format=absolute", "--git-dir"));
  const userConfigPath = join(configHome, "retire.json");
  writeFileSync(userConfigPath, JSON.stringify({ enabled: true }) + "\n", { mode: 0o600 });

  const checkoutId = computeCheckoutId(canonicalTarget, common);
  const identity: CheckoutIdentity = {
    projectId: "sample-app",
    checkoutId,
    repoCommon: common,
    canonicalTarget,
    adminDir,
  };
  const ownerRecord: ResourceOwnerRecord = {
    version: 1,
    projectId: "sample-app",
    checkoutId,
    repoCommon: common,
    canonicalTarget,
    adminDir,
    slot: 1,
    ports: { api: 4101, web: 5101 },
    configDigest: "a".repeat(64),
    status: "active",
    createdAt: "2026-12-19T10:00:00.000Z",
    updatedAt: "2026-12-19T10:00:00.000Z",
    allocatedBy: "worktree-resource",
  };
  const written = writeResourceRecord({ stateRoot: stateHome, record: ownerRecord });
  assert.equal(written.ok, true, written.ok ? "" : written.detail);

  const plan: ClosePlan = {
    ownerTarget: canonicalTarget,
    steps: [
      { id: "stop-container", ownerTarget: canonicalTarget },
      { id: "remove-volume", ownerTarget: canonicalTarget },
      { id: "release-ports", ownerTarget: canonicalTarget },
    ],
  };
  const planSha256 = computeClosePlanSha256(plan);

  const hook = makeNodeHook(`
    const fs = require("node:fs");
    const req = JSON.parse(fs.readFileSync(0, "utf8"));
    const steps = req.outstandingStepIds.map((id) =>
      id === "remove-volume" && req.preserveVolumes
        ? { id, status: "preserved by policy", detail: "volume retained" }
        : { id, status: "completed", detail: "released " + id }
    );
    const preserved = steps.some((s) => s.status === "preserved by policy");
    process.stdout.write(JSON.stringify({
      schema: 1,
      planSha256: req.planSha256,
      status: preserved ? "preserved-by-policy" : "released",
      steps,
      remainingStepIds: [],
    }) + "\\n");
  `);

  const provider = createLinuxAdmissionProvider({ lockDir });
  const commonBytes = utf8PathBytes(common);
  const hold = await provider.acquire(
    [pathAdmissionKey(commonBytes, canonicalTarget), adminAdmissionKey(commonBytes, adminDir)],
    "exclusive",
    performance.now() + 5000,
  );
  assert.ok(hold !== undefined, "expected exclusive admission hold");
  const poolAcquire = await acquireResourcePool(
    provider,
    resourcePoolAdmissionKey(commonBytes, "sample-app-pool"),
  );
  assert.equal(poolAcquire.ok, true);
  await provider.release(poolAcquire.hold);

  const commands = {
    releaseRetry: "swarmready worktree retire --config sample.json --retry-release",
    inspectResource: "swarmready worktree resource inspect --config sample.json",
  };

  try {
    // 1. Default preserveVolumes: false -> released, retainOwnerRecord: false.
    const released = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: provider,
      hold,
      journalDir,
      userConfigPath,
      attemptId: "owned-default",
      plan,
      expectedPlanSha256: planSha256,
      hook,
      identity,
      preserveVolumes: false,
      ownerRecord,
      hasLiveOwnership: () => true,
      commands,
      retryCommand: commands.releaseRetry,
      recoveryCommand: commands.inspectResource,
    });
    assert.equal(released.ok, true, released.ok ? "" : (released.diagnostic ?? released.reason));
    assert.equal(released.status, "released");
    assert.equal(released.retainOwnerRecord, false);
    assert.equal(released.planSha256, planSha256);
    assert.equal(existsSync(released.receiptPath), true);
    assert.deepEqual(
      released.receipts.map((r) => [r.id, r.status]),
      [
        ["stop-container", "completed"],
        ["remove-volume", "completed"],
        ["release-ports", "completed"],
      ],
    );

    // 2. Explicit preserveVolumes: true -> preserved-by-policy, retainOwnerRecord: true.
    const preserved = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: provider,
      hold,
      journalDir,
      userConfigPath,
      attemptId: "owned-preserve",
      plan,
      expectedPlanSha256: planSha256,
      hook,
      identity,
      preserveVolumes: true,
      ownerRecord,
      hasLiveOwnership: () => true,
      commands,
      retryCommand: commands.releaseRetry,
      recoveryCommand: commands.inspectResource,
    });
    assert.equal(
      preserved.ok,
      true,
      preserved.ok ? "" : (preserved.diagnostic ?? preserved.reason),
    );
    assert.equal(preserved.status, "preserved-by-policy");
    assert.equal(preserved.retainOwnerRecord, true);
    assert.equal(preserved.nextOwnerStatus, "preserved-by-policy");
    assert.deepEqual(
      preserved.receipts.map((r) => [r.id, r.status]),
      [
        ["stop-container", "completed"],
        ["remove-volume", "preserved by policy"],
        ["release-ports", "completed"],
      ],
    );

    // 3. Digest mismatch fails closed with retainOwnerRecord: true before invoking hook.
    const badDigest = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: provider,
      hold,
      journalDir,
      userConfigPath,
      attemptId: "owned-bad-digest",
      plan,
      expectedPlanSha256: "f".repeat(64),
      hook,
      identity,
      preserveVolumes: false,
      ownerRecord,
      commands,
      retryCommand: commands.releaseRetry,
      recoveryCommand: commands.inspectResource,
    });
    assert.equal(badDigest.ok, false);
    assert.equal(badDigest.reason, "release-plan-invalid");
    assert.equal(badDigest.retainOwnerRecord, true);
  } finally {
    await provider.release(hold);
  }

  // 4. Released admission hold fails closed with admission-lost and retainOwnerRecord: true.
  const lostHold = await executeResourceReleaseWithHook({
    common,
    target: canonicalTarget,
    admin: adminDir,
    admission: provider,
    hold,
    journalDir,
    userConfigPath,
    attemptId: "owned-lost-hold",
    plan,
    expectedPlanSha256: planSha256,
    hook,
    identity,
    preserveVolumes: false,
    ownerRecord,
    commands,
    retryCommand: commands.releaseRetry,
    recoveryCommand: commands.inspectResource,
  });
  assert.equal(lostHold.ok, false);
  assert.equal(lostHold.reason, "admission-lost");
  assert.equal(lostHold.retainOwnerRecord, true);
});

void test("WL-incomplete-resource-release: partial failure persists completed receipt and resumable retry runs only remaining step", async (t) => {
  const { root, stateHome, configHome, lockDir, journalDir, primary, common, git } =
    initTempGitRepo(t, "w7-4b-incomplete-");
  const wt = join(root, "wt-partial");
  git(primary, "worktree", "add", "-b", "feat/partial", wt);
  const canonicalTarget = realpathSync(wt);
  const adminDir = realpathSync(git(wt, "rev-parse", "--path-format=absolute", "--git-dir"));
  const userConfigPath = join(configHome, "retire.json");
  writeFileSync(userConfigPath, JSON.stringify({ enabled: true }) + "\n", { mode: 0o600 });

  const checkoutId = computeCheckoutId(canonicalTarget, common);
  const identity: CheckoutIdentity = {
    projectId: "sample-app",
    checkoutId,
    repoCommon: common,
    canonicalTarget,
    adminDir,
  };
  const ownerRecord: ResourceOwnerRecord = {
    version: 1,
    projectId: "sample-app",
    checkoutId,
    repoCommon: common,
    canonicalTarget,
    adminDir,
    slot: 2,
    ports: { api: 4102, web: 5102 },
    configDigest: "b".repeat(64),
    status: "active",
    createdAt: "2026-12-19T10:00:00.000Z",
    updatedAt: "2026-12-19T10:00:00.000Z",
    allocatedBy: "worktree-resource",
  };
  assert.equal(writeResourceRecord({ stateRoot: stateHome, record: ownerRecord }).ok, true);

  const plan: ClosePlan = {
    ownerTarget: canonicalTarget,
    steps: [
      { id: "stop-container", ownerTarget: canonicalTarget },
      { id: "remove-volume", ownerTarget: canonicalTarget },
    ],
  };
  const planSha256 = computeClosePlanSha256(plan);

  const execLogPath = join(root, "executed-steps.log");
  const attemptMarker = join(root, "attempt-count.txt");
  const hook = makeNodeHook(`
    const fs = require("node:fs");
    const req = JSON.parse(fs.readFileSync(0, "utf8"));
    for (const id of req.outstandingStepIds) {
      fs.appendFileSync(${JSON.stringify(execLogPath)}, id + "\\n");
    }
    const prev = fs.existsSync(${JSON.stringify(attemptMarker)})
      ? Number(fs.readFileSync(${JSON.stringify(attemptMarker)}, "utf8"))
      : 0;
    const count = prev + 1;
    fs.writeFileSync(${JSON.stringify(attemptMarker)}, String(count));
    if (count === 1) {
      process.stdout.write(JSON.stringify({
        schema: 1,
        planSha256: req.planSha256,
        status: "retryable-failure",
        retryable: true,
        steps: [
          { id: "stop-container", status: "completed", detail: "container stopped" },
          { id: "remove-volume", status: "blocked", detail: "volume busy" },
        ],
        remainingStepIds: ["remove-volume"],
      }) + "\\n");
    } else {
      const steps = req.outstandingStepIds.map((id) => ({ id, status: "completed", detail: "done" }));
      process.stdout.write(JSON.stringify({
        schema: 1,
        planSha256: req.planSha256,
        status: "released",
        steps,
        remainingStepIds: [],
      }) + "\\n");
    }
  `);

  const provider = createLinuxAdmissionProvider({ lockDir });
  const commonBytes = utf8PathBytes(common);
  const hold = await provider.acquire(
    [pathAdmissionKey(commonBytes, canonicalTarget), adminAdmissionKey(commonBytes, adminDir)],
    "exclusive",
    performance.now() + 5000,
  );
  assert.ok(hold !== undefined);

  const commands = {
    releaseRetry: "swarmready worktree retire --config sample.json --retry-release",
    inspectResource: "swarmready worktree resource inspect --config sample.json",
  };

  try {
    // Attempt 1: partial failure persists completed + blocked receipts, retains owner record.
    const first = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: provider,
      hold,
      journalDir,
      userConfigPath,
      attemptId: "resume-attempt-1",
      plan,
      expectedPlanSha256: planSha256,
      hook,
      identity,
      preserveVolumes: false,
      ownerRecord,
      hasLiveOwnership: () => true,
      commands,
      retryCommand: commands.releaseRetry,
      recoveryCommand: commands.inspectResource,
    });
    assert.equal(first.ok, false);
    assert.equal(first.status, "retryable-failure");
    assert.equal(first.reason, "release-failed");
    assert.equal(first.retainOwnerRecord, true);
    assert.deepEqual(first.remainingStepIds, ["remove-volume"]);
    assert.ok(first.receiptPath !== undefined && existsSync(first.receiptPath));
    assert.deepEqual(
      first.receipts.map((r) => [r.id, r.status]),
      [
        ["stop-container", "completed"],
        ["remove-volume", "blocked"],
      ],
    );

    // Attempt 2: resumable retry loads persisted receipts and runs ONLY remove-volume.
    const second = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: provider,
      hold,
      journalDir,
      userConfigPath,
      attemptId: "resume-attempt-1",
      plan,
      expectedPlanSha256: planSha256,
      hook,
      identity,
      preserveVolumes: false,
      ownerRecord,
      hasLiveOwnership: () => true,
      commands,
      retryCommand: commands.releaseRetry,
      recoveryCommand: commands.inspectResource,
    });
    assert.equal(second.ok, true, second.ok ? "" : (second.diagnostic ?? second.reason));
    assert.equal(second.status, "released");
    assert.equal(second.retainOwnerRecord, false);
    assert.deepEqual(
      second.receipts.map((r) => [r.id, r.status]),
      [
        ["stop-container", "completed"],
        ["remove-volume", "completed"],
      ],
    );

    // Verify stop-container was NEVER re-executed on retry.
    const executed = readFileSync(execLogPath, "utf8").trim().split("\n");
    assert.deepEqual(executed, ["stop-container", "remove-volume", "remove-volume"]);
  } finally {
    await provider.release(hold);
  }
});

void test("WL-resource-orphan and WL-prunable-registration: inventoryWithResources joins Git registrations and durable records report-only", async (t) => {
  const { root, stateHome, lockDir, journalDir, primary, common, git } = initTempGitRepo(
    t,
    "w7-4b-inventory-",
  );

  const wtHealthy = join(root, "wt-healthy");
  const wtOrphanRemoved = join(root, "wt-orphan-removed");
  const wtOrphanPreserved = join(root, "wt-orphan-preserved");
  const wtPrunableWithin = join(root, "wt-prunable-within");
  const wtPrunablePast = join(root, "wt-prunable-past");
  const movedAsideDest = join(root, "moved-aside-wt");

  git(primary, "worktree", "add", "-b", "feat/healthy", wtHealthy);
  git(primary, "worktree", "add", "-b", "feat/orphan-removed", wtOrphanRemoved);
  git(primary, "worktree", "add", "-b", "feat/orphan-preserved", wtOrphanPreserved);
  git(primary, "worktree", "add", "-b", "feat/prunable-within", wtPrunableWithin);
  git(primary, "worktree", "add", "-b", "feat/prunable-past", wtPrunablePast);

  const healthyTarget = realpathSync(wtHealthy);
  const healthyAdmin = realpathSync(
    git(wtHealthy, "rev-parse", "--path-format=absolute", "--git-dir"),
  );
  const orphanRemovedTarget = realpathSync(wtOrphanRemoved);
  const orphanRemovedAdmin = realpathSync(
    git(wtOrphanRemoved, "rev-parse", "--path-format=absolute", "--git-dir"),
  );
  const orphanPreservedTarget = realpathSync(wtOrphanPreserved);
  const orphanPreservedAdmin = realpathSync(
    git(wtOrphanPreserved, "rev-parse", "--path-format=absolute", "--git-dir"),
  );
  const prunableWithinTarget = realpathSync(wtPrunableWithin);
  const prunablePastTarget = realpathSync(wtPrunablePast);

  const writeOwner = (
    target: string,
    admin: string,
    slot: number,
    status: "active" | "preserved-by-policy",
  ): ResourceOwnerRecord => {
    const rec: ResourceOwnerRecord = {
      version: 1,
      projectId: "sample-app",
      checkoutId: computeCheckoutId(target, common),
      repoCommon: common,
      canonicalTarget: target,
      adminDir: admin,
      slot,
      ports: { api: 4100 + slot, web: 5100 + slot },
      configDigest: "c".repeat(64),
      status,
      createdAt: "2026-12-19T10:00:00.000Z",
      updatedAt: "2026-12-19T10:00:00.000Z",
      allocatedBy: "worktree-resource",
    };
    const res = writeResourceRecord({ stateRoot: stateHome, record: rec });
    assert.equal(res.ok, true, res.ok ? "" : res.detail);
    return rec;
  };

  const healthyRec = writeOwner(healthyTarget, healthyAdmin, 1, "active");
  const orphanActiveRec = writeOwner(orphanRemovedTarget, orphanRemovedAdmin, 2, "active");
  const orphanPreservedRec = writeOwner(
    orphanPreservedTarget,
    orphanPreservedAdmin,
    3,
    "preserved-by-policy",
  );

  // Create real filesystem/Git states:
  // 1. Remove wtOrphanRemoved checkout AND Git registration while durable active record + running container remain.
  git(primary, "worktree", "remove", "--force", orphanRemovedTarget);
  // 2. Remove wtOrphanPreserved directory while durable preserved-by-policy record remains.
  rmSync(orphanPreservedTarget, { recursive: true, force: true });
  // 3. Move wtPrunableWithin aside (no durable record, within grace).
  renameSync(prunableWithinTarget, movedAsideDest);
  // 4. Remove wtPrunablePast directory (no durable record, past grace).
  rmSync(prunablePastTarget, { recursive: true, force: true });

  const beforeRecords = listProjectResources({ projectId: "sample-app", stateRoot: stateHome });
  assert.equal(beforeRecords.ok, true);
  assert.equal(beforeRecords.records.length, 3);
  const beforePorcelain = git(primary, "worktree", "list", "--porcelain");

  const nowMs = 1_800_000_000_000;
  const graceSeconds = 3600;
  const invOpts = {
    ...emptyOptions(primary, primary),
    journalDir,
    lockDir,
    processes: () => [],
    containersConfig: "none" as const,
  };
  const inspectCmd = "swarmready worktree resource inspect --config sample.json";

  const joined = await inventoryWithResources(invOpts, {
    projectId: "sample-app",
    stateRoot: stateHome,
    containers: [
      {
        id: "ctr-orphan-1",
        projectId: "sample-app",
        checkoutId: orphanActiveRec.checkoutId,
        canonicalTarget: orphanRemovedTarget,
        running: true,
      },
    ],
    evidenceRefs: [],
    missingAtByPath: {
      [prunableWithinTarget]: nowMs - 600_000, // 10 min < 1 h grace
      [prunablePastTarget]: nowMs - 7_200_000, // 2 h >= 1 h grace
    },
    nowMs,
    graceSeconds,
    commands: { inspectResource: inspectCmd },
  });

  // Strictly report-only: zero mutations, zero deletions, zero Git prunes.
  assert.equal(joined.mutated, false);
  assert.equal(joined.reconciliation.mutated, false);
  assert.equal(joined.reconciliation.ok, true);

  // Git verdicts keep every prunable registration with prunable-registration.
  const verdictByPath = new Map(joined.verdicts.map((v) => [v.path, v]));
  assert.equal(verdictByPath.get(prunableWithinTarget)?.verdict, "keep");
  assert.equal(verdictByPath.get(prunableWithinTarget)?.reason, "prunable-registration");
  assert.equal(verdictByPath.get(prunablePastTarget)?.verdict, "keep");
  assert.equal(verdictByPath.get(prunablePastTarget)?.reason, "prunable-registration");

  // Reconciled resource classifications cover healthy, orphan-active, orphan-preserved, within-grace, past-grace.
  const entryByTarget = new Map(joined.reconciliation.entries.map((e) => [e.canonicalTarget, e]));

  const eHealthy = entryByTarget.get(healthyTarget);
  assert.ok(eHealthy !== undefined);
  assert.equal(eHealthy.classification, "healthy");
  assert.equal(eHealthy.checkoutId, healthyRec.checkoutId);

  const eOrphanActive = entryByTarget.get(orphanRemovedTarget);
  assert.ok(eOrphanActive !== undefined);
  assert.equal(eOrphanActive.classification, "orphan-live-resources");
  assert.equal(eOrphanActive.reason, "resource-orphan");
  assert.equal(eOrphanActive.registrationPresent, false);
  assert.equal(eOrphanActive.runningContainerCount, 1);
  assert.equal(eOrphanActive.recordCount, 1);
  assert.ok(eOrphanActive.diagnostic.includes(inspectCmd));

  const eOrphanPreserved = entryByTarget.get(orphanPreservedTarget);
  assert.ok(eOrphanPreserved !== undefined);
  assert.equal(eOrphanPreserved.classification, "orphan-live-resources");
  assert.equal(eOrphanPreserved.reason, "resource-orphan");
  assert.deepEqual(eOrphanPreserved.recordStatuses, ["preserved-by-policy"]);
  assert.equal(eOrphanPreserved.checkoutId, orphanPreservedRec.checkoutId);
  assert.ok(eOrphanPreserved.diagnostic.includes(inspectCmd));

  const eWithin = entryByTarget.get(prunableWithinTarget);
  assert.ok(eWithin !== undefined);
  assert.equal(eWithin.classification, "prunable-within-grace");
  assert.equal(eWithin.reason, "prunable-registration");
  assert.equal(eWithin.prunable, true);

  const ePast = entryByTarget.get(prunablePastTarget);
  assert.ok(ePast !== undefined);
  assert.equal(ePast.classification, "prunable-eligible-review");
  assert.equal(ePast.reason, "prunable-registration");
  assert.equal(ePast.prunable, true);

  // Confirm durable records, Git registrations, and moved-aside checkout directory are completely untouched.
  const afterRecords = listProjectResources({ projectId: "sample-app", stateRoot: stateHome });
  assert.equal(afterRecords.ok, true);
  assert.deepEqual(afterRecords.records, beforeRecords.records);
  assert.equal(git(primary, "worktree", "list", "--porcelain"), beforePorcelain);
  assert.equal(existsSync(movedAsideDest), true);
});
