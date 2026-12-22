import assert from "node:assert/strict";
import { existsSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { suite, test } from "node:test";

import { fixture, read, write } from "../test/missing-admin-release-fixture.ts";
import { fixtureConcurrency } from "../test/worktree-process.ts";
import { recover } from "./missing-admin-release.ts";

void suite("missing Git admin release records", { concurrency: fixtureConcurrency }, () => {
  void test("reject noncanonical branches, duplicate volumes and unsafe record paths even with matching bindings", async (t) => {
    const f = await fixture(t);
    for (const patch of [
      ...["-flag", "HEAD", "a b", "a..b", "a.lock", "x/.y", "a@{b", "a[", "x\ud800"].map(
        (branch) => ({ branch }),
      ),
      { volumeStepIds: ["volume", "volume"] },
      ...["rec\nord", "rec\\ord", "rec\ud800ord"].map((recordDir) => ({ recordDir })),
    ]) {
      write(f.close, {
        ...f.allocation,
        ...patch,
        bindingSha256: f.bind(f.allocation.planSha256, patch),
      });
      await f.check({ reason: "release-plan-invalid" });
    }
  });
  void test("reject unknown keys throughout the allocation and progress files", async (t) => {
    const f = await fixture(t);
    const { allocation, completed } = f;
    for (const key of ["__proto__", "constructor", "prototype", "extra"]) {
      const extra = { [key]: true };
      for (const data of [
        { ...allocation, ...extra },
        { ...allocation, plan: { ...allocation.plan, ...extra } },
        {
          ...allocation,
          plan: { ...allocation.plan, steps: [{ ...allocation.plan.steps[0], ...extra }] },
        },
      ]) {
        write(f.close, data);
        await f.check({ reason: "release-plan-invalid" });
      }
      write(f.close, allocation);
      for (const data of [
        { ...completed, ...extra },
        { ...completed, steps: [{ ...completed.steps[0], ...extra }] },
      ]) {
        write(f.progress, data);
        await f.check({ reason: "record-failed" });
      }
    }
  });
  void test("recheck every gate on terminal receipts before removing or updating the owner", async (t) => {
    const f = await fixture(t);
    const prefs = join(f.root, "prefs");
    write(prefs, { retire: "off" });
    for (const status of ["completed", "preserved by policy"]) {
      write(f.progress, {
        ...f.completed,
        steps: [f.completed.steps[0], { ...f.completed.steps[1], status }],
      });
      await f.check({ ownership: null });
      assert.equal(read(f.owner).status, "active");
      await f.check({ scan: "active" });
      assert.equal(read(f.owner).status, "active");
      const link = join(f.records, "link");
      symlinkSync(f.primary, link);
      await f.check({ reason: "unsafe-record-entry" });
      unlinkSync(link);
      await f.check({ flags: ["--user-config", prefs], reason: "user-retirement-disabled" });
      assert.equal(read(f.owner).status, "active");
    }
    write(f.progress, f.completed);
    await f.check();
    assert.equal(existsSync(f.owner), false);
  });
  void test("reject missing record directory and malformed CLI values", async (t) => {
    const f = await fixture(t);
    rmSync(f.records, { recursive: true });
    await f.check({ reason: "unsafe-record-entry" });
    return assert.rejects(
      recover(["--target", f.target, "--config", f.config, "--ownership", "\ud800"]),
      /Invalid worktree recover options/,
    );
  });
  void test("anchor git pointer and journal I/O to directory descriptors", async (t) => {
    const f = await fixture(t);
    await f.check({ scan: "anchored", calls: ["service", "volume"] });
    assert.equal(existsSync(f.owner), false);
  });
  for (const scan of ["swap-close", "swap-progress", "swap-owner-dir"]) {
    void test("refuse a different opened inode at " + scan, async (t) => {
      const f = await fixture(t);
      write(f.progress, f.completed);
      await f.check({
        scan,
        reason:
          scan === "swap-close"
            ? "release-plan-invalid"
            : scan === "swap-progress"
              ? "record-failed"
              : "admission-lost",
      });
      assert.ok(existsSync(f.owner));
    });
  }
});
