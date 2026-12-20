import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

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
