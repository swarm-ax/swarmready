import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { lockFixtureRoot } from "../test/worktree-process.ts";
import {
  adminAdmissionKey,
  createLinuxAdmissionProvider,
  holdId,
  pathAdmissionKey,
} from "./admission.ts";
import { sameAdmission } from "./missing-admin-verify.ts";
import {
  ignoredPolicyDigest,
  readRecoveryRecord,
  validateRecoveryRecord,
} from "./recovery-record.ts";

void test("WL-missing-git-admin: only the original exclusive lock pair authorizes recovery", async (t) => {
  const lockDir = mkdtempSync(join(lockFixtureRoot(), "w8-locks-"));
  t.after(() => rmSync(lockDir, { recursive: true, force: true }));
  chmodSync(lockDir, 0o700);
  const admission = createLinuxAdmissionProvider({ lockDir });
  const common = "/repo/.git",
    target = "/linked",
    admin = common + "/worktrees/linked";
  const pathKey = pathAdmissionKey(common, target),
    adminKey = adminAdmissionKey(common, admin);
  const keys = [pathKey, adminKey];
  for (const [mode, requested, expected] of [
    ["shared", keys, false],
    ["exclusive", [pathKey], false],
    ["exclusive", [pathKey, adminAdmissionKey(common, admin + "2")], false],
    ["exclusive", [...keys, pathAdmissionKey(common, "/extra")], false],
    ["exclusive", keys, true],
  ] as const) {
    const hold = await admission.acquire(requested, mode, performance.now() + 3000);
    assert.ok(hold);
    const id = holdId(hold);
    assert.ok(id !== undefined);
    const check = () => sameAdmission({ admission, hold }, common, target, admin, id);
    try {
      assert.equal(await check(), expected);
      if (expected) {
        const [lock] = admission.lockPaths(hold);
        assert.ok(lock !== undefined);
        unlinkSync(lock);
        assert.equal(await check(), false);
      }
    } finally {
      await admission.release(hold);
    }
    assert.equal(await check(), false);
  }
});

void test("WL-missing-git-admin: policy digest is independent of object insertion order", () => {
  const digest = ignoredPolicyDigest({ unknownBytes: 10, disposable: ["file.tmp"] });
  assert.equal(digest, ignoredPolicyDigest({ disposable: ["file.tmp"], unknownBytes: 10 }));
  assert.notEqual(digest, ignoredPolicyDigest({ unknownBytes: 9, disposable: ["file.tmp"] }));
});

void test("WL-missing-git-admin: sameAdmission returns false on invalid or closed mutator fds", async (t) => {
  const lockDir = mkdtempSync(join(lockFixtureRoot(), "w8-locks-fd-"));
  t.after(() => rmSync(lockDir, { recursive: true, force: true }));
  chmodSync(lockDir, 0o700);
  const admission = createLinuxAdmissionProvider({ lockDir });
  const common = "/repo/.git",
    target = "/linked",
    admin = common + "/worktrees/linked";
  const keys = [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)];
  const hold = await admission.acquire(keys, "exclusive", performance.now() + 3000);
  assert.ok(hold);
  const id = holdId(hold);
  assert.ok(id !== undefined);
  try {
    for (const badFds of [
      [999_999, 999_998],
      [-1, 999_998],
    ]) {
      const wrapped = {
        ...admission,
        mutatorFds: () => badFds,
      };
      assert.equal(
        await sameAdmission({ admission: wrapped, hold }, common, target, admin, id),
        false,
      );
    }
  } finally {
    await admission.release(hold);
  }
});

void test("WL-missing-git-admin: recovery-record rejects unsafe shapes, paths, surrogates, unknown keys, and duplicate JSON keys", (t) => {
  const dir = mkdtempSync(join(lockFixtureRoot(), "w8-rec-hardening-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  chmodSync(dir, 0o700);

  const sha40 = "a".repeat(40);
  const sha64 = "b".repeat(64);
  const absHex = (p: string) => Buffer.from(p, "utf8").toString("hex");
  const basePin = { dev: "1", ino: "2", birthtimeNs: "3" };
  const validChecks = {
    stagedAndHiddenClean: true as const,
    unlocked: true as const,
    noOperationMarkers: true as const,
    localOnlyRefsVerified: true as const,
    lfsStorageSafe: true as const,
    worktreeRefOids: [sha40],
  };
  const validMeta = {
    relPath: "file.tmp",
    kind: "file" as const,
    size: 3,
    mode: 0o644,
    dev: "1",
    ino: "4",
    mtimeNs: "10",
    ctimeNs: "10",
    classification: "disposable" as const,
  };
  const basePreW8 = {
    schema: 1 as const,
    attemptId: "att-1",
    commonHex: absHex("/repo/.git"),
    canonicalTargetHex: absHex("/linked"),
    rawTargetHex: absHex("/linked"),
    canonicalAdminHex: absHex("/repo/.git/worktrees/linked"),
    pins: { target: basePin, gitFile: basePin, admin: basePin },
    pointers: {
      gitFile: "gitdir: /repo/.git/worktrees/linked",
      adminGitdir: "/linked/.git",
      adminCommondir: "../..",
    },
    branch: "topic",
    headOid: sha40,
    sparseConfig: { enabled: false, skipWorktree: [] as string[] },
    ignoredEntries: [["file.tmp", "file", 3, "disposable"]],
    prunedDisposable: [] as (readonly [string, string, string, string])[],
    checkSummaries: { releasedAt: 100, sealedAt: 200 },
  };
  const baseW8 = {
    ...basePreW8,
    admissionHoldId: sha64,
    checksAttested: validChecks,
    ignoredEntryMeta: [validMeta],
    normalizedBlobs: { lines: sha64 },
    ignoredPolicyDigest: sha64,
  };

  // Pre-W8 schema: 1 compatibility + valid prunedDisposable with trailing slash still pass.
  assert.equal(validateRecoveryRecord(basePreW8).ok, true);
  assert.equal(
    validateRecoveryRecord({
      ...basePreW8,
      prunedDisposable: [["cache/", "cache/*", "1", "2"]],
    }).ok,
    true,
  );
  const okW8 = validateRecoveryRecord(baseW8);
  assert.equal(okW8.ok, true);
  // Validated record must return clean own-data copies (not raw input references).
  assert.notEqual(okW8.record.checksAttested, baseW8.checksAttested);
  assert.notEqual(okW8.record.ignoredEntryMeta, baseW8.ignoredEntryMeta);
  assert.notEqual(okW8.record.ignoredEntryMeta?.[0], validMeta);
  assert.notEqual(okW8.record.normalizedBlobs, baseW8.normalizedBlobs);

  // 1. Prototype-inherited checksAttested & non-plain prototypes.
  const inheritedChecks = Object.create(validChecks) as Record<string, unknown>;
  assert.equal(validateRecoveryRecord({ ...baseW8, checksAttested: inheritedChecks }).ok, false);
  const inheritedRoot = Object.create(baseW8) as Record<string, unknown>;
  assert.equal(validateRecoveryRecord(inheritedRoot).ok, false);
  const inheritedMeta = Object.create(validMeta) as Record<string, unknown>;
  assert.equal(validateRecoveryRecord({ ...baseW8, ignoredEntryMeta: [inheritedMeta] }).ok, false);

  // 2. Accessor (getter) property rejected without relying on side effects.
  const accessorChecks = { ...validChecks };
  Object.defineProperty(accessorChecks, "unlocked", {
    enumerable: true,
    get() {
      return true;
    },
  });
  assert.equal(validateRecoveryRecord({ ...baseW8, checksAttested: accessorChecks }).ok, false);

  // 3. Forbidden keys ("__proto__", "constructor", "prototype") in normalizedBlobs and root.
  for (const forbidden of ["__proto__", "constructor", "prototype"]) {
    const blobs: Record<string, string> = {};
    Object.defineProperty(blobs, forbidden, {
      value: sha64,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    assert.equal(
      validateRecoveryRecord({ ...baseW8, normalizedBlobs: blobs }).ok,
      false,
      "forbidden key in normalizedBlobs: " + forbidden,
    );
  }
  const protoBlobFile = join(dir, "proto-blob.json");
  writeFileSync(
    protoBlobFile,
    JSON.stringify(baseW8).replace(
      `"normalizedBlobs":{"lines":"${sha64}"}`,
      `"normalizedBlobs":{"__proto__":"${sha64}"}`,
    ),
    { mode: 0o600 },
  );
  assert.equal(readRecoveryRecord({ path: protoBlobFile }).ok, false);

  // 4. Unknown keys rejected on root and nested objects.
  assert.equal(validateRecoveryRecord({ ...baseW8, extra: 1 }).ok, false);
  assert.equal(
    validateRecoveryRecord({ ...baseW8, checksAttested: { ...validChecks, extra: true } }).ok,
    false,
  );
  assert.equal(
    validateRecoveryRecord({ ...baseW8, ignoredEntryMeta: [{ ...validMeta, extra: 1 }] }).ok,
    false,
  );
  assert.equal(
    validateRecoveryRecord({
      ...baseW8,
      pins: { ...baseW8.pins, target: { ...basePin, extra: "1" } },
    }).ok,
    false,
  );
  assert.equal(
    validateRecoveryRecord({ ...baseW8, checkSummaries: { releasedAt: 1, sealedAt: 2, extra: 3 } })
      .ok,
    false,
  );

  // 5. Unsafe relative paths and lone UTF-16 surrogates rejected.
  for (const badPath of [
    "dir/",
    "a//b",
    "./x",
    ".",
    "..",
    "a/../b",
    ".git",
    "sub/.git",
    "sub/.git/HEAD",
    "a\\b",
    "/abs",
    "bad\uD800",
    "bad\uDC00",
  ]) {
    assert.equal(
      validateRecoveryRecord({ ...baseW8, normalizedBlobs: { [badPath]: sha64 } }).ok,
      false,
      "bad normalizedBlobs path: " + JSON.stringify(badPath),
    );
    assert.equal(
      validateRecoveryRecord({
        ...baseW8,
        ignoredEntries: [[badPath, "file", 3, "disposable"]],
        ignoredEntryMeta: [{ ...validMeta, relPath: badPath }],
      }).ok,
      false,
      "bad ignored path: " + JSON.stringify(badPath),
    );
    assert.equal(
      validateRecoveryRecord({
        ...baseW8,
        sparseConfig: { enabled: true, skipWorktree: [badPath] },
      }).ok,
      false,
      "bad skipWorktree path: " + JSON.stringify(badPath),
    );
  }
  assert.equal(validateRecoveryRecord({ ...baseW8, branch: "bad\uD800" }).ok, false);
  const surrogateFile = join(dir, "surrogate.json");
  writeFileSync(surrogateFile, JSON.stringify(baseW8).replace(`"lines"`, `"bad\\uD800"`), {
    mode: 0o600,
  });
  assert.equal(readRecoveryRecord({ path: surrogateFile }).ok, false);

  // 6. Duplicate JSON keys rejected when reading recovery record JSON.
  const validJson = JSON.stringify(baseW8);
  const dupCases: readonly [string, string][] = [
    [
      "duplicate top-level headOid",
      validJson.replace(
        `"headOid":"${sha40}"`,
        `"headOid":"${sha40}","headOid":"${"c".repeat(40)}"`,
      ),
    ],
    [
      "unicode-escaped duplicate headOid",
      validJson.replace(
        `"headOid":"${sha40}"`,
        `"headOid":"${sha40}","head\\u004fid":"${"c".repeat(40)}"`,
      ),
    ],
    [
      "nested duplicate key in normalizedBlobs",
      validJson.replace(
        `"normalizedBlobs":{"lines":"${sha64}"}`,
        `"normalizedBlobs":{"lines":"${sha64}","lines":"${"d".repeat(64)}"}`,
      ),
    ],
  ];
  for (const [label, payload] of dupCases) {
    const file = join(dir, label.replace(/[^a-z0-9]+/giu, "-") + ".json");
    writeFileSync(file, payload, { mode: 0o600 });
    assert.equal(readRecoveryRecord({ path: file }).ok, false, label + " must fail");
  }
});
