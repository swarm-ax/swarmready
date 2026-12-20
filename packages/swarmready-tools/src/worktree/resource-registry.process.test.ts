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
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  captureTargetPin,
  computeCheckoutId,
  computeProfileConfigDigest,
  defaultResourceStateRoot,
  isRecordOwnedByCheckout,
  listProjectResources,
  projectResourceDir,
  readResourceRecord,
  resourceRecordMaxBytes,
  resourceRecordVersion,
  resolveCheckoutIdentity,
  validateInodePin,
  validateResourceOwnerRecord,
  writeResourceRecord,
  type CheckoutIdentity,
  type ResourceOwnerRecord,
} from "./resource-registry.ts";

function makeScratchDir(t: TestContext, prefix = "w7-3a-reg-"): string {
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

function makeSampleRecord(
  root: string,
  overrides: Partial<ResourceOwnerRecord> = {},
): ResourceOwnerRecord {
  const repoCommon = join(root, "repo", ".git");
  const canonicalTarget = join(root, "worktrees", "wt-a");
  const adminDir = join(repoCommon, "worktrees", "wt-a");
  const checkoutId = computeCheckoutId(canonicalTarget, repoCommon);
  const digest = computeProfileConfigDigest({
    projectId: "demo-app",
    slotCount: 16,
    ports: [
      { name: "api", base: 4000 },
      { name: "web", base: 5000 },
    ],
    sharedReservedSlots: [0],
  });
  return {
    version: resourceRecordVersion,
    projectId: "demo-app",
    checkoutId,
    repoCommon,
    canonicalTarget,
    adminDir,
    slot: 3,
    ports: { api: 4003, web: 5003 },
    configDigest: digest,
    status: "active",
    createdAt: "2026-12-19T12:00:00.000Z",
    updatedAt: "2026-12-19T12:00:00.000Z",
    allocatedBy: "worktree-resource",
    ...overrides,
  };
}

void test("defaultResourceStateRoot and projectResourceDir resolve XDG_STATE_HOME and reject traversal", () => {
  assert.equal(
    defaultResourceStateRoot({ XDG_STATE_HOME: "/var/lib/fixture/.state" }),
    "/var/lib/fixture/.state/swarmready/worktree-resources",
  );
  assert.equal(
    defaultResourceStateRoot({ HOME: "/var/lib/fixture" }),
    "/var/lib/fixture/.local/state/swarmready/worktree-resources",
  );
  assert.equal(defaultResourceStateRoot({}), undefined);
  assert.equal(
    projectResourceDir("demo-app", { stateRoot: "/var/lib/fixture/.state/res" }),
    "/var/lib/fixture/.state/res/demo-app",
  );
  assert.throws(() =>
    projectResourceDir("../escape", { stateRoot: "/var/lib/fixture/.state/res" }),
  );
  assert.throws(() => projectResourceDir("a/b", { stateRoot: "/var/lib/fixture/.state/res" }));
  assert.throws(() => projectResourceDir("bad\0id", { stateRoot: "/var/lib/fixture/.state/res" }));
});

void test("computeProfileConfigDigest is deterministic across port and reserved slot ordering", () => {
  const a = computeProfileConfigDigest({
    projectId: "demo-app",
    slotCount: 16,
    ports: [
      { name: "web", base: 5000 },
      { name: "api", base: 4000 },
    ],
    sharedReservedSlots: [5, 0, 5],
  });
  const b = computeProfileConfigDigest({
    projectId: "demo-app",
    slotCount: 16,
    ports: [
      { name: "api", base: 4000 },
      { name: "web", base: 5000 },
    ],
    sharedReservedSlots: [0, 5],
  });
  const c = computeProfileConfigDigest({
    projectId: "demo-app",
    slotCount: 32,
    ports: [
      { name: "api", base: 4000 },
      { name: "web", base: 5000 },
    ],
    sharedReservedSlots: [0, 5],
  });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{64}$/u);
});

void test("computeProfileConfigDigest preserves the flat digest and tracks stride changes", () => {
  const port = { name: "api", base: 4000 };
  const profile = { projectId: "demo-app", slotCount: 16, ports: [port] };
  const flat = computeProfileConfigDigest(profile);
  const withStride = (stride: number) =>
    computeProfileConfigDigest({
      ...profile,
      ports: [{ ...port, stride }],
    });

  assert.equal(withStride(1), flat);
  assert.notEqual(withStride(40), flat);
  assert.notEqual(withStride(40), withStride(41));
});

void test("writeResourceRecord persists atomically with 0700 dir and 0600 file and round-trips", (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const record = makeSampleRecord(scratch);

  const written = writeResourceRecord({ stateRoot, record });
  assert.equal(written.ok, true);

  const projectDir = join(stateRoot, record.projectId);
  assert.equal(Number(lstatSync(projectDir, { bigint: true }).mode & 0o777n), 0o700);
  assert.equal(Number(lstatSync(written.path, { bigint: true }).mode & 0o777n), 0o600);
  assert.deepEqual(readdirSync(projectDir), [record.checkoutId + ".json"]);

  const read = readResourceRecord({
    stateRoot,
    projectId: record.projectId,
    checkoutId: record.checkoutId,
  });
  assert.equal(read.status, "found");
  assert.deepEqual(read.record, record);
});

void test("isRecordOwnedByCheckout enforces all four identity fields (WL-resource-copied-config)", (t) => {
  const scratch = makeScratchDir(t);
  const record = makeSampleRecord(scratch);
  const identity: CheckoutIdentity = {
    projectId: record.projectId,
    repoCommon: record.repoCommon,
    canonicalTarget: record.canonicalTarget,
    adminDir: record.adminDir,
  };
  assert.equal(isRecordOwnedByCheckout(record, identity), true);
  assert.equal(isRecordOwnedByCheckout(record, { ...identity, projectId: "other-project" }), false);
  assert.equal(
    isRecordOwnedByCheckout(record, {
      ...identity,
      canonicalTarget: join(scratch, "worktrees", "wt-b"),
    }),
    false,
  );
  // Explicit matching checkoutId ensures canonicalTarget is checked independently of checkoutId.
  assert.equal(
    isRecordOwnedByCheckout(record, {
      ...identity,
      checkoutId: record.checkoutId,
      canonicalTarget: join(scratch, "worktrees", "wt-b"),
    }),
    false,
  );
  assert.equal(
    isRecordOwnedByCheckout(record, {
      ...identity,
      repoCommon: join(scratch, "other-repo", ".git"),
    }),
    false,
  );
  // Explicit matching checkoutId ensures repoCommon is checked independently of checkoutId.
  assert.equal(
    isRecordOwnedByCheckout(record, {
      ...identity,
      checkoutId: record.checkoutId,
      repoCommon: join(scratch, "other-repo", ".git"),
    }),
    false,
  );
  assert.equal(
    isRecordOwnedByCheckout(record, {
      ...identity,
      checkoutId: "0".repeat(64),
    }),
    false,
  );

  const resolved = resolveCheckoutIdentity(identity);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.identity.checkoutId, record.checkoutId);
});

void test("listProjectResources preserves orphan records for missing directories without pruning (WL-resource-orphan)", (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const missingTarget = join(scratch, "deleted-worktree");
  const orphanRecord = makeSampleRecord(scratch, {
    canonicalTarget: missingTarget,
    checkoutId: computeCheckoutId(missingTarget, join(scratch, "repo", ".git")),
    slot: 9,
    ports: { api: 4009, web: 5009 },
    status: "orphan",
  });

  const written = writeResourceRecord({ stateRoot, record: orphanRecord });
  assert.equal(written.ok, true);

  const listed = listProjectResources({ stateRoot, projectId: orphanRecord.projectId });
  assert.equal(listed.ok, true);
  assert.equal(listed.records.length, 1);
  assert.deepEqual(listed.records[0], orphanRecord);
  assert.equal(listed.invalidEntries.length, 0);
  // File must remain untouched on disk after listing.
  assert.equal((JSON.parse(readFileSync(written.path, "utf8")) as { slot: number }).slot, 9);
});

void test("validateResourceOwnerRecord rejects unknown keys, prototype pollution, invalid paths, and bad fields", (t) => {
  const scratch = makeScratchDir(t);
  const valid = makeSampleRecord(scratch);

  assert.equal(validateResourceOwnerRecord(valid).ok, true);
  assert.equal(validateResourceOwnerRecord({ ...valid, extra: true }).ok, false);

  const protoPayload: unknown = JSON.parse(
    JSON.stringify(valid).replace(/"version":1/u, '"version":1,"__proto__":{"polluted":true}'),
  );
  const protoResult = validateResourceOwnerRecord(protoPayload);
  assert.equal(protoResult.ok, false);
  assert.match(protoResult.detail, /forbidden key __proto__/u);

  const constructorPayload: unknown = JSON.parse(
    JSON.stringify(valid).replace(/"api":4003/u, '"api":4003,"constructor":5000'),
  );
  const ctorResult = validateResourceOwnerRecord(constructorPayload);
  assert.equal(ctorResult.ok, false);
  assert.match(ctorResult.detail, /forbidden key constructor/u);

  assert.equal(
    validateResourceOwnerRecord({ ...valid, canonicalTarget: "relative/path" }).ok,
    false,
  );
  assert.equal(
    validateResourceOwnerRecord({ ...valid, canonicalTarget: "/var/lib/a/../b" }).ok,
    false,
  );
  assert.equal(validateResourceOwnerRecord({ ...valid, repoCommon: "/var/lib/a\0b" }).ok, false);
  assert.equal(validateResourceOwnerRecord({ ...valid, ports: { api: 70000 } }).ok, false);
  assert.equal(validateResourceOwnerRecord({ ...valid, ports: { api: 0 } }).ok, false);
  assert.equal(validateResourceOwnerRecord({ ...valid, ports: {} }).ok, false);
  assert.equal(validateResourceOwnerRecord({ ...valid, slot: -1 }).ok, false);
  assert.equal(validateResourceOwnerRecord({ ...valid, configDigest: "not-hex" }).ok, false);
});

void test("registry rejects /tmp, tmpfs, symlinks, oversize files, unsafe modes, and corrupt JSON", (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const record = makeSampleRecord(scratch);

  // /tmp rejection
  const tmpWrite = writeResourceRecord({ stateRoot: "/tmp/w7-3a-forbidden", record });
  assert.equal(tmpWrite.ok, false);

  // tmpfs rejection via mountinfo seam must reject WITHOUT creating stateRoot or projectDir.
  const procMountLine = "21 1 0:4 / /proc rw,nosuid,nodev,noexec - proc proc rw\n";
  const tmpfsStateRoot = join(scratch, "tmpfs-state");
  const tmpfsWrite = writeResourceRecord({
    stateRoot: tmpfsStateRoot,
    record,
    dirCheck: {
      readFdinfo: () => "mnt_id:\t99\n",
      readMountinfo: () => procMountLine + "99 1 0:42 / /state rw,nosuid - tmpfs tmpfs rw\n",
    },
  });
  assert.equal(tmpfsWrite.ok, false);
  assert.match(tmpfsWrite.detail, /tmpfs/u);
  assert.equal(existsSync(join(tmpfsStateRoot, record.projectId)), false);
  assert.equal(existsSync(tmpfsStateRoot), false);

  // Malformed mountinfo or missing mnt_id must fail closed BEFORE creating stateRoot or projectDir (R2-F2).
  const malformedMountRoot = join(scratch, "malformed-mountinfo-state");
  const malformedMountWrite = writeResourceRecord({
    stateRoot: malformedMountRoot,
    record,
    dirCheck: {
      readFdinfo: () => "mnt_id:\t99\n",
      readMountinfo: () => "malformed garbage\n",
    },
  });
  assert.equal(malformedMountWrite.ok, false);
  assert.match(malformedMountWrite.detail, /mountinfo|mount table/u);
  assert.equal(existsSync(malformedMountRoot), false);
  assert.equal(existsSync(join(malformedMountRoot, record.projectId)), false);

  const missingMntIdRoot = join(scratch, "missing-mntid-state");
  const missingMntIdWrite = writeResourceRecord({
    stateRoot: missingMntIdRoot,
    record,
    dirCheck: {
      readFdinfo: () => "pos:\t0\nflags:\t02000000\n",
      readMountinfo: () => procMountLine + "99 1 8:1 / / rw - ext4 /dev/sda1 rw\n",
    },
  });
  assert.equal(missingMntIdWrite.ok, false);
  assert.match(missingMntIdWrite.detail, /mount id/u);
  assert.equal(existsSync(missingMntIdRoot), false);
  assert.equal(existsSync(join(missingMntIdRoot, record.projectId)), false);

  // Regular-file state root fails closed with a non-symlink directory message (ENOTDIR wording).
  const fileStateRoot = join(scratch, "regular-file-state");
  writeFileSync(fileStateRoot, "not-a-dir\n", { mode: 0o700 });
  const fileStateRead = readResourceRecord({
    stateRoot: fileStateRoot,
    projectId: record.projectId,
    checkoutId: record.checkoutId,
  });
  assert.equal(fileStateRead.status, "invalid");
  assert.match(fileStateRead.detail, /directory/u);
  assert.equal(fileStateRead.detail.includes("not a symlink"), false);
  const fileStateWrite = writeResourceRecord({ stateRoot: fileStateRoot, record });
  assert.equal(fileStateWrite.ok, false);
  assert.match(fileStateWrite.detail, /directory/u);
  assert.equal(fileStateWrite.detail.includes("not a symlink"), false);

  // Normal write succeeds first so we have a valid project dir.
  const okWrite = writeResourceRecord({ stateRoot, record });
  assert.equal(okWrite.ok, true);

  // R2-F4: verifyRegistryProcFs uses dirCheck.readMountinfo and catches parseMounts errors cleanly.
  const badProcParseRead = readResourceRecord({
    stateRoot,
    projectId: record.projectId,
    checkoutId: record.checkoutId,
    dirCheck: {
      readFdinfo: () => "mnt_id:\t99\n",
      readMountinfo: () => "99 1 8:1 / / rw - ext4 /dev/sda1 rw\nmalformed-mountinfo-line\n",
    },
  });
  assert.equal(badProcParseRead.status, "invalid");
  assert.match(badProcParseRead.detail, /mountinfo/u);

  const projectDir = join(stateRoot, record.projectId);

  // Symlink record file rejected on read and refused on overwrite.
  const outsideFile = join(scratch, "outside.json");
  writeFileSync(outsideFile, JSON.stringify(record), { mode: 0o600 });
  const symlinkCheckoutId = "a".repeat(64);
  const symlinkPath = join(projectDir, symlinkCheckoutId + ".json");
  symlinkSync(outsideFile, symlinkPath);

  const readSym = readResourceRecord({
    stateRoot,
    projectId: record.projectId,
    checkoutId: symlinkCheckoutId,
  });
  assert.equal(readSym.status, "invalid");
  assert.match(readSym.detail, /symlink/u);

  const overwriteSym = writeResourceRecord({
    stateRoot,
    record: { ...record, checkoutId: symlinkCheckoutId },
  });
  assert.equal(overwriteSym.ok, false);

  // Oversize file (> 64 KiB) rejected on read.
  const bigId = "b".repeat(64);
  const bigPath = join(projectDir, bigId + ".json");
  writeFileSync(bigPath, " ".repeat(resourceRecordMaxBytes + 10), { mode: 0o600 });
  const readBig = readResourceRecord({
    stateRoot,
    projectId: record.projectId,
    checkoutId: bigId,
  });
  assert.equal(readBig.status, "invalid");
  assert.match(readBig.detail, /maximum size/u);

  // Unsafe mode (0o644) rejected on read.
  const looseId = "c".repeat(64);
  const loosePath = join(projectDir, looseId + ".json");
  writeFileSync(loosePath, JSON.stringify({ ...record, checkoutId: looseId }), { mode: 0o600 });
  chmodSync(loosePath, 0o644);
  const readLoose = readResourceRecord({
    stateRoot,
    projectId: record.projectId,
    checkoutId: looseId,
  });
  assert.equal(readLoose.status, "invalid");

  // Corrupt JSON reported in listProjectResources without deleting valid or invalid files.
  const corruptId = "d".repeat(64);
  writeFileSync(join(projectDir, corruptId + ".json"), "{not-valid-json", { mode: 0o600 });
  // Leftover temp file should be ignored by listProjectResources.
  writeFileSync(join(projectDir, ".tmp-res-1234-leftover"), "partial", { mode: 0o600 });

  const listed = listProjectResources({ stateRoot, projectId: record.projectId });
  assert.equal(listed.ok, true);
  assert.equal(listed.records.length, 1);
  assert.equal(listed.records[0]?.checkoutId, record.checkoutId);
  assert.equal(listed.invalidEntries.length, 4);

  // Symlinked state root rejected on write, read, and list.
  const realTarget = join(scratch, "real-state");
  const realWrite = writeResourceRecord({ stateRoot: realTarget, record });
  assert.equal(realWrite.ok, true);
  const linkRoot = join(scratch, "link-state");
  symlinkSync(realTarget, linkRoot);
  const linkWrite = writeResourceRecord({ stateRoot: linkRoot, record });
  assert.equal(linkWrite.ok, false);
  const linkRead = readResourceRecord({
    stateRoot: linkRoot,
    projectId: record.projectId,
    checkoutId: record.checkoutId,
  });
  assert.equal(linkRead.status, "invalid");
  assert.match(linkRead.detail, /symlink/u);
  const linkList = listProjectResources({ stateRoot: linkRoot, projectId: record.projectId });
  assert.equal(linkList.ok, false);
  assert.match(linkList.detail, /symlink/u);

  // Mode 0755 state root rejected on write, read, and list.
  const looseRoot = join(scratch, "loose-state");
  mkdirSync(looseRoot, { mode: 0o700 });
  const seededLoose = writeResourceRecord({ stateRoot: looseRoot, record });
  assert.equal(seededLoose.ok, true);
  chmodSync(looseRoot, 0o755);
  const looseWrite = writeResourceRecord({ stateRoot: looseRoot, record });
  assert.equal(looseWrite.ok, false);
  assert.match(looseWrite.detail, /0700/u);
  const looseRead = readResourceRecord({
    stateRoot: looseRoot,
    projectId: record.projectId,
    checkoutId: record.checkoutId,
  });
  assert.equal(looseRead.status, "invalid");
  assert.match(looseRead.detail, /0700/u);
  const looseList = listProjectResources({ stateRoot: looseRoot, projectId: record.projectId });
  assert.equal(looseList.ok, false);
  assert.match(looseList.detail, /0700/u);
  chmodSync(looseRoot, 0o700);

  // Foreign-owned state root rejected on write, read, and list.
  const wrongUid = (process.geteuid?.() ?? process.getuid?.() ?? 0) + 1;
  assert.equal(
    writeResourceRecord({ stateRoot: realTarget, record, expectedUid: wrongUid }).ok,
    false,
  );
  assert.equal(
    readResourceRecord({
      stateRoot: realTarget,
      projectId: record.projectId,
      checkoutId: record.checkoutId,
      expectedUid: wrongUid,
    }).status,
    "invalid",
  );
  assert.equal(
    listProjectResources({
      stateRoot: realTarget,
      projectId: record.projectId,
      expectedUid: wrongUid,
    }).ok,
    false,
  );
});

void test("#673: non-local filesystems fail closed before creating stateRoot and dirFd binds to verified dev/ino (R2-F3)", (t) => {
  const scratch = makeScratchDir(t);
  const record = makeSampleRecord(scratch);

  for (const fsType of ["nfs", "fuse.sshfs", "ramfs"]) {
    const nonLocalRoot = join(scratch, "nonlocal-" + fsType.replace(".", "-"));
    const res = writeResourceRecord({
      stateRoot: nonLocalRoot,
      record,
      allowTmpfsForTest: true,
      dirCheck: {
        readFdinfo: () => "mnt_id:\t77\n",
        readMountinfo: () =>
          "21 1 0:4 / /proc rw,nosuid,nodev,noexec - proc proc rw\n" +
          `77 1 0:77 / /mnt rw,nosuid - ${fsType} src rw\n`,
      },
    });
    assert.equal(res.ok, false, fsType);
    assert.match(res.detail, /unsupported filesystem/u);
    assert.equal(existsSync(nonLocalRoot), false, fsType + " must not create stateRoot");
    assert.equal(
      existsSync(join(nonLocalRoot, record.projectId)),
      false,
      fsType + " must not create projectDir",
    );
  }

  // R2-F3: swapping projectDir after verifyLockDirectory/ensureLockDirectory verifies it
  // must fail closed because the kept-open dirFd inode differs from the verified inode.
  const swapStateRoot = join(scratch, "swap-state");
  assert.equal(writeResourceRecord({ stateRoot: swapStateRoot, record }).ok, true);
  const projectDir = join(swapStateRoot, record.projectId);

  const makeSwappingDirCheck = (tag: string) => {
    let swapped = false;
    return {
      readFdPath: (fd: number) => {
        const p = readlinkSync("/proc/self/fd/" + String(fd));
        if (!swapped && p === projectDir) {
          swapped = true;
          const displaced = join(scratch, "displaced-" + tag);
          renameSync(projectDir, displaced);
          mkdirSync(projectDir, { mode: 0o700 });
        }
        return p;
      },
    };
  };

  const swappedRead = readResourceRecord({
    stateRoot: swapStateRoot,
    projectId: record.projectId,
    checkoutId: record.checkoutId,
    dirCheck: makeSwappingDirCheck("read"),
  });
  assert.equal(swappedRead.status, "invalid");
  assert.match(swappedRead.detail, /changed during verification/u);

  const swappedList = listProjectResources({
    stateRoot: swapStateRoot,
    projectId: record.projectId,
    dirCheck: makeSwappingDirCheck("list"),
  });
  assert.equal(swappedList.ok, false);
  assert.match(swappedList.detail, /changed during verification/u);

  const swappedWrite = writeResourceRecord({
    stateRoot: swapStateRoot,
    record,
    dirCheck: makeSwappingDirCheck("write"),
  });
  assert.equal(swappedWrite.ok, false);
  assert.match(swappedWrite.detail, /changed during verification/u);
});

void test("#673: overmounted /proc/self/fd or /proc/self/fdinfo rejects before creating stateRoot", (t) => {
  const scratch = makeScratchDir(t);
  const record = makeSampleRecord(scratch);

  for (const [label, overmountPath] of [
    ["fd-overmount", "/proc/self/fd"],
    ["fdinfo-overmount", "/proc/self/fdinfo"],
  ] as const) {
    const spoofedRoot = join(scratch, "spoofed-" + label);
    let fdinfoRead = false;
    const res = writeResourceRecord({
      stateRoot: spoofedRoot,
      record,
      dirCheck: {
        readFdinfo: () => {
          fdinfoRead = true;
          return "mnt_id:\t99\n";
        },
        readMountinfo: () =>
          "21 1 0:4 / /proc rw,nosuid,nodev,noexec - proc proc rw\n" +
          `22 21 0:50 / ${overmountPath} rw,nosuid - tmpfs tmpfs rw\n` +
          "99 1 8:1 / / rw - ext4 /dev/sda1 rw\n",
      },
    });
    assert.equal(res.ok, false, label);
    assert.match(res.detail, /not backed by procfs/u, label);
    assert.equal(fdinfoRead, false, label + " must verify procfs before reading fdinfo");
    assert.equal(existsSync(spoofedRoot), false, label + " must not create stateRoot");
    assert.equal(
      existsSync(join(spoofedRoot, record.projectId)),
      false,
      label + " must not create projectDir",
    );
  }
});

void test("W8-1: ResourceOwnerRecord supports optional targetPin with strict validation and captureTargetPin", (t) => {
  const scratch = makeScratchDir(t, "w8-1-reg-pin-");
  const stateRoot = join(scratch, "state");
  const targetDir = join(scratch, "worktrees", "wt-pin");
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });

  const pinRes = captureTargetPin(targetDir);
  assert.equal(pinRes.ok, true);
  assert.equal(validateInodePin(pinRes.pin).ok, true);

  // Backwards compatibility: record without targetPin still validates and round-trips.
  const withoutPin = makeSampleRecord(scratch, {
    canonicalTarget: targetDir,
    checkoutId: computeCheckoutId(targetDir, join(scratch, "repo", ".git")),
  });
  const validWithout = validateResourceOwnerRecord(withoutPin);
  assert.equal(validWithout.ok, true);
  assert.equal(validWithout.record.targetPin, undefined);

  // Record with valid targetPin persists and round-trips cleanly.
  const withPin: ResourceOwnerRecord = { ...withoutPin, targetPin: pinRes.pin };
  const writeRes = writeResourceRecord({ stateRoot, record: withPin });
  assert.equal(writeRes.ok, true);
  const readRes = readResourceRecord({
    stateRoot,
    projectId: withPin.projectId,
    checkoutId: withPin.checkoutId,
  });
  assert.equal(readRes.status, "found");
  assert.deepEqual(readRes.record.targetPin, pinRes.pin);

  // Strict rejection of malformed or partial targetPin values.
  const badPins: readonly unknown[] = [
    null,
    {},
    { dev: "1", ino: "2" },
    { dev: "1", ino: "2", birthtimeNs: "3", extra: "4" },
    { dev: "-1", ino: "2", birthtimeNs: "3" },
    { dev: "1", ino: 2, birthtimeNs: "3" },
    { dev: "1", ino: "2", birthtimeNs: "" },
    JSON.parse('{"__proto__":{"x":1},"dev":"1","ino":"2","birthtimeNs":"3"}') as unknown,
  ];
  for (const badPin of badPins) {
    const invalid = validateResourceOwnerRecord({ ...withoutPin, targetPin: badPin });
    assert.equal(invalid.ok, false, "expected invalid targetPin: " + JSON.stringify(badPin));
  }
});
