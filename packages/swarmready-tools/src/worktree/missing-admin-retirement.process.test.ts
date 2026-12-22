import assert from "node:assert/strict";
import fs, { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { suite, test } from "node:test";

import { fixture, snapshot } from "../test/missing-admin-fixture.ts";
import { fixtureConcurrency, persistentFixtureRoot } from "../test/worktree-process.ts";
import { reasonExit } from "./contract.ts";
import { inventory } from "./inventory.ts";
import { createSetupOwnerReceipt, writeSetupOwnerReceipt } from "./owner-receipt.ts";
import { validateRecoveryRecord } from "./recovery-record.ts";

void suite("missing Git admin retirement fixtures", { concurrency: fixtureConcurrency }, () => {
  for (const variant of ["attached", "detached", "intact", "sparse"]) {
    void test("WL-missing-git-admin P2-01/02/03/16 retires " + variant, async (t) => {
      const f = fixture(t, variant);
      const row = await f.run();
      assert.equal(row.reason, "retired", JSON.stringify(row));
      assert.equal(reasonExit(row.reason, row.mutated), 0);
      assert.ok(f.committed());
      assert.ok(f.git(f.repo, "worktree", "list").includes(f.repo));
      assert.deepEqual(f.counts(), {
        releases: 1,
        spawns: variant === "intact" ? 1 : 0,
        sealed: true,
      });
      assert.throws(() => lstatSync(f.target), { code: "ENOENT" });
      assert.equal(readFileSync(join(f.outside, "keep"), "utf8"), "untouched");
      if (variant !== "detached") f.git(f.repo, "show-ref", "--verify", "refs/heads/topic");
    });
  }

  void test("WL-missing-git-admin P2-12 retry keeps unchanged checkout under new admission", async (t) => {
    const f = fixture(t);
    const first = await f.run(() => {
      f.fault.process = true;
    });
    assert.equal(first.reason, "recovery-required");
    f.fault.process = false;
    const retry = await f.run();
    assert.equal(retry.reason, "recovery-required");
    assert.equal(retry.next, "echo repair");
    assert.equal(reasonExit(retry.reason, retry.mutated), 1);
    assert.deepEqual(snapshot(f.target), f.before());
    assert.equal(f.counts().releases, 1);
  });
});

void test("WL-missing-git-admin P2-22 partial unlink retains dispatch for inventory", async (t) => {
  const f = fixture(t);
  let calls = 0;
  const original = fs.unlinkSync;
  const hook = t.mock.method(fs, "unlinkSync", (path: fs.PathLike) => {
    if (String(path).startsWith("/proc/self/fd/") && ++calls === 2) throw new Error("partial");
    original(path);
  });
  try {
    const row = await f.run(() => syncBuiltinESMExports());
    assert.equal(row.reason, "remove-failed", JSON.stringify(row));
    assert.equal(reasonExit(row.reason, row.mutated), 1);
    assert.equal(row.next, "echo repair");
    assert.equal(calls, 2);
    assert.ok(existsSync(f.dispatch) && !existsSync(f.completed));
    assert.ok(existsSync(f.target));
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  const rows = await inventory({
    ...f.parsed.options,
    journalDir: f.journalDir,
    lockDir: f.lockDir,
  });
  assert.ok(rows.some((r) => r.reason === "recovery-required" && r.path === f.target));
});

void suite("missing Git admin retirement receipts", { concurrency: fixtureConcurrency }, () => {
  void test("WL-missing-git-admin registration-missing hints only for the recorded checkout", async (t) => {
    const f = fixture(t, "attached", persistentFixtureRoot());
    const st = lstatSync(f.target, { bigint: true });
    const created = createSetupOwnerReceipt({
      projectId: "fixture",
      repoCommon: f.common,
      canonicalTarget: f.target,
      canonicalAdmin: f.admin,
      targetPin: { dev: String(st.dev), ino: String(st.ino), birthtimeNs: String(st.birthtimeNs) },
    });
    assert.ok(created.ok);
    rmSync(f.admin, { recursive: true });
    const plain = await f.run();
    assert.equal(plain.reason, "registration-missing");
    assert.match(plain.next, /worktree list/u);
    assert.ok(writeSetupOwnerReceipt({ journalRoot: f.journalDir, receipt: created.receipt }).ok);
    const before = snapshot(f.journalDir);
    const hint = await f.run();
    assert.equal(hint.reason, "registration-missing");
    assert.match(hint.next, /worktree recover --config FILE --target/u);
    assert.ok(hint.next.includes(f.target));
    assert.deepEqual(snapshot(f.journalDir), before);
    assert.equal(f.counts().releases, 0);
  });

  void test("WL-missing-git-admin unsafe repair falls back to inspection", async (t) => {
    const f = fixture(t);
    const row = await f.run(() => f.revoke(), "echo https://token:private@localhost/\u001b[31m\n");
    assert.equal(row.reason, "recovery-required");
    assert.match(row.next, /worktree list/u);
    assert.doesNotMatch(row.next, /private|\p{Cc}/u);
  });

  void test("WL-missing-git-admin P2-14 rejects reserved normalized blob keys in a sealed record", async (t) => {
    const f = fixture(t);
    const row = await f.run(() => {
      const path = f.recovery();
      const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      assert.ok(validateRecoveryRecord(record).ok);
      for (const key of ["__proto__", "constructor", "prototype"]) {
        record.normalizedBlobs = { [key]: "a".repeat(64) };
        assert.equal(validateRecoveryRecord(record).ok, false);
      }
      writeFileSync(path, JSON.stringify(record));
    });
    assert.equal(row.reason, "recovery-required");
    assert.equal(row.next, "echo repair");
    assert.deepEqual(snapshot(f.target), f.before());
  });
});

void test("WL-missing-git-admin P2-20 child device changes at removal preflight", async (t) => {
  const f = fixture(t);
  const original = fs.lstatSync;
  let visits = 0;
  const stat = t.mock.method(fs, "lstatSync", (path: fs.PathLike, options?: fs.StatOptions) => {
    const value = original(path, options);
    if (
      typeof path === "string" &&
      path.startsWith("/proc/self/fd/") &&
      path.endsWith("/exec") &&
      ++visits === 3 &&
      value !== undefined &&
      typeof value.dev === "bigint"
    )
      value.dev += 1n;
    return value;
  });
  try {
    const row = await f.run(() => syncBuiltinESMExports());
    assert.equal(visits, 3);
    assert.equal(row.reason, "recovery-required");
    assert.equal(row.next, "echo repair");
    assert.equal(reasonExit(row.reason, row.mutated), 1);
    assert.deepEqual(snapshot(f.target), f.before());
  } finally {
    stat.mock.restore();
    syncBuiltinESMExports();
  }
});
