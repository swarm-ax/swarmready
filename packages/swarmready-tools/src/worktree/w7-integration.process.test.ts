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
import { nodeProgram } from "./git-program.ts";
import { inventoryWithResources } from "./inventory.ts";
import { utf8PathBytes } from "./journal.ts";
import { defaultRunReleaseHookCommand } from "./release-hook.ts";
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
import { superviseProcess } from "./supervise-process.ts";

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

void test("rev683-r1 F1 (concurrency): losing admission during hasLiveOwnership or hook execution fails closed with admission-lost, zero hook execution, and no receipt overwrite", async (t) => {
  const { root, stateHome, configHome, lockDir, journalDir, primary, common, git } =
    initTempGitRepo(t, "w7-4b-r1-f1-");
  const wt = join(root, "wt-f1");
  git(primary, "worktree", "add", "-b", "feat/f1", wt);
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
    ports: { api: 4201, web: 5201 },
    configDigest: "a".repeat(64),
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
      { id: "release-ports", ownerTarget: canonicalTarget },
    ],
  };
  const planSha256 = computeClosePlanSha256(plan);
  const hookMarker = join(root, "hook-ran.log");
  const hook = makeNodeHook(`
    const fs = require("node:fs");
    const req = JSON.parse(fs.readFileSync(0, "utf8"));
    fs.appendFileSync(${JSON.stringify(hookMarker)}, req.outstandingStepIds.join(",") + "\\n");
    const steps = req.outstandingStepIds.map((id) => ({ id, status: "completed", detail: "done" }));
    process.stdout.write(JSON.stringify({
      schema: 1,
      planSha256: req.planSha256,
      status: "released",
      steps,
      remainingStepIds: [],
    }) + "\\n");
  `);
  const commands = {
    releaseRetry: "swarmready worktree retire --config sample.json --retry-release",
    inspectResource: "swarmready worktree resource inspect --config sample.json",
  };
  const provider = createLinuxAdmissionProvider({ lockDir });
  const commonBytes = utf8PathBytes(common);
  const acquireHold = async () => {
    const h = await provider.acquire(
      [pathAdmissionKey(commonBytes, canonicalTarget), adminAdmissionKey(commonBytes, adminDir)],
      "exclusive",
      performance.now() + 5000,
    );
    assert.ok(h !== undefined);
    return h;
  };

  // 1a. Releasing hold inside hasLiveOwnership must NOT launch hook and must NOT write receipt file.
  const hold1 = await acquireHold();
  try {
    const res = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: provider,
      hold: hold1,
      journalDir,
      userConfigPath,
      attemptId: "f1-drop-in-live-check",
      plan,
      expectedPlanSha256: planSha256,
      hook,
      identity,
      preserveVolumes: false,
      ownerRecord,
      hasLiveOwnership: async () => {
        await provider.release(hold1);
        return true;
      },
      commands,
      retryCommand: commands.releaseRetry,
      recoveryCommand: commands.inspectResource,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "admission-lost");
    assert.equal(res.retainOwnerRecord, true);
    assert.equal(res.mutated, false);
    assert.equal(existsSync(hookMarker), false, "hook must not execute after admission loss");
    assert.equal(
      res.receiptPath !== undefined && existsSync(res.receiptPath),
      false,
      "receipt file must not be created after admission loss in hasLiveOwnership",
    );
  } finally {
    await provider.release(hold1);
  }

  // 1b. Seed a valid partial receipt, then lose admission during hook execution on a partial failure:
  // the last valid receipt file must NOT be overwritten.
  const hold2 = await acquireHold();
  let priorReceiptPath: string;
  let priorReceiptBytes: Buffer;
  try {
    const partialSeed = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: provider,
      hold: hold2,
      journalDir,
      userConfigPath,
      attemptId: "f1-partial-loss",
      plan,
      expectedPlanSha256: planSha256,
      hook,
      identity,
      preserveVolumes: false,
      ownerRecord,
      hasLiveOwnership: () => true,
      commands,
      runCommand: () =>
        Promise.resolve({
          ok: true as const,
          stdout: JSON.stringify({
            schema: 1,
            planSha256,
            status: "retryable-failure",
            retryable: true,
            steps: [
              { id: "stop-container", status: "completed", detail: "stopped" },
              { id: "remove-volume", status: "blocked", detail: "busy" },
              { id: "release-ports", status: "blocked", detail: "waiting" },
            ],
            remainingStepIds: ["remove-volume", "release-ports"],
          }),
        }),
      retryCommand: commands.releaseRetry,
      recoveryCommand: commands.inspectResource,
    });
    assert.equal(partialSeed.ok, false);
    assert.equal(partialSeed.status, "retryable-failure");
    assert.ok(partialSeed.receiptPath !== undefined);
    priorReceiptPath = partialSeed.receiptPath;
    priorReceiptBytes = readFileSync(priorReceiptPath);

    // Now drop hold during the hook's partial failure execution.
    const lostOnPartial = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: provider,
      hold: hold2,
      journalDir,
      userConfigPath,
      attemptId: "f1-partial-loss",
      plan,
      expectedPlanSha256: planSha256,
      hook,
      identity,
      preserveVolumes: false,
      ownerRecord,
      hasLiveOwnership: () => true,
      commands,
      runCommand: async () => {
        await provider.release(hold2);
        return {
          ok: true as const,
          stdout: JSON.stringify({
            schema: 1,
            planSha256,
            status: "retryable-failure",
            retryable: true,
            steps: [
              { id: "remove-volume", status: "completed", detail: "removed without lock" },
              { id: "release-ports", status: "blocked", detail: "still busy" },
            ],
            remainingStepIds: ["release-ports"],
          }),
        };
      },
      retryCommand: commands.releaseRetry,
      recoveryCommand: commands.inspectResource,
    });
    assert.equal(lostOnPartial.ok, false);
    assert.equal(lostOnPartial.reason, "admission-lost");
    assert.equal(lostOnPartial.retainOwnerRecord, true);
    assert.deepEqual(
      readFileSync(priorReceiptPath),
      priorReceiptBytes,
      "prior valid receipt file must remain untouched when admission is lost before persisting partial failure",
    );
  } finally {
    await provider.release(hold2);
  }

  // 1c. Also check losing admission in hasLiveOwnership when a valid prior receipt exists:
  // zero hook execution and prior receipt untouched.
  const hold3 = await acquireHold();
  try {
    const lostRetry = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: provider,
      hold: hold3,
      journalDir,
      userConfigPath,
      attemptId: "f1-partial-loss",
      plan,
      expectedPlanSha256: planSha256,
      hook,
      identity,
      preserveVolumes: false,
      ownerRecord,
      hasLiveOwnership: async () => {
        await provider.release(hold3);
        return true;
      },
      commands,
      retryCommand: commands.releaseRetry,
      recoveryCommand: commands.inspectResource,
    });
    assert.equal(lostRetry.ok, false);
    assert.equal(lostRetry.reason, "admission-lost");
    assert.equal(lostRetry.retainOwnerRecord, true);
    assert.equal(lostRetry.mutated, false);
    assert.equal(existsSync(hookMarker), false);
    assert.deepEqual(readFileSync(priorReceiptPath), priorReceiptBytes);
  } finally {
    await provider.release(hold3);
  }

  // 1d. Losing admission right before hook launch when hasLiveOwnership is omitted
  // must fail closed with zero hook execution and zero receipt writes.
  const hold4 = await acquireHold();
  try {
    let verifyCount = 0;
    const dropBeforeLaunchProvider = {
      ...provider,
      async verifyHeld(h: typeof hold4): Promise<boolean> {
        verifyCount += 1;
        // Call 1: pre-release check, Call 2: pre-hook check, Call 3: immediately before command launch.
        if (verifyCount === 3) {
          await provider.release(h);
        }
        return provider.verifyHeld(h);
      },
    };
    const lostAtLaunch = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: dropBeforeLaunchProvider,
      hold: hold4,
      journalDir,
      userConfigPath,
      attemptId: "f1-drop-at-launch",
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
    assert.equal(lostAtLaunch.ok, false);
    assert.equal(lostAtLaunch.reason, "admission-lost");
    assert.equal(lostAtLaunch.retainOwnerRecord, true);
    assert.equal(lostAtLaunch.mutated, false);
    assert.equal(existsSync(hookMarker), false);
    assert.equal(
      lostAtLaunch.receiptPath !== undefined && existsSync(lostAtLaunch.receiptPath),
      false,
    );
  } finally {
    await provider.release(hold4);
  }

  // 1e. Losing admission after persisting receipts (final check before authorizing release)
  // must still refuse release and retain the owner record.
  const hold5 = await acquireHold();
  try {
    let verifyCount = 0;
    const dropAfterWriteProvider = {
      ...provider,
      async verifyHeld(h: typeof hold5): Promise<boolean> {
        verifyCount += 1;
        // Call 1: pre-release, Call 2: pre-hook, Call 3: before launch, Call 4: before persist, Call 5: final post-write gate.
        if (verifyCount === 5) {
          await provider.release(h);
        }
        return provider.verifyHeld(h);
      },
    };
    const lostFinal = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: dropAfterWriteProvider,
      hold: hold5,
      journalDir,
      userConfigPath,
      attemptId: "f1-drop-final",
      plan,
      expectedPlanSha256: planSha256,
      hook,
      identity,
      preserveVolumes: false,
      ownerRecord,
      commands,
      runCommand: () =>
        Promise.resolve({
          ok: true as const,
          stdout: JSON.stringify({
            schema: 1,
            planSha256,
            status: "released",
            steps: plan.steps.map((s) => ({ id: s.id, status: "completed" })),
            remainingStepIds: [],
          }),
        }),
      retryCommand: commands.releaseRetry,
      recoveryCommand: commands.inspectResource,
    });
    assert.equal(lostFinal.ok, false);
    assert.equal(lostFinal.reason, "admission-lost");
    assert.equal(lostFinal.retainOwnerRecord, true);
  } finally {
    await provider.release(hold5);
  }

  // 1f. Losing admission during async executable/launcher resolution (controlled via resolveLauncher)
  // must abort before superviseProcess is invoked, clean up any native temp request dir,
  // avoid writing a new receipt or replacing a prior receipt, and return admission-lost with mutated=false.
  const hold6 = await acquireHold();
  try {
    const tempBase = join(root, "f1-native-tmp");
    mkdirSync(tempBase, { recursive: true, mode: 0o700 });
    let superviseCalled = false;
    const lostDuringResolveFresh = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: provider,
      hold: hold6,
      journalDir,
      userConfigPath,
      attemptId: "f1-drop-in-resolve-fresh",
      plan,
      expectedPlanSha256: planSha256,
      hook,
      identity,
      preserveVolumes: false,
      ownerRecord,
      commands,
      runCommand: (ctx) =>
        defaultRunReleaseHookCommand({
          ...ctx,
          nativeRuntime: true,
          requestTempBaseDir: tempBase,
          resolveLauncher: async () => {
            await provider.release(hold6);
            return nodeProgram();
          },
          supervise: (executable, args, timeout, native, opts) => {
            superviseCalled = true;
            return superviseProcess(executable, args, timeout, native, opts);
          },
        }),
      retryCommand: commands.releaseRetry,
      recoveryCommand: commands.inspectResource,
    });
    assert.equal(lostDuringResolveFresh.ok, false);
    assert.equal(lostDuringResolveFresh.reason, "admission-lost");
    assert.equal(lostDuringResolveFresh.retainOwnerRecord, true);
    assert.equal(lostDuringResolveFresh.mutated, false);
    assert.equal(
      superviseCalled,
      false,
      "superviseProcess must not be called after admission loss",
    );
    assert.equal(existsSync(hookMarker), false, "hook must not execute after admission loss");
    assert.equal(
      lostDuringResolveFresh.receiptPath !== undefined &&
        existsSync(lostDuringResolveFresh.receiptPath),
      false,
      "fresh receipt file must not be created when admission is lost before spawn",
    );
    assert.deepEqual(readdirSync(tempBase), [], "native temp request dir must be cleaned up");
  } finally {
    await provider.release(hold6);
  }

  // 1f-ii. Same controlled resolution-phase admission loss when a valid prior partial receipt exists:
  // supervisor is never called and the prior receipt file remains byte-for-byte untouched.
  const hold7 = await acquireHold();
  try {
    let superviseCalled = false;
    const lostDuringResolveRetry = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: provider,
      hold: hold7,
      journalDir,
      userConfigPath,
      attemptId: "f1-partial-loss",
      plan,
      expectedPlanSha256: planSha256,
      hook,
      identity,
      preserveVolumes: false,
      ownerRecord,
      commands,
      runCommand: (ctx) =>
        defaultRunReleaseHookCommand({
          ...ctx,
          resolveLauncher: async () => {
            await provider.release(hold7);
            return nodeProgram();
          },
          supervise: (executable, args, timeout, native, opts) => {
            superviseCalled = true;
            return superviseProcess(executable, args, timeout, native, opts);
          },
        }),
      retryCommand: commands.releaseRetry,
      recoveryCommand: commands.inspectResource,
    });
    assert.equal(lostDuringResolveRetry.ok, false);
    assert.equal(lostDuringResolveRetry.reason, "admission-lost");
    assert.equal(lostDuringResolveRetry.retainOwnerRecord, true);
    assert.equal(lostDuringResolveRetry.mutated, false);
    assert.equal(superviseCalled, false);
    assert.equal(existsSync(hookMarker), false);
    assert.deepEqual(
      readFileSync(priorReceiptPath),
      priorReceiptBytes,
      "prior valid receipt file must remain untouched on pre-spawn admission loss",
    );
  } finally {
    await provider.release(hold7);
  }

  // 1f-iii. When admission stays held through resolution and pre-spawn check, the remaining
  // supervisor timeout is recalculated AFTER both async resolution and the pre-spawn check.
  const hold8 = await acquireHold();
  try {
    let clock = 0;
    let verifyCalls = 0;
    let observedSuperviseTimeoutMs: number | undefined;
    const timingProvider = {
      ...provider,
      async verifyHeld(h: typeof hold8): Promise<boolean> {
        verifyCalls += 1;
        // Call 1: pre-release, Call 2: pre-hook, Call 3: before runner, Call 4: pre-spawn check.
        if (verifyCalls === 4) {
          clock += 500;
        }
        return provider.verifyHeld(h);
      },
    };
    const recalculated = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: timingProvider,
      hold: hold8,
      journalDir,
      userConfigPath,
      attemptId: "f1-recalc-timeout",
      plan,
      expectedPlanSha256: planSha256,
      hook,
      identity,
      preserveVolumes: false,
      ownerRecord,
      releaseBudgetMs: 5000,
      monotonic: () => clock,
      commands,
      runCommand: (ctx) =>
        defaultRunReleaseHookCommand({
          ...ctx,
          resolveLauncher: () => {
            clock = 2500;
            return Promise.resolve(nodeProgram());
          },
          supervise: (executable, args, timeout, native, opts) => {
            observedSuperviseTimeoutMs = timeout;
            return superviseProcess(executable, args, timeout, native, opts);
          },
        }),
      retryCommand: commands.releaseRetry,
      recoveryCommand: commands.inspectResource,
    });
    assert.equal(
      recalculated.ok,
      true,
      recalculated.ok ? "" : (recalculated.diagnostic ?? recalculated.reason),
    );
    assert.equal(recalculated.status, "released");
    // 5000 - (2500 during resolveLauncher + 500 during pre-spawn verifyHeld) = 2000 -> ceil + 1 = 2001.
    assert.equal(observedSuperviseTimeoutMs, 2001);
  } finally {
    await provider.release(hold8);
  }
});

void test("rev683-r1 F2 (integrity): corrupt prior receipt file fails closed with record-failed, retainOwnerRecord, zero hook execution, and preserves file untouched", async (t) => {
  const { root, stateHome, configHome, lockDir, journalDir, primary, common, git } =
    initTempGitRepo(t, "w7-4b-r1-f2-");
  const wt = join(root, "wt-f2");
  git(primary, "worktree", "add", "-b", "feat/f2", wt);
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
    ports: { api: 4211, web: 5211 },
    configDigest: "a".repeat(64),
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
  const hookMarker = join(root, "hook-f2.log");
  const hook = makeNodeHook(`
    const fs = require("node:fs");
    const req = JSON.parse(fs.readFileSync(0, "utf8"));
    fs.appendFileSync(${JSON.stringify(hookMarker)}, req.outstandingStepIds.join(",") + "\\n");
    const steps = req.outstandingStepIds.map((id) => ({ id, status: "completed", detail: "done" }));
    process.stdout.write(JSON.stringify({
      schema: 1,
      planSha256: req.planSha256,
      status: "released",
      steps,
      remainingStepIds: [],
    }) + "\\n");
  `);
  const commands = {
    releaseRetry: "swarmready worktree retire --config sample.json --retry-release",
    inspectResource: "swarmready worktree resource inspect --config sample.json",
  };

  const provider = createLinuxAdmissionProvider({ lockDir });
  const commonBytes = utf8PathBytes(common);
  const hold = await provider.acquire(
    [pathAdmissionKey(commonBytes, canonicalTarget), adminAdmissionKey(commonBytes, adminDir)],
    "exclusive",
    performance.now() + 5000,
  );
  assert.ok(hold !== undefined);

  try {
    // Seed a valid completed receipt file.
    const initial = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: provider,
      hold,
      journalDir,
      userConfigPath,
      attemptId: "f2-attempt",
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
    assert.equal(initial.ok, true);
    const validPayload = JSON.parse(readFileSync(initial.receiptPath, "utf8")) as {
      schema: number;
      attemptId: string;
      targetHash: string;
      planSha256: string;
      steps: Record<string, unknown>[];
    };
    rmSync(hookMarker, { force: true });

    const corruptCases: readonly {
      readonly name: string;
      readonly mutate: (doc: Record<string, unknown>) => Record<string, unknown>;
    }[] = [
      {
        name: "corrupt step status",
        mutate: (doc) => ({
          ...doc,
          steps: [
            { ...(doc.steps as Record<string, unknown>[])[0], status: "broken" },
            (doc.steps as Record<string, unknown>[])[1],
          ],
        }),
      },
      {
        name: "mismatched targetHash",
        mutate: (doc) => ({ ...doc, targetHash: "0".repeat(64) }),
      },
      {
        name: "unknown root key",
        mutate: (doc) => ({ ...doc, extraRootField: true }),
      },
      {
        name: "unknown step key",
        mutate: (doc) => ({
          ...doc,
          steps: [
            { ...(doc.steps as Record<string, unknown>[])[0], rogue: 1 },
            (doc.steps as Record<string, unknown>[])[1],
          ],
        }),
      },
      {
        name: "duplicate step id",
        mutate: (doc) => ({
          ...doc,
          steps: [
            (doc.steps as Record<string, unknown>[])[0],
            (doc.steps as Record<string, unknown>[])[0],
          ],
        }),
      },
      {
        name: "step id not in close-plan",
        mutate: (doc) => ({
          ...doc,
          steps: [
            ...(doc.steps as Record<string, unknown>[]),
            {
              id: "not-in-plan",
              status: "completed",
              updatedAt: "2026-12-19T10:00:00.000Z",
            },
          ],
        }),
      },
      {
        name: "invalid updatedAt timestamp",
        mutate: (doc) => ({
          ...doc,
          steps: [
            { ...(doc.steps as Record<string, unknown>[])[0], updatedAt: "not-a-timestamp" },
            (doc.steps as Record<string, unknown>[])[1],
          ],
        }),
      },
      {
        name: "impossible calendar date 2026-02-30",
        mutate: (doc) => ({
          ...doc,
          steps: [
            {
              ...(doc.steps as Record<string, unknown>[])[0],
              updatedAt: "2026-02-30T10:00:00.000Z",
            },
            (doc.steps as Record<string, unknown>[])[1],
          ],
        }),
      },
      {
        name: "non-leap-year calendar date 2025-02-29",
        mutate: (doc) => ({
          ...doc,
          steps: [
            {
              ...(doc.steps as Record<string, unknown>[])[0],
              updatedAt: "2025-02-29T10:00:00.000Z",
            },
            (doc.steps as Record<string, unknown>[])[1],
          ],
        }),
      },
      {
        name: "impossible calendar date 2026-04-31",
        mutate: (doc) => ({
          ...doc,
          steps: [
            {
              ...(doc.steps as Record<string, unknown>[])[0],
              updatedAt: "2026-04-31T10:00:00.000Z",
            },
            (doc.steps as Record<string, unknown>[])[1],
          ],
        }),
      },
      {
        name: "out-of-range month 2026-13-01",
        mutate: (doc) => ({
          ...doc,
          steps: [
            {
              ...(doc.steps as Record<string, unknown>[])[0],
              updatedAt: "2026-13-01T10:00:00.000Z",
            },
            (doc.steps as Record<string, unknown>[])[1],
          ],
        }),
      },
      {
        name: "non-leap century date 1900-02-29",
        mutate: (doc) => ({
          ...doc,
          steps: [
            {
              ...(doc.steps as Record<string, unknown>[])[0],
              updatedAt: "1900-02-29T10:00:00.000Z",
            },
            (doc.steps as Record<string, unknown>[])[1],
          ],
        }),
      },
      {
        name: "non-string step detail",
        mutate: (doc) => ({
          ...doc,
          steps: [
            { ...(doc.steps as Record<string, unknown>[])[0], detail: 42 },
            (doc.steps as Record<string, unknown>[])[1],
          ],
        }),
      },
    ];

    for (const tc of corruptCases) {
      const corrupted = JSON.stringify(tc.mutate(structuredClone(validPayload))) + "\n";
      writeFileSync(initial.receiptPath, corrupted, { mode: 0o600 });
      const res = await executeResourceReleaseWithHook({
        common,
        target: canonicalTarget,
        admin: adminDir,
        admission: provider,
        hold,
        journalDir,
        userConfigPath,
        attemptId: "f2-attempt",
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
      assert.equal(res.ok, false, tc.name);
      assert.equal(res.reason, "record-failed", tc.name);
      assert.equal(res.retainOwnerRecord, true, tc.name);
      assert.equal(res.mutated, false, tc.name);
      assert.equal(existsSync(hookMarker), false, `${tc.name}: hook must not execute`);
      assert.equal(
        readFileSync(initial.receiptPath, "utf8"),
        corrupted,
        `${tc.name}: corrupt receipt file must not be overwritten`,
      );
    }

    // Valid leap-year calendar date (2024-02-29) must still be accepted cleanly.
    const leapPayload = structuredClone(validPayload);
    leapPayload.steps[0] = {
      ...leapPayload.steps[0],
      updatedAt: "2024-02-29T10:00:00.000Z",
    };
    writeFileSync(initial.receiptPath, JSON.stringify(leapPayload) + "\n", { mode: 0o600 });
    const leapRes = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: provider,
      hold,
      journalDir,
      userConfigPath,
      attemptId: "f2-attempt",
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
    assert.equal(leapRes.ok, true, leapRes.ok ? "" : (leapRes.diagnostic ?? leapRes.reason));
    assert.equal(leapRes.status, "released");
    assert.equal(leapRes.retainOwnerRecord, false);
    assert.equal(existsSync(hookMarker), false);
  } finally {
    await provider.release(hold);
  }
});

void test("rev683-r1 F3 (identity): identity or ownerRecord mismatching admission context fails closed with resource-ownership-unknown before journal creation or hook launch", async (t) => {
  const { root, stateHome, configHome, lockDir, primary, common, git } = initTempGitRepo(
    t,
    "w7-4b-r1-f3-",
  );
  const wt = join(root, "wt-f3");
  git(primary, "worktree", "add", "-b", "feat/f3", wt);
  const canonicalTarget = realpathSync(wt);
  const adminDir = realpathSync(git(wt, "rev-parse", "--path-format=absolute", "--git-dir"));
  const userConfigPath = join(configHome, "retire.json");
  writeFileSync(userConfigPath, JSON.stringify({ enabled: true }) + "\n", { mode: 0o600 });

  const plan: ClosePlan = {
    ownerTarget: canonicalTarget,
    steps: [{ id: "stop-container", ownerTarget: canonicalTarget }],
  };
  const planSha256 = computeClosePlanSha256(plan);
  const hookMarker = join(root, "hook-f3.log");
  const hook = makeNodeHook(`
    const fs = require("node:fs");
    fs.writeFileSync(${JSON.stringify(hookMarker)}, "RAN\\n");
    process.stdout.write(JSON.stringify({
      schema: 1,
      planSha256: ${JSON.stringify(planSha256)},
      status: "released",
      steps: [{ id: "stop-container", status: "completed" }],
      remainingStepIds: [],
    }) + "\\n");
  `);
  const commands = {
    releaseRetry: "swarmready worktree retire --config sample.json --retry-release",
    inspectResource: "swarmready worktree resource inspect --config sample.json",
  };

  const provider = createLinuxAdmissionProvider({ lockDir });
  const commonBytes = utf8PathBytes(common);
  const hold = await provider.acquire(
    [pathAdmissionKey(commonBytes, canonicalTarget), adminAdmissionKey(commonBytes, adminDir)],
    "exclusive",
    performance.now() + 5000,
  );
  assert.ok(hold !== undefined);

  const makeIdentityAndRecord = (
    repoCommon: string,
    target: string,
    admin: string,
    recordAdmin = admin,
  ): { identity: CheckoutIdentity; ownerRecord: ResourceOwnerRecord } => {
    const checkoutId = computeCheckoutId(target, repoCommon);
    return {
      identity: {
        projectId: "sample-app",
        checkoutId,
        repoCommon,
        canonicalTarget: target,
        adminDir: admin,
      },
      ownerRecord: {
        version: 1,
        projectId: "sample-app",
        checkoutId,
        repoCommon,
        canonicalTarget: target,
        adminDir: recordAdmin,
        slot: 1,
        ports: { api: 4221, web: 5221 },
        configDigest: "a".repeat(64),
        status: "active",
        createdAt: "2026-12-19T10:00:00.000Z",
        updatedAt: "2026-12-19T10:00:00.000Z",
        allocatedBy: "worktree-resource",
      },
    };
  };

  const cases = [
    {
      name: "identity & ownerRecord use common as adminDir instead of options.admin",
      ...makeIdentityAndRecord(common, canonicalTarget, common),
    },
    {
      name: "identity & ownerRecord use different repoCommon than options.common",
      ...makeIdentityAndRecord(join(root, "other-common"), canonicalTarget, adminDir),
    },
    {
      name: "identity & ownerRecord use different canonicalTarget than options.target",
      ...makeIdentityAndRecord(common, join(root, "other-wt"), adminDir),
    },
    {
      name: "ownerRecord adminDir differs from options.admin",
      ...makeIdentityAndRecord(common, canonicalTarget, adminDir, common),
    },
  ];
  assert.equal(
    writeResourceRecord({
      stateRoot: stateHome,
      record: makeIdentityAndRecord(common, canonicalTarget, adminDir).ownerRecord,
    }).ok,
    true,
  );

  try {
    for (const [i, tc] of cases.entries()) {
      const freshJournal = join(root, "journal-f3-" + String(i));
      mkdirSync(freshJournal, { recursive: true, mode: 0o700 });
      let liveCheckCalled = false;
      const res = await executeResourceReleaseWithHook({
        common,
        target: canonicalTarget,
        admin: adminDir,
        admission: provider,
        hold,
        journalDir: freshJournal,
        userConfigPath,
        attemptId: "f3-case-" + String(i),
        plan,
        expectedPlanSha256: planSha256,
        hook,
        identity: tc.identity,
        preserveVolumes: false,
        ownerRecord: tc.ownerRecord,
        hasLiveOwnership: () => {
          liveCheckCalled = true;
          return true;
        },
        commands,
        retryCommand: commands.releaseRetry,
        recoveryCommand: commands.inspectResource,
      });
      assert.equal(res.ok, false, tc.name);
      assert.equal(res.reason, "resource-ownership-unknown", tc.name);
      assert.equal(res.retainOwnerRecord, true, tc.name);
      assert.equal(res.mutated, false, tc.name);
      assert.equal(liveCheckCalled, false, `${tc.name}: hasLiveOwnership must not run`);
      assert.equal(existsSync(hookMarker), false, `${tc.name}: hook must not execute`);
      assert.deepEqual(
        readdirSync(freshJournal),
        [],
        `${tc.name}: journal must not be created on identity mismatch`,
      );
    }
  } finally {
    await provider.release(hold);
  }
});

void test("rev683-r1 F4 (budget): exhausting releaseBudgetMs in hasLiveOwnership returns retryable-failure without launching hook, and partial consumption clamps hook timeoutMs", async (t) => {
  const { root, stateHome, configHome, lockDir, journalDir, primary, common, git } =
    initTempGitRepo(t, "w7-4b-r1-f4-");
  const wt = join(root, "wt-f4");
  git(primary, "worktree", "add", "-b", "feat/f4", wt);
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
    ports: { api: 4231, web: 5231 },
    configDigest: "a".repeat(64),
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
      { id: "release-ports", ownerTarget: canonicalTarget },
    ],
  };
  const planSha256 = computeClosePlanSha256(plan);
  const hookMarker = join(root, "hook-f4.log");
  const hook = makeNodeHook(
    `
    const fs = require("node:fs");
    fs.writeFileSync(${JSON.stringify(hookMarker)}, "RAN\\n");
    const req = JSON.parse(fs.readFileSync(0, "utf8"));
    process.stdout.write(JSON.stringify({
      schema: 1,
      planSha256: req.planSha256,
      status: "released",
      steps: req.outstandingStepIds.map((id) => ({ id, status: "completed" })),
      remainingStepIds: [],
    }) + "\\n");
  `,
    5000,
  );
  const commands = {
    releaseRetry: "swarmready worktree retire --config sample.json --retry-release",
    inspectResource: "swarmready worktree resource inspect --config sample.json",
  };

  const provider = createLinuxAdmissionProvider({ lockDir });
  const commonBytes = utf8PathBytes(common);
  const hold = await provider.acquire(
    [pathAdmissionKey(commonBytes, canonicalTarget), adminAdmissionKey(commonBytes, adminDir)],
    "exclusive",
    performance.now() + 5000,
  );
  assert.ok(hold !== undefined);

  try {
    // 4a. Exhausting releaseBudgetMs (5000) by advancing clock 0 -> 6000 during hasLiveOwnership
    // must fail closed with retryable-failure without invoking the hook.
    let clock = 0;
    const exhausted = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: provider,
      hold,
      journalDir,
      userConfigPath,
      attemptId: "f4-exhausted",
      plan,
      expectedPlanSha256: planSha256,
      hook,
      identity,
      preserveVolumes: false,
      ownerRecord,
      releaseBudgetMs: 5000,
      monotonic: () => clock,
      hasLiveOwnership: () => {
        clock = 6000;
        return true;
      },
      commands,
      retryCommand: commands.releaseRetry,
      recoveryCommand: commands.inspectResource,
    });
    assert.equal(exhausted.ok, false);
    assert.equal(exhausted.status, "retryable-failure");
    assert.equal(exhausted.reason, "release-failed");
    assert.equal(exhausted.next, commands.releaseRetry);
    assert.equal(exhausted.retainOwnerRecord, true);
    assert.equal(exhausted.mutated, false);
    assert.deepEqual(exhausted.remainingStepIds, ["stop-container", "release-ports"]);
    assert.equal(existsSync(hookMarker), false, "hook must not execute once budget is exhausted");
    assert.equal(
      exhausted.receiptPath !== undefined && existsSync(exhausted.receiptPath),
      false,
      "receipt file must not be created when budget expires before launch",
    );

    // 4b. Advancing clock 0 -> 3500 during hasLiveOwnership must clamp launch timeoutMs to 1500
    // and pass the absolute deadlineMs (5000) to the command runner.
    let clock2 = 0;
    let observedTimeoutMs: number | undefined;
    let observedDeadlineMs: number | undefined;
    const clamped = await executeResourceReleaseWithHook({
      common,
      target: canonicalTarget,
      admin: adminDir,
      admission: provider,
      hold,
      journalDir,
      userConfigPath,
      attemptId: "f4-clamped",
      plan,
      expectedPlanSha256: planSha256,
      hook,
      identity,
      preserveVolumes: false,
      ownerRecord,
      releaseBudgetMs: 5000,
      monotonic: () => clock2,
      hasLiveOwnership: () => {
        clock2 = 3500;
        return true;
      },
      runCommand: (ctx) => {
        observedTimeoutMs = ctx.timeoutMs;
        observedDeadlineMs = ctx.deadlineMs;
        return Promise.resolve({
          ok: true as const,
          stdout: JSON.stringify({
            schema: 1,
            planSha256,
            status: "released",
            steps: ctx.request.outstandingStepIds.map((id) => ({ id, status: "completed" })),
            remainingStepIds: [],
          }),
        });
      },
      commands,
      retryCommand: commands.releaseRetry,
      recoveryCommand: commands.inspectResource,
    });
    assert.equal(clamped.ok, true, clamped.ok ? "" : (clamped.diagnostic ?? clamped.reason));
    assert.equal(
      observedTimeoutMs,
      1500,
      "hook timeoutMs must be clamped to remaining release budget after hasLiveOwnership",
    );
    assert.equal(observedDeadlineMs, 5000);
  } finally {
    await provider.release(hold);
  }
});
