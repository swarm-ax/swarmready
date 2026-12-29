import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { shellQuote } from "../shared/output.ts";
import {
  ageTree,
  cliPath,
  first,
  makeFixture as localFixture,
  type RepoFixture,
} from "../test/retire-e2e-fixture.ts";
import { childProcess, inspectGit, inspectRemote } from "../test/worktree-process.ts";
import { parseOptions, schema } from "../tools/worktree.ts";
import type { Forge, Observation, Pull } from "./forge.ts";
import type { Options } from "./gate.ts";
import { inventory } from "./inventory.ts";
import { retire, type RetireRow } from "./retire.ts";

const githubOrigin = "https://github.com/example/project.git";

// Only fixture setup pushes and fetches. Route inspection to the bare fixture
// through the existing transport seam, leaving the GitHub identity visible.
function makeFixture(t: TestContext): RepoFixture {
  const fx = localFixture(t);
  const setOrigin = (url: string) => fx.git(fx.repo, "remote", "set-url", "origin", url);
  setOrigin(githubOrigin);
  function local<T>(run: () => T) {
    setOrigin(fx.remote);
    try {
      return run();
    } finally {
      setOrigin(githubOrigin);
    }
  }
  return {
    ...fx,
    addBranch: (name, branch) => local(() => fx.addBranch(name, branch)),
    git: (cwd, ...args) =>
      args.includes("push") || args.includes("fetch")
        ? local(() => fx.git(cwd, ...args))
        : fx.git(cwd, ...args),
    baseFlags: (extra) =>
      fx
        .baseFlags(extra)
        .map((arg) => (arg === "origin=" + fx.remote ? "origin=" + githubOrigin : arg)),
    baseOverrides: (extra) =>
      fx.baseOverrides({
        remoteLookup: (cwd, args, timeout) =>
          inspectRemote(
            cwd,
            args.map((arg) => (arg === githubOrigin ? fx.remote : arg)),
            timeout,
          ),
        ...extra,
      }),
  };
}

const pending = "inspection-incomplete";
const repository = "example/project";
const commitArgs = ["-c", "user.name=Test", "-c", "user.email=test@localhost"];
const optInFlags = ["--branch-publication", "remote-reachable"];
const testBudgets = {
  passBudgetMs: 30_000,
  finalBudgetMs: 30_000,
  sealBudgetMs: 30_000,
};

function makeCommit(fx: RepoFixture, dir: string, file: string, content: string, message: string) {
  writeFileSync(join(dir, file), content);
  fx.git(dir, "add", file);
  fx.git(dir, ...commitArgs, "commit", "-q", "-m", message);
  return fx.git(dir, "rev-parse", "HEAD");
}

function makePull(branch: string, head: string, overrides: Partial<Pull> = {}): Pull {
  return {
    number: 10,
    repository,
    branch,
    head,
    state: "merged",
    labels: [],
    labelsComplete: true,
    ...overrides,
  };
}

function makeCustomForge(
  lookupFn: (branch: string) => Observation | Promise<Observation>,
  nowFn: () => number = () => 100,
  maxAgeMs = 10,
): { forge: Forge; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    forge: {
      repository,
      maxAgeMs,
      now: nowFn,
      lookup(branch) {
        calls.push(branch);
        return lookupFn(branch);
      },
    },
  };
}

function inventoryOptions(
  fx: RepoFixture,
  forge: Forge | undefined,
  extra: Partial<Options> = {},
): {
  options: Options;
  remoteCalls: string[][];
} {
  const remoteCalls: string[][] = [];
  const options: Options = {
    repo: fx.repo,
    cwd: fx.repo,
    defaultBranch: "main",
    refs: [],
    patterns: [],
    ownership: "none",
    minIdleHours: 1,
    processes: () => [],
    trustedRemotes: new Map([["origin", githubOrigin]]),
    remoteLookup: (cwd, args, timeout) => {
      remoteCalls.push(args);
      return inspectRemote(
        cwd,
        args.map((arg) => (arg === githubOrigin ? fx.remote : arg)),
        timeout,
      );
    },
    forge,
    ...extra,
  };
  return { options, remoteCalls };
}

async function runInventoryRow(options: Options, targetPath: string) {
  const rows = await inventory(options, (cwd, args) => inspectGit(cwd, args));
  const row = rows.find((item) => item.path === targetPath);
  assert.ok(row !== undefined, "expected inventory row for " + targetPath);
  return row;
}

function addAgedBranchWithCommit(
  fx: RepoFixture,
  dirName: string,
  branch: string,
  file: string,
  content: string,
  push = true,
) {
  const wt = fx.addBranch(dirName, branch);
  const head = makeCommit(fx, wt.target, file, content, "commit on " + branch);
  if (push) {
    fx.git(wt.target, "push", "-q", "origin", branch);
  } else {
    fx.git(fx.remote, "update-ref", "-d", "refs/heads/" + branch);
    fx.git(fx.repo, "fetch", "-q", "--prune", "origin");
  }
  ageTree(wt.target, wt.admin);
  return { ...wt, head };
}

function makeBranchFixture(t: TestContext) {
  const fx = makeFixture(t);
  const wt = addAgedBranchWithCommit(fx, "wt-topic", "topic", "topic.txt", "patch\n", true);
  return { fx, wt };
}

void test("branch-publication strict default keeps no-PR, closed-PR, different-SHA merged-PR, and multi-PR checkouts", async (t) => {
  const { fx, wt } = makeBranchFixture(t);
  const olderSha = fx.head;

  // Also make a checkout whose HEAD is reachable from origin/main (no unique commit).
  const onMain = fx.addBranch("wt-on-main", "from-main");
  fx.git(fx.remote, "update-ref", "-d", "refs/heads/from-main");
  fx.git(fx.repo, "fetch", "-q", "--prune", "origin");

  const cases: {
    name: string;
    target: string;
    pulls: Pull[];
    upstream: Observation["upstream"];
    expected: string;
  }[] = [
    {
      name: "no PR on exact origin/branch",
      target: wt.target,
      pulls: [],
      upstream: "present",
      expected: "unknown-pr",
    },
    {
      name: "no PR on origin/main",
      target: onMain.target,
      pulls: [],
      upstream: "deleted",
      expected: "unknown-pr",
    },
    {
      name: "closed PR deleted upstream without retained ref on origin/main",
      target: onMain.target,
      pulls: [makePull("from-main", olderSha, { state: "closed" })],
      upstream: "deleted",
      expected: "unknown-pr",
    },
    {
      name: "merged PR with different SHA on exact origin/branch",
      target: wt.target,
      pulls: [makePull("topic", olderSha, { state: "merged" })],
      upstream: "present",
      expected: "unpublished-head",
    },
    {
      name: "multiple terminal PRs on exact origin/branch",
      target: wt.target,
      pulls: [
        makePull("topic", wt.head, { number: 1, state: "closed" }),
        makePull("topic", wt.head, { number: 2, state: "merged" }),
      ],
      upstream: "present",
      expected: "unknown-pr",
    },
  ];

  for (const mode of [undefined, "exact-pr"] as const) {
    for (const c of cases) {
      const { forge } = makeCustomForge(() => ({
        pulls: c.pulls,
        complete: true,
        observedAt: 95,
        expiresAt: 105,
        upstream: c.upstream,
      }));
      const { options } = inventoryOptions(fx, forge, { branchPublication: mode });
      const row = await runInventoryRow(options, c.target);
      assert.equal(row.reason, c.expected, String(mode) + ": " + c.name);
      assert.doesNotMatch(row.next, /--branch-publication/u);
    }
  }
});

void test("branch-publication remote-reachable allows no-PR, closed-PR, merged-PR different-SHA, and multi-PR checkouts while preserving remote branches", async (t) => {
  const fx = makeFixture(t);

  // 1. No PR, HEAD equals refs/remotes/origin/no-pr-pushed (NOT on origin/main).
  const noPrPushed = addAgedBranchWithCommit(
    fx,
    "wt-no-pr-pushed",
    "no-pr-pushed",
    "a.txt",
    "a\n",
    true,
  );

  // 2. No PR, HEAD is a strict ancestor of origin/main (merged into main, remote branch deleted).
  const noPrMergedMain = addAgedBranchWithCommit(
    fx,
    "wt-no-pr-main",
    "no-pr-main",
    "b.txt",
    "b\n",
    false,
  );
  fx.git(fx.repo, ...commitArgs, "merge", "-q", "--no-ff", "no-pr-main", "-m", "merge no-pr-main");
  fx.git(fx.repo, "push", "-q", "origin", "main");

  // 3. Closed unmerged PR, HEAD equals origin/main (upstream branch deleted).
  const closedOnMain = fx.addBranch("wt-closed-main", "closed-main");
  fx.git(fx.remote, "update-ref", "-d", "refs/heads/closed-main");
  fx.git(fx.repo, "fetch", "-q", "--prune", "origin");

  // 4. Merged PR with different SHA, HEAD equals refs/remotes/origin/merged-diff-sha.
  const mergedDiffSha = addAgedBranchWithCommit(
    fx,
    "wt-merged-diff",
    "merged-diff-sha",
    "c.txt",
    "c\n",
    true,
  );

  // 5. Multiple terminal PRs, HEAD equals refs/remotes/origin/multi-pr.
  const multiPr = addAgedBranchWithCommit(fx, "wt-multi-pr", "multi-pr", "d.txt", "d\n", true);

  // 6. Strict exact-PR with deleted upstream and matching retained_head_sha (NOT on origin/main, remote deleted).
  const exactRetained = addAgedBranchWithCommit(
    fx,
    "wt-exact-retained",
    "exact-retained",
    "e.txt",
    "e\n",
    false,
  );

  const pullsByBranch: Record<string, Observation> = {
    "no-pr-pushed": {
      pulls: [],
      complete: true,
      observedAt: 95,
      expiresAt: 105,
      upstream: "unknown",
    },
    "no-pr-main": {
      pulls: [],
      complete: true,
      observedAt: 95,
      expiresAt: 105,
      upstream: "unknown",
    },
    "closed-main": {
      pulls: [makePull("closed-main", fx.head, { number: 11, state: "closed" })],
      complete: true,
      observedAt: 95,
      expiresAt: 105,
      upstream: "deleted",
    },
    "merged-diff-sha": {
      pulls: [makePull("merged-diff-sha", fx.head, { number: 12, state: "merged" })],
      complete: true,
      observedAt: 95,
      expiresAt: 105,
      upstream: "present",
    },
    "multi-pr": {
      pulls: [
        makePull("multi-pr", fx.head, { number: 13, state: "closed" }),
        makePull("multi-pr", fx.head, { number: 14, state: "merged" }),
      ],
      complete: true,
      observedAt: 95,
      expiresAt: 105,
      upstream: "unknown",
    },
    "exact-retained": {
      pulls: [makePull("exact-retained", exactRetained.head, { number: 15, state: "merged" })],
      complete: true,
      observedAt: 95,
      expiresAt: 105,
      upstream: "deleted",
      retained_head_sha: exactRetained.head,
    },
  };

  // Inventory pass in trusted-remote mode batches ls-remote into a single lookup.
  const { forge: invForge } = makeCustomForge((branch) => {
    const obs = pullsByBranch[branch];
    assert.ok(obs !== undefined, "unexpected branch lookup: " + branch);
    return obs;
  });
  const { options, remoteCalls } = inventoryOptions(fx, invForge, {
    branchPublication: "remote-reachable",
  });
  const rows = await inventory(options, (cwd, args) => inspectGit(cwd, args));
  const targets = [noPrPushed, noPrMergedMain, closedOnMain, mergedDiffSha, multiPr, exactRetained];
  for (const wt of targets) {
    const row = rows.find((item) => item.path === wt.target);
    assert.equal(row?.reason, pending, wt.target + " got " + String(row?.reason));
  }
  // One batched ls-remote call for the entire pass (trusted-remote gate needs none because no refs/worktree/*).
  assert.equal(remoteCalls.length, 1);

  // Full E2E retire: preview emits --branch-publication remote-reachable, --apply retires only local checkouts,
  // and leaves every remote branch (and local branch ref) intact on origin.
  const { forge: retireForge } = makeCustomForge(
    (branch) => {
      const obs = pullsByBranch[branch];
      assert.ok(obs !== undefined, "unexpected branch lookup: " + branch);
      const tNow = Date.now();
      return { ...obs, observedAt: tNow, expiresAt: tNow + 60_000 };
    },
    Date.now,
    60_000,
  );
  const flags = fx.baseFlags([...optInFlags, "--walk-budget-ms", "10000"]);
  const overrides = fx.baseOverrides({ forge: retireForge, ...testBudgets });

  const preview = await retire(flags, true, fx.env, overrides);
  for (const wt of targets) {
    const row = preview.rows.find((item) => item.path === wt.target);
    assert.equal(row?.verdict, "retire", wt.target + ": " + String(row?.reason));
    assert.equal(row.reason, "eligible");
    assert.match(row.next, /--branch-publication remote-reachable/u);
    assert.equal(existsSync(wt.target), true);
  }

  const applied = await retire(
    [...flags, "--apply", ...targets.flatMap((wt) => ["--path", wt.target])],
    true,
    fx.env,
    overrides,
  );
  for (const wt of targets) {
    const row = applied.rows.find((item) => item.path === wt.target);
    assert.equal(row?.verdict, "retired", wt.target + ": " + String(row?.reason));
    assert.equal(existsSync(wt.target), false);
  }

  // Remote branches on origin MUST remain intact with their exact SHAs!
  assert.equal(fx.git(fx.remote, "rev-parse", "refs/heads/no-pr-pushed"), noPrPushed.head);
  assert.equal(fx.git(fx.remote, "rev-parse", "refs/heads/merged-diff-sha"), mergedDiffSha.head);
  assert.equal(fx.git(fx.remote, "rev-parse", "refs/heads/multi-pr"), multiPr.head);
  assert.equal(
    fx.git(fx.remote, "rev-parse", "refs/heads/main"),
    fx.git(fx.repo, "rev-parse", "refs/remotes/origin/main"),
  );
  // Local branch refs also stay intact.
  assert.equal(fx.git(fx.repo, "rev-parse", "refs/heads/no-pr-pushed"), noPrPushed.head);
});

void test("branch-publication remote-reachable works with local-tracking without ls-remote while still requiring fresh forge evidence", async (t) => {
  const { fx, wt } = makeBranchFixture(t);
  let remoteLookups = 0;
  const { forge } = makeCustomForge(() => ({
    pulls: [],
    complete: true,
    observedAt: 95,
    expiresAt: 105,
    upstream: "unknown",
  }));
  const { options } = inventoryOptions(fx, forge, {
    branchPublication: "remote-reachable",
    remoteReachability: "local-tracking",
    trustedRemotes: undefined,
    remoteLookup: () => {
      remoteLookups++;
      throw new Error("unexpected remote lookup");
    },
  });
  const row = await runInventoryRow(options, wt.target);
  assert.equal(row.reason, pending);
  assert.equal(remoteLookups, 0);

  // Without forge, even local-tracking + remote-reachable MUST fail closed!
  const noForge = inventoryOptions(fx, undefined, {
    branchPublication: "remote-reachable",
    remoteReachability: "local-tracking",
    trustedRemotes: undefined,
  });
  const keepRow = await runInventoryRow(noForge.options, wt.target);
  assert.equal(keepRow.reason, "unknown-pr");
});

void test("branch-publication remote-reachable vetoes open PRs, missing/stale/incomplete/errored forge, and automatic opt-out labels", async (t) => {
  const { fx, wt } = makeBranchFixture(t);
  const onMain = fx.addBranch("wt-main-open", "main-open");

  // 1. Open PR veto on exact refs/remotes/origin/topic AND on origin/main AND alongside merged PR.
  for (const [target, branch, pulls] of [
    [wt.target, "topic", [makePull("topic", wt.head, { state: "open" })]],
    [
      wt.target,
      "topic",
      [
        makePull("topic", wt.head, { number: 1, state: "merged" }),
        makePull("topic", fx.head, { number: 2, state: "open" }),
      ],
    ],
    [onMain.target, "main-open", [makePull("main-open", fx.head, { state: "open" })]],
  ] as const) {
    const { forge } = makeCustomForge(() => ({
      pulls: [...pulls],
      complete: true,
      observedAt: 95,
      expiresAt: 105,
      upstream: "present",
    }));
    const { options } = inventoryOptions(fx, forge, {
      branchPublication: "remote-reachable",
    });
    const row = await runInventoryRow(options, target);
    assert.equal(row.reason, "open-pr", branch);
  }

  // 2. Missing forge fails closed in both advise and automatic modes.
  for (const automatic of [false, true]) {
    const { options } = inventoryOptions(fx, undefined, {
      branchPublication: "remote-reachable",
      automatic,
      autoRetireEnabled: automatic ? true : undefined,
    });
    const row = await runInventoryRow(options, wt.target);
    assert.equal(row.reason, automatic ? "automatic-retirement-opt-out" : "unknown-pr");
  }

  // 3. Incomplete, stale, future, expired, errored, or malformed forge responses fail closed.
  const baseObs: Observation = {
    pulls: [],
    complete: true,
    observedAt: 95,
    expiresAt: 105,
    upstream: "present",
  };
  for (const patch of [
    { complete: false },
    { observedAt: 89 },
    { observedAt: 101 },
    { expiresAt: 100 },
    { pulls: [makePull("topic", wt.head, { state: "unknown" })] },
    { pulls: [makePull("topic", wt.head, { labelsComplete: false })] },
  ]) {
    const { forge } = makeCustomForge(() => ({ ...baseObs, ...patch }));
    const { options } = inventoryOptions(fx, forge, { branchPublication: "remote-reachable" });
    const row = await runInventoryRow(options, wt.target);
    assert.equal(row.reason, "unknown-pr", JSON.stringify(patch));
  }
  const throwingForge = makeCustomForge(() => {
    throw new Error("forge timeout");
  });
  assert.equal(
    (
      await runInventoryRow(
        inventoryOptions(fx, throwingForge.forge, { branchPublication: "remote-reachable" })
          .options,
        wt.target,
      )
    ).reason,
    "unknown-pr",
  );

  // 4. Automatic mode honors opt-out labels (case-insensitive) and incomplete labels even on closed/merged PRs,
  // and retires when enabled without opt-out labels.
  const userConfig = join(fx.configDir, "auto.json");
  writeFileSync(
    userConfig,
    JSON.stringify({ retire: "auto", autoRetireEnabled: true, optOutLabels: ["Do-Not-Retire"] }),
    { mode: 0o600 },
  );
  const labeledForge = makeCustomForge(
    () => {
      const tNow = Date.now();
      return {
        pulls: [makePull("topic", fx.head, { state: "closed", labels: ["do-not-retire"] })],
        complete: true,
        observedAt: tNow,
        expiresAt: tNow + 60_000,
        upstream: "present",
      };
    },
    Date.now,
    60_000,
  );
  const autoFlags = fx.baseFlags([
    ...optInFlags,
    "--mode",
    "auto",
    "--user-config",
    userConfig,
    "--path",
    wt.target,
    "--walk-budget-ms",
    "10000",
  ]);
  const labeledRes = await retire(
    autoFlags,
    true,
    fx.env,
    fx.baseOverrides({ forge: labeledForge.forge, ...testBudgets }),
  );
  assert.equal(first(labeledRes.rows).reason, "automatic-retirement-opt-out");
  assert.equal(existsSync(wt.target), true);

  const incompleteLabelsForge = makeCustomForge(
    () => {
      const tNow = Date.now();
      return {
        pulls: [makePull("topic", fx.head, { state: "closed", labelsComplete: false })],
        complete: true,
        observedAt: tNow,
        expiresAt: tNow + 60_000,
        upstream: "present",
      };
    },
    Date.now,
    60_000,
  );
  const incompleteLabelsRes = await retire(
    autoFlags,
    true,
    fx.env,
    fx.baseOverrides({ forge: incompleteLabelsForge.forge, ...testBudgets }),
  );
  assert.equal(first(incompleteLabelsRes.rows).reason, "automatic-retirement-opt-out");
  assert.equal(existsSync(wt.target), true);

  const clearAutoForge = makeCustomForge(
    () => {
      const tNow = Date.now();
      return {
        pulls: [makePull("topic", fx.head, { state: "closed", labels: ["unrelated"] })],
        complete: true,
        observedAt: tNow,
        expiresAt: tNow + 60_000,
        upstream: "present",
      };
    },
    Date.now,
    60_000,
  );
  const retiredAuto = await retire(
    autoFlags,
    true,
    fx.env,
    fx.baseOverrides({ forge: clearAutoForge.forge, ...testBudgets }),
  );
  assert.equal(first(retiredAuto.rows).verdict, "retired", first(retiredAuto.rows).reason);
  assert.equal(existsSync(wt.target), false);
  assert.equal(fx.git(fx.remote, "rev-parse", "refs/heads/topic"), wt.head);
});

void test("branch-publication remote-reachable enforces exact ref names, exact branch SHA, no symrefs/tags/grafts/replace, and live trusted-remote verification", async (t) => {
  const fx = makeFixture(t);
  const emptyForge = makeCustomForge(() => ({
    pulls: [],
    complete: true,
    observedAt: 95,
    expiresAt: 105,
    upstream: "unknown",
  })).forge;

  const checkBothModes = async (target: string, label: string) => {
    for (const reachability of ["trusted-remote", "local-tracking"] as const) {
      const { options } = inventoryOptions(fx, emptyForge, {
        branchPublication: "remote-reachable",
        remoteReachability: reachability,
        trustedRemotes:
          reachability === "trusted-remote" ? new Map([["origin", githubOrigin]]) : undefined,
      });
      const row = await runInventoryRow(options, target);
      assert.equal(row.reason, "unpublished-head", label + " (" + reachability + ")");
    }
  };

  // 1. Unreachable local-only HEAD (ahead of origin/unpushed).
  const unpushed = addAgedBranchWithCommit(fx, "wt-unpushed", "unpushed", "u.txt", "u\n", false);
  await checkBothModes(unpushed.target, "local-only HEAD");

  // 2. HEAD strictly BEHIND refs/remotes/origin/behind (ancestor, NOT exact SHA match, not on origin/main).
  const behind = addAgedBranchWithCommit(fx, "wt-behind", "behind", "b1.txt", "1\n", true);
  const aheadCommit = makeCommit(fx, behind.target, "b2.txt", "2\n", "ahead");
  fx.git(behind.target, "push", "-q", "origin", "behind");
  fx.git(behind.target, "reset", "-q", "--hard", behind.head);
  ageTree(behind.target, behind.admin);
  assert.notEqual(behind.head, aheadCommit);
  await checkBothModes(behind.target, "HEAD strictly behind refs/remotes/origin/<branch>");

  // 3. HEAD matches refs/remotes/origin/other-branch (NOT origin/<branch>, NOT origin/main).
  const wrongBranch = addAgedBranchWithCommit(
    fx,
    "wt-wrong-branch",
    "wrong-branch",
    "w.txt",
    "w\n",
    false,
  );
  fx.git(wrongBranch.target, "push", "-q", "origin", "HEAD:refs/heads/some-other-branch");
  fx.git(fx.repo, "fetch", "-q", "origin");
  await checkBothModes(wrongBranch.target, "HEAD only at origin/<other-branch>");

  // 4. HEAD matches refs/remotes/fork/<branch> (different remote, NOT origin).
  const forkRemote = join(fx.root, "fork.git");
  fx.git(fx.root, "init", "-q", "--bare", forkRemote);
  fx.git(fx.repo, "remote", "add", "fork", forkRemote);
  const wrongRemote = addAgedBranchWithCommit(
    fx,
    "wt-wrong-remote",
    "wrong-remote",
    "f.txt",
    "f\n",
    false,
  );
  fx.git(wrongRemote.target, "push", "-q", "fork", "wrong-remote");
  fx.git(fx.repo, "fetch", "-q", "fork");
  await checkBothModes(wrongRemote.target, "HEAD only at fork/<branch>");

  // 5. HEAD reachable from LOCAL refs/heads/main only (NOT refs/remotes/origin/main).
  const localMainOnly = addAgedBranchWithCommit(
    fx,
    "wt-local-main",
    "local-main-only",
    "lm.txt",
    "lm\n",
    false,
  );
  fx.git(fx.repo, ...commitArgs, "merge", "-q", "--no-ff", "local-main-only", "-m", "local merge");
  await checkBothModes(localMainOnly.target, "HEAD only reachable from local main");
  // Reset local main back to origin/main so fixture stays clean.
  fx.git(fx.repo, "reset", "-q", "--hard", "refs/remotes/origin/main");

  // 6. Prefix sibling refs/remotes/origin/prefix/sub exists, refs/remotes/origin/prefix does not.
  const prefix = addAgedBranchWithCommit(fx, "wt-prefix", "prefix", "p.txt", "p\n", false);
  fx.git(prefix.target, "push", "-q", "origin", "HEAD:refs/heads/prefix/sub");
  fx.git(fx.repo, "fetch", "-q", "origin");
  await checkBothModes(prefix.target, "prefix sibling ref only");

  // 7. Planted symbolic ref refs/remotes/origin/symref -> refs/heads/symref.
  const sym = addAgedBranchWithCommit(fx, "wt-sym", "symref", "s.txt", "s\n", false);
  fx.git(fx.repo, "symbolic-ref", "refs/remotes/origin/symref", "refs/heads/symref");
  await checkBothModes(sym.target, "planted symbolic ref");
  fx.git(fx.repo, "update-ref", "-d", "--no-deref", "refs/remotes/origin/symref");

  // 8. Planted annotated tag object at refs/remotes/origin/tagref.
  const tagWt = addAgedBranchWithCommit(fx, "wt-tag", "tagref", "t.txt", "t\n", false);
  fx.git(fx.repo, ...commitArgs, "tag", "-a", "-m", "annotated", "tmp-tag", tagWt.head);
  const tagOid = fx.git(fx.repo, "rev-parse", "refs/tags/tmp-tag");
  fx.git(fx.repo, "update-ref", "refs/remotes/origin/tagref", tagOid);
  await checkBothModes(tagWt.target, "annotated tag at remote ref");
  fx.git(fx.repo, "update-ref", "-d", "refs/remotes/origin/tagref");

  // 9. Grafts and refs/replace attempting to forge ancestry from origin/main.
  const originMain = fx.git(fx.repo, "rev-parse", "refs/remotes/origin/main");
  const forged = addAgedBranchWithCommit(fx, "wt-forged", "forged", "g.txt", "g\n", false);
  const graftsFile = join(fx.common, "info/grafts");
  writeFileSync(graftsFile, originMain + " " + forged.head + "\n");
  await checkBothModes(forged.target, "grafted ancestry");
  rmSync(graftsFile, { force: true });
  fx.git(fx.repo, "replace", "--graft", originMain, forged.head);
  await checkBothModes(forged.target, "replace-object ancestry");
  fx.git(fx.repo, "replace", "-d", originMain);
});

void test("branch-publication remote-reachable enforces trusted-remote checks and fails closed on stale or altered origin", async (t) => {
  const { fx, wt } = makeBranchFixture(t);
  const emptyForge = makeCustomForge(() => ({
    pulls: [],
    complete: true,
    observedAt: 95,
    expiresAt: 105,
    upstream: "unknown",
  })).forge;

  // 1. Missing --trusted-remote origin=... fails closed with zero ls-remote calls.
  {
    const { options, remoteCalls } = inventoryOptions(fx, emptyForge, {
      branchPublication: "remote-reachable",
      trustedRemotes: new Map(),
    });
    const row = await runInventoryRow(options, wt.target);
    assert.equal(row.reason, "unpublished-head");
    assert.equal(remoteCalls.length, 0);
  }

  // 2. Live server deletes refs/heads/topic while local refs/remotes/origin/topic still matches HEAD -> fails closed with ls-remote retry!
  fx.git(fx.remote, "update-ref", "-d", "refs/heads/topic");
  {
    const { options } = inventoryOptions(fx, emptyForge, {
      branchPublication: "remote-reachable",
    });
    const row = await runInventoryRow(options, wt.target);
    assert.equal(row.reason, "unpublished-head");
    assert.match(row.next, /ls-remote --refs --heads --upload-pack=git-upload-pack/u);
  }
  // Restore server ref and test live server force-push to a different SHA.
  fx.git(fx.remote, "update-ref", "refs/heads/topic", fx.head);
  {
    const { options } = inventoryOptions(fx, emptyForge, {
      branchPublication: "remote-reachable",
    });
    const row = await runInventoryRow(options, wt.target);
    assert.equal(row.reason, "unpublished-head");
    assert.match(row.next, /ls-remote --refs --heads/u);
  }
  fx.git(fx.remote, "update-ref", "refs/heads/topic", wt.head);

  // 3. ls-remote failure and duplicate advertisement fail closed with ls-remote retry.
  for (const mode of ["error", "duplicate"] as const) {
    const { options } = inventoryOptions(fx, emptyForge, {
      branchPublication: "remote-reachable",
      remoteLookup: () => {
        if (mode === "error") return Promise.reject(new Error("offline"));
        return Promise.resolve(Buffer.from((wt.head + "\trefs/heads/topic\n").repeat(2)));
      },
    });
    const row = await runInventoryRow(options, wt.target);
    assert.equal(row.reason, "unpublished-head", mode);
    assert.match(row.next, /ls-remote --refs --heads/u, mode);
  }

  // 4. Tampered remote.origin.fetch mapping a different server branch to refs/remotes/origin/topic fails closed.
  fx.git(fx.repo, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/topic");
  {
    const { options, remoteCalls } = inventoryOptions(fx, emptyForge, {
      branchPublication: "remote-reachable",
    });
    const row = await runInventoryRow(options, wt.target);
    assert.equal(row.reason, "unpublished-head");
    assert.equal(remoteCalls.length, 0);
  }
  fx.git(fx.repo, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");

  // 5. Tampered remote.origin.uploadpack fails closed with zero ls-remote calls.
  fx.git(fx.repo, "config", "remote.origin.uploadpack", "evil-upload-pack");
  {
    const { options, remoteCalls } = inventoryOptions(fx, emptyForge, {
      branchPublication: "remote-reachable",
    });
    const row = await runInventoryRow(options, wt.target);
    assert.equal(row.reason, "unpublished-head");
    assert.equal(remoteCalls.length, 0);
  }
  fx.git(fx.repo, "config", "--unset", "remote.origin.uploadpack");

  // 6. Unfetched descendant on server origin/main fails closed when checkout only relies on origin/main.
  const onMain = fx.addBranch("wt-main-moved", "main-moved");
  fx.git(fx.remote, "update-ref", "-d", "refs/heads/main-moved");
  fx.git(fx.repo, "fetch", "-q", "--prune", "origin");
  const serverTree = fx.git(fx.remote, "rev-parse", fx.head + "^{tree}");
  const unfetched = fx.git(
    fx.remote,
    ...commitArgs,
    "commit-tree",
    serverTree,
    "-p",
    fx.head,
    "-m",
    "server-only",
  );
  fx.git(fx.remote, "update-ref", "refs/heads/main", unfetched);
  {
    const { options } = inventoryOptions(fx, emptyForge, {
      branchPublication: "remote-reachable",
    });
    const row = await runInventoryRow(options, onMain.target);
    assert.equal(row.reason, "unpublished-head");
    assert.match(row.next, /ls-remote --refs --heads/u);
  }
});

void test("branch-publication remote-reachable preserves all independent gates and Step 5/6 revalidation vetoes", async (t) => {
  // Part A: Independent gates still veto even when branch HEAD is remote-reachable with no open PR.
  {
    const fx = makeFixture(t);
    const dirty = addAgedBranchWithCommit(fx, "wt-dirty", "dirty", "a.txt", "a\n", true);
    writeFileSync(join(dirty.target, "a.txt"), "modified\n");

    const recent = addAgedBranchWithCommit(fx, "wt-recent", "recent", "b.txt", "b\n", true);
    writeFileSync(join(recent.target, "b.txt"), "b\n");

    const locked = addAgedBranchWithCommit(fx, "wt-locked", "locked", "c.txt", "c\n", true);
    fx.git(fx.repo, "worktree", "lock", locked.target);

    const protectedBr = addAgedBranchWithCommit(
      fx,
      "wt-protected",
      "release/v1",
      "d.txt",
      "d\n",
      true,
    );

    const wtRef = addAgedBranchWithCommit(fx, "wt-local-ref", "with-ref", "e.txt", "e\n", true);
    const orphanSha = fx.git(
      fx.repo,
      ...commitArgs,
      "commit-tree",
      wtRef.head + "^{tree}",
      "-p",
      wtRef.head,
      "-m",
      "worktree-only ref",
    );
    fx.git(wtRef.target, "update-ref", "refs/worktree/saved", orphanSha);
    ageTree(wtRef.target, wtRef.admin);

    const busy = addAgedBranchWithCommit(fx, "wt-busy", "busy", "f.txt", "f\n", true);

    const { forge } = makeCustomForge(() => ({
      pulls: [],
      complete: true,
      observedAt: 95,
      expiresAt: 105,
      upstream: "present",
    }));
    const { options } = inventoryOptions(fx, forge, {
      branchPublication: "remote-reachable",
      patterns: ["refs/heads/release/*"],
      processes: () => [busy.target],
    });
    const rows = await inventory(options, (cwd, args) => inspectGit(cwd, args));
    const reasonOf = (path: string) => rows.find((r) => r.path === path)?.reason;
    assert.equal(reasonOf(dirty.target), "tracked-edits");
    assert.equal(reasonOf(recent.target), "recent-activity");
    assert.equal(reasonOf(locked.target), "worktree-lock");
    assert.equal(reasonOf(protectedBr.target), "protected-branch");
    assert.equal(reasonOf(wtRef.target), "unpublished-commit");
    assert.equal(reasonOf(busy.target), "checkout-process");

    // Active orchestration owner veto.
    const owned = addAgedBranchWithCommit(fx, "wt-owned", "owned", "g.txt", "g\n", true);
    const ownerSnapshot = join(fx.root, "ownership-snapshot.json");
    const ownerConfig = join(fx.root, "ownership-config.json");
    const nowIso = new Date().toISOString();
    const validUntil = new Date(Date.now() + 60_000).toISOString();
    writeFileSync(
      ownerSnapshot,
      JSON.stringify({
        repo: repository,
        observed_at: nowIso,
        valid_until: validUntil,
        complete: true,
        sources: [{ id: "test", status: "ok" }],
        claims: [{ path: owned.target, state: "active", owner_ref: "active-session" }],
      }),
    );
    writeFileSync(
      ownerConfig,
      JSON.stringify({
        repo: repository,
        requiredSources: ["test"],
        maxAgeMs: 60_000,
        file: ownerSnapshot,
      }),
    );
    const ownedOpts = inventoryOptions(fx, forge, {
      branchPublication: "remote-reachable",
      ownership: ownerConfig,
    });
    assert.equal(
      (await runInventoryRow(ownedOpts.options, owned.target)).reason,
      "active-orchestration-owner",
    );
  }

  // Part B: Step 5/6 revalidation vetoes when open PR appears, forge goes stale, origin branch disappears, or forge expires before seal.
  for (const scenario of [
    "open-pr-appears",
    "remote-deleted",
    "forge-stale-at-step5",
    "forge-expires-before-seal",
  ] as const) {
    const fx = makeFixture(t);
    const wt = addAgedBranchWithCommit(fx, "wt-reval", "reval", "r.txt", "r\n", true);
    let openPrNow = false;
    let currentTime = Date.now();
    const initialTime = currentTime;
    let lookupCount = 0;
    const { forge } = makeCustomForge(
      () => {
        lookupCount++;
        const observedAt =
          scenario === "forge-stale-at-step5" && lookupCount >= 2 ? initialTime - 1 : currentTime;
        return {
          pulls: openPrNow ? [makePull("reval", wt.head, { state: "open" })] : [],
          complete: true,
          observedAt,
          expiresAt: currentTime + 5_000,
          upstream: "present",
        };
      },
      () => currentTime,
      10_000,
    );
    const res = await retire(
      fx.baseFlags([...optInFlags, "--apply", "--path", wt.target, "--walk-budget-ms", "10000"]),
      true,
      fx.env,
      fx.baseOverrides({
        forge,
        now: () => currentTime,
        ...testBudgets,
        onAfterRelease: () => {
          currentTime += 100;
          if (scenario === "open-pr-appears") openPrNow = true;
          if (scenario === "remote-deleted")
            fx.git(fx.remote, "update-ref", "-d", "refs/heads/reval");
        },
        onBeforeSeal: () => {
          if (scenario === "forge-expires-before-seal") currentTime += 6_000;
        },
      }),
    );
    const row = first(res.rows);
    assert.equal(row.verdict, "keep", scenario);
    assert.equal(
      row.reason,
      scenario === "open-pr-appears"
        ? "open-pr"
        : scenario === "remote-deleted"
          ? "unpublished-head"
          : "unknown-pr",
      scenario,
    );
    assert.equal(existsSync(wt.target), true, scenario);
  }
});

void test("branch-publication CLI flags validate values, keep schema under 1024 bytes, and preserve flags in printed next commands", (t) => {
  assert.ok(schema.flags.includes("--branch-publication exact-pr|remote-reachable"));
  assert.ok(schema.flags.includes("--mode advise|auto"));
  assert.ok(schema.flags.includes("--ownership none|CONFIG"));
  assert.ok(Buffer.byteLength(JSON.stringify(schema), "utf8") < 1024);

  const parsedDefault = parseOptions([]);
  assert.equal(parsedDefault.branchPublication, undefined);
  assert.equal(parseOptions(["--branch-publication", "exact-pr"]).branchPublication, "exact-pr");
  assert.equal(
    parseOptions(["--branch-publication", "remote-reachable"]).branchPublication,
    "remote-reachable",
  );

  const fx = makeFixture(t);
  const env = { ...fx.env.env, AGENT_EVIDENCE_ROOT_WITHIN: fx.root };
  for (const command of ["inventory", "retire"]) {
    for (const args of [
      ["--branch-publication"],
      ["--branch-publication", "--detached"],
      ["--branch-publication", "invalid"],
      ["--branch-publication", "exact-pr", "--branch-publication", "remote-reachable"],
      ["--branch-publication", "remote-reachable", "--branch-publication", "remote-reachable"],
    ]) {
      const result = childProcess.spawnSync(
        process.execPath,
        [cliPath, "worktree", command, ...args],
        { cwd: fx.repo, env, encoding: "utf8" },
      );
      assert.equal(result.status, 2, command + " " + args.join(" ") + ": " + result.stderr);
      assert.match(result.stderr, /^WORKTREE_USAGE /u);
    }
    const jsonMissing = childProcess.spawnSync(
      process.execPath,
      [cliPath, "worktree", command, "--branch-publication", "--json"],
      { cwd: fx.repo, env, encoding: "utf8" },
    );
    assert.equal(jsonMissing.status, 2, command + " --json: " + jsonMissing.stdout);
    assert.equal(
      (JSON.parse(jsonMissing.stdout) as { error: { code: string } }).error.code,
      "WORKTREE_USAGE",
    );
  }

  // Execute the literal printed preview `next` command via CLI with fake `gh` returning `[]` (no PR).
  const wt = addAgedBranchWithCommit(fx, "wt-cli-next", "cli-next", "cli.txt", "cli\n", true);
  const cli = [
    process.execPath,
    "--import",
    new URL("../test/idle-process.ts", import.meta.url).href,
    cliPath,
  ];
  writeFileSync(
    join(fx.root, "swarmready"),
    "#!/bin/sh\nexec " + cli.map(shellQuote).join(" ") + ' "$@"\n',
    { mode: 0o755 },
  );
  writeFileSync(join(fx.root, "gh"), "#!/bin/sh\nprintf '[]\\n'\n", { mode: 0o755 });
  const cliEnv = {
    ...env,
    PATH: fx.root + ":" + (process.env.PATH ?? ""),
  };
  const flags = fx.baseFlags([
    "--github-repo",
    repository,
    ...optInFlags,
    "--walk-budget-ms",
    "10000",
    "--json",
  ]);
  flags.splice(flags.indexOf("--trusted-remote"), 2, "--remote-reachability", "local-tracking");
  const preview = childProcess.spawnSync("swarmready", ["worktree", "retire", ...flags], {
    cwd: fx.repo,
    env: cliEnv,
    encoding: "utf8",
  });
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  const previewRows = (JSON.parse(preview.stdout) as { data: RetireRow[] }).data;
  const eligible = previewRows.find((r) => r.path === wt.target);
  assert.equal(eligible?.verdict, "retire", preview.stdout);
  assert.match(eligible.next, /--branch-publication remote-reachable/u);

  const applied = childProcess.spawnSync("/bin/sh", ["-c", eligible.next], {
    cwd: fx.repo,
    env: cliEnv,
    encoding: "utf8",
  });
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  const appliedRows = (JSON.parse(applied.stdout) as { data: RetireRow[] }).data;
  assert.equal(first(appliedRows).verdict, "retired", applied.stdout);
  assert.equal(existsSync(wt.target), false);
  assert.equal(fx.git(fx.remote, "rev-parse", "refs/heads/cli-next"), wt.head);

  // Confirm strict default CLI preview still keeps a no-PR branch checkout.
  const wtStrict = addAgedBranchWithCommit(fx, "wt-cli-strict", "cli-strict", "s.txt", "s\n", true);
  const strictFlags = flags.toSpliced(flags.indexOf("--branch-publication"), 2);
  const strictPreview = childProcess.spawnSync(
    "swarmready",
    ["worktree", "retire", ...strictFlags],
    { cwd: fx.repo, env: cliEnv, encoding: "utf8" },
  );
  assert.equal(strictPreview.status, 0, strictPreview.stdout + strictPreview.stderr);
  const strictRows = (JSON.parse(strictPreview.stdout) as { data: RetireRow[] }).data;
  assert.equal(strictRows.find((r) => r.path === wtStrict.target)?.reason, "unknown-pr");

  // Confirm policyRetry preserves --branch-publication remote-reachable when default branch is unverified.
  const noDefault = fx.baseFlags(["--github-repo", repository, ...optInFlags, "--json"]);
  noDefault.splice(noDefault.indexOf("--default-branch"), 2);
  const invUnverified = childProcess.spawnSync(
    "swarmready",
    ["worktree", "inventory", ...noDefault],
    { cwd: fx.repo, env: cliEnv, encoding: "utf8" },
  );
  assert.equal(invUnverified.status, 0, invUnverified.stdout + invUnverified.stderr);
  const invRows = (JSON.parse(invUnverified.stdout) as { data: RetireRow[] }).data;
  const unverifiedRow = invRows.find((r) => r.path === wtStrict.target);
  assert.equal(unverifiedRow?.reason, "unverified-policy");
  assert.match(unverifiedRow.next, /--branch-publication remote-reachable/u);
});

for (const scenario of ["fork", "wrong repository", "manual label", "unknown origin"] as const) {
  void test("branch-publication apply keeps " + scenario, async (t) => {
    const { fx, wt } = makeBranchFixture(t);
    if (scenario === "unknown origin") fx.git(fx.repo, "remote", "set-url", "origin", fx.remote);
    const pulls =
      scenario === "fork"
        ? [makePull("topic", wt.head, { repository: "fork/project", state: "open" })]
        : scenario === "manual label"
          ? [makePull("topic", fx.head, { state: "closed", labels: ["Do-Not-Retire"] })]
          : [];
    const { forge } = makeCustomForge(
      () => ({
        pulls,
        complete: true,
        observedAt: Date.now(),
        expiresAt: Date.now() + 60000,
        upstream: "present",
      }),
      Date.now,
      60000,
    );
    if (scenario === "wrong repository") forge.repository = "another/project";
    const flags = fx.baseFlags([...optInFlags, "--apply", "--path", wt.target]);
    if (scenario !== "wrong repository")
      flags.splice(flags.indexOf("--trusted-remote"), 2, "--remote-reachability", "local-tracking");
    const config = join(fx.configDir, "manual.json");
    writeFileSync(config, JSON.stringify({ retire: "advise", optOutLabels: ["do-not-retire"] }), {
      mode: 0o600,
    });
    flags.push("--user-config", config);
    const result = await retire(
      flags,
      true,
      fx.env,
      fx.baseOverrides({
        forge,
        ...testBudgets,
      }),
    );
    const row = first(result.rows);
    assert.equal(row.verdict, "keep", row.reason);
    assert.equal(
      row.reason,
      scenario === "fork"
        ? "open-pr"
        : scenario === "manual label"
          ? "automatic-retirement-opt-out"
          : "unknown-pr",
    );
    assert.equal(existsSync(wt.target), true);
  });
}

void test("branch-publication checks GitHub identity even with an exact PR and local tracking", async (t) => {
  const { fx, wt } = makeBranchFixture(t);
  const { forge } = makeCustomForge(() => ({
    pulls: [makePull("topic", wt.head)],
    complete: true,
    observedAt: 95,
    expiresAt: 105,
    upstream: "present",
  }));
  const { options } = inventoryOptions(fx, forge, {
    branchPublication: "remote-reachable",
    remoteReachability: "local-tracking",
    trustedRemotes: undefined,
  });
  const sshHost = "git@" + new URL(githubOrigin).hostname;
  for (const url of [sshHost + ":Example/Project.git", "ssh://" + sshHost + "/example/project"]) {
    fx.git(fx.repo, "remote", "set-url", "origin", url);
    assert.equal((await runInventoryRow(options, wt.target)).reason, pending);
  }
  for (const url of [
    "https://github.com.invalid/example/project",
    "https://github.com/example/other",
  ]) {
    fx.git(fx.repo, "remote", "set-url", "origin", url);
    assert.equal((await runInventoryRow(options, wt.target)).reason, "unknown-pr");
  }
  fx.git(fx.repo, "remote", "set-url", "origin", githubOrigin);
  fx.git(fx.repo, "remote", "set-url", "--push", "origin", sshHost + ":other/project.git");
  assert.equal((await runInventoryRow(options, wt.target)).reason, "unknown-pr");
  assert.equal(
    (await runInventoryRow({ ...options, branchPublication: "exact-pr" }, wt.target)).reason,
    pending,
  );
});
