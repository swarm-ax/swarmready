import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";

import { computeSetDigest } from "../shared/evidence-set.ts";
import { fixture } from "../test/missing-admin-fixture.ts";

for (const scenario of [
  "valid",
  "seal-unpin",
  "recovery-unpin",
  "seal-mutation",
  "changed-proof",
]) {
  void test(
    "WL-evidence-export-proof rechecks the complete set through missing-admin recovery " + scenario,
    async (t) => {
      const f = fixture(t);
      const policy = f.parsed.options.proof;
      assert.ok(policy);
      policy.mode = "set";
      policy.set = { requireChangeRequestLink: true };
      const member = {
        path: "report.tmp",
        sourcePath: "report.tmp",
        bytes: 3,
        kind: "file" as const,
        sha256: createHash("sha256").update("abc").digest("hex"),
      };
      const setDigest = computeSetDigest([member]);
      assert.ok(setDigest !== undefined);
      let calls = 0;
      let changed = false;
      let pinned = true;
      policy.store.verifyRef = async () => assert.fail("set proof downgraded");
      policy.store.verifyRun = async (runId, options) => {
        assert.equal(options?.requireChangeRequestLink, true);
        calls++;
        if (calls === 2 && scenario === "seal-mutation") writeFileSync(f.file("report.tmp"), "xyz");
        if (calls === 3 && scenario === "seal-unpin") pinned = false;
        if (changed) member.sha256 = createHash("sha256").update("xyz").digest("hex");
        const current = computeSetDigest([member]);
        assert.ok(current !== undefined);
        return {
          ok: true,
          version: 1,
          repo: policy.repo,
          runId,
          producer: "test",
          source: { worktree: f.target, branch: null, headSha: null, initialChangeRequest: "pr-1" },
          summary: { fileCount: 1, logicalBytes: 3 },
          setDigest: current,
          sourceSetDigest: current,
          members: [member],
          retention: {
            pins: pinned ? [{ pinId: "keep", expiresAt: null }] : [],
            changeRequest: null,
            earliestPruneAt: null,
          },
          linksVerified: true,
          sensitivityVerified: true,
          sensitivityOverrideApproved: false,
        };
      };
      const row = await f.run(() => {
        assert.ok(readFileSync(f.recovery(), "utf8").includes("set:v1:" + setDigest + ":run"));
        if (scenario === "recovery-unpin") pinned = false;
        if (scenario === "changed-proof") {
          // Simulate changed bytes with unchanged metadata and a fresh matching export.
          // Only the recorded digest can distinguish the two successful proofs.
          const read = fs.readSync;
          const hook = t.mock.method(fs, "readSync", (...args: Parameters<typeof read>) => {
            const n = read(...args);
            const buffer = args[1];
            if (n === 3 && Buffer.isBuffer(buffer) && buffer.subarray(0, 3).toString() === "abc") {
              buffer.write("xyz");
              changed = true;
            }
            return n;
          });
          syncBuiltinESMExports();
          t.after(() => {
            hook.mock.restore();
            syncBuiltinESMExports();
          });
        }
      });
      if (scenario === "changed-proof") assert.equal(changed, true);
      if (scenario === "valid" || scenario === "recovery-unpin" || scenario === "changed-proof") {
        assert.equal(
          row.reason,
          scenario === "valid" ? "retired" : "recovery-required",
          JSON.stringify({ row, calls }),
        );
        assert.ok(calls >= 4);
      } else {
        assert.equal(row.verdict, "keep", JSON.stringify({ row, calls }));
        assert.equal(f.counts().sealed, false);
        assert.ok(calls >= 2);
      }
    },
  );
}
