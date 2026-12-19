import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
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
import { ensureProfile, inspectProfile, profileEnvVars } from "./resource-profile.ts";
import {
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

  // Symlinked cache parent directory rejected.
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
  assert.equal(okResult.ok, true);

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
