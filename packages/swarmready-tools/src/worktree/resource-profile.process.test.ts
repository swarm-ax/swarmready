import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { childProcess } from "../test/worktree-process.ts";
import {
  admissionLockPath,
  createLinuxAdmissionProvider,
  resourcePoolAdmissionKey,
} from "./admission.ts";
import { verifyTargetPinMatches } from "./owner-receipt.ts";
import {
  defaultRunProfileCommand,
  ensureProfile,
  inspectProfile,
  profileCommandLauncher,
  profileEnvVars,
} from "./resource-profile.ts";
import {
  captureTargetPin,
  computeCheckoutId,
  computeProfileConfigDigest,
  listProjectResources,
  readResourceRecord,
  writeResourceRecord,
  type CheckoutIdentity,
  type ResourceOwnerRecord,
} from "./resource-registry.ts";
import type { ProfileConfig, ProjectWorktreeConfig } from "./setup-config.ts";

function makeScratchDir(t: TestContext, prefix = "w7-3a-prof-"): string {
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

function makeConfig(profileOverrides: Partial<ProfileConfig> = {}): ProjectWorktreeConfig {
  const profile: ProfileConfig = {
    allocate: "on-demand",
    projectId: "demo-app",
    slotCount: 8,
    ports: [
      { name: "api", base: 4000 },
      { name: "web", base: 5000 },
    ],
    sharedReservedSlots: [0],
    cachePath: ".worktree/profile.json",
    ...profileOverrides,
  };
  return {
    version: 1,
    projectId: profile.projectId,
    exclude: [".worktree/records"],
    steps: [],
    profile,
    commands: {
      setup: "swarmready worktree setup --config project.json",
      allocateRetry: "swarmready worktree resource ensure --config project.json",
      inspectResource: "swarmready worktree resource inspect --config project.json",
      applyProfileAfterStop: "swarmready worktree resource ensure --config project.json --apply",
      releaseRetry: "swarmready worktree retire --config project.json",
    },
  };
}

function makeCheckout(
  scratch: string,
  name: string,
  projectId = "demo-app",
): { readonly identity: CheckoutIdentity; readonly targetDir: string } {
  const repoCommon = join(scratch, "repo", ".git");
  const targetDir = join(scratch, "worktrees", name);
  const adminDir = join(repoCommon, "worktrees", name);
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  return {
    targetDir,
    identity: {
      projectId,
      repoCommon,
      canonicalTarget: targetDir,
      adminDir,
    },
  };
}

async function spawnFlockHolder(
  t: TestContext,
  lockPath: string,
): Promise<{ readonly killHard: () => Promise<void>; readonly stop: () => Promise<void> }> {
  const script = `
    const fs = require("node:fs");
    const cp = require("node:child_process");
    const lockPath = process.argv[1];
    const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
    const r = cp.spawnSync("/usr/bin/flock", ["-n", "1"], { stdio: ["ignore", fd, "ignore"] });
    if (r.status !== 0) process.exit(2);
    process.stdout.write("ready\\n");
    process.stdin.resume();
    process.stdin.on("end", () => { fs.closeSync(fd); process.exit(0); });
  `;
  const child = childProcess.spawn(process.execPath, ["-e", script, lockPath], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let done = false;
  const waitExit = () =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once("exit", () => resolve());
    });
  const killHard = async () => {
    if (done) return;
    done = true;
    try {
      child.kill("SIGKILL");
    } catch {
      // Ignore already exited child.
    }
    await waitExit();
  };
  const stop = async () => {
    if (done) return;
    done = true;
    try {
      child.stdin.end();
    } catch {
      // Ignore already closed stdin.
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already exited child.
      }
    }, 500);
    await waitExit();
    clearTimeout(timer);
  };
  t.after(stop);

  await new Promise<void>((resolve, reject) => {
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (out.includes("ready\n")) resolve();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.once("exit", (code) => {
      if (!out.includes("ready\n")) {
        reject(new Error("flock holder exited early (" + String(code) + "): " + err));
      }
    });
  });

  return { killHard, stop };
}

void test("WL-resource-lazy: inspectProfile writes nothing; first ensureProfile allocates and persists matching record + cache", async (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const lockDir = join(scratch, "locks");
  const config = makeConfig();
  const { identity, targetDir } = makeCheckout(scratch, "wt-lazy");
  const fixedNow = () => new Date("2026-12-19T12:00:00.000Z");

  // Pure read-only inspection must not create stateRoot or local cache.
  const before = inspectProfile({ config, identity, stateRoot });
  assert.equal(before.ok, true);
  assert.equal(before.status, "unallocated");
  assert.equal(existsSync(stateRoot), false);
  assert.equal(existsSync(join(targetDir, ".worktree")), false);

  // First-time lazy allocation.
  const allocated = await ensureProfile({
    config,
    identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
    now: fixedNow,
  });
  assert.equal(allocated.ok, true);
  assert.equal(allocated.action, "allocated");
  assert.equal(allocated.foreignCacheIgnored, false);
  assert.equal(allocated.record.status, "active");
  assert.equal(allocated.record.ports.api, 4000 + allocated.record.slot);
  assert.equal(allocated.record.ports.web, 5000 + allocated.record.slot);

  // Verify durable record matches reported profile & ports.
  const stored = readResourceRecord({
    stateRoot,
    projectId: config.projectId,
    checkoutId: allocated.record.checkoutId,
  });
  assert.equal(stored.status, "found");
  assert.deepEqual(stored.record, allocated.record);

  // Verify cache file permissions (0o600) and inspect status ("allocated").
  const cacheFile = join(targetDir, ".worktree", "profile.json");
  assert.equal(Number(lstatSync(cacheFile, { bigint: true }).mode & 0o777n), 0o600);
  const after = inspectProfile({ config, identity, stateRoot });
  assert.equal(after.ok, true);
  assert.equal(after.status, "allocated");

  // Second call reuses existing allocation cleanly.
  const reused = await ensureProfile({
    config,
    identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
    now: fixedNow,
  });
  assert.equal(reused.ok, true);
  assert.equal(reused.action, "reused");
  assert.deepEqual(reused.record, allocated.record);
});

void test("WL-resource-copied-config: foreign local cache confers no ownership and target gets its own slot", async (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const lockDir = join(scratch, "locks");
  const config = makeConfig();
  const wtA = makeCheckout(scratch, "wt-a");
  const wtB = makeCheckout(scratch, "wt-b");
  const fixedNow = () => new Date("2026-12-19T12:00:00.000Z");

  const allocA = await ensureProfile({
    config,
    identity: wtA.identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
    now: fixedNow,
  });
  assert.equal(allocA.ok, true);

  // Copy A's profile cache into B's checkout.
  mkdirSync(join(wtB.targetDir, ".worktree"), { recursive: true, mode: 0o700 });
  const cacheA = join(wtA.targetDir, ".worktree", "profile.json");
  const cacheB = join(wtB.targetDir, ".worktree", "profile.json");
  copyFileSync(cacheA, cacheB);

  const inspectB = inspectProfile({ config, identity: wtB.identity, stateRoot });
  assert.equal(inspectB.ok, true);
  assert.equal(inspectB.status, "foreign-cache");

  // B ignores the foreign cache, does not mutate A's record, and receives its own slot.
  const allocB = await ensureProfile({
    config,
    identity: wtB.identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
    now: fixedNow,
  });
  assert.equal(allocB.ok, true);
  assert.equal(allocB.action, "allocated");
  assert.equal(allocB.foreignCacheIgnored, true);
  assert.notEqual(allocB.record.slot, allocA.record.slot);
  assert.notEqual(allocB.record.checkoutId, allocA.record.checkoutId);

  // A's durable record remains completely intact.
  const storedA = readResourceRecord({
    stateRoot,
    projectId: config.projectId,
    checkoutId: allocA.record.checkoutId,
  });
  assert.equal(storedA.status, "found");
  assert.deepEqual(storedA.record, allocA.record);
});

void test("WL-resource-reuse: deleted cache repaired; config change deferred while live/erroring and applied after stop", async (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const lockDir = join(scratch, "locks");
  const configV1 = makeConfig();
  const { identity, targetDir } = makeCheckout(scratch, "wt-reuse");
  let tick = 0;
  const clock = () => new Date(Date.UTC(2026, 11, 19, 12, 0, tick++));

  const first = await ensureProfile({
    config: configV1,
    identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
    now: clock,
  });
  assert.equal(first.ok, true);

  // Delete local cache -> inspect reports cache-missing -> ensure repairs without reallocating.
  const cacheFile = join(targetDir, ".worktree", "profile.json");
  unlinkSync(cacheFile);
  const missingInspect = inspectProfile({ config: configV1, identity, stateRoot });
  assert.equal(missingInspect.ok, true);
  assert.equal(missingInspect.status, "cache-missing");

  const repaired = await ensureProfile({
    config: configV1,
    identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
    now: clock,
  });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.action, "repaired-cache");
  assert.deepEqual(repaired.record, first.record);
  assert.equal(
    (JSON.parse(readFileSync(cacheFile, "utf8")) as { slot: number }).slot,
    first.record.slot,
  );

  // Config digest changes.
  const configV2 = makeConfig({
    ports: [
      { name: "api", base: 4000 },
      { name: "web", base: 5000 },
      { name: "metrics", base: 6000 },
    ],
  });
  const changedInspect = inspectProfile({ config: configV2, identity, stateRoot });
  assert.equal(changedInspect.ok, true);
  assert.equal(changedInspect.status, "config-changed");

  const cacheBeforeDefer = readFileSync(cacheFile, "utf8");

  // Deferred when hasLiveResource returns true.
  const deferredLive = await ensureProfile({
    config: configV2,
    identity,
    stateRoot,
    lockDir,
    apply: true,
    hasLiveResource: () => true,
    isPortAvailable: () => true,
    now: clock,
  });
  assert.equal(deferredLive.ok, false);
  assert.equal(deferredLive.reason, "profile-change-deferred");
  assert.equal(deferredLive.live, true);
  assert.equal(deferredLive.applyCommand, configV2.commands.applyProfileAfterStop);
  assert.ok(deferredLive.diagnostic.includes(configV2.commands.applyProfileAfterStop));
  assert.equal(readFileSync(cacheFile, "utf8"), cacheBeforeDefer);

  // Deferred (fail closed) when hasLiveResource throws.
  const deferredThrow = await ensureProfile({
    config: configV2,
    identity,
    stateRoot,
    lockDir,
    apply: true,
    hasLiveResource: () => {
      throw new Error("docker socket unreachable");
    },
    isPortAvailable: () => true,
    now: clock,
  });
  assert.equal(deferredThrow.ok, false);
  assert.equal(deferredThrow.reason, "profile-change-deferred");
  assert.equal(deferredThrow.live, true);

  // Deferred (fail closed) when isPortAvailable throws during config replacement (M9).
  const deferredPortThrow = await ensureProfile({
    config: configV2,
    identity,
    stateRoot,
    lockDir,
    apply: true,
    hasLiveResource: () => false,
    isPortAvailable: () => {
      throw new Error("port probe socket failure");
    },
    now: clock,
  });
  assert.equal(deferredPortThrow.ok, false);
  assert.equal(deferredPortThrow.reason, "profile-change-deferred");
  assert.equal(deferredPortThrow.live, true);

  // Case 2: failing profile.command preserves previous durable record and cache without leaking secrets (M14).
  const replaceSecret = "CASE2_REPLACE_SECRET_42";
  const configV2FailCmd = makeConfig({
    ports: [
      { name: "api", base: 4000 },
      { name: "web", base: 5000 },
      { name: "metrics", base: 6000 },
    ],
    command: [
      process.execPath,
      "-e",
      `console.error(${JSON.stringify(replaceSecret)}); process.exit(1);`,
    ],
    timeoutMs: 5000,
  });
  const replaceCmdFail = await ensureProfile({
    config: configV2FailCmd,
    identity,
    stateRoot,
    lockDir,
    apply: true,
    hasLiveResource: () => false,
    isPortAvailable: () => true,
    now: clock,
  });
  assert.equal(replaceCmdFail.ok, false);
  assert.equal(replaceCmdFail.reason, "profile-command-failed");
  assert.equal(replaceCmdFail.diagnostic.includes(replaceSecret), false);
  const storedAfterCmdFail = readResourceRecord({
    stateRoot,
    projectId: configV1.projectId,
    checkoutId: first.record.checkoutId,
  });
  assert.equal(storedAfterCmdFail.status, "found");
  assert.equal(storedAfterCmdFail.record.configDigest, first.record.configDigest);
  assert.deepEqual(storedAfterCmdFail.record.ports, first.record.ports);
  assert.equal(readFileSync(cacheFile, "utf8"), cacheBeforeDefer);

  // Deferred when !apply even if not live.
  const deferredNoApply = await ensureProfile({
    config: configV2,
    identity,
    stateRoot,
    lockDir,
    apply: false,
    hasLiveResource: () => false,
    isPortAvailable: () => true,
    now: clock,
  });
  assert.equal(deferredNoApply.ok, false);
  assert.equal(deferredNoApply.reason, "profile-change-deferred");
  assert.equal(deferredNoApply.live, false);

  // Applied once services are stopped and apply: true.
  const replaced = await ensureProfile({
    config: configV2,
    identity,
    stateRoot,
    lockDir,
    apply: true,
    hasLiveResource: () => false,
    isPortAvailable: () => true,
    now: clock,
  });
  assert.equal(replaced.ok, true);
  assert.equal(replaced.action, "replaced");
  assert.equal(replaced.record.ports.metrics, 6000 + replaced.record.slot);
  assert.equal(replaced.record.createdAt, first.record.createdAt);
  assert.equal(
    replaced.record.configDigest,
    computeProfileConfigDigest(configV2.profile as ProfileConfig),
  );
});

void test("WL-resource-reuse: live loopback listener on assigned port defers config replacement", async (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const lockDir = join(scratch, "locks");

  // Bind an ephemeral loopback port to get a guaranteed free/live port number.
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => resolve());
  });
  let serverClosed = false;
  const closeServer = async () => {
    if (serverClosed) return;
    serverClosed = true;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  t.after(closeServer);
  const busyPort = (server.address() as AddressInfo).port;

  // Choose base so slot 1 maps directly to busyPort.
  const basePort = busyPort - 1;
  const configV1 = makeConfig({
    slotCount: 4,
    sharedReservedSlots: [0],
    ports: [{ name: "api", base: basePort }],
  });
  const configV2 = makeConfig({
    slotCount: 6,
    sharedReservedSlots: [0],
    ports: [{ name: "api", base: basePort }],
  });
  const { identity } = makeCheckout(scratch, "wt-listener");

  // Seed record at slot 1 (using busyPort) while server is listening.
  const alloc = await ensureProfile({
    config: configV1,
    identity,
    stateRoot,
    lockDir,
    explicitSlot: 1,
    isPortAvailable: () => true,
  });
  assert.equal(alloc.ok, true);
  assert.equal(alloc.record.ports.api, busyPort);

  // Now run with default real isLoopbackPortAvailable probe while server listens -> must defer!
  const deferred = await ensureProfile({
    config: configV2,
    identity,
    stateRoot,
    lockDir,
    apply: true,
    hasLiveResource: () => false,
  });
  assert.equal(deferred.ok, false);
  assert.equal(deferred.reason, "profile-change-deferred");
  assert.equal(deferred.live, true);
  assert.equal(deferred.applyCommand, configV2.commands.applyProfileAfterStop);
});

void test("WL-resource-slots: real flock serializes allocations, times out on live holder, and recovers after SIGKILL", async (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const lockDir = join(scratch, "locks");
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const config = makeConfig({ slotCount: 6, sharedReservedSlots: [0] });
  const wtA = makeCheckout(scratch, "wt-lock-a");
  const wtB = makeCheckout(scratch, "wt-lock-b");

  // Hold real flock on the rank-2 resource pool lock file from a separate child process.
  const poolKey = resourcePoolAdmissionKey("worktree-resource-pool", config.projectId);
  const lockFile = admissionLockPath(lockDir, poolKey);
  const holder = await spawnFlockHolder(t, lockFile);

  // Live holder past deadline -> admission-timeout with exact allocateRetry command.
  const timedOut = await ensureProfile({
    config,
    identity: wtA.identity,
    stateRoot,
    lockDir,
    admitBudgetMs: 60,
    isPortAvailable: () => true,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reason, "admission-timeout");
  assert.equal(timedOut.retryCommand, config.commands.allocateRetry);
  assert.ok(timedOut.diagnostic.includes(config.commands.allocateRetry));

  // SIGKILL the holder -> kernel releases flock automatically with zero age-based lock stealing.
  await holder.killHard();

  // Concurrent ensureProfile calls serialized under real flock allocate distinct slots.
  const provider = createLinuxAdmissionProvider({ lockDir });
  const [resA, resB] = await Promise.all([
    ensureProfile({
      config,
      identity: wtA.identity,
      stateRoot,
      lockDir,
      provider,
      preferredSlotFn: (_p, _c, count) => count - 1,
      isPortAvailable: () => true,
    }),
    ensureProfile({
      config,
      identity: wtB.identity,
      stateRoot,
      lockDir,
      provider,
      preferredSlotFn: (_p, _c, count) => count - 1,
      isPortAvailable: () => true,
    }),
  ]);
  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);
  assert.notEqual(resA.record.slot, resB.record.slot);
  assert.deepEqual(
    [resA.record.slot, resB.record.slot].sort((a, b) => a - b),
    [1, 5],
  );
});

void test("WL-resource-explicit-slot & orphan slot protection: explicit slot fails once; orphan slot never stolen", async (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const lockDir = join(scratch, "locks");
  const config = makeConfig({ slotCount: 4, sharedReservedSlots: [0] });
  const wt = makeCheckout(scratch, "wt-exp");

  // Seed an orphan record whose directory does NOT exist at slot 2.
  const missingTarget = join(scratch, "worktrees", "wt-gone");
  const orphan: ResourceOwnerRecord = {
    version: 1,
    projectId: config.projectId,
    checkoutId: computeCheckoutId(missingTarget, wt.identity.repoCommon),
    repoCommon: wt.identity.repoCommon,
    canonicalTarget: missingTarget,
    adminDir: join(wt.identity.repoCommon, "worktrees", "wt-gone"),
    slot: 2,
    ports: { api: 4002, web: 5002 },
    configDigest: computeProfileConfigDigest(config.profile as ProfileConfig),
    status: "orphan",
    createdAt: "2026-12-19T11:00:00.000Z",
    updatedAt: "2026-12-19T11:00:00.000Z",
    allocatedBy: "worktree-resource",
  };
  const seeded = writeResourceRecord({ stateRoot, record: orphan });
  assert.equal(seeded.ok, true);

  // Explicit request for orphan's slot fails in one attempt with no fallback.
  const conflictOrphan = await ensureProfile({
    config,
    identity: wt.identity,
    stateRoot,
    lockDir,
    explicitSlot: 2,
    isPortAvailable: () => true,
  });
  assert.equal(conflictOrphan.ok, false);
  assert.equal(conflictOrphan.reason, "slot-unavailable");
  assert.equal(conflictOrphan.conflictKind, "leased");
  assert.equal(conflictOrphan.inspectCommand, config.commands.inspectResource);

  // Automatic allocation starting at slot 2 skips orphan's slot and picks slot 3.
  const auto = await ensureProfile({
    config,
    identity: wt.identity,
    stateRoot,
    lockDir,
    preferredSlotFn: () => 2,
    isPortAvailable: () => true,
  });
  assert.equal(auto.ok, true);
  assert.equal(auto.record.slot, 3);

  // Orphan record is still intact in the registry.
  const listed = listProjectResources({ stateRoot, projectId: config.projectId });
  assert.equal(listed.ok, true);
  assert.equal(listed.records.length, 2);
  assert.ok(listed.records.some((r) => r.checkoutId === orphan.checkoutId && r.slot === 2));
});

void test("security: rejects primary checkout, symlinked cache/parent, and corrupt registry", async (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const lockDir = join(scratch, "locks");
  const config = makeConfig();
  const { identity, targetDir } = makeCheckout(scratch, "wt-sec");

  // Primary checkout guard
  const primary = await ensureProfile({
    config,
    identity,
    canonicalPrimary: targetDir,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
  });
  assert.equal(primary.ok, false);
  assert.equal(primary.reason, "primary-checkout");

  // Invalid canonicalPrimary fails closed with invalid-identity (never silently skips guard).
  const invalidPrimaryInspect = inspectProfile({
    config,
    identity,
    canonicalPrimary: targetDir + "/sub/..",
    stateRoot,
  });
  assert.equal(invalidPrimaryInspect.ok, false);
  assert.equal(invalidPrimaryInspect.reason, "invalid-identity");
  const invalidPrimaryEnsure = await ensureProfile({
    config,
    identity,
    canonicalPrimary: "relative/primary",
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
  });
  assert.equal(invalidPrimaryEnsure.ok, false);
  assert.equal(invalidPrimaryEnsure.reason, "invalid-identity");

  // Invalid slotCount in unvalidated config returns invalid-identity instead of throwing.
  const badSlotCountInspect = inspectProfile({
    config: makeConfig({ slotCount: 0 }),
    identity,
    stateRoot,
  });
  assert.equal(badSlotCountInspect.ok, false);
  assert.equal(badSlotCountInspect.reason, "invalid-identity");

  // Symlinked cache file leaves outside file byte-identical.
  const outsideDir = join(scratch, "outside");
  mkdirSync(outsideDir, { mode: 0o700 });
  const outsideFile = join(outsideDir, "secret.json");
  writeFileSync(outsideFile, '{"keep":"outside"}\n', { mode: 0o600 });
  mkdirSync(join(targetDir, ".worktree"), { recursive: true, mode: 0o700 });
  symlinkSync(outsideFile, join(targetDir, ".worktree", "profile.json"));

  const symFileResult = await ensureProfile({
    config,
    identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
  });
  assert.equal(symFileResult.ok, false);
  assert.equal(symFileResult.reason, "cache-symlink-escape");
  assert.equal(readFileSync(outsideFile, "utf8"), '{"keep":"outside"}\n');

  // Symlinked cache parent directory pointing outside checkout rejected.
  rmSync(join(targetDir, ".worktree"), { recursive: true, force: true });
  symlinkSync(outsideDir, join(targetDir, ".worktree"));
  const symParentResult = await ensureProfile({
    config,
    identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
  });
  assert.equal(symParentResult.ok, false);
  assert.equal(symParentResult.reason, "cache-symlink-escape");

  // Intra-checkout symlinked cache parent directory rejected via O_NOFOLLOW (M11).
  rmSync(join(targetDir, ".worktree"), { recursive: true, force: true });
  const insideDir = join(targetDir, "real-cache-parent");
  mkdirSync(insideDir, { mode: 0o700 });
  symlinkSync(insideDir, join(targetDir, ".worktree"));
  const intraSymInspect = inspectProfile({ config, identity, stateRoot });
  assert.equal(intraSymInspect.ok, false);
  assert.equal(intraSymInspect.reason, "cache-symlink-escape");
  const intraSymEnsure = await ensureProfile({
    config,
    identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
  });
  assert.equal(intraSymEnsure.ok, false);
  assert.equal(intraSymEnsure.reason, "cache-symlink-escape");
  rmSync(insideDir, { recursive: true, force: true });

  // Symlinked stateRoot rejected by inspectProfile and ensureProfile.
  rmSync(join(targetDir, ".worktree"), { recursive: true, force: true });
  const realState = join(scratch, "real-state-sec");
  mkdirSync(realState, { mode: 0o700 });
  const linkState = join(scratch, "link-state-sec");
  symlinkSync(realState, linkState);
  const symStateInspect = inspectProfile({ config, identity, stateRoot: linkState });
  assert.equal(symStateInspect.ok, false);
  assert.equal(symStateInspect.reason, "registry-invalid");
  const symStateEnsure = await ensureProfile({
    config,
    identity,
    stateRoot: linkState,
    lockDir,
    isPortAvailable: () => true,
  });
  assert.equal(symStateEnsure.ok, false);
  assert.equal(symStateEnsure.reason, "registry-invalid");

  // Corrupt registry file causes fail-closed registry-invalid.
  rmSync(join(targetDir, ".worktree"), { recursive: true, force: true });
  const projectDir = join(stateRoot, config.projectId);
  mkdirSync(projectDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(projectDir, "f".repeat(64) + ".json"), "{corrupt", { mode: 0o600 });
  const corruptResult = await ensureProfile({
    config,
    identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
  });
  assert.equal(corruptResult.ok, false);
  assert.equal(corruptResult.reason, "registry-invalid");
});

void test("profile.command executes via superviseProcess with umask 077, env vars, argv-only, and no leaked secrets on failure", async (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const lockDir = join(scratch, "locks");
  const wtOk = makeCheckout(scratch, "wt-cmd-ok");
  const wtFail = makeCheckout(scratch, "wt-cmd-fail");

  // Verify env var naming helper.
  assert.deepEqual(profileEnvVars(4, { api: 4004, "web-dev": 5004 }), {
    SWARMREADY_SLOT: "4",
    SWARMREADY_PORT_API: "4004",
    SWARMREADY_PORT_WEB_DEV: "5004",
  });

  // Successful command writes observed env/umask/cwd/argv into a marker file inside targetDir.
  const okScript = join(wtOk.targetDir, "hook.mjs");
  writeFileSync(
    okScript,
    [
      'import { writeFileSync } from "node:fs";',
      "writeFileSync(",
      '  "hook-out.json",',
      "  JSON.stringify({",
      "    cwd: process.cwd(),",
      "    slot: process.env.SWARMREADY_SLOT,",
      "    api: process.env.SWARMREADY_PORT_API,",
      "    web: process.env.SWARMREADY_PORT_WEB,",
      "    arg: process.argv[2],",
      "  }),",
      ");",
    ].join("\n"),
    { mode: 0o600 },
  );

  const okConfig = makeConfig({
    command: [process.execPath, okScript, "$(echo should-not-expand);fixture@localhost"],
    timeoutMs: 5000,
  });
  const okResult = await ensureProfile({
    config: okConfig,
    identity: wtOk.identity,
    stateRoot,
    lockDir,
    explicitSlot: 2,
    isPortAvailable: () => true,
  });
  assert.equal(okResult.ok, true, JSON.stringify(okResult));

  const markerPath = join(wtOk.targetDir, "hook-out.json");
  // File created by child with default mode under umask 077 has no group/other permissions.
  assert.equal(Number(lstatSync(markerPath, { bigint: true }).mode & 0o077n), 0);
  const observed = JSON.parse(readFileSync(markerPath, "utf8")) as {
    cwd: string;
    slot: string;
    api: string;
    web: string;
    arg: string;
  };
  assert.equal(observed.cwd, wtOk.targetDir);
  assert.equal(observed.slot, "2");
  assert.equal(observed.api, "4002");
  assert.equal(observed.web, "5002");
  assert.equal(observed.arg, "$(echo should-not-expand);fixture@localhost");

  // Failing command emitting secret to stdout/stderr must NOT leak secret or leave active record.
  const secretToken = "SUPER_SECRET_TOKEN_987654";
  const failConfig = makeConfig({
    command: [
      process.execPath,
      "-e",
      `console.log(${JSON.stringify(secretToken)}); console.error(${JSON.stringify(secretToken)}); process.exit(1);`,
    ],
    timeoutMs: 5000,
  });
  const failResult = await ensureProfile({
    config: failConfig,
    identity: wtFail.identity,
    stateRoot,
    lockDir,
    explicitSlot: 4,
    isPortAvailable: () => true,
  });
  assert.equal(failResult.ok, false);
  assert.equal(failResult.reason, "profile-command-failed");
  assert.equal(failResult.retryCommand, failConfig.commands.allocateRetry);
  assert.equal(failResult.diagnostic.includes(secretToken), false);
  const failId = computeCheckoutId(wtFail.identity.canonicalTarget, wtFail.identity.repoCommon);
  const failRecord = readResourceRecord({
    stateRoot,
    projectId: failConfig.projectId,
    checkoutId: failId,
  });
  assert.equal(failRecord.status, "missing");
  assert.equal(existsSync(join(wtFail.targetDir, ".worktree", "profile.json")), false);
});

void test("F12 lock unlink race: unlinking rank-2 lock during profile.command fails closed without double slot or overwriting", async (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const lockDir = join(scratch, "locks");
  const config = makeConfig({
    slotCount: 4,
    sharedReservedSlots: [0],
    command: [process.execPath, "-e", "process.exit(0)"],
  });
  const wtA = makeCheckout(scratch, "wt-race-a");
  const wtB = makeCheckout(scratch, "wt-race-b");
  const poolKey = resourcePoolAdmissionKey("worktree-resource-pool", config.projectId);
  const poolLockFile = admissionLockPath(lockDir, poolKey);

  let resB: Awaited<ReturnType<typeof ensureProfile>> | undefined;
  const resA = await ensureProfile({
    config,
    identity: wtA.identity,
    stateRoot,
    lockDir,
    preferredSlotFn: () => 1,
    isPortAvailable: () => true,
    runCommand: async () => {
      // Simulate external unlink of the rank-2 lock file mid-hook while B races in.
      rmSync(poolLockFile, { force: true });
      resB = await ensureProfile({
        config,
        identity: wtB.identity,
        stateRoot,
        lockDir,
        preferredSlotFn: () => 1,
        isPortAvailable: () => true,
        runCommand: () => Promise.resolve({ ok: true }),
      });
      return { ok: true };
    },
  });

  assert.ok(resB !== undefined);
  assert.equal(resB.ok, true);
  assert.equal(resB.record.slot, 1);

  assert.equal(resA.ok, false);
  assert.equal(resA.reason, "admission-timeout");
  assert.equal(resA.retryCommand, config.commands.allocateRetry);
  assert.ok(resA.diagnostic.includes(config.commands.allocateRetry));

  // Caller A must NOT have persisted a record or written its local cache.
  const idA = computeCheckoutId(wtA.identity.canonicalTarget, wtA.identity.repoCommon);
  assert.equal(
    readResourceRecord({ stateRoot, projectId: config.projectId, checkoutId: idA }).status,
    "missing",
  );
  assert.equal(existsSync(join(wtA.targetDir, ".worktree", "profile.json")), false);

  // Caller B's persisted record must remain intact at slot 1.
  const storedB = readResourceRecord({
    stateRoot,
    projectId: config.projectId,
    checkoutId: resB.record.checkoutId,
  });
  assert.equal(storedB.status, "found");
  assert.equal(storedB.record.slot, 1);

  // Also verify Case 1 cache repair fails closed when verifyHeld returns false.
  const cacheB = join(wtB.targetDir, ".worktree", "profile.json");
  unlinkSync(cacheB);
  const realProvider = createLinuxAdmissionProvider({ lockDir });
  const lostProvider = {
    ...realProvider,
    verifyHeld: () => Promise.resolve(false),
  };
  const repairLost = await ensureProfile({
    config,
    identity: wtB.identity,
    stateRoot,
    lockDir,
    provider: lostProvider,
    isPortAvailable: () => true,
  });
  assert.equal(repairLost.ok, false);
  assert.equal(repairLost.reason, "admission-timeout");
  assert.equal(existsSync(cacheB), false);
});

void test("Case 2 replacement preserves preserved-by-policy status instead of silently resetting to active", async (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const lockDir = join(scratch, "locks");
  const configV1 = makeConfig();
  const configV2 = makeConfig({
    ports: [
      { name: "api", base: 4000 },
      { name: "web", base: 5000 },
      { name: "metrics", base: 6000 },
    ],
  });
  const wt = makeCheckout(scratch, "wt-preserved");

  const init = await ensureProfile({
    config: configV1,
    identity: wt.identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
  });
  assert.equal(init.ok, true);

  const marked = writeResourceRecord({
    stateRoot,
    record: { ...init.record, status: "preserved-by-policy" },
  });
  assert.equal(marked.ok, true);

  const replaced = await ensureProfile({
    config: configV2,
    identity: wt.identity,
    stateRoot,
    lockDir,
    apply: true,
    hasLiveResource: () => false,
    isPortAvailable: () => true,
  });
  assert.equal(replaced.ok, true);
  assert.equal(replaced.action, "replaced");
  assert.equal(replaced.record.status, "preserved-by-policy");
});

void test("Case 2 replacement fails closed when verifyHeld returns false right before writeResourceRecord", async (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const lockDir = join(scratch, "locks");
  const hookCmd = [process.execPath, "-e", "process.exit(0)"] as const;
  const configV1 = makeConfig({ command: [...hookCmd] });
  const configV2 = makeConfig({
    command: [...hookCmd],
    ports: [
      { name: "api", base: 4000 },
      { name: "web", base: 5000 },
      { name: "metrics", base: 6000 },
    ],
  });
  const wt = makeCheckout(scratch, "wt-case2-lost-lock");

  const init = await ensureProfile({
    config: configV1,
    identity: wt.identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
    runCommand: () => Promise.resolve({ ok: true }),
  });
  assert.equal(init.ok, true);

  const realProvider = createLinuxAdmissionProvider({ lockDir });
  let verifyCalls = 0;
  let hookRan = false;
  const lostBeforeWriteProvider = {
    ...realProvider,
    verifyHeld: (hold: Parameters<typeof realProvider.verifyHeld>[0]) => {
      verifyCalls += 1;
      // Call 1 is pre-command; allow it so profile.command runs.
      // Call 2 is immediately before writeResourceRecord; simulate lock loss.
      if (verifyCalls === 1) return realProvider.verifyHeld(hold);
      return Promise.resolve(false);
    },
  };

  const replaced = await ensureProfile({
    config: configV2,
    identity: wt.identity,
    stateRoot,
    lockDir,
    provider: lostBeforeWriteProvider,
    apply: true,
    hasLiveResource: () => false,
    isPortAvailable: () => true,
    runCommand: () => {
      hookRan = true;
      return Promise.resolve({ ok: true });
    },
  });

  assert.equal(hookRan, true);
  assert.equal(verifyCalls, 2);
  assert.equal(replaced.ok, false);
  assert.equal(replaced.reason, "admission-timeout");

  // Prior durable record must remain completely unchanged on disk.
  const stored = readResourceRecord({
    stateRoot,
    projectId: configV1.projectId,
    checkoutId: init.record.checkoutId,
  });
  assert.equal(stored.status, "found");
  assert.equal(stored.record.configDigest, init.record.configDigest);
  assert.deepEqual(stored.record.ports, init.record.ports);
});

void test("defaultRunProfileCommand kills spawned child and grandchild process group on timeout", async (t) => {
  const scratch = makeScratchDir(t);
  const wt = makeCheckout(scratch, "wt-tmo");
  const pidFile = join(wt.targetDir, "grandchild.pid");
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

  const result = await defaultRunProfileCommand({
    command: [
      process.execPath,
      "-e",
      `const cp = require("node:child_process"); const fs = require("node:fs"); const c = cp.spawn(process.execPath, ["-e", "setTimeout(()=>{}, 30000)"], { stdio: "ignore" }); fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setTimeout(()=>{}, 30000);`,
    ],
    cwd: wt.targetDir,
    timeoutMs: 600,
    slot: 1,
    ports: { api: 4001 },
    env: {
      LC_ALL: "C",
      PATH: "/usr/bin:/bin",
      SWARMREADY_SLOT: "1",
      AGENT_EVIDENCE_ROOT_WITHIN: scratch,
    },
    monotonic: () => performance.now(),
  });

  assert.equal(result.ok, false);
  assert.equal(existsSync(pidFile), true);
  gcPid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isSafeInteger(gcPid) && gcPid > 0);

  // Brief settle window for kernel reaping after SIGKILL to process group.
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.throws(() => process.kill(gcPid as number, 0), /ESRCH/u);
});

void test("defaultRunProfileCommand closes all inherited non-CLOEXEC FDs >= 3 (including >= 10) while preserving witness lock", (t) => {
  const scratch = makeScratchDir(t);
  const wt = makeCheckout(scratch, "wt-fd10");
  const sentinel4 = join(scratch, "inherited-sentinel-fd4.txt");
  const sentinel42 = join(scratch, "inherited-sentinel-fd42.txt");
  const sentinel142 = join(scratch, "inherited-sentinel-fd142.txt");
  const witnessLockFile = join(scratch, "witness.lock");
  writeFileSync(sentinel4, "SECRET_FD4\n", { mode: 0o600 });
  writeFileSync(sentinel42, "SECRET_FD42\n", { mode: 0o600 });
  writeFileSync(sentinel142, "SECRET_FD142\n", { mode: 0o600 });
  writeFileSync(witnessLockFile, "", { mode: 0o600 });
  const outFile = join(wt.targetDir, "fd-out.json");
  const flockBin = existsSync("/usr/bin/flock")
    ? "/usr/bin/flock"
    : existsSync("/bin/flock")
      ? "/bin/flock"
      : undefined;
  const inspectChildScript = `
    const fs = require("node:fs");
    const cp = require("node:child_process");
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
    fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
      openFds,
      targets,
      readable,
      witnessLockHeld,
      witnessEnv: process.env.SWARMREADY_WITNESS_LOCK ?? null,
    }));
  `;
  const driver = [
    `import { defaultRunProfileCommand } from ${JSON.stringify(new URL("./resource-profile.ts", import.meta.url).href)};`,
    `import { flockProgram } from ${JSON.stringify(new URL("./git-program.ts", import.meta.url).href)};`,
    `import { runWithWitnessContext } from ${JSON.stringify(new URL("./witness-context.ts", import.meta.url).href)};`,
    `const flockBin = ${JSON.stringify(flockBin ?? null)};`,
    `const witnessFile = ${JSON.stringify(witnessLockFile)};`,
    "const run = () => defaultRunProfileCommand({",
    `  command: [process.execPath, "-e", ${JSON.stringify(inspectChildScript)}],`,
    `  cwd: ${JSON.stringify(wt.targetDir)},`,
    "  timeoutMs: 5000,",
    "  slot: 1,",
    "  ports: { api: 4001 },",
    '  env: { LC_ALL: "C", PATH: "/usr/bin:/bin", SWARMREADY_SLOT: "1" },',
    "  monotonic: () => performance.now(),",
    "});",
    "const r = flockBin === null ? await run() : await runWithWitnessContext({",
    '  scope: "test",',
    "  prepareHelper: () => Promise.resolve({ action: 'launch', launch: { flock: flockProgram(flockBin), file: witnessFile } }),",
    "  finishHelper: () => Promise.resolve(),",
    "}, run);",
    "if (!r.ok) { console.error(JSON.stringify(r)); process.exit(2); }",
  ].join("\n");
  // Inherit real sentinel files on fd 4, fd 42, and fd 142 without CLOEXEC.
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
  const observed = JSON.parse(readFileSync(outFile, "utf8")) as {
    openFds: number[];
    targets: string[];
    readable: Record<string, string>;
    witnessLockHeld: boolean | null;
    witnessEnv: string | null;
  };
  for (const sentinel of [sentinel4, sentinel42, sentinel142]) {
    assert.equal(observed.targets.includes(sentinel), false, `leaked sentinel ${sentinel}`);
  }
  for (const fd of [4, 42, 142]) {
    assert.equal(
      observed.readable[String(fd)]?.includes("SECRET_FD"),
      false,
      `fd ${String(fd)} remained readable`,
    );
    assert.equal(
      observed.openFds.includes(fd) &&
        observed.targets.some((target) => target.includes("inherited-sentinel-fd")),
      false,
    );
  }
  // Witness lock must stay held while profile.command executes (and release afterward),
  // without leaking SWARMREADY_WITNESS_LOCK into profile.command's environment.
  if (flockBin !== undefined) {
    assert.equal(observed.witnessLockHeld, true);
    assert.equal(childProcess.spawnSync(flockBin, ["-n", witnessLockFile, "/bin/true"]).status, 0);
  }
  assert.equal(observed.witnessEnv, null);
});

void test("#673: readLocalCacheAnchored rejects hardlinked cache files (nlink !== 1)", async (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const lockDir = join(scratch, "locks");
  const config = makeConfig();
  const wt = makeCheckout(scratch, "wt-hardlink");

  const first = await ensureProfile({
    config,
    identity: wt.identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
  });
  assert.equal(first.ok, true);

  const cacheFile = join(wt.targetDir, ".worktree", "profile.json");
  const extraLink = join(scratch, "hardlink-alias.json");
  linkSync(cacheFile, extraLink);

  const inspected = inspectProfile({ config, identity: wt.identity, stateRoot });
  assert.equal(inspected.ok, false);
  assert.equal(inspected.reason, "cache-symlink-escape");
  assert.match(inspected.diagnostic, /extra links/u);

  const ensured = await ensureProfile({
    config,
    identity: wt.identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
  });
  assert.equal(ensured.ok, false);
  assert.equal(ensured.reason, "cache-symlink-escape");
});

void test("#673: defaultRunProfileCommand strips SWARMREADY_WITNESS_LOCK from direct caller ctx.env", async (t) => {
  const scratch = makeScratchDir(t);
  const wt = makeCheckout(scratch, "wt-strip-witness");
  const outFile = join(scratch, "witness-env-out.json");
  const res = await defaultRunProfileCommand({
    command: [
      process.execPath,
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ witness: process.env.SWARMREADY_WITNESS_LOCK ?? null, slot: process.env.SWARMREADY_SLOT ?? null }));`,
    ],
    cwd: wt.targetDir,
    timeoutMs: 5000,
    slot: 2,
    ports: { api: 4002 },
    env: {
      AGENT_EVIDENCE_ROOT_WITHIN: scratch,
      LC_ALL: "C",
      PATH: "/usr/bin:/bin",
      SWARMREADY_SLOT: "2",
      SWARMREADY_WITNESS_LOCK: "/var/lib/secret-witness.lock",
    },
    monotonic: () => performance.now(),
  });
  assert.equal(res.ok, true, res.detail);
  const observed = JSON.parse(readFileSync(outFile, "utf8")) as {
    witness: string | null;
    slot: string | null;
  };
  assert.equal(observed.witness, null);
  assert.equal(observed.slot, "2");
});

void test("#673: profileCommandLauncher rejects /proc/self/fdinfo and /proc/self/fd overmounts independently", (t) => {
  if (process.platform !== "linux") return;
  const scratch = makeScratchDir(t);
  const wt = makeCheckout(scratch, "wt-launcher-proc");
  const preload = join(scratch, "mock-mountinfo.cjs");
  writeFileSync(
    preload,
    [
      'const fs = require("node:fs");',
      "const origReadFileSync = fs.readFileSync;",
      "fs.readFileSync = function (p, ...rest) {",
      '  if (p === "/proc/self/mountinfo" && process.env.TEST_MOCK_MOUNTINFO !== undefined) {',
      "    return process.env.TEST_MOCK_MOUNTINFO;",
      "  }",
      "  return origReadFileSync.call(fs, p, ...rest);",
      "};",
    ].join("\n"),
    { mode: 0o600 },
  );

  const runWithMountinfo = (mountinfo: string) =>
    childProcess.spawnSync(
      process.execPath,
      [
        "--require",
        preload,
        "-e",
        profileCommandLauncher,
        wt.targetDir,
        "0",
        process.execPath,
        "-e",
        "process.exit(0)",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, TEST_MOCK_MOUNTINFO: mountinfo },
      },
    );

  // Valid /proc mount -> both /proc/self/fd and /proc/self/fdinfo resolve to proc.
  const okRes = runWithMountinfo(
    "1 1 8:1 / / rw - ext4 /dev/sda1 rw\n" +
      "21 1 0:4 / /proc rw,nosuid,nodev,noexec - proc proc rw\n",
  );
  assert.equal(okRes.status, 0, okRes.stderr);

  // Overmount at /proc/self/fdinfo -> must fail closed with exit 1.
  const fdinfoOvermount = runWithMountinfo(
    "1 1 8:1 / / rw - ext4 /dev/sda1 rw\n" +
      "21 1 0:4 / /proc rw,nosuid,nodev,noexec - proc proc rw\n" +
      "22 21 0:50 / /proc/self/fdinfo rw,nosuid - tmpfs tmpfs rw\n",
  );
  assert.equal(fdinfoOvermount.status, 1, "fdinfo overmount must exit 1");

  // Overmount at /proc/self/fd -> must fail closed with exit 1.
  const fdOvermount = runWithMountinfo(
    "1 1 8:1 / / rw - ext4 /dev/sda1 rw\n" +
      "21 1 0:4 / /proc rw,nosuid,nodev,noexec - proc proc rw\n" +
      "22 21 0:50 / /proc/self/fd rw,nosuid - tmpfs tmpfs rw\n",
  );
  assert.equal(fdOvermount.status, 1, "fd overmount must exit 1");

  // Unrelated sibling /proc/self/fd2 tmpfs must NOT false-positive.
  const siblingTmpfs = runWithMountinfo(
    "1 1 8:1 / / rw - ext4 /dev/sda1 rw\n" +
      "21 1 0:4 / /proc rw,nosuid,nodev,noexec - proc proc rw\n" +
      "22 21 0:50 / /proc/self/fd2 rw,nosuid - tmpfs tmpfs rw\n",
  );
  assert.equal(siblingTmpfs.status, 0, siblingTmpfs.stderr);
});

void test("ensureProfile fails closed with resource-orphan on orphan record (matching --check)", async (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const lockDir = join(scratch, "locks");
  const config = makeConfig();
  const wt = makeCheckout(scratch, "wt-orphan-self");

  // First allocate normally so both registry record and local cache exist.
  const initial = await ensureProfile({
    config,
    identity: wt.identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
  });
  assert.equal(initial.ok, true);

  // Mark the checkout's own record as orphan.
  const orphanRecord: ResourceOwnerRecord = {
    ...initial.record,
    status: "orphan",
    updatedAt: "2026-12-19T12:00:00.000Z",
  };
  assert.equal(writeResourceRecord({ stateRoot, record: orphanRecord }).ok, true);

  // Case 1 (same configDigest): ensureProfile must fail closed with resource-orphan.
  const ensureSame = await ensureProfile({
    config,
    identity: wt.identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
  });
  assert.equal(ensureSame.ok, false);
  assert.equal(ensureSame.reason, "resource-orphan");
  assert.equal(ensureSame.inspectCommand, config.commands.inspectResource);

  // Case 2 (configDigest changed + apply): ensureProfile must still fail closed with resource-orphan.
  const changedConfig = makeConfig({
    ports: [
      { name: "api", base: 4500 },
      { name: "web", base: 5500 },
    ],
  });
  const ensureChanged = await ensureProfile({
    config: changedConfig,
    identity: wt.identity,
    stateRoot,
    lockDir,
    apply: true,
    hasLiveResource: () => false,
    isPortAvailable: () => true,
  });
  assert.equal(ensureChanged.ok, false);
  assert.equal(ensureChanged.reason, "resource-orphan");
  assert.equal(ensureChanged.inspectCommand, changedConfig.commands.inspectResource);
});

void test("W8-1: ensureProfile captures and persists live targetPin on allocated and replaced ResourceOwnerRecord", async (t) => {
  const scratch = makeScratchDir(t, "w8-1-prof-pin-");
  const stateRoot = join(scratch, "state");
  const lockDir = join(scratch, "locks");
  const config = makeConfig();
  const wt = makeCheckout(scratch, "wt-pin-alloc");

  const expectedPin = captureTargetPin(wt.targetDir);
  assert.equal(expectedPin.ok, true);

  // inspectProfile stays strictly zero-write.
  const inspected = inspectProfile({ config, identity: wt.identity, stateRoot });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.status, "unallocated");
  assert.equal(existsSync(stateRoot), false);

  // First allocation persists targetPin matching live target directory.
  const allocated = await ensureProfile({
    config,
    identity: wt.identity,
    stateRoot,
    lockDir,
    isPortAvailable: () => true,
  });
  assert.equal(allocated.ok, true);
  assert.ok(allocated.record.targetPin !== undefined);
  assert.equal(verifyTargetPinMatches(expectedPin.pin, allocated.record.targetPin), true);

  const stored = readResourceRecord({
    stateRoot,
    projectId: config.projectId,
    checkoutId: allocated.record.checkoutId,
  });
  assert.equal(stored.status, "found");
  assert.deepEqual(stored.record.targetPin, expectedPin.pin);

  // Config replacement also persists targetPin.
  const updatedConfig = makeConfig({
    ports: [
      { name: "api", base: 4600 },
      { name: "web", base: 5600 },
    ],
  });
  const replaced = await ensureProfile({
    config: updatedConfig,
    identity: wt.identity,
    stateRoot,
    lockDir,
    apply: true,
    hasLiveResource: () => false,
    isPortAvailable: () => true,
  });
  assert.equal(replaced.ok, true);
  assert.equal(replaced.action, "replaced");
  assert.ok(replaced.record.targetPin !== undefined);
  assert.equal(verifyTargetPinMatches(expectedPin.pin, replaced.record.targetPin), true);
});
