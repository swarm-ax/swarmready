import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { resultEnvelope, ToolError } from "../shared/output.ts";
import {
  ageTree,
  cliPath,
  first,
  makeFixture,
  makeMergedForge,
} from "../test/retire-e2e-fixture.ts";
import { childProcess, inspectGit } from "../test/worktree-process.ts";
import { run } from "../tools/worktree.ts";
import { adminAdmissionKey, pathAdmissionKey, probeAdmissionHeld } from "./admission.ts";
import { rowsError } from "./contract.ts";
import { gate as processGate } from "./gates/checkout-process.ts";
import { InspectionTimeoutError, type GitInspection } from "./git.ts";
import { runDetailedInventory, type Verdict } from "./inventory.ts";
import { utf8PathBytes } from "./journal.ts";
import { retire } from "./retire.ts";

const ref = "refs/remotes/origin/main";
const disposable = { version: 1, ignored: { disposable: ["cache.dat"] } };

function fixture(t: TestContext) {
  const fx = makeFixture(t);
  const git = (...args: string[]) => fx.git(fx.repo, ...args);
  const gitCommit = (...args: string[]) =>
    git("-c", "user.name=Test", "-c", "user.email=test@localhost", ...args);
  writeFileSync(join(fx.common, "info", "exclude"), "*.dat\n");
  const flags = fx.baseFlags();
  flags[flags.indexOf("--min-idle-hours") + 1] = "0";
  flags.splice(flags.indexOf("--unknown-ignored-bytes"), 2);
  const policyPath = join(fx.repo, ".swarmready", "worktree.json");
  const writePolicy = (policy: unknown) => {
    mkdirSync(join(fx.repo, ".swarmready"), { recursive: true });
    writeFileSync(policyPath, JSON.stringify(policy));
  };
  const setPolicy = (policy: unknown) => {
    writePolicy(policy);
    git("add", ".swarmready/worktree.json");
    gitCommit("commit", "-m", "Set worktree policy");
    const commit = git("rev-parse", "HEAD");
    git("update-ref", ref, commit);
    git("reset", "--hard", fx.head);
    return commit;
  };
  const advance = () => {
    const before = git("rev-parse", ref);
    const after = gitCommit("commit-tree", before + "^{tree}", "-p", before, "-m", "Advance main");
    git("update-ref", ref, after, before);
    assert.notEqual(after, before);
  };
  const add = (name: string, files: Record<string, string> = {}) => {
    const { target, admin } = fx.addDetached(name);
    for (const [path, contents] of Object.entries(files))
      writeFileSync(join(target, path), contents);
    ageTree(target, admin);
    return { target, admin };
  };
  // Inventory sees the same idle fixture as retire's process mount override.
  t.mock.method(processGate, "check", () => undefined);
  const inspect = async (extra: string[] = [], base = flags) => {
    const output = resultEnvelope("worktree", await run(["inventory", ...base, ...extra]));
    return { ...output, rows: output.data as Verdict[] };
  };
  const retireWith = (extra: string[], overrides = fx.baseOverrides(), base = flags) =>
    retire([...base, ...extra], true, fx.env, overrides);
  const locksFree = async (target: string, admin: string) => {
    const common = utf8PathBytes(fx.common);
    assert.equal(
      await probeAdmissionHeld(
        [
          pathAdmissionKey(common, utf8PathBytes(target)),
          adminAdmissionKey(common, utf8PathBytes(admin)),
        ],
        { lockDir: fx.lockDir },
      ),
      "free",
    );
  };
  return { fx, flags, setPolicy, writePolicy, advance, add, inspect, retireWith, locksFree };
}

function policyTimeout(onPolicyRead = 1): GitInspection {
  let reads = 0;
  return (cwd, args, ceiling) => {
    if (args[0] === "config" && args.includes("--name-only") && ++reads === onPolicyRead)
      throw new InspectionTimeoutError("Repository policy inspection exceeded deadline");
    return inspectGit(cwd, args, ceiling);
  };
}

void test("repo policy timeout keeps inventory rows and requires discovery for an unmatched path", async (t) => {
  const f = fixture(t);
  const { target } = f.add("wt-inventory-timeout");
  const options = {
    repo: f.fx.repo,
    cwd: f.fx.repo,
    defaultBranch: "main",
    refs: [],
    patterns: [],
  };
  const { rows } = await runDetailedInventory(options, policyTimeout());
  assert.equal(rows.find(({ path }) => path === target)?.reason, "inspection-timeout");
  await assert.rejects(
    runDetailedInventory({ ...options, inventoryPath: target }, policyTimeout()),
    (error: unknown) => error instanceof ToolError && error.code === "WORKTREE_DISCOVERY",
  );
});

void test("pre-admission repo policy timeout preserves existing retire rows", async (t) => {
  const f = fixture(t);
  const { target, admin } = f.add("wt-retire-timeout");
  const result = await f.retireWith(
    ["--apply", "--path", f.fx.repo, "--path", target],
    f.fx.baseOverrides({ runner: policyTimeout(2) }),
  );
  assert.deepEqual(
    result.rows.map(({ reason }) => reason),
    ["primary-checkout", "inspection-timeout"],
  );
  assert.ok(existsSync(target));
  await f.locksFree(target, admin);
});

void test("WL-repo-worktree-config uses the remote blob despite a conflicting primary checkout", async (t) => {
  const f = fixture(t);
  const { target } = f.add("wt-policy", { "cache.dat": "cached" });
  f.setPolicy(disposable);
  f.writePolicy({ version: 2 });
  const inventory = await f.inspect(["--path", target]);
  assert.notEqual(first(inventory.rows).reason, "unknown-ignored-limit");
  assert.equal(inventory.error, null);
  const preview = first((await f.retireWith(["--path", target])).rows);
  assert.equal(preview.reason, "eligible");
  assert.doesNotMatch(preview.next, /--ignored-disposable|--branch-publication/u);
  assert.equal(first((await f.retireWith(["--apply", "--path", target])).rows).verdict, "retired");
  assert.equal(existsSync(target), false);
});

void test("WL-repo-worktree-config leaves missing policy quiet until unknown ignored files are kept", async (t) => {
  const f = fixture(t);
  const clean = f.add("wt-clean");
  const missing = (result: { warnings: readonly { code: string; message: string }[] }) =>
    result.warnings.filter(({ code }) => code === "repo-config-missing");
  assert.deepEqual(missing(await f.inspect(["--path", clean.target])), []);
  assert.deepEqual(missing(await f.retireWith(["--path", clean.target])), []);
  const a = f.add("wt-unknown-a", { "a.dat": "a" });
  const b = f.add("wt-unknown-b", { "b.dat": "b" });
  for (const result of [
    await f.inspect(),
    await f.retireWith([]),
    await f.retireWith(["--apply", "--path", a.target, "--path", b.target]),
  ]) {
    const warnings = missing(result);
    assert.equal(warnings.length, 1);
    assert.ok(first(warnings).message.includes(ref + " (" + f.fx.head.slice(0, 12) + ")"));
    const kept = result.rows.filter(({ reason }) => reason === "unknown-ignored-limit");
    assert.equal(kept.length, 2);
    assert.ok(kept.every(({ next }) => next === "echo classify"));
  }
});

void test("WL-repo-worktree-config merges field overrides and protects repo and CLI evidence", async (t) => {
  const f = fixture(t);
  const { target } = f.add("wt-precedence", { "repo.dat": "repo", "cli.dat": "cli" });
  f.setPolicy({ version: 1, ignored: { unknownBytes: 100 } });
  assert.equal(first((await f.retireWith(["--path", target])).rows).reason, "eligible");
  for (const result of [
    await f.inspect(["--path", target, "--unknown-ignored-bytes", "0"]),
    await f.retireWith(["--path", target, "--unknown-ignored-bytes", "0"]),
  ])
    assert.equal(first<{ reason: string }>(result.rows).reason, "unknown-ignored-limit");

  for (const [repoEvidence, cliEvidence] of [
    ["repo.dat", "unused.dat"],
    ["unused.dat", "cli.dat"],
  ]) {
    f.setPolicy({ version: 1, ignored: { unknownBytes: 100, evidence: [repoEvidence] } });
    const args = ["--path", target, "--ignored-evidence", String(cliEvidence)];
    assert.equal(first((await f.inspect(args)).rows).reason, "evidence-export-proof");
    assert.equal(first((await f.retireWith(args)).rows).reason, "evidence-export-proof");
  }
});

void test("WL-repo-worktree-config skips repository remote-reachable with local-tracking", async (t) => {
  const f = fixture(t);
  const { target, head } = f.fx.addBranch("wt-local-tracking", "topic");
  f.setPolicy({ version: 1, branchPublication: "remote-reachable" });
  const flags = f.flags.filter(
    (arg, index) => arg !== "--trusted-remote" && f.flags[index - 1] !== "--trusted-remote",
  );
  flags.push("--remote-reachability", "local-tracking");
  const { forge } = makeMergedForge("example/project", { topic: { head } });
  const overrides = f.fx.baseOverrides({ forge });
  const args = ["--path", target];
  const skipped = "repo-config-branch-publication-skipped";
  for (const result of [await f.inspect(args, flags), await f.retireWith(args, overrides, flags)]) {
    assert.equal(result.warnings.filter(({ code }) => code === skipped).length, 1);
  }
  const explicit = await f.retireWith(
    [...args, "--branch-publication", "exact-pr"],
    overrides,
    flags,
  );
  assert.equal(first(explicit.rows).reason, "eligible");
  assert.ok(explicit.warnings.every(({ code }) => code !== skipped));
});

void test("WL-repo-worktree-config rejects an invalid blob before admission", async (t) => {
  const f = fixture(t);
  const { target, admin } = f.add("wt-invalid");
  const commit = f.setPolicy({ version: 2 });
  const detail = ref + " (" + commit.slice(0, 12) + "): version must be 1";
  for (const args of [["inventory"], ["retire"], ["retire", "--apply"]]) {
    const cli = childProcess.spawnSync(
      process.execPath,
      [cliPath, "worktree", ...args, ...f.flags, "--path", target, "--json"],
      {
        cwd: f.fx.repo,
        env: { ...f.fx.env.env, AGENT_EVIDENCE_ROOT_WITHIN: f.fx.root },
        encoding: "utf8",
      },
    );
    assert.equal(cli.status, 2, cli.stderr + cli.stdout);
    assert.match(cli.stdout, /WORKTREE_CONFIG/u);
    assert.ok(cli.stdout.includes(detail), cli.stdout);
  }
  assert.ok(existsSync(target));
  await f.locksFree(target, admin);
});

for (const phase of [
  "unchanged blob",
  "changed blob",
  "invalid after release",
  "invalid after discard",
]) {
  void test("WL-repo-worktree-config revalidation: " + phase, async (t) => {
    const f = fixture(t);
    const discard = phase.startsWith("invalid");
    const { target, admin } = f.add("wt-revalidation", { "cache.dat": "cache" });
    f.setPolicy({ ...disposable, ignored: { ...disposable.ignored, evidence: ["discard.dat"] } });
    const evidence = join(target, "discard.dat");
    const args = ["--apply", "--path", target];
    if (discard) {
      writeFileSync(evidence, "confirmed");
      const digest = createHash("sha256").update("confirmed").digest("hex");
      args.push("--discard-evidence", "discard.dat=" + digest);
    }
    let invalidCommit: string | undefined;
    const invalidate = () => {
      invalidCommit = f.setPolicy({ version: 2 });
    };
    let afterRelease = false;
    const result = await f.retireWith(
      args,
      f.fx.baseOverrides({
        async runner(cwd, gitArgs, ceiling) {
          if (
            phase === "invalid after discard" &&
            invalidCommit === undefined &&
            !existsSync(evidence) &&
            gitArgs.includes("--name-only")
          )
            invalidate();
          return inspectGit(cwd, gitArgs, ceiling);
        },
        onAfterRelease() {
          afterRelease = true;
          if (phase === "unchanged blob") f.advance();
          if (phase === "changed blob")
            f.setPolicy({ ...disposable, ignored: { ...disposable.ignored, unknownBytes: 1 } });
          if (phase === "invalid after release") invalidate();
        },
      }),
    );
    const row = first(result.rows);
    assert.equal(afterRelease, phase !== "invalid after discard", JSON.stringify(result));
    assert.equal(
      row.reason,
      phase === "unchanged blob" ? "retired" : discard ? "unverified-policy" : "checkout-changed",
    );
    assert.equal(existsSync(target), phase !== "unchanged blob");
    if (discard) {
      assert.equal(existsSync(evidence), false);
      assert.equal(row.mutated, true);
      assert.ok(rowsError(result.rows) instanceof ToolError);
      const warning = result.warnings.find(({ code }) => code === "repo-config-invalid");
      assert.ok(invalidCommit !== undefined);
      assert.ok(warning);
      assert.ok(
        warning.message.includes(ref + " (" + invalidCommit.slice(0, 12) + "): version must be 1"),
      );
    }
    await f.locksFree(target, admin);
  });
}
