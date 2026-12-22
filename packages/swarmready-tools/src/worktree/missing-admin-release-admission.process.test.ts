import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { suite, test } from "node:test";

import { fixture, read, write } from "../test/missing-admin-release-fixture.ts";
import { execFileSync, fixtureConcurrency } from "../test/worktree-process.ts";
import { createLinuxAdmissionProvider, pathAdmissionKey } from "./admission.ts";
import { computeClosePlanSha256 } from "./release.ts";

void suite("missing Git admin release admission", { concurrency: fixtureConcurrency }, () => {
  void test("WL-missing-git-admin: path1 rejects missing ownership receipt", async (t) => {
    const f = await fixture(t);
    const record = read(f.owner);
    delete record.targetPin;
    write(f.owner, record);
    await f.check();
    unlinkSync(f.owner);
    await f.check();
    unlinkSync(f.receipt);
    await f.check({ realCli: true });
  });

  void test("WL-missing-git-admin: path1 rejects mismatched ownerId / projectId / repoCommon", async (t) => {
    const f = await fixture(t);
    const data = read(f.receipt);
    for (const [key, value] of [
      ["ownerId", "f".repeat(64)],
      ["projectId", "foreign"],
      ["commonHex", "2f78"],
    ] as const) {
      write(f.receipt, { ...data, [key]: value });
      await f.check();
    }
  });

  void test("WL-missing-git-admin: path1 rejects replaced directory (path substitution)", async (t) => {
    const f = await fixture(t);
    renameSync(f.target, f.target + "-old");
    mkdirSync(f.target);
    writeFileSync(join(f.target, ".git"), readFileSync(join(f.target + "-old", ".git")));
    await f.check();
  });

  void test("WL-missing-git-admin: path1 rejects symlinked target or symlinked receipt", async (t) => {
    const f = await fixture(t);
    renameSync(f.target, f.target + "-old");
    symlinkSync(f.target + "-old", f.target);
    await f.check();
    unlinkSync(f.target);
    renameSync(f.target + "-old", f.target);
    await f.check({ scan: "wrong-uid" });
    const copy = f.receipt + ".copy";
    renameSync(f.receipt, copy);
    symlinkSync(copy, f.receipt);
    await f.check();
    unlinkSync(f.receipt);
    linkSync(copy, f.receipt);
    await f.check();
    unlinkSync(copy);
    chmodSync(f.receipt, 0o644);
    await f.check();
    chmodSync(f.receipt, 0o600);
    writeFileSync(f.receipt, "{");
    await f.check();
  });

  void test("WL-missing-git-admin: path1 refuses intact Git admin directory", async (t) => {
    const f = await fixture(t, { intact: true });
    await f.check({ realCli: true });
    assert.ok(existsSync(f.admin));
    renameSync(f.admin, f.admin + "-renamed");
    await f.check();
  });

  void test("WL-missing-git-admin: path1 blocks on active or unknown orchestration ownership", async (t) => {
    const f = await fixture(t);
    const ownership = join(f.root, "ownership"),
      file = join(f.root, "snapshot");
    const config = { repo: "org/repo", requiredSources: ["adapter"], maxAgeMs: 60000 };
    write(ownership, { ...config, file });
    const snapshot = {
      repo: config.repo,
      observed_at: new Date().toISOString(),
      valid_until: new Date(Date.now() + 60000).toISOString(),
      sources: [{ id: "adapter", status: "ok" }],
      complete: true,
      claims: [],
    };
    await f.check({ ownership: null });
    for (const selector of [
      { path: f.target },
      { admin_dir: f.admin },
      { branch: "refs/heads/topic" },
      { pr: { repo: config.repo, forge: "github", id: 42, head_sha: f.head } },
    ]) {
      write(file, { ...snapshot, claims: [{ state: "active", owner_ref: "thread", ...selector }] });
      await f.check({ ownership });
      if (selector.branch !== undefined) {
        const patch = { branch: selector.branch };
        write(f.close, {
          ...f.allocation,
          ...patch,
          bindingSha256: f.bind(f.allocation.planSha256, patch),
        });
        await f.check({ ownership, reason: "release-plan-invalid" });
        write(f.close, f.allocation);
      }
    }
    write(file, { ...snapshot, complete: false });
    await f.check({ ownership });
    write(file, { ...snapshot, observed_at: new Date(0).toISOString() });
    await f.check({ ownership });
    write(ownership, { ...config, command: ["/bin/false"], timeoutMs: 1000 });
    await f.check({ ownership });
    write(file, snapshot);
    write(ownership, { ...config, file });
    await f.check({ ownership, calls: ["service", "volume"] });
  });

  void test("WL-missing-git-admin: path1 blocks on active process, nested mount, or container mount", async (t) => {
    const f = await fixture(t);
    for (const scan of ["active", "nested", "container", "proc", "mountinfo"])
      await f.check({ scan });
  });

  void test("WL-missing-git-admin: path1 blocks on protected primary checkout or invoking cwd", async (t) => {
    const f = await fixture(t);
    await f.check({ target: f.primary });
    await f.check({ cwd: f.records });
  });

  void test("WL-missing-git-admin: path1 blocks on tampered close plan or unsafe record directory", async (t) => {
    const f = await fixture(t);
    const { allocation } = f;
    const reason = "release-plan-invalid";
    unlinkSync(f.close);
    await f.check({ reason });
    write(f.close, {
      ...allocation,
      planSha256: "0".repeat(64),
      bindingSha256: f.bind("0".repeat(64)),
    });
    await f.check({ reason });
    assert.ok(allocation.plan.steps[0]);
    const plan = {
      ...allocation.plan,
      steps: [allocation.plan.steps[0], { id: "volume", ownerTarget: f.primary }],
    };
    const planSha256 = computeClosePlanSha256(plan);
    write(f.close, { ...allocation, plan, planSha256, bindingSha256: f.bind(planSha256) });
    await f.check({ reason });
    write(f.close, allocation);
    const bad = join(f.records, "bad");
    symlinkSync(f.primary, bad);
    await f.check({ reason: "unsafe-record-entry" });
    unlinkSync(bad);
    execFileSync("mkfifo", [bad]);
    await f.check({ reason: "unsafe-record-entry" });
  });

  void test("WL-missing-git-admin: path1 admission timeout keeps directory with zero release", async (t) => {
    const f = await fixture(t);
    const admission = createLinuxAdmissionProvider({
      lockDir: join(f.env.XDG_STATE_HOME, "swarmready/worktree-locks"),
    });
    const hold = await admission.acquire(
      [pathAdmissionKey(f.common, f.target)],
      "exclusive",
      performance.now() + 5000,
    );
    assert.ok(hold);
    try {
      await f.check({ reason: "admission-timeout", realCli: true });
    } finally {
      await admission.release(hold);
    }
  });
});
