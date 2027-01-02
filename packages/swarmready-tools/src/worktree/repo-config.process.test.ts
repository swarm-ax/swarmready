import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { resultEnvelope, shellQuote, ToolError } from "../shared/output.ts";
import {
  ageTree,
  cliPath,
  first,
  makeFixture,
  makeMergedForge,
} from "../test/retire-e2e-fixture.ts";
import {
  childProcess,
  execFileSync,
  inspectGit,
  lockFixtureRoot,
  restoreGitTemplate,
  testGitPath,
} from "../test/worktree-process.ts";
import { run } from "../tools/worktree.ts";
import { adminAdmissionKey, pathAdmissionKey, probeAdmissionHeld } from "./admission.ts";
import { rowsError } from "./contract.ts";
import { emptyOptions } from "./gate.ts";
import { gate as processGate } from "./gates/checkout-process.ts";
import { validPolicy } from "./gates/protected-branch.ts";
import { gitProgram, requireProgram, withGitSelection } from "./git-program.ts";
import {
  inspectGit as inspectGitReal,
  inspectGitInput,
  InspectionTimeoutError,
  pinnedGitEnvironment,
  type GitInspection,
} from "./git.ts";
import { runDetailedInventory, type Verdict } from "./inventory.ts";
import { utf8PathBytes } from "./journal.ts";
import { readRepoWorktreeConfig } from "./repo-config.ts";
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

function isRepoConfigRead(args: readonly string[]): boolean {
  return (
    (args[0] === "config" && args.includes("--name-only")) ||
    (args.includes("for-each-ref") && args.includes(ref))
  );
}

function policyTimeout(onPolicyRead = 1): GitInspection {
  let reads = 0;
  return (cwd, args, ceiling) => {
    if (isRepoConfigRead(args) && ++reads === onPolicyRead)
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
            isRepoConfigRead(gitArgs)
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

void test("PR-23c: preview runs worktree list once instead of twice", async (t) => {
  const f = fixture(t);
  const { target } = f.add("wt-preview-dedup");
  let worktreeListCalls = 0;
  let commonDirCalls = 0;
  const result = await f.retireWith(
    ["--path", target],
    f.fx.baseOverrides({
      runner(cwd, args, ceiling) {
        if (args[0] === "worktree" && args[1] === "list") worktreeListCalls += 1;
        if (args.includes("--git-common-dir") && !args.includes("--show-toplevel"))
          commonDirCalls += 1;
        return inspectGit(cwd, args, ceiling);
      },
    }),
  );
  assert.equal(first(result.rows).reason, "eligible");
  assert.equal(worktreeListCalls, 1, "preview must discover worktree list exactly once");
  assert.equal(commonDirCalls, 1, "preview must discover git-common-dir exactly once");
});

void test("PR-23c: --apply keeps fresh discovery at Step 3 and Step 5 (mid-run registration mutation returns checkout-changed)", async (t) => {
  const f = fixture(t);
  const { target, admin } = f.add("wt-apply-live-discovery");
  const movedTarget = join(f.fx.root, "wt-apply-live-discovery-moved");
  let worktreeListCalls = 0;
  let mutatedBetween3And5 = false;
  const result = await f.retireWith(
    ["--apply", "--path", target],
    f.fx.baseOverrides({
      runner(cwd, args, ceiling) {
        if (args[0] === "worktree" && args[1] === "list") worktreeListCalls += 1;
        return inspectGit(cwd, args, ceiling);
      },
      onAfterRelease() {
        mutatedBetween3And5 = true;
        // Mutate the registration between Step 3 and Step 5 so Step 5's fresh worktree list catches it.
        f.fx.git(f.fx.repo, "worktree", "move", target, movedTarget);
      },
    }),
  );
  assert.equal(mutatedBetween3And5, true);
  assert.equal(first(result.rows).verdict, "keep");
  assert.equal(first(result.rows).reason, "checkout-changed");
  assert.ok(
    worktreeListCalls >= 3,
    "apply must run fresh worktree list at Step 1.5, Step 3, and Step 5 (got " +
      String(worktreeListCalls) +
      ")",
  );
  assert.ok(existsSync(movedTarget));
  await f.locksFree(target, admin);
});

void test("PR-23c: validPolicy fast-path skips Git on simple loose ref and falls back on packed ref, symlink, invalid name, or dangling OID", async (t) => {
  const root = realpathSync(mkdtempSync(join(lockFixtureRoot(), "valid-policy-23c-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  restoreGitTemplate(repo, { commit: { message: "initial" } });
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      env: { ...pinnedGitEnvironment(), AGENT_EVIDENCE_ROOT_WITHIN: root },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const common = realpathSync(git("rev-parse", "--path-format=absolute", "--git-common-dir"));
  const head = git("rev-parse", "HEAD");
  const makeCountingGit = () => {
    const calls: string[][] = [];
    const runner: GitInspection = (cwd, args, ceiling) => {
      calls.push([...args]);
      return inspectGit(cwd, args, ceiling);
    };
    return { calls, runner };
  };

  // 1. Simple loose regular-file default branch skips check-ref-format + show-ref (0 git calls).
  {
    const { calls, runner } = makeCountingGit();
    const opts = emptyOptions(repo, repo);
    opts.defaultBranch = "main";
    opts.refs = ["refs/heads/release/v1.0"];
    opts.patterns = ["refs/heads/release/*"];
    assert.equal(await validPolicy(opts, runner, common), true);
    assert.equal(
      calls.length,
      0,
      "expected 0 Git calls for simple loose ref: " + JSON.stringify(calls),
    );
  }

  // 2. Packed object (even with a loose ref) falls back to Git so corrupt/truncated/unreadable .pack
  //    files are never accepted fail-open (F2).
  {
    git("repack", "-adq");
    git("prune-packed");
    writeFileSync(join(common, "refs", "heads", "main"), head + "\n");
    const { calls: intactCalls, runner: intactRunner } = makeCountingGit();
    const opts = emptyOptions(repo, repo);
    opts.defaultBranch = "main";
    assert.equal(await validPolicy(opts, intactRunner, common), true);
    assert.ok(
      intactCalls.some((args) => args[0] === "show-ref"),
      "packed object must fall back to git show-ref",
    );

    const packFile = readdirSync(join(common, "objects", "pack"))
      .filter((name) => name.endsWith(".pack"))
      .map((name) => join(common, "objects", "pack", name))[0];
    assert.ok(packFile !== undefined);
    const savedPack = readFileSync(packFile);
    try {
      // Unreadable (chmod 000) .pack -> false matching Git.
      chmodSync(packFile, 0o000);
      assert.equal(await validPolicy(opts, inspectGit, common), false);
      assert.equal(await validPolicy(opts, inspectGit), false);

      // Zeroed .pack -> false matching Git.
      chmodSync(packFile, 0o644);
      writeFileSync(packFile, Buffer.alloc(statSync(packFile).size));
      assert.equal(await validPolicy(opts, inspectGit, common), false);
      assert.equal(await validPolicy(opts, inspectGit), false);

      // 0-byte truncated .pack -> false matching Git.
      truncateSync(packFile, 0);
      assert.equal(await validPolicy(opts, inspectGit, common), false);
      assert.equal(await validPolicy(opts, inspectGit), false);
    } finally {
      chmodSync(packFile, 0o644);
      writeFileSync(packFile, savedPack);
    }
  }

  // 3. Packed-only default branch (ENOENT loose ref) falls back to git check-ref-format + show-ref and passes.
  {
    git("pack-refs", "--all");
    assert.equal(existsSync(join(common, "refs", "heads", "main")), false);
    const { calls, runner } = makeCountingGit();
    const opts = emptyOptions(repo, repo);
    opts.defaultBranch = "main";
    assert.equal(await validPolicy(opts, runner, common), true);
    assert.ok(
      calls.some((args) => args[0] === "show-ref"),
      "packed-only ref must fall back to git show-ref",
    );
  }

  // 4. Symlinked refs/heads/<defaultBranch> (and symlinked intermediate dir) falls back to Git.
  {
    const brokenSym = join(common, "refs", "heads", "broken-link");
    symlinkSync("does-not-exist", brokenSym);
    const { calls, runner } = makeCountingGit();
    const opts = emptyOptions(repo, repo);
    opts.defaultBranch = "broken-link";
    assert.equal(await validPolicy(opts, runner, common), false);
    assert.ok(
      calls.some((args) => args[0] === "show-ref"),
      "symlinked loose ref must fall back to git show-ref",
    );
    unlinkSync(brokenSym);

    const dirSym = join(common, "refs", "heads", "symdir");
    symlinkSync(".", dirSym);
    const { calls: dirCalls, runner: dirRunner } = makeCountingGit();
    const dirOpts = emptyOptions(repo, repo);
    dirOpts.defaultBranch = "symdir/missing";
    assert.equal(await validPolicy(dirOpts, dirRunner, common), false);
    assert.ok(
      dirCalls.some((args) => args[0] === "show-ref"),
      "symlinked intermediate dir under refs/heads must fall back to git show-ref",
    );
    unlinkSync(dirSym);
  }

  // 5. Invalid ref name falls back to git check-ref-format and rejects.
  {
    const { calls, runner } = makeCountingGit();
    const opts = emptyOptions(repo, repo);
    opts.defaultBranch = "bad..branch";
    assert.equal(await validPolicy(opts, runner, common), false);
    assert.ok(
      calls.some((args) => args[0] === "check-ref-format"),
      "invalid branch name must fall back to git check-ref-format",
    );
  }

  // 6. Loose ref pointing to a missing/dangling OID falls back to git show-ref and rejects.
  {
    const dangling = join(common, "refs", "heads", "dangling");
    writeFileSync(dangling, "1111111111111111111111111111111111111111\n");
    const { calls, runner } = makeCountingGit();
    const opts = emptyOptions(repo, repo);
    opts.defaultBranch = "dangling";
    assert.equal(await validPolicy(opts, runner, common), false);
    assert.ok(
      calls.some((args) => args[0] === "show-ref"),
      "dangling loose ref OID must fall back to git show-ref",
    );
    unlinkSync(dangling);
  }
});

void test("PR-23c: loadRepoWorktreeConfig coalesces absent policy to 1 cat-file --batch, falls back on [include], and catches mid-run policy addition", async (t) => {
  const f = fixture(t);
  const { target, admin } = f.add("wt-config-coalesce");
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");

  // 1. Real production PATH shim proves preview skips git config --name-only, for-each-ref,
  //    check-ref-format, and show-ref, using a single cat-file --batch for repo-config.
  const shimBin = mkdtempSync(join(lockFixtureRoot(), "git-shim-23c-"));
  t.after(() => rmSync(shimBin, { recursive: true, force: true }));
  const callLog = join(shimBin, "git-calls.log");
  writeFileSync(
    join(shimBin, "git"),
    "#!/bin/sh\nprintf '%s\\n' \"$*\" >>" +
      shellQuote(callLog) +
      "\nexec " +
      shellQuote(realGit) +
      ' "$@"\n',
    { mode: 0o755 },
  );
  const savedPath = process.env.PATH ?? "";
  process.env.PATH = shimBin + ":" + savedPath;
  try {
    const preview = await f.retireWith(["--path", target]);
    assert.equal(first(preview.rows).reason, "eligible");
    const lines = readFileSync(callLog, "utf8").trim().split("\n");
    const fastConfigCalls = lines.filter((line) =>
      line.includes("config --null --name-only --list"),
    ).length;
    assert.equal(
      lines.filter((line) => line.includes("worktree list")).length,
      1,
      "preview must invoke worktree list once",
    );
    assert.equal(
      lines.filter((line) => line.includes("for-each-ref") && line.includes(ref)).length,
      0,
      "coalesced repo-config must skip git for-each-ref on loose/packed ref",
    );
    assert.equal(
      lines.filter((line) => line.includes("ls-tree")).length,
      0,
      "coalesced absent repo-config must skip git ls-tree",
    );
    assert.equal(
      lines.filter((line) => line.includes("cat-file --batch")).length,
      1,
      "coalesced absent repo-config must use exactly 1 cat-file --batch",
    );
    assert.equal(
      lines.filter((line) => line.includes("check-ref-format") || line.includes("show-ref")).length,
      0,
      "validPolicy fast-path must skip check-ref-format and show-ref",
    );

    // 2. Adding [include] to <common>/config forces unconditional fallback to git config + for-each-ref + ls-tree.
    const includeFile = join(f.fx.root, "extra.gitconfig");
    writeFileSync(includeFile, "[user]\n\tname = Included\n");
    appendFileSync(join(f.fx.common, "config"), "\n[include]\n\tpath = " + includeFile + "\n");
    writeFileSync(callLog, "");
    const fallbackPreview = await f.retireWith(["--path", target]);
    assert.equal(first(fallbackPreview.rows).reason, "eligible");
    const fallbackLines = readFileSync(callLog, "utf8").trim().split("\n");
    assert.equal(
      fallbackLines.filter((line) => line.includes("config --null --name-only --list")).length,
      fastConfigCalls + 1,
      "[include] must add repo-config git config --null --name-only --list fallback",
    );
    assert.ok(
      fallbackLines.some((line) => line.includes("for-each-ref") && line.includes(ref)),
      "[include] must fall back to git for-each-ref",
    );
    assert.ok(
      fallbackLines.some((line) => line.includes("ls-tree")),
      "[include] must fall back to git ls-tree",
    );
    assert.equal(
      fallbackLines.filter((line) => line.includes("cat-file --batch")).length,
      0,
      "[include] fallback must not use cat-file --batch",
    );
    assert.ok(
      fallbackLines.some((line) => line.includes("show-ref")),
      "[include] must force validPolicy to fall back to git show-ref",
    );
  } finally {
    process.env.PATH = savedPath;
  }

  // 3. Adding .swarmready/worktree.json mid-run between Step 3 and Step 5 still returns checkout-changed.
  const f2 = fixture(t);
  const wt2 = f2.add("wt-policy-added-mid-run");
  let addedMidRun = false;
  const res2 = await f2.retireWith(
    ["--apply", "--path", wt2.target],
    f2.fx.baseOverrides({
      onAfterRelease() {
        addedMidRun = true;
        f2.setPolicy(disposable);
      },
    }),
  );
  assert.equal(addedMidRun, true);
  assert.equal(first(res2.rows).verdict, "keep");
  assert.equal(first(res2.rows).reason, "checkout-changed");
  assert.ok(existsSync(wt2.target));
  await f2.locksFree(wt2.target, wt2.admin);
  await f.locksFree(target, admin);
});

void test("PR-23c F1/F3/F4: fail-closed parity on missing trees, treeless partial clone, dangling origin/HEAD, and malformed packed-refs", async (t) => {
  // F1(a) E2E: missing root tree must reject with WORKTREE_CONFIG and preserve run.dat evidence.
  {
    const f = fixture(t);
    const commit = f.setPolicy({ version: 1, ignored: { evidence: ["*.dat"] } });
    const rootTree = f.fx.git(f.fx.repo, "rev-parse", commit + "^{tree}");
    unlinkSync(join(f.fx.common, "objects", rootTree.slice(0, 2), rootTree.slice(2)));
    const { target, admin } = f.add("wt-missing-root-tree", { "run.dat": "evidence" });
    const evidenceFile = join(target, "run.dat");
    for (const extra of [[], ["--apply"]]) {
      await assert.rejects(
        f.retireWith([...extra, "--path", target]),
        (error: unknown) =>
          error instanceof ToolError &&
          error.code === "WORKTREE_CONFIG" &&
          error.message.includes("could not inspect .swarmready"),
      );
      assert.equal(existsSync(evidenceFile), true, "missing root tree must preserve run.dat");
    }
    await f.locksFree(target, admin);
  }

  // Parity helper comparing baseline readRepoWorktreeConfig against common + gitInput fast-path.
  const root = realpathSync(mkdtempSync(join(lockFixtureRoot(), "repo-cfg-parity-23c-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let repoCounter = 0;
  const gitEnv = {
    ...pinnedGitEnvironment(),
    AGENT_EVIDENCE_ROOT_WITHIN: root,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@localhost",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@localhost",
  };
  const runGit = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: { ...gitEnv, AGENT_EVIDENCE_ROOT_WITHIN: root },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const makeRepo = (withPolicy: boolean) => {
    const dir = join(root, "r-" + String(repoCounter++));
    restoreGitTemplate(dir, { commit: { message: "initial" } });
    if (withPolicy) {
      mkdirSync(join(dir, ".swarmready"), { recursive: true });
      writeFileSync(
        join(dir, ".swarmready", "worktree.json"),
        JSON.stringify({ version: 1, ignored: { evidence: ["*.dat"] } }),
      );
      runGit(dir, "add", ".swarmready/worktree.json");
      runGit(dir, "commit", "-qm", "policy");
    }
    runGit(dir, "remote", "add", "origin", "/nonexistent");
    runGit(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    runGit(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    return dir;
  };

  await withGitSelection(async () => {
    const program = requireProgram(gitProgram());
    const git: GitInspection = (cwd, args, ceiling) => inspectGitReal(program, cwd, args, ceiling);
    const gitInput = (cwd: string, args: string[], input: string | Buffer) =>
      inspectGitInput(program, cwd, args, input);
    const assertParity = async (
      label: string,
      repoDir: string,
      defaultBranch?: string,
      expectedStatus?: string,
    ) => {
      const common = realpathSync(join(repoDir, ".git"));
      const base = await readRepoWorktreeConfig({ repo: repoDir, defaultBranch, git });
      const fast = await readRepoWorktreeConfig({
        repo: repoDir,
        defaultBranch,
        git,
        common,
        gitInput,
      });
      assert.deepEqual(fast, base, label + ": fast-path must match Git baseline");
      if (expectedStatus !== undefined) {
        assert.equal(fast.status, expectedStatus, label + ": unexpected status");
      }
      return fast;
    };

    // F1(a) direct: missing root tree -> invalid.
    {
      const repoDir = makeRepo(true);
      const treeOid = runGit(repoDir, "rev-parse", "HEAD^{tree}");
      unlinkSync(join(repoDir, ".git", "objects", treeOid.slice(0, 2), treeOid.slice(2)));
      await assertParity("F1a missing root tree", repoDir, "main", "invalid");
    }

    // F1(b): missing .swarmready subtree object -> invalid.
    {
      const repoDir = makeRepo(true);
      const subOid = runGit(repoDir, "rev-parse", "HEAD:.swarmready");
      unlinkSync(join(repoDir, ".git", "objects", subOid.slice(0, 2), subOid.slice(2)));
      await assertParity("F1b missing .swarmready subtree", repoDir, "main", "invalid");
    }

    // F1(c): --filter=tree:0 partial clone after fetch with GIT_NO_LAZY_FETCH=1 -> invalid.
    {
      const src = makeRepo(true);
      runGit(src, "config", "uploadpack.allowFilter", "true");
      runGit(src, "config", "uploadpack.allowAnySHA1InWant", "true");
      const cloneDir = join(root, "treeless-clone");
      const cloneEnv: NodeJS.ProcessEnv = { ...gitEnv };
      delete cloneEnv.GIT_NO_LAZY_FETCH;
      delete cloneEnv.GIT_GRAFT_FILE;
      execFileSync("git", ["clone", "-q", "--filter=tree:0", "file://" + src, cloneDir], {
        env: { ...cloneEnv, AGENT_EVIDENCE_ROOT_WITHIN: root },
        stdio: "pipe",
      });
      writeFileSync(join(src, "extra.txt"), "new commit");
      runGit(src, "add", "extra.txt");
      runGit(src, "commit", "-qm", "second");
      runGit(cloneDir, "fetch", "-q");
      await assertParity("F1c treeless partial clone (HEAD)", cloneDir, undefined, "invalid");
      await assertParity("F1c treeless partial clone (main)", cloneDir, "main", "invalid");
    }

    // F3: dangling origin/HEAD returns unresolved (matching Git baseline).
    {
      const repoDir = makeRepo(true);
      runGit(repoDir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone");
      await assertParity("F3 dangling origin/HEAD", repoDir, undefined, "unresolved");
    }

    // F4: malformed packed-refs (no trailing LF, mid-file #, CRLF, unsorted with sorted header)
    //     all fall back to Git and match baseline identically.
    {
      const repoDir = makeRepo(false);
      runGit(repoDir, "pack-refs", "--all");
      const packedPath = join(repoDir, ".git", "packed-refs");
      const orig = readFileSync(packedPath, "utf8");

      writeFileSync(packedPath, orig.replace(/\n$/u, ""));
      await assertParity("F4 packed-refs missing trailing LF", repoDir, "main", "invalid");

      writeFileSync(packedPath, orig + "# mid-file comment\n");
      await assertParity("F4 packed-refs mid-file #", repoDir, "main", "invalid");

      writeFileSync(packedPath, orig.replaceAll("\n", "\r\n"));
      await assertParity("F4 packed-refs CRLF", repoDir, "main", "missing-ref");

      const lines = orig.split("\n");
      const header = lines[0] as string;
      const body = lines.slice(1, -1).reverse();
      assert.ok(body.length >= 2, "expected at least 2 packed refs to test unsorted order");
      writeFileSync(packedPath, [header, ...body, ""].join("\n"));
      await assertParity("F4 packed-refs unsorted with sorted header", repoDir, "main", "invalid");
    }
  });
});
