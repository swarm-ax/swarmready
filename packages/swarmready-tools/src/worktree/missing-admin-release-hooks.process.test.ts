import assert from "node:assert/strict";
import { existsSync, lstatSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { suite, test } from "node:test";

import { fixture, read, write } from "../test/missing-admin-release-fixture.ts";
import { fixtureConcurrency } from "../test/worktree-process.ts";
import { builtInRecoveryCommand } from "./journal.ts";

void suite("missing Git admin release hooks", { concurrency: fixtureConcurrency }, () => {
  void test("WL-missing-git-admin: path1 releases verified resource and keeps directory with repair command", async (t) => {
    const f = await fixture(t);
    const calls = ["service", "volume"];
    assert.equal((await f.check({ calls })).mutated, true);
    assert.equal(lstatSync(f.progress).mode & 0o777, 0o600);
    assert.equal(existsSync(f.owner), false);
    await f.check({ calls });
  });

  void test("WL-missing-git-admin: path1 preserves volume on explicit --preserve-volumes", async (t) => {
    for (const preserve of [false, true]) {
      const f = await fixture(t, { preserve });
      await f.check({ flags: preserve ? [] : ["--preserve-volumes"], calls: ["service"] });
      assert.equal(read(f.owner).status, "preserved-by-policy");
      assert.equal(
        (read(f.progress).steps as { status: string }[])[1]?.status,
        "preserved by policy",
      );
      await f.check({ calls: ["service"] });
    }
  });

  void test("WL-missing-git-admin: path1 resumes partial release from durable receipts", async (t) => {
    const f = await fixture(t);
    write(f.fail, true);
    const calls = ["service", "volume"];
    await f.check({ calls, reason: "release-failed" });
    assert.deepEqual(
      (read(f.progress).steps as { status: string }[]).map((s) => s.status),
      ["completed", "blocked"],
    );
    unlinkSync(f.fail);
    await f.check({ calls: [...calls, "volume"] });
  });

  void test("WL-missing-git-admin: path1 loses admission during a hook and keeps its pending receipt", async (t) => {
    const f = await fixture(t);
    write(join(f.root, "lose-lock"), true);
    const calls = ["service"];
    await f.check({ reason: "admission-lost", calls });
    assert.equal(read(f.progress).pending, "service");
    assert.deepEqual(read(f.progress).steps, []);
    await f.check({ reason: "record-failed", calls });
  });

  void test("WL-missing-git-admin: path1 built-in fallback when repair command unconfigured", async (t) => {
    const f = await fixture(t, { fallback: true });
    const next = builtInRecoveryCommand({
      branch: "missingAdmin",
      journalPath: "",
      journalExists: false,
      repoPath: f.primary,
      targetPath: f.target,
    });
    assert.ok(!next.includes("cat ") && !next.includes("@"));
    await f.check({ next, calls: ["service", "volume"] });
  });

  for (const mode of ["forge", "crash"]) {
    void test("reconcile a hook after " + mode + " before retrying", async (t) => {
      const f = await fixture(t);
      write(join(f.root, mode), true);
      const calls = ["service"];
      await f.check({
        calls,
        reason: mode === "forge" ? "release-plan-invalid" : "release-failed",
      });
      assert.equal(read(f.progress).pending, "service");
      assert.deepEqual(read(f.progress).steps, []);
      await f.check({ calls, reason: "record-failed" });
      assert.ok(existsSync(f.owner));
    });
  }
  for (const scan of ["missing-binary", "beforeSpawn", "hasLiveOwnership", "failed-sync"]) {
    void test("leave no receipt when launch fails at " + scan, async (t) => {
      const f = await fixture(t, { missingBinary: scan === "missing-binary" });
      assert.equal(
        (
          await f.check({
            scan,
            reason: scan === "hasLiveOwnership" ? "resource-ownership-unknown" : "release-failed",
          })
        ).mutated,
        false,
      );
      assert.equal(existsSync(f.progress), false);
      assert.ok(existsSync(f.owner));
      if (scan !== "missing-binary") {
        if (scan !== "failed-sync") renameSync(f.close + ".saved", f.close);
        await f.check({ calls: ["service", "volume"] });
      }
    });
  }
});
