import assert from "node:assert/strict";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { childProcess } from "../test/worktree-process.ts";
import {
  acquireResourcePool,
  adminAdmissionKey,
  admissionLockFilename,
  admissionLockPath,
  admissionTimeoutDiagnostic,
  AdmissionUnavailableError,
  admitBatch,
  compareAdmissionKeys,
  createLinuxAdmissionProvider,
  holdId,
  pathAdmissionKey,
  resourcePoolAdmissionKey,
  sortAdmissionKeys,
} from "./admission.ts";
import { flockFd, resolveFlock } from "./git.ts";
import { isTmpPath, verifyLockDirectory, type DirectoryCheck } from "./lock-dir.ts";
import { missingSeam, platformSeams } from "./platform.ts";

// Pick a writable parent outside /tmp so tests exercise real non-/tmp lock
// verification on both local Linux hosts and GitHub Actions Ubuntu runners.
function nonTmpRoot(): string {
  const candidates = [process.env.RUNNER_TEMP, tmpdir(), "/var/tmp", homedir()];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === "") continue;
    try {
      const real = realpathSync(candidate);
      if (!isTmpPath(real)) return real;
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error("No writable local directory outside /tmp available for lock tests.");
}

function makeLockDir(t: TestContext, prefix = "sr-admit-"): string {
  const root = mkdtempSync(join(nonTmpRoot(), prefix));
  const dir = join(root, "locks");
  mkdirSync(dir, { mode: 0o700 });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return dir;
}

function requireDirFailure(check: DirectoryCheck): Extract<DirectoryCheck, { ok: false }> {
  assert.equal(check.ok, false);
  return check;
}

// Spawn a short-lived child holding flock(2) on lockPath until stopped.
async function spawnFlockHolder(
  t: TestContext,
  lockPath: string,
  mode: "exclusive" | "shared" = "exclusive",
): Promise<{ stop: () => Promise<void> }> {
  const script = `
    const fs = require("node:fs");
    const cp = require("node:child_process");
    const [lockPath, mode] = process.argv.slice(1);
    const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
    const args = mode === "shared" ? ["-s", "-n", "1"] : ["-n", "1"];
    const r = cp.spawnSync("/usr/bin/flock", args, { stdio: ["ignore", fd, "ignore"] });
    if (r.status !== 0) process.exit(2);
    process.stdout.write("ready\\n");
    process.stdin.resume();
    process.stdin.on("end", () => { fs.closeSync(fd); process.exit(0); });
  `;
  const child = childProcess.spawn(process.execPath, ["-e", script, lockPath, mode], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once("exit", () => resolve());
    });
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
    }, 200);
    await exited;
    clearTimeout(timer);
  };
  t.after(stop);
  await new Promise<void>((resolve, reject) => {
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("ready\n")) resolve();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString();
    });
    child.once("exit", (code) => {
      if (!out.includes("ready\n"))
        reject(new Error("Holder exited early with code " + String(code) + ": " + err));
    });
  });
  return { stop };
}

void test("3-rank total order sorts bytewise by (rank, scope, key) and deduplicates aliases", () => {
  const common = Buffer.from("/repo/.git");
  const parent = pathAdmissionKey(common, "/trees/parent");
  const child = pathAdmissionKey(common, "/trees/parent/val-child");
  const aliasDuplicate = pathAdmissionKey(common, "/trees/parent");
  const admin = adminAdmissionKey(common, "/repo/.git/worktrees/parent");
  const pool = resourcePoolAdmissionKey(common, "slot-pool");
  const rawBytes = pathAdmissionKey(common, Buffer.from([0x2f, 0xff, 0x61]));

  const [k0, k1, k2, k3, k4] = sortAdmissionKeys([
    pool,
    child,
    admin,
    rawBytes,
    aliasDuplicate,
    parent,
  ]);
  assert.ok(k0 && k1 && k2 && k3 && k4);
  assert.equal(compareAdmissionKeys(k0, parent), 0);
  assert.equal(compareAdmissionKeys(k1, child), 0);
  assert.equal(compareAdmissionKeys(k2, rawBytes), 0);
  assert.equal(compareAdmissionKeys(k3, admin), 0);
  assert.equal(compareAdmissionKeys(k4, pool), 0);
  assert.match(admissionLockFilename(parent), /^0-[0-9a-f]{64}\.lock$/u);
  assert.match(admissionLockFilename(admin), /^1-[0-9a-f]{64}\.lock$/u);
  assert.match(admissionLockFilename(pool), /^2-[0-9a-f]{64}\.lock$/u);
  // WL-registered-path-symlink: canonical spelling hashes to one identical key.
  assert.equal(admissionLockFilename(parent), admissionLockFilename(aliasDuplicate));
});

void test(
  "lock directory verification enforces 0700, owner, no symlink, outside /tmp, outside excluded, local writable FS",
  { skip: process.platform !== "linux" },
  (t) => {
    const dir = makeLockDir(t);
    assert.equal(verifyLockDirectory(dir).ok, true);

    // Reject /tmp paths directly and via canonical fd link.
    assert.equal(requireDirFailure(verifyLockDirectory("/tmp")).code, "tmp");
    assert.equal(
      requireDirFailure(verifyLockDirectory(dir, { readFdPath: () => "/tmp/escaped" })).code,
      "tmp",
    );

    // Reject wrong mode and return actionable chmod 0700 next.
    chmodSync(dir, 0o755);
    const badMode = requireDirFailure(verifyLockDirectory(dir));
    assert.equal(badMode.code, "mode");
    assert.match(badMode.next, /^chmod 0700 /u);
    chmodSync(dir, 0o700);

    // Reject wrong owner.
    const badOwner = requireDirFailure(
      verifyLockDirectory(dir, { euid: () => (process.getuid?.() ?? 1000) + 1 }),
    );
    assert.equal(badOwner.code, "owner");

    // Reject symlink.
    const link = join(dir, "link");
    const target = join(dir, "real");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, link);
    assert.equal(requireDirFailure(verifyLockDirectory(link)).code, "symlink");

    // Reject regular file.
    const regular = join(dir, "file");
    writeFileSync(regular, "", { mode: 0o600 });
    assert.equal(requireDirFailure(verifyLockDirectory(regular)).code, "not-directory");

    // Reject excluded paths (inside target, admin or common).
    assert.equal(
      requireDirFailure(verifyLockDirectory(target, { excluded: [dir] })).code,
      "excluded",
    );

    // Reject NFS, FUSE and read-only mounts via mountinfo.
    assert.equal(
      requireDirFailure(
        verifyLockDirectory(dir, {
          readFdinfo: () => "pos:\t0\nflags:\t02000000\nmnt_id:\t42\n",
          readMountinfo: () => "42 1 0:50 / /mnt/locks rw - nfs4 server:/export rw\n",
        }),
      ).code,
      "filesystem",
    );

    assert.equal(
      requireDirFailure(
        verifyLockDirectory(dir, {
          readFdinfo: () => "pos:\t0\nflags:\t02000000\nmnt_id:\t42\n",
          readMountinfo: () => "42 1 0:51 / /mnt/locks rw - fuse.sshfs remote:/ rw\n",
        }),
      ).code,
      "filesystem",
    );

    assert.equal(
      requireDirFailure(
        verifyLockDirectory(dir, {
          readFdinfo: () => "pos:\t0\nflags:\t02000000\nmnt_id:\t42\n",
          readMountinfo: () => "42 1 8:1 / /mnt/locks rw - ext4 /dev/sda1 ro\n",
        }),
      ).code,
      "readonly",
    );
  },
);

void test(
  "WL-concurrent-retirement missing flock and bad lockdir throw admission-unavailable with actionable next",
  { skip: process.platform !== "linux" },
  async (t) => {
    const dir = makeLockDir(t);
    const key = pathAdmissionKey("/repo/.git", "/trees/a");

    const noFlock = createLinuxAdmissionProvider({ lockDir: dir, flock: null });
    await assert.rejects(
      () => noFlock.acquire([key], "exclusive", performance.now()),
      (error: unknown) =>
        error instanceof AdmissionUnavailableError && error.next.includes("util-linux"),
    );

    chmodSync(dir, 0o755);
    const badDir = createLinuxAdmissionProvider({ lockDir: dir });
    await assert.rejects(
      () => badDir.acquire([key], "exclusive", performance.now()),
      (error: unknown) =>
        error instanceof AdmissionUnavailableError && error.next.includes("chmod 0700"),
    );
    chmodSync(dir, 0o700);
  },
);

void test(
  "WL-concurrent-retirement SH/EX matrix, partial-lock cleanup, verifyHeld (F12) and mutator FD inheritance",
  { skip: process.platform !== "linux" },
  async (t) => {
    // capability: requires util-linux flock at /usr/bin/flock or /bin/flock.
    if (resolveFlock() === undefined) {
      t.skip("util-linux flock unavailable");
      return;
    }
    const dir = makeLockDir(t);
    const provider = createLinuxAdmissionProvider({ lockDir: dir });
    const k0 = pathAdmissionKey("/repo/.git", "/trees/a");
    const k1 = adminAdmissionKey("/repo/.git", "/repo/.git/worktrees/a");

    // Shared + shared coexist; exclusive is blocked by shared.
    const sh1 = await provider.acquire([k0], "shared", performance.now());
    assert.ok(sh1);
    const sh2 = await provider.acquire([k0], "shared", performance.now());
    assert.ok(sh2);
    assert.equal(await provider.acquire([k0], "exclusive", performance.now()), undefined);
    await provider.release(sh1);
    await provider.release(sh2);

    // Partial-lock cleanup: k1 held by another process -> acquiring [k0, k1]
    // closes k0 immediately and holds zero partial locks.
    const holderK1 = await spawnFlockHolder(t, admissionLockPath(dir, k1), "exclusive");
    assert.equal(await provider.acquire([k0, k1], "exclusive", performance.now()), undefined);
    // k0 must be free immediately.
    const checkK0 = await provider.acquire([k0], "exclusive", performance.now());
    assert.ok(checkK0);
    await provider.release(checkK0);
    await holderK1.stop();

    // Acquire [k0, k1] exclusively, verifyHeld succeeds, external unlink fails verifyHeld (F12).
    const hold = await provider.acquire([k0, k1], "exclusive", performance.now());
    assert.ok(hold);
    assert.equal(await provider.verifyHeld(hold), true);
    const [fd0, fd1] = provider.mutatorFds(hold);
    assert.ok(fd0 !== undefined && fd1 !== undefined);

    // Mutator FD inheritance: pass mutatorFds to a child, release in parent
    // (closing parent FDs without LOCK_UN). Lock must stay held until child exits.
    const child = childProcess.spawn(
      process.execPath,
      ["-e", 'process.stdout.write("held\\n"); process.stdin.resume();'],
      { stdio: ["pipe", "pipe", "ignore", fd0, fd1] },
    );
    t.after(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already exited child.
      }
    });
    await new Promise<void>((resolve) => {
      child.stdout?.once("data", () => resolve());
    });
    // Release parent FDs without LOCK_UN.
    await provider.release(hold);
    assert.equal(await provider.verifyHeld(hold), false);
    assert.deepEqual(provider.mutatorFds(hold), []);

    // Lock must STILL be held by the surviving child!
    assert.equal(await provider.acquire([k0], "exclusive", performance.now()), undefined);
    assert.equal(await provider.acquire([k1], "exclusive", performance.now()), undefined);

    // Stop child -> kernel releases flock(2) immediately.
    const childDone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGKILL");
    await childDone;

    const reacquired = await provider.acquire([k0, k1], "exclusive", performance.now());
    assert.ok(reacquired);
    assert.equal(await provider.verifyHeld(reacquired), true);
    // F12: external unlink invalidates verifyHeld immediately.
    unlinkSync(admissionLockPath(dir, k0));
    assert.equal(await provider.verifyHeld(reacquired), false);
    await provider.release(reacquired);
  },
);

void test(
  "acquire retries fstat === lstat loop when concurrent GC unlinks lock file mid-acquire",
  { skip: process.platform !== "linux" },
  async (t) => {
    // capability: requires util-linux flock at /usr/bin/flock or /bin/flock.
    if (resolveFlock() === undefined) {
      t.skip("util-linux flock unavailable");
      return;
    }
    const dir = makeLockDir(t);
    const k0 = pathAdmissionKey("/repo/.git", "/trees/race");
    const lockPath = admissionLockPath(dir, k0);
    let attempts = 0;
    const provider = createLinuxAdmissionProvider({
      lockDir: dir,
      flockRunner: async (program, fd, mode) => {
        attempts++;
        const outcome = await flockFd(program, fd, mode);
        if (attempts === 1 && outcome === "ok") {
          // Simulate concurrent GC unlink right after flock succeeds.
          unlinkSync(lockPath);
        }
        return outcome;
      },
    });
    const hold = await provider.acquire([k0], "exclusive", performance.now());
    assert.ok(hold);
    assert.equal(attempts, 2);
    assert.equal(await provider.verifyHeld(hold), true);
    await provider.release(hold);
  },
);

void test(
  "WL-concurrent-retirement two-pass admitBatch runs Pass 1 immediately, starts D_admit after Pass 1, backs off with zero locks held, and reports fuser diagnostic on timeout",
  { skip: process.platform !== "linux" },
  async (t) => {
    // capability: requires util-linux flock at /usr/bin/flock or /bin/flock.
    if (resolveFlock() === undefined) {
      t.skip("util-linux flock unavailable");
      return;
    }
    const dir = makeLockDir(t);
    const common = Buffer.from("/repo/.git");
    const keyA0 = pathAdmissionKey(common, "/trees/a");
    const keysA = [keyA0, adminAdmissionKey(common, "/repo/.git/worktrees/a")];
    const keyB0 = pathAdmissionKey(common, "/trees/b");
    const keysB = [keyB0, adminAdmissionKey(common, "/repo/.git/worktrees/b")];
    const keyC0 = pathAdmissionKey(common, "/trees/c");
    const keysC = [keyC0, adminAdmissionKey(common, "/repo/.git/worktrees/c")];

    // Hold B and C externally; A is free.
    const holderB = await spawnFlockHolder(t, admissionLockPath(dir, keyB0), "exclusive");
    const holderC = await spawnFlockHolder(t, admissionLockPath(dir, keyC0), "exclusive");

    let clock = 1000;
    const sleeps: number[] = [];
    let releasedBOnSleep = false;
    let bProbedFreeDuringBackoff = false;
    const probeProvider = createLinuxAdmissionProvider({ lockDir: dir });
    const provider = createLinuxAdmissionProvider({
      lockDir: dir,
      monotonic: () => clock,
      sleep: (ms) => {
        sleeps.push(ms);
        clock += ms;
        return Promise.resolve();
      },
    });

    const result = await admitBatch(
      provider,
      [
        { id: "C", item: "c", keys: keysC },
        { id: "B", item: "b", keys: keysB },
        { id: "A", item: "a", keys: keysA },
      ],
      {
        admitBudgetMs: 175,
        monotonic: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          if (!releasedBOnSleep) {
            releasedBOnSleep = true;
            await holderB.stop();
          } else {
            // While backing off because C is still busy, B must NOT be held!
            const probe = await probeProvider.acquire([keyB0], "exclusive", performance.now());
            if (probe !== undefined) {
              bProbedFreeDuringBackoff = true;
              await probeProvider.release(probe);
            }
          }
          clock += ms;
        },
        onPass1: (admitted) => {
          assert.deepEqual(
            admitted.map((g) => g.group.id),
            ["A"],
          );
          // Pass 1 takes 10,000 ms; D_admit must still start AFTER Pass 1 finishes!
          clock += 10_000;
          return Promise.resolve();
        },
        onPass2: (admitted) => {
          assert.deepEqual(
            admitted.map((g) => g.group.id),
            ["B"],
          );
          return Promise.resolve();
        },
      },
    );

    assert.deepEqual(result.pass1Ids, ["A"]);
    assert.deepEqual(result.pass2Ids, ["B"]);
    assert.equal(bProbedFreeDuringBackoff, true);
    // Backoff schedule: 25, 50, 100 = 175 ms full D_admit after Pass 1.
    assert.deepEqual(sleeps, [25, 50, 100]);
    const [timedOut] = result.timedOut;
    assert.ok(timedOut);
    assert.equal(result.timedOut.length, 1);
    assert.equal(timedOut.group.id, "C");
    assert.equal(timedOut.reason, "admission-timeout");
    assert.equal(timedOut.diagnostic, admissionTimeoutDiagnostic(dir, keysC));
    assert.match(timedOut.diagnostic, /^fuser -v /u);

    await holderC.stop();
  },
);

void test(
  "rank-2 resource pool lock (O14) returns admission-timeout with fuser diagnostic when contended",
  { skip: process.platform !== "linux" },
  async (t) => {
    // capability: requires util-linux flock at /usr/bin/flock or /bin/flock.
    if (resolveFlock() === undefined) {
      t.skip("util-linux flock unavailable");
      return;
    }
    const dir = makeLockDir(t);
    const poolKey = resourcePoolAdmissionKey("/repo/.git", "runtime-slots");
    const holder = await spawnFlockHolder(t, admissionLockPath(dir, poolKey), "exclusive");

    let clock = 0;
    const provider = createLinuxAdmissionProvider({
      lockDir: dir,
      monotonic: () => clock,
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
    });
    const timedOut = await acquireResourcePool(provider, poolKey, {
      admitBudgetMs: 100,
      monotonic: () => clock,
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.reason, "admission-timeout");
    assert.equal(timedOut.diagnostic, admissionTimeoutDiagnostic(dir, [poolKey]));
    await holder.stop();

    const acquired = await acquireResourcePool(provider, poolKey, {
      admitBudgetMs: 100,
      monotonic: () => clock,
    });
    assert.equal(acquired.ok, true);
    await provider.release(acquired.hold);
  },
);

void test(
  "opportunistic admission GC unlinks idle >24h lock files, preserves busy/fresh/.gc.lock/witness",
  { skip: process.platform !== "linux" },
  async (t) => {
    const flock = resolveFlock();
    // capability: requires util-linux flock at /usr/bin/flock or /bin/flock.
    if (flock === undefined) {
      t.skip("util-linux flock unavailable");
      return;
    }
    const dir = makeLockDir(t);
    const witnessDir = join(dir, "witness");
    mkdirSync(witnessDir, { mode: 0o700 });

    const idleOldKey = pathAdmissionKey("/repo/.git", "/trees/idle-old");
    const busyOldKey = pathAdmissionKey("/repo/.git", "/trees/busy-old");
    const freshKey = pathAdmissionKey("/repo/.git", "/trees/fresh");

    const idleOldPath = admissionLockPath(dir, idleOldKey);
    const busyOldPath = admissionLockPath(dir, busyOldKey);
    const freshPath = admissionLockPath(dir, freshKey);
    const gcLockPath = join(dir, ".gc.lock");

    writeFileSync(idleOldPath, "", { mode: 0o600 });
    writeFileSync(freshPath, "", { mode: 0o600 });
    writeFileSync(gcLockPath, "", { mode: 0o600 });
    const holder = await spawnFlockHolder(t, busyOldPath, "exclusive");

    const oldSeconds = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    utimesSync(idleOldPath, oldSeconds, oldSeconds);
    utimesSync(busyOldPath, oldSeconds, oldSeconds);
    utimesSync(gcLockPath, oldSeconds, oldSeconds);
    utimesSync(witnessDir, oldSeconds, oldSeconds);

    const provider = createLinuxAdmissionProvider({ lockDir: dir });
    await provider.gc(dir);

    assert.equal(existsSync(idleOldPath), false, "idle >24h lock should be unlinked");
    assert.equal(existsSync(busyOldPath), true, "busy >24h lock must survive GC");
    assert.equal(existsSync(freshPath), true, "fresh lock must survive GC");
    assert.equal(existsSync(gcLockPath), true, ".gc.lock must survive GC");
    assert.equal(existsSync(witnessDir), true, "witness/ must survive GC");

    // When .gc.lock is held, GC skips cleanly.
    const gcFd = openSync(gcLockPath, constants.O_RDWR | constants.O_NOFOLLOW);
    assert.equal(await flockFd(flock, gcFd, "exclusive"), "ok");
    writeFileSync(idleOldPath, "", { mode: 0o600 });
    utimesSync(idleOldPath, oldSeconds, oldSeconds);
    await provider.gc(dir);
    assert.equal(existsSync(idleOldPath), true, "GC must skip while .gc.lock is busy");
    closeSync(gcFd);

    await holder.stop();
  },
);

void test(
  "B1: acquire retries fstat === lstat when lock file is unlinked and recreated with a new inode",
  { skip: process.platform !== "linux" },
  async (t) => {
    // capability: requires util-linux flock at /usr/bin/flock or /bin/flock.
    if (resolveFlock() === undefined) {
      t.skip("util-linux flock unavailable");
      return;
    }
    const dir = makeLockDir(t);
    const k0 = pathAdmissionKey("/repo/.git", "/trees/recreate-race");
    const lockPath = admissionLockPath(dir, k0);
    let attempts = 0;
    const provider = createLinuxAdmissionProvider({
      lockDir: dir,
      flockRunner: async (program, fd, mode) => {
        attempts++;
        const outcome = await flockFd(program, fd, mode);
        if (attempts === 1 && outcome === "ok") {
          // Unlink AND recreate a brand-new inode at the exact same path so
          // lstatSync succeeds and the dev/ino comparison must catch the swap.
          unlinkSync(lockPath);
          writeFileSync(lockPath, "", { mode: 0o600 });
        }
        return outcome;
      },
    });
    const hold = await provider.acquire([k0], "exclusive", performance.now());
    assert.ok(hold);
    assert.equal(attempts, 2, "must close old inode and retry onto the replacement inode");
    assert.equal(await provider.verifyHeld(hold), true, "hold must match the live inode on disk");

    // A competing caller must see the live replacement inode as locked (no split-brain).
    const peer = createLinuxAdmissionProvider({ lockDir: dir });
    assert.equal(await peer.acquire([k0], "exclusive", performance.now()), undefined);
    await provider.release(hold);
  },
);

void test(
  "admitBatch and acquireResourcePool surface AdmissionUnavailableError when XDG_STATE_HOME and HOME are unset and use provider.lockDir in timeout diagnostics",
  { skip: process.platform !== "linux" },
  async (t) => {
    // capability: requires util-linux flock at /usr/bin/flock or /bin/flock.
    if (resolveFlock() === undefined) {
      t.skip("util-linux flock unavailable");
      return;
    }
    const k0 = pathAdmissionKey("/repo/.git", "/trees/unset-env");
    const poolKey = resourcePoolAdmissionKey("/repo/.git", "unset-env-pool");

    // (a) With XDG_STATE_HOME and HOME unset, both helpers delegate to
    // provider.acquire() and reject with AdmissionUnavailableError (never a bare Error).
    const prevState = process.env.XDG_STATE_HOME;
    const prevHome = process.env.HOME;
    delete process.env.XDG_STATE_HOME;
    delete process.env.HOME;
    try {
      const unsetProvider = createLinuxAdmissionProvider();
      assert.equal(unsetProvider.lockDir, undefined);
      await assert.rejects(
        () => admitBatch(unsetProvider, [{ id: "g", item: "g", keys: [k0] }]),
        (error: unknown) =>
          error instanceof AdmissionUnavailableError && error.next.includes("XDG_STATE_HOME"),
      );
      await assert.rejects(
        () => acquireResourcePool(unsetProvider, poolKey),
        (error: unknown) =>
          error instanceof AdmissionUnavailableError && error.next.includes("XDG_STATE_HOME"),
      );
    } finally {
      if (prevState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevState;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }

    // (b) On timeout, diagnostics lazily read provider.lockDir.
    const dir = makeLockDir(t);
    const holder0 = await spawnFlockHolder(t, admissionLockPath(dir, k0), "exclusive");
    const holderPool = await spawnFlockHolder(t, admissionLockPath(dir, poolKey), "exclusive");

    let clock = 0;
    const provider = createLinuxAdmissionProvider({
      lockDir: dir,
      monotonic: () => clock,
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
    });

    const batch = await admitBatch(provider, [{ id: "g", item: "g", keys: [k0] }], {
      admitBudgetMs: 25,
      monotonic: () => clock,
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
    });
    assert.equal(batch.timedOut[0]?.diagnostic, admissionTimeoutDiagnostic(dir, [k0]));

    const pool = await acquireResourcePool(provider, poolKey, {
      admitBudgetMs: 25,
      monotonic: () => clock,
    });
    assert.equal(pool.ok, false);
    assert.equal(pool.diagnostic, admissionTimeoutDiagnostic(dir, [poolKey]));

    await holder0.stop();
    await holderPool.stop();
  },
);

void test("platformSeams wires Linux admission, processMount and stallWitness while keeping deletion unreachable", () => {
  const linux = platformSeams("linux");
  assert.equal(linux.admission.supported, true);
  assert.equal(linux.stallWitness.supported, true);
  assert.equal(linux.processMount.supported, true);
  assert.equal(missingSeam(linux), undefined);

  const darwin = platformSeams("darwin");
  assert.equal(darwin.admission.supported, false);
  assert.equal(darwin.stallWitness.supported, false);
  assert.equal(missingSeam(darwin), "platform-unsupported");
});

void test(
  "#623: admission lock directory case table (admitBatch, acquireResourcePool)",
  { skip: process.platform !== "linux" },
  async (t) => {
    const root = mkdtempSync(join(nonTmpRoot(), "sr-623-admit-"));
    const restoreModes: string[] = [];
    t.after(() => {
      for (const dir of restoreModes) {
        try {
          chmodSync(dir, 0o700);
        } catch {
          // Ignore already removed directories.
        }
      }
      rmSync(root, { recursive: true, force: true });
    });

    const k0 = pathAdmissionKey("/repo/.git", "/trees/case-623");
    const poolKey = resourcePoolAdmissionKey("/repo/.git", "case-623-pool");
    const isRoot = (process.geteuid?.() ?? process.getuid?.()) === 0;

    async function withStateHome<T>(stateHome: string, run: () => Promise<T>): Promise<T> {
      const prevState = process.env.XDG_STATE_HOME;
      process.env.XDG_STATE_HOME = stateHome;
      try {
        return await run();
      } finally {
        if (prevState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevState;
      }
    }

    await t.test("row 1: ancestor is a regular file (XDG_STATE_HOME is a file)", async (st) => {
      const stateFile = join(root, "state-file");
      writeFileSync(stateFile, "", { mode: 0o600 });
      await st.test("admitBatch rejects with AdmissionUnavailableError", async () => {
        await withStateHome(stateFile, async () => {
          const provider = createLinuxAdmissionProvider();
          await assert.rejects(
            () => admitBatch(provider, [{ id: "g", item: "g", keys: [k0] }]),
            (error: unknown) => error instanceof AdmissionUnavailableError,
          );
        });
      });
      await st.test("acquireResourcePool rejects with AdmissionUnavailableError", async () => {
        await withStateHome(stateFile, async () => {
          const provider = createLinuxAdmissionProvider();
          await assert.rejects(
            () => acquireResourcePool(provider, poolKey),
            (error: unknown) => error instanceof AdmissionUnavailableError,
          );
        });
      });
    });

    await t.test("row 2: parent dir has no permissions (mode 000)", async (st) => {
      // capability: requires non-root euid so mode 000 parent blocks traversal.
      if (isRoot) {
        st.skip("running as root bypasses mode 000 directory permissions");
        return;
      }
      const noPerm = join(root, "no-perm");
      mkdirSync(noPerm, { mode: 0o700 });
      restoreModes.push(noPerm);
      chmodSync(noPerm, 0o000);
      try {
        await withStateHome(noPerm, async () => {
          const provider = createLinuxAdmissionProvider();
          await assert.rejects(
            () => admitBatch(provider, [{ id: "g", item: "g", keys: [k0] }]),
            (error: unknown) => error instanceof AdmissionUnavailableError,
          );
          await assert.rejects(
            () => acquireResourcePool(provider, poolKey),
            (error: unknown) => error instanceof AdmissionUnavailableError,
          );
        });
      } finally {
        chmodSync(noPerm, 0o700);
      }
    });

    await t.test(
      "row 3: dir missing and cannot be created (read-only parent mode 0500)",
      async (st) => {
        // capability: requires non-root euid so read-only parent blocks mkdir.
        if (isRoot) {
          st.skip("running as root bypasses read-only parent directory permissions");
          return;
        }
        const roParent = join(root, "ro-parent");
        mkdirSync(roParent, { mode: 0o700 });
        restoreModes.push(roParent);
        chmodSync(roParent, 0o500);
        try {
          await withStateHome(roParent, async () => {
            const provider = createLinuxAdmissionProvider();
            await assert.rejects(
              () => admitBatch(provider, [{ id: "g", item: "g", keys: [k0] }]),
              (error: unknown) => error instanceof AdmissionUnavailableError,
            );
            await assert.rejects(
              () => acquireResourcePool(provider, poolKey),
              (error: unknown) => error instanceof AdmissionUnavailableError,
            );
          });
        } finally {
          chmodSync(roParent, 0o700);
        }
      },
    );

    await t.test("row 4: usable dir (control) admits", async (st) => {
      // capability: requires util-linux flock at /usr/bin/flock or /bin/flock.
      if (resolveFlock() === undefined) {
        st.skip("util-linux flock unavailable");
        return;
      }
      const usableState = join(root, "usable-state");
      mkdirSync(usableState, { mode: 0o700 });
      await withStateHome(usableState, async () => {
        const provider = createLinuxAdmissionProvider();
        const batch = await admitBatch(provider, [{ id: "g", item: "g", keys: [k0] }]);
        assert.deepEqual(batch.pass1Ids, ["g"]);
        assert.deepEqual(batch.pass2Ids, []);
        assert.deepEqual(batch.timedOut, []);

        const pool = await acquireResourcePool(provider, poolKey);
        assert.equal(pool.ok, true);
        await provider.release(pool.hold);
      });
    });
  },
);

void test("W8-1: acquire mints a unique per-acquisition holdId cleared on release and never reused across retries", async (t) => {
  // capability: requires util-linux flock at /usr/bin/flock or /bin/flock.
  if (resolveFlock() === undefined) {
    t.skip("util-linux flock unavailable");
    return;
  }
  const lockDir = makeLockDir(t, "sr-holdid-");
  const provider = createLinuxAdmissionProvider({ lockDir });
  assert.ok(provider.holdId !== undefined);
  const key = pathAdmissionKey("/repo/.git", "/repo/wt-holdid");

  const hold1 = await provider.acquire([key], "exclusive", performance.now() + 2000);
  assert.ok(hold1 !== undefined);
  const id1 = holdId(hold1);
  assert.ok(id1 !== undefined);
  assert.match(id1, /^[0-9a-f]{64}$/u);
  assert.equal(hold1.holdId, id1);
  assert.equal(provider.holdId(hold1), id1);

  await provider.release(hold1);
  assert.equal(hold1.holdId, undefined);
  assert.equal(holdId(hold1), undefined);
  assert.equal(provider.holdId(hold1), undefined);

  // Re-acquiring the exact same key must mint a distinct non-reused holdId.
  const hold2 = await provider.acquire([key], "exclusive", performance.now() + 2000);
  assert.ok(hold2 !== undefined);
  const id2 = holdId(hold2);
  assert.ok(id2 !== undefined);
  assert.match(id2, /^[0-9a-f]{64}$/u);
  assert.equal(hold2.holdId, id2);
  assert.notEqual(id2, id1);
  await provider.release(hold2);
  assert.equal(hold2.holdId, undefined);
  assert.equal(holdId(hold2), undefined);
  assert.equal(provider.holdId(hold2), undefined);

  // Forged hold objects never resolve to a live holdId.
  const forged = Object.freeze({ keys: [key], holdId: id1 });
  assert.equal(holdId(forged), undefined);
  assert.equal(provider.holdId(forged), undefined);
});

void test(
  "verifyHeldExclusive checks both checkout keys against a live private acquisition",
  { skip: process.platform !== "linux" },
  async (t) => {
    const lockDir = makeLockDir(t);
    const provider = createLinuxAdmissionProvider({ lockDir });
    const path = pathAdmissionKey("/repo/.git", "/trees/a");
    const admin = adminAdmissionKey("/repo/.git", "/repo/.git/worktrees/a");
    const required = [path, admin];
    const hold = await provider.acquire(required, "exclusive", performance.now());
    assert.ok(hold);
    try {
      assert.equal(await provider.verifyHeldExclusive(hold, [admin, path]), true);
      assert.equal(await provider.verifyHeldExclusive(hold, []), false);
      assert.equal(
        await provider.verifyHeldExclusive(hold, [
          path,
          adminAdmissionKey("/repo/.git", "/repo/.git/worktrees/b"),
        ]),
        false,
      );
      assert.equal(
        await provider.verifyHeldExclusive(hold, [
          pathAdmissionKey("/other/.git", path.key),
          admin,
        ]),
        false,
      );
      assert.equal(
        await provider.verifyHeldExclusive(hold, [
          pathAdmissionKey("/repo/.git", "/trees/b"),
          adminAdmissionKey("/repo/.git", "/repo/.git/worktrees/b"),
        ]),
        false,
      );
      assert.equal(await provider.verifyHeldExclusive({ ...hold }, required), false);
      assert.equal(
        await createLinuxAdmissionProvider({ lockDir }).verifyHeldExclusive(hold, required),
        false,
      );
      const publicPath = hold.keys[0];
      assert.ok(publicPath);
      publicPath.key.write("/trees/b");
      assert.equal(await provider.verifyHeldExclusive(hold, [publicPath, admin]), false);
      assert.equal(
        await provider.verifyHeldExclusive(hold, [
          pathAdmissionKey("/repo/.git", "/trees/a"),
          admin,
        ]),
        true,
      );
    } finally {
      await provider.release(hold);
    }
    assert.equal(
      await provider.verifyHeldExclusive(hold, [pathAdmissionKey("/repo/.git", "/trees/a"), admin]),
      false,
    );
  },
);

void test(
  "verifyHeldExclusive rejects shared or incomplete holds and rechecks extra batch locks",
  { skip: process.platform !== "linux" },
  async (t) => {
    const lockDir = makeLockDir(t);
    const provider = createLinuxAdmissionProvider({ lockDir });
    const path = pathAdmissionKey("/repo/.git", "/trees/a");
    const admin = adminAdmissionKey("/repo/.git", "/repo/.git/worktrees/a");
    const required = [path, admin];
    const shared = await provider.acquire(required, "shared", performance.now());
    assert.ok(shared);
    try {
      assert.equal(await provider.verifyHeld(shared), true);
      assert.equal(await provider.verifyHeldExclusive(shared, required), false);
    } finally {
      await provider.release(shared);
    }
    const extra = pathAdmissionKey("/repo/.git", "/trees/b");
    const batch = await provider.acquire([...required, extra], "exclusive", performance.now());
    assert.ok(batch);
    try {
      assert.equal(await provider.verifyHeldExclusive(batch, required), true);
      unlinkSync(admissionLockPath(lockDir, extra));
      writeFileSync(admissionLockPath(lockDir, extra), "", { mode: 0o600 });
      assert.equal(await provider.verifyHeldExclusive(batch, required), false);
    } finally {
      await provider.release(batch);
    }
  },
);
