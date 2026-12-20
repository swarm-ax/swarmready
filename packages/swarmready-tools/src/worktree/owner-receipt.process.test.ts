import assert from "node:assert/strict";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { childProcess } from "../test/worktree-process.ts";
import { hashPathBytes, utf8PathBytes } from "./journal.ts";
import { currentUid } from "./lock-dir.ts";
import {
  captureGitFilePin,
  captureTargetPin,
  createSetupOwnerReceipt,
  ownerReceiptPath,
  readSetupOwnerReceipt,
  setupOwnerReceiptMaxBytes,
  setupOwnerReceiptSchema,
  validateSetupOwnerReceipt,
  verifyTargetPinMatches,
  writeSetupOwnerReceipt,
  type SetupOwnerReceipt,
} from "./owner-receipt.ts";
import { computeCheckoutId } from "./resource-registry.ts";

function makeScratchDir(t: TestContext, prefix = "w8-1-receipt-"): string {
  const base =
    process.env.XDG_STATE_HOME !== undefined &&
    process.env.XDG_STATE_HOME !== "" &&
    !process.env.XDG_STATE_HOME.startsWith("/tmp")
      ? process.env.XDG_STATE_HOME
      : join(homedir(), ".local", "state");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(base, prefix));
  t.after(() => {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore cleanup chmod error.
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeFixturePaths(scratch: string, name = "wt-a") {
  const repoCommon = join(scratch, "repo", ".git");
  const canonicalTarget = join(scratch, "worktrees", name);
  const canonicalAdmin = join(repoCommon, "worktrees", name);
  const journalRoot = join(scratch, "journal");
  mkdirSync(canonicalAdmin, { recursive: true, mode: 0o700 });
  mkdirSync(canonicalTarget, { recursive: true, mode: 0o700 });
  writeFileSync(join(canonicalTarget, ".git"), "gitdir: " + canonicalAdmin + "\n", {
    mode: 0o600,
  });
  return { repoCommon, canonicalTarget, canonicalAdmin, journalRoot };
}

void test("createSetupOwnerReceipt, writeSetupOwnerReceipt, and readSetupOwnerReceipt round-trip atomically at 0600", (t) => {
  const scratch = makeScratchDir(t);
  const { repoCommon, canonicalTarget, canonicalAdmin, journalRoot } = makeFixturePaths(scratch);

  const pinRes = captureTargetPin(canonicalTarget);
  assert.equal(pinRes.ok, true);
  const gitPinRes = captureGitFilePin(canonicalTarget);
  assert.equal(gitPinRes.ok, true);

  const created = createSetupOwnerReceipt({
    projectId: "demo-app",
    repoCommon,
    canonicalTarget,
    canonicalAdmin,
    targetPin: pinRes.pin,
    gitFilePin: gitPinRes.pin,
    recordedAt: "2026-12-19T12:00:00.000Z",
  });
  assert.equal(created.ok, true);
  assert.equal(created.receipt.schema, setupOwnerReceiptSchema);
  assert.equal(created.receipt.ownerId, computeCheckoutId(canonicalTarget, repoCommon));
  assert.equal(verifyTargetPinMatches(pinRes.pin, created.receipt.targetPin), true);

  const written = writeSetupOwnerReceipt({ receipt: created.receipt, journalRoot });
  assert.equal(written.ok, true);

  const expectedPath = ownerReceiptPath(
    journalRoot,
    utf8PathBytes(repoCommon),
    utf8PathBytes(canonicalTarget),
  );
  assert.equal(written.path, expectedPath);
  assert.equal(lstatSync(written.path).mode & 0o777, 0o600);
  assert.equal(lstatSync(journalRoot).mode & 0o777, 0o700);
  assert.equal(
    lstatSync(join(journalRoot, hashPathBytes(utf8PathBytes(repoCommon)))).mode & 0o777,
    0o700,
  );

  const loaded = readSetupOwnerReceipt({
    journalRoot,
    repoCommon,
    canonicalTarget,
    canonicalAdmin,
  });
  assert.equal(loaded.status, "ok");
  assert.deepEqual(loaded.receipt, created.receipt);
});

void test("readSetupOwnerReceipt is strictly zero-write when journal root or repo dir is missing", (t) => {
  const scratch = makeScratchDir(t);
  const { repoCommon, canonicalTarget, canonicalAdmin, journalRoot } = makeFixturePaths(scratch);

  const res = readSetupOwnerReceipt({
    journalRoot,
    repoCommon,
    canonicalTarget,
    canonicalAdmin,
  });
  assert.equal(res.status, "missing");
  assert.equal(existsSync(journalRoot), false);
});

void test("captureTargetPin and verifyTargetPinMatches detect replaced directories, symlinks, non-directories, and tmpfs", (t) => {
  const scratch = makeScratchDir(t);
  const targetDir = join(scratch, "wt-sub");
  mkdirSync(targetDir, { mode: 0o700 });

  const pin1 = captureTargetPin(targetDir);
  assert.equal(pin1.ok, true);

  // Replace directory at identical canonical path -> inode / birthtimeNs must mismatch.
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { mode: 0o700 });
  const pin2 = captureTargetPin(targetDir);
  assert.equal(pin2.ok, true);
  assert.equal(verifyTargetPinMatches(pin2.pin, pin1.pin), false);
  assert.equal(verifyTargetPinMatches(pin2.pin, pin2.pin), true);

  // Symlink target rejected.
  const realDir = join(scratch, "real-dir");
  mkdirSync(realDir, { mode: 0o700 });
  const linkTarget = join(scratch, "link-target");
  symlinkSync(realDir, linkTarget);
  const linkPin = captureTargetPin(linkTarget);
  assert.equal(linkPin.ok, false);
  assert.equal(linkPin.problem, "symlink");

  // Regular file target rejected.
  const fileTarget = join(scratch, "file-target");
  writeFileSync(fileTarget, "not a dir\n", { mode: 0o600 });
  const filePin = captureTargetPin(fileTarget);
  assert.equal(filePin.ok, false);
  assert.equal(filePin.problem, "not-directory");

  // Missing target rejected.
  const missingPin = captureTargetPin(join(scratch, "does-not-exist"));
  assert.equal(missingPin.ok, false);
  assert.equal(missingPin.problem, "missing");

  // tmpfs rejected by default, accepted when allowTmpfsForTest is true.
  const tmpfsMountinfo =
    "1 1 8:1 / / rw - ext4 /dev/sda1 rw\n" +
    "21 1 0:4 / /proc rw,nosuid,nodev,noexec - proc proc rw\n" +
    "77 1 0:99 / /mnt/tmp rw - tmpfs tmpfs rw\n";
  const tmpfsRejected = captureTargetPin(targetDir, {
    readMountinfo: () => tmpfsMountinfo,
    readFdinfo: () => "pos:\t0\nflags:\t02000000\nmnt_id:\t77\n",
  });
  assert.equal(tmpfsRejected.ok, false);
  assert.equal(tmpfsRejected.problem, "tmpfs");

  const tmpfsAllowed = captureTargetPin(targetDir, {
    allowTmpfsForTest: true,
    readMountinfo: () => tmpfsMountinfo,
    readFdinfo: () => "pos:\t0\nflags:\t02000000\nmnt_id:\t77\n",
  });
  assert.equal(tmpfsAllowed.ok, true);

  // captureGitFilePin rejects symlinked or directory .git.
  const badGitDir = join(scratch, "bad-git");
  mkdirSync(join(badGitDir, ".git"), { recursive: true, mode: 0o700 });
  const dirGitPin = captureGitFilePin(badGitDir);
  assert.equal(dirGitPin.ok, false);
  assert.equal(dirGitPin.problem, "not-regular");

  const symGitDir = join(scratch, "sym-git");
  mkdirSync(symGitDir, { mode: 0o700 });
  symlinkSync(fileTarget, join(symGitDir, ".git"));
  const symGitPin = captureGitFilePin(symGitDir);
  assert.equal(symGitPin.ok, false);
  assert.equal(symGitPin.problem, "symlink");
});

void test("validateSetupOwnerReceipt rejects prototype pollution, extra keys, ownerId mismatch, and bad pins", (t) => {
  const scratch = makeScratchDir(t);
  const { repoCommon, canonicalTarget, canonicalAdmin } = makeFixturePaths(scratch);
  const pin = captureTargetPin(canonicalTarget);
  assert.equal(pin.ok, true);
  const created = createSetupOwnerReceipt({
    projectId: "demo-app",
    repoCommon,
    canonicalTarget,
    canonicalAdmin,
    targetPin: pin.pin,
  });
  assert.equal(created.ok, true);
  const base = created.receipt;

  assert.equal(validateSetupOwnerReceipt({ ...base, extra: true }).ok, false);
  assert.equal(validateSetupOwnerReceipt({ ...base, schema: 2 }).ok, false);
  assert.equal(validateSetupOwnerReceipt({ ...base, ownerId: "0".repeat(64) }).ok, false);
  assert.equal(
    validateSetupOwnerReceipt({
      ...base,
      targetPin: { dev: "1", ino: "2" },
    }).ok,
    false,
  );
  assert.equal(
    validateSetupOwnerReceipt({
      ...base,
      targetPin: { dev: "1", ino: "2", birthtimeNs: "3", extra: "4" },
    }).ok,
    false,
  );
  assert.equal(validateSetupOwnerReceipt({ ...base, gitFilePin: null }).ok, false);
  assert.equal(validateSetupOwnerReceipt({ ...base, recordedAt: "not-a-date" }).ok, false);

  const protoPayload = JSON.parse(
    '{"__proto__":{"polluted":true},' + JSON.stringify(base).slice(1),
  ) as unknown;
  assert.equal(validateSetupOwnerReceipt(protoPayload).ok, false);

  // Common/target hash mismatch check.
  assert.equal(validateSetupOwnerReceipt(base, { expectedCommonHash: "f".repeat(64) }).ok, false);
  assert.equal(validateSetupOwnerReceipt(base, { expectedTargetHash: "f".repeat(64) }).ok, false);
});

void test("readSetupOwnerReceipt rejects symlinked parent/file, bad mode, hardlink, wrong uid, oversize, and corrupt JSON", (t) => {
  const scratch = makeScratchDir(t);
  const { repoCommon, canonicalTarget, canonicalAdmin, journalRoot } = makeFixturePaths(scratch);
  const pin = captureTargetPin(canonicalTarget);
  assert.equal(pin.ok, true);
  const created = createSetupOwnerReceipt({
    projectId: "demo-app",
    repoCommon,
    canonicalTarget,
    canonicalAdmin,
    targetPin: pin.pin,
  });
  assert.equal(created.ok, true);
  const written = writeSetupOwnerReceipt({ receipt: created.receipt, journalRoot });
  assert.equal(written.ok, true);

  // Wrong uid
  const uid = currentUid();
  if (uid !== undefined) {
    const wrongUid = readSetupOwnerReceipt({
      journalRoot,
      repoCommon,
      canonicalTarget,
      canonicalAdmin,
      expectedUid: uid + 1,
    });
    assert.equal(wrongUid.status, "invalid");
    assert.equal(wrongUid.problem, "owner");
  }

  // Bad file mode (0644)
  chmodSync(written.path, 0o644);
  const badMode = readSetupOwnerReceipt({
    journalRoot,
    repoCommon,
    canonicalTarget,
    canonicalAdmin,
  });
  assert.equal(badMode.status, "invalid");
  assert.equal(badMode.problem, "mode");
  chmodSync(written.path, 0o600);

  // Hardlink (nlink === 2)
  const hardlinkPath = join(scratch, "receipt-hardlink.json");
  linkSync(written.path, hardlinkPath);
  const hardlinkRes = readSetupOwnerReceipt({
    journalRoot,
    repoCommon,
    canonicalTarget,
    canonicalAdmin,
  });
  assert.equal(hardlinkRes.status, "invalid");
  assert.equal(hardlinkRes.problem, "hardlink");
  rmSync(hardlinkPath, { force: true });

  // Oversize (> 64 KiB)
  writeFileSync(written.path, " ".repeat(setupOwnerReceiptMaxBytes + 16), { mode: 0o600 });
  const oversizeRes = readSetupOwnerReceipt({
    journalRoot,
    repoCommon,
    canonicalTarget,
    canonicalAdmin,
  });
  assert.equal(oversizeRes.status, "invalid");
  assert.equal(oversizeRes.problem, "oversized");

  // Corrupt JSON
  writeFileSync(written.path, "{not-valid-json", { mode: 0o600 });
  const corruptRes = readSetupOwnerReceipt({
    journalRoot,
    repoCommon,
    canonicalTarget,
    canonicalAdmin,
  });
  assert.equal(corruptRes.status, "invalid");
  assert.equal(corruptRes.problem, "corrupt");

  // Symlinked receipt file
  const externalFile = join(scratch, "external.json");
  writeFileSync(externalFile, JSON.stringify(created.receipt), { mode: 0o600 });
  rmSync(written.path, { force: true });
  symlinkSync(externalFile, written.path);
  const symFileRes = readSetupOwnerReceipt({
    journalRoot,
    repoCommon,
    canonicalTarget,
    canonicalAdmin,
  });
  assert.equal(symFileRes.status, "invalid");
  assert.equal(symFileRes.problem, "symlink");

  // Symlinked journal root
  const symJournal = join(scratch, "journal-link");
  symlinkSync(journalRoot, symJournal);
  const symParentRes = readSetupOwnerReceipt({
    journalRoot: symJournal,
    repoCommon,
    canonicalTarget,
    canonicalAdmin,
  });
  assert.equal(symParentRes.status, "invalid");
  assert.equal(symParentRes.problem, "symlink");
});

void test("writeSetupOwnerReceipt refuses journal inside target/admin and refuses overwriting different owner/targetPin unless allowed", (t) => {
  const scratch = makeScratchDir(t);
  const { repoCommon, canonicalTarget, canonicalAdmin, journalRoot } = makeFixturePaths(scratch);
  const pin1 = captureTargetPin(canonicalTarget);
  assert.equal(pin1.ok, true);

  const created1 = createSetupOwnerReceipt({
    projectId: "demo-app",
    repoCommon,
    canonicalTarget,
    canonicalAdmin,
    targetPin: pin1.pin,
    recordedAt: "2026-12-19T12:00:00.000Z",
  });
  assert.equal(created1.ok, true);

  // Refuses journalRoot inside canonicalTarget or canonicalAdmin.
  const insideTarget = writeSetupOwnerReceipt({
    receipt: created1.receipt,
    journalRoot: join(canonicalTarget, ".journal"),
  });
  assert.equal(insideTarget.ok, false);
  assert.equal(insideTarget.reason, "unsafe-directory");

  const insideAdmin = writeSetupOwnerReceipt({
    receipt: created1.receipt,
    journalRoot: join(canonicalAdmin, ".journal"),
  });
  assert.equal(insideAdmin.ok, false);
  assert.equal(insideAdmin.reason, "unsafe-directory");

  // Initial write succeeds.
  const firstWrite = writeSetupOwnerReceipt({ receipt: created1.receipt, journalRoot });
  assert.equal(firstWrite.ok, true);

  // Idempotent overwrite with identical ownerId + projectId + targetPin succeeds.
  const refreshed: SetupOwnerReceipt = {
    ...created1.receipt,
    recordedAt: "2026-12-19T12:05:00.000Z",
  };
  const sameOwnerWrite = writeSetupOwnerReceipt({ receipt: refreshed, journalRoot });
  assert.equal(sameOwnerWrite.ok, true);

  // Different targetPin (replaced directory) is refused by default.
  const differentPin: SetupOwnerReceipt = {
    ...created1.receipt,
    targetPin: {
      dev: pin1.pin.dev,
      ino: String(BigInt(pin1.pin.ino) + 1n),
      birthtimeNs: pin1.pin.birthtimeNs,
    },
  };
  const conflictWrite = writeSetupOwnerReceipt({ receipt: differentPin, journalRoot });
  assert.equal(conflictWrite.ok, false);
  assert.equal(conflictWrite.reason, "owner-conflict");

  // Different projectId is also refused by default.
  const differentProject: SetupOwnerReceipt = {
    ...created1.receipt,
    projectId: "other-project",
  };
  const projectConflict = writeSetupOwnerReceipt({ receipt: differentProject, journalRoot });
  assert.equal(projectConflict.ok, false);
  assert.equal(projectConflict.reason, "owner-conflict");

  // Explicit allowOverwriteDifferentOwner overrides conflict refusal.
  const allowedWrite = writeSetupOwnerReceipt({
    receipt: differentPin,
    journalRoot,
    allowOverwriteDifferentOwner: true,
  });
  assert.equal(allowedWrite.ok, true);
});

void test("writeSetupOwnerReceipt serializes concurrent two-process writers with exclusive lock and yields one success and one owner-conflict", async (t) => {
  const scratch = makeScratchDir(t, "w8-1-race-");
  const { repoCommon, canonicalTarget, canonicalAdmin, journalRoot } = makeFixturePaths(scratch);
  const pin = captureTargetPin(canonicalTarget);
  assert.equal(pin.ok, true);

  const ownerReceiptUrl = pathToFileURL(join(import.meta.dirname, "owner-receipt.ts")).href;
  const createdA = createSetupOwnerReceipt({
    projectId: "project-alpha",
    repoCommon,
    canonicalTarget,
    canonicalAdmin,
    targetPin: pin.pin,
    recordedAt: "2026-12-19T12:00:00.000Z",
  });
  const createdB = createSetupOwnerReceipt({
    projectId: "project-beta",
    repoCommon,
    canonicalTarget,
    canonicalAdmin,
    targetPin: pin.pin,
    recordedAt: "2026-12-19T12:00:01.000Z",
  });
  assert.equal(createdA.ok, true);
  assert.equal(createdB.ok, true);

  const workerScript = `
    import { writeSetupOwnerReceipt } from ${JSON.stringify(ownerReceiptUrl)};
    const payload = JSON.parse(process.argv[1]);
    process.stdout.write("READY\\n");
    await new Promise((resolve) => {
      process.stdin.resume();
      process.stdin.once("data", () => resolve(undefined));
    });
    const startedAt = Date.now();
    const res = writeSetupOwnerReceipt(payload);
    const finishedAt = Date.now();
    process.stdout.write("RESULT:" + JSON.stringify({ startedAt, finishedAt, res }) + "\\n");
  `;

  type WorkerOutcome = {
    startedAt: number;
    finishedAt: number;
    res: { ok: boolean; reason?: string; receipt?: SetupOwnerReceipt; detail?: string };
  };

  function launchWorker(payload: Record<string, unknown>) {
    const child = childProcess.spawn(
      process.execPath,
      ["--input-type=module", "-e", workerScript, JSON.stringify(payload)],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore already exited child.
        }
      }
    });
    let out = "";
    let err = "";
    const ready = new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        if (out.includes("READY\n")) resolve();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        err += chunk.toString();
      });
      child.once("exit", (code) => {
        if (!out.includes("READY\n")) {
          reject(new Error("Worker failed before READY (exit " + String(code) + "): " + err));
        }
      });
    });
    const done = new Promise<WorkerOutcome>((resolve, reject) => {
      child.once("exit", (code) => {
        if (code !== 0) {
          reject(new Error("Worker exited with " + String(code) + ": " + err + "\n" + out));
          return;
        }
        const line = out.split("\n").find((entry) => entry.startsWith("RESULT:"));
        if (line === undefined) {
          reject(new Error("Worker missing RESULT line: " + out + "\n" + err));
          return;
        }
        resolve(JSON.parse(line.slice("RESULT:".length)) as WorkerOutcome);
      });
    });
    const go = () => {
      child.stdin.write("go\n");
      child.stdin.end();
    };
    return { ready, go, done };
  }

  // 1. Deterministic lock serialization: holder A holds the per-(repo,target) exclusive lock,
  // waits until process B starts writing, then publishes receipt A and releases the lock.
  // B MUST wait for A's lock, re-read A's winning receipt, and fail closed with owner-conflict.
  const repoHash = hashPathBytes(utf8PathBytes(repoCommon));
  const targetHash = hashPathBytes(utf8PathBytes(canonicalTarget));
  const repoDir = join(journalRoot, repoHash);
  mkdirSync(repoDir, { recursive: true, mode: 0o700 });
  const lockPath = join(repoDir, ".owner-" + targetHash + ".lock");
  const lfd = openSync(
    lockPath,
    constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  closeSync(lfd);

  const receiptFilePath = ownerReceiptPath(
    journalRoot,
    utf8PathBytes(repoCommon),
    utf8PathBytes(canonicalTarget),
  );
  const holderScript = `
    import fs from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    const [lockPath, receiptPath, receiptJson] = process.argv.slice(1);
    const db = new DatabaseSync(lockPath);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("BEGIN IMMEDIATE");
    process.stdout.write("LOCKED\\n");
    await new Promise((resolve) => {
      process.stdin.resume();
      process.stdin.once("data", () => resolve(undefined));
      process.stdin.once("end", () => resolve(undefined));
    });
    if (receiptPath !== "" && receiptJson !== "") {
      fs.writeFileSync(receiptPath, receiptJson + "\\n", { mode: 0o600 });
    }
    const releasedAt = Date.now();
    db.exec("ROLLBACK");
    db.close();
    process.stdout.write("RELEASED:" + String(releasedAt) + "\\n");
  `;

  function spawnLockHolder(
    targetLockPath: string,
    writePath = "",
    writeJson = "",
  ): {
    ready: Promise<void>;
    release: () => void;
    done: Promise<number>;
  } {
    const proc = childProcess.spawn(
      process.execPath,
      ["--input-type=module", "-e", holderScript, targetLockPath, writePath, writeJson],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    t.after(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Ignore already exited child.
        }
      }
    });
    let hOut = "";
    let hErr = "";
    const ready = new Promise<void>((resolve, reject) => {
      proc.stdout.on("data", (chunk: Buffer) => {
        hOut += chunk.toString();
        if (hOut.includes("LOCKED\n")) resolve();
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        hErr += chunk.toString();
      });
      proc.once("exit", (code) => {
        if (!hOut.includes("LOCKED\n")) {
          reject(new Error("Holder exited early (" + String(code) + "): " + hErr));
        }
      });
    });
    const done = new Promise<number>((resolve, reject) => {
      proc.once("exit", (code) => {
        if (code !== 0) {
          reject(new Error("Holder failed (" + String(code) + "): " + hErr + "\n" + hOut));
          return;
        }
        const releasedLine = hOut.split("\n").find((line) => line.startsWith("RELEASED:"));
        if (releasedLine === undefined) {
          reject(new Error("Holder missing RELEASED line: " + hOut));
          return;
        }
        resolve(Number(releasedLine.slice("RELEASED:".length)));
      });
    });
    const release = () => {
      try {
        proc.stdin.write("release\n");
        proc.stdin.end();
      } catch {
        // Ignore already closed stdin.
      }
    };
    return { ready, release, done };
  }

  const holder = spawnLockHolder(
    lockPath,
    receiptFilePath,
    JSON.stringify(createdA.receipt, null, 2),
  );
  await holder.ready;

  const workerB = launchWorker({ receipt: createdB.receipt, journalRoot });
  await workerB.ready;
  workerB.go();
  await new Promise((resolve) => setTimeout(resolve, 150));
  holder.release();

  const [outcomeB, releasedAt] = await Promise.all([workerB.done, holder.done]);
  assert.equal(outcomeB.res.ok, false);
  assert.equal(outcomeB.res.reason, "owner-conflict");
  assert.ok(
    outcomeB.finishedAt >= releasedAt - 5,
    "writer B must not finish before lock holder releases",
  );
  const afterHeld = readSetupOwnerReceipt({
    journalRoot,
    repoCommon,
    canonicalTarget,
    canonicalAdmin,
  });
  assert.equal(afterHeld.status, "ok");
  assert.equal(afterHeld.receipt.projectId, "project-alpha");

  // 2. allowOverwriteDifferentOwner: true MUST also serialize under the same exclusive lock.
  const holder2 = spawnLockHolder(
    lockPath,
    receiptFilePath,
    JSON.stringify(createdA.receipt, null, 2),
  );
  await holder2.ready;

  const overwriteWorker = launchWorker({
    receipt: createdB.receipt,
    journalRoot,
    allowOverwriteDifferentOwner: true,
  });
  await overwriteWorker.ready;
  overwriteWorker.go();
  await new Promise((resolve) => setTimeout(resolve, 150));
  holder2.release();

  const [overwriteOutcome, released2At] = await Promise.all([overwriteWorker.done, holder2.done]);
  assert.equal(overwriteOutcome.res.ok, true);
  assert.ok(
    overwriteOutcome.finishedAt >= released2At - 5,
    "allowOverwriteDifferentOwner writer must wait for the exclusive lock",
  );
  const afterOverwrite = readSetupOwnerReceipt({
    journalRoot,
    repoCommon,
    canonicalTarget,
    canonicalAdmin,
  });
  assert.equal(afterOverwrite.status, "ok");
  assert.equal(afterOverwrite.receipt.projectId, "project-beta");

  // 3. Unstaged two-process barrier race on empty destinations:
  // exactly one writer succeeds and the other fails closed with owner-conflict.
  for (let round = 0; round < 5; round++) {
    const roundPaths = makeFixturePaths(scratch, "wt-race-" + String(round));
    const roundPin = captureTargetPin(roundPaths.canonicalTarget);
    assert.equal(roundPin.ok, true);
    const recA = createSetupOwnerReceipt({
      projectId: "race-a",
      repoCommon: roundPaths.repoCommon,
      canonicalTarget: roundPaths.canonicalTarget,
      canonicalAdmin: roundPaths.canonicalAdmin,
      targetPin: roundPin.pin,
      recordedAt: "2026-12-19T12:00:00.000Z",
    });
    const recB = createSetupOwnerReceipt({
      projectId: "race-b",
      repoCommon: roundPaths.repoCommon,
      canonicalTarget: roundPaths.canonicalTarget,
      canonicalAdmin: roundPaths.canonicalAdmin,
      targetPin: roundPin.pin,
      recordedAt: "2026-12-19T12:00:01.000Z",
    });
    assert.equal(recA.ok, true);
    assert.equal(recB.ok, true);

    const wA = launchWorker({ receipt: recA.receipt, journalRoot: roundPaths.journalRoot });
    const wB = launchWorker({ receipt: recB.receipt, journalRoot: roundPaths.journalRoot });
    await Promise.all([wA.ready, wB.ready]);
    wA.go();
    wB.go();
    const [outA, outB] = await Promise.all([wA.done, wB.done]);

    const outcomes = [outA.res, outB.res];
    const wins = outcomes.filter((r) => r.ok);
    const conflicts = outcomes.filter((r) => !r.ok && r.reason === "owner-conflict");
    assert.equal(
      wins.length,
      1,
      "round " + String(round) + ": expected 1 win, got " + JSON.stringify(outcomes),
    );
    assert.equal(
      conflicts.length,
      1,
      "round " + String(round) + ": expected 1 owner-conflict, got " + JSON.stringify(outcomes),
    );

    const expectedWinner = outA.res.ok ? "race-a" : "race-b";
    const disk = readSetupOwnerReceipt({
      journalRoot: roundPaths.journalRoot,
      repoCommon: roundPaths.repoCommon,
      canonicalTarget: roundPaths.canonicalTarget,
      canonicalAdmin: roundPaths.canonicalAdmin,
    });
    assert.equal(disk.status, "ok");
    assert.equal(disk.receipt.projectId, expectedWinner);
    const diskStat = lstatSync(disk.path, { bigint: true });
    assert.equal(diskStat.nlink, 1n);
    assert.equal(diskStat.mode & 0o777n, 0o600n);
  }

  // 4. Unsafe lock file (symlink or bad mode 0644) fails closed with unsafe-directory.
  const unsafePaths = makeFixturePaths(scratch, "wt-unsafe-lock");
  const unsafePin = captureTargetPin(unsafePaths.canonicalTarget);
  assert.equal(unsafePin.ok, true);
  const unsafeRec = createSetupOwnerReceipt({
    projectId: "unsafe-lock-test",
    repoCommon: unsafePaths.repoCommon,
    canonicalTarget: unsafePaths.canonicalTarget,
    canonicalAdmin: unsafePaths.canonicalAdmin,
    targetPin: unsafePin.pin,
  });
  assert.equal(unsafeRec.ok, true);
  const unsafeRepoDir = join(
    unsafePaths.journalRoot,
    hashPathBytes(utf8PathBytes(unsafePaths.repoCommon)),
  );
  mkdirSync(unsafeRepoDir, { recursive: true, mode: 0o700 });
  const unsafeLock = join(
    unsafeRepoDir,
    ".owner-" + hashPathBytes(utf8PathBytes(unsafePaths.canonicalTarget)) + ".lock",
  );
  writeFileSync(unsafeLock, "", { mode: 0o644 });
  chmodSync(unsafeLock, 0o644);
  const badLockMode = writeSetupOwnerReceipt({
    receipt: unsafeRec.receipt,
    journalRoot: unsafePaths.journalRoot,
  });
  assert.equal(badLockMode.ok, false);
  assert.equal(badLockMode.reason, "unsafe-directory");

  rmSync(unsafeLock, { force: true });
  const decoy = join(scratch, "decoy-lock");
  writeFileSync(decoy, "", { mode: 0o600 });
  symlinkSync(decoy, unsafeLock);
  const symLock = writeSetupOwnerReceipt({
    receipt: unsafeRec.receipt,
    journalRoot: unsafePaths.journalRoot,
  });
  assert.equal(symLock.ok, false);
  assert.equal(symLock.reason, "unsafe-directory");

  rmSync(unsafeLock, { force: true });
  linkSync(decoy, unsafeLock);
  const hardlinkLock = writeSetupOwnerReceipt({
    receipt: unsafeRec.receipt,
    journalRoot: unsafePaths.journalRoot,
  });
  assert.equal(hardlinkLock.ok, false);
  assert.equal(hardlinkLock.reason, "unsafe-directory");
  rmSync(unsafeLock, { force: true });

  // Lock timeout fails closed with write-failed when exclusive lock stays contended past lockTimeoutMs.
  const timeoutPaths = makeFixturePaths(scratch, "wt-lock-timeout");
  const timeoutPin = captureTargetPin(timeoutPaths.canonicalTarget);
  assert.equal(timeoutPin.ok, true);
  const timeoutRec = createSetupOwnerReceipt({
    projectId: "timeout-lock-test",
    repoCommon: timeoutPaths.repoCommon,
    canonicalTarget: timeoutPaths.canonicalTarget,
    canonicalAdmin: timeoutPaths.canonicalAdmin,
    targetPin: timeoutPin.pin,
  });
  assert.equal(timeoutRec.ok, true);
  const timeoutRepoDir = join(
    timeoutPaths.journalRoot,
    hashPathBytes(utf8PathBytes(timeoutPaths.repoCommon)),
  );
  mkdirSync(timeoutRepoDir, { recursive: true, mode: 0o700 });
  const timeoutLock = join(
    timeoutRepoDir,
    ".owner-" + hashPathBytes(utf8PathBytes(timeoutPaths.canonicalTarget)) + ".lock",
  );
  const tfd = openSync(
    timeoutLock,
    constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  closeSync(tfd);
  const busyHolder = spawnLockHolder(timeoutLock);
  await busyHolder.ready;
  try {
    const timedOutWrite = writeSetupOwnerReceipt({
      receipt: timeoutRec.receipt,
      journalRoot: timeoutPaths.journalRoot,
      lockTimeoutMs: 50,
    });
    assert.equal(timedOutWrite.ok, false);
    assert.equal(timedOutWrite.reason, "write-failed");
    assert.match(timedOutWrite.detail, /lock/iu);
  } finally {
    busyHolder.release();
  }
  await busyHolder.done;

  // 5. No FD leaks across repeated writeSetupOwnerReceipt calls.
  if (process.platform === "linux") {
    const fdPaths = makeFixturePaths(scratch, "wt-fd-check");
    const fdPin = captureTargetPin(fdPaths.canonicalTarget);
    assert.equal(fdPin.ok, true);
    const fdRec = createSetupOwnerReceipt({
      projectId: "fd-check",
      repoCommon: fdPaths.repoCommon,
      canonicalTarget: fdPaths.canonicalTarget,
      canonicalAdmin: fdPaths.canonicalAdmin,
      targetPin: fdPin.pin,
    });
    assert.equal(fdRec.ok, true);
    assert.equal(
      writeSetupOwnerReceipt({ receipt: fdRec.receipt, journalRoot: fdPaths.journalRoot }).ok,
      true,
    );
    const fdsBefore = readdirSync("/proc/self/fd").length;
    for (let i = 0; i < 30; i++) {
      const res = writeSetupOwnerReceipt({
        receipt: fdRec.receipt,
        journalRoot: fdPaths.journalRoot,
      });
      assert.equal(res.ok, true);
    }
    const fdsAfter = readdirSync("/proc/self/fd").length;
    assert.equal(fdsAfter, fdsBefore);
  }
});
