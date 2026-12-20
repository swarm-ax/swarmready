import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  adminAdmissionKey,
  createLinuxAdmissionProvider,
  holdId,
  pathAdmissionKey,
} from "./admission.ts";
import { sameAdmission } from "./missing-admin-verify.ts";
import { ignoredPolicyDigest } from "./recovery-record.ts";

void test("WL-missing-git-admin: only the original exclusive lock pair authorizes recovery", async (t) => {
  const lockDir = mkdtempSync(join(homedir(), "w8-locks-"));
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
