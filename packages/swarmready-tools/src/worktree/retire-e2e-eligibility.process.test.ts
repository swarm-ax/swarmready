import assert from "node:assert/strict";
import { existsSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  ageTree,
  baseEnv,
  cliPath,
  first,
  idleProcessMount,
  makeFixture,
  makeMergedForge,
  type RepoFixture,
} from "../test/retire-e2e-fixture.ts";
import { childProcess } from "../test/worktree-process.ts";
import { advisoryCachePath } from "./advisory.ts";
import { inventory } from "./inventory.ts";
import { utf8PathBytes } from "./journal.ts";
import { retire } from "./retire.ts";

const { spawnSync } = childProcess;

// =========================================================================
// 1. WL-clean-idle (positive full CLI retire!)
// =========================================================================
void test("WL-clean-idle positive full CLI retire removes clean aged checkout and preserves branch and peers", (t) => {
  const fx = makeFixture(t);
  const peer = fx.addDetached("wt-peer");
  const { target, admin } = fx.addDetached("wt-clean");

  // Give the index stale stat data (touch file mtime backward while keeping aged).
  const readme = join(target, "README.md");
  const older = new Date(Date.now() - 72 * 3600 * 1000);
  utimesSync(readme, older, older);

  const cliEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    AGENT_EVIDENCE_ROOT_WITHIN: baseEnv.AGENT_EVIDENCE_ROOT_WITHIN ?? fx.root,
    XDG_STATE_HOME: join(fx.root, "state"),
    XDG_CONFIG_HOME: join(fx.root, "config"),
  };
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      new URL("../test/idle-process.ts", import.meta.url).href,
      cliPath,
      "worktree",
      "retire",
      ...fx.baseFlags(["--apply", "--path", target, "--json"]),
    ],
    { cwd: fx.repo, env: cliEnv, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const envelope = JSON.parse(result.stdout) as {
    ok: boolean;
    data: { verdict: string; reason: string; next: string; path: string }[];
    error: unknown;
  };
  assert.equal(envelope.ok, true);
  assert.equal(envelope.error, null);
  assert.equal(envelope.data.length, 1);
  const row = first(envelope.data);
  assert.equal(row.verdict, "retired", JSON.stringify(envelope.data));
  assert.equal(row.reason, "retired");
  assert.match(row.next, /worktree list --porcelain/u);

  // Target and admin are gone; peer and main branch remain intact.
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(admin), false);
  assert.equal(existsSync(peer.target), true);
  assert.equal(fx.git(fx.repo, "rev-parse", "--verify", "refs/heads/main"), fx.head);
});

// =========================================================================
// 2. WL-shared-stash (leaves refs/stash untouched and out of diagnostics)
// =========================================================================
void test("WL-shared-stash retires checkout leaving refs/stash intact and omitted from output", async (t) => {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-clean-s");
  writeFileSync(join(target, "README.md"), "stashed edit\n");
  fx.git(
    target,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@localhost",
    "stash",
    "push",
    "-q",
    "-m",
    "shared-secret-stash",
  );
  const stashOid = fx.git(fx.repo, "rev-parse", "refs/stash");
  ageTree(target, realpathSync(fx.git(target, "rev-parse", "--absolute-git-dir")));

  const res = await retire(
    fx.baseFlags(["--apply", "--path", target]),
    true,
    fx.env,
    fx.baseOverrides(),
  );
  assert.equal(res.rows.length, 1);
  const row = first(res.rows);
  assert.equal(row.verdict, "retired");
  assert.equal(row.reason, "retired");
  assert.equal(existsSync(target), false);
  assert.equal(fx.git(fx.repo, "rev-parse", "refs/stash"), stashOid);
  const serialized = JSON.stringify(res);
  assert.doesNotMatch(serialized, /stash/iu);
});

// =========================================================================
// 3. WL-live-retirement (explicit --path and landing --branch B --mode auto; never reads advisory)
// =========================================================================
void test("WL-live-retirement derives verdicts from live state for explicit --path and --branch B --mode auto", async (t) => {
  const fx = makeFixture(t);
  const dirty = fx.addDetached("wt-dirty-cached-eligible");
  writeFileSync(join(dirty.target, "README.md"), "live-edit\n");
  const clean = fx.addBranch("wt-landing", "feat/landed");

  // Write a misleading advisory cache claiming `dirty` is eligible and `clean` is not.
  const cacheFile = advisoryCachePath(fx.advisoryDir, utf8PathBytes(fx.common));
  writeFileSync(
    cacheFile,
    JSON.stringify({
      schema: 1,
      repo: "0".repeat(64),
      at: Math.floor(Date.now() / 1000),
      observed_at: new Date().toISOString(),
      ttl_seconds: 900,
      min_idle_hours: 1,
      count: 1,
      eligible: ["0000000000000000"],
    }),
    { mode: 0o600 },
  );

  // Explicit --path on live-dirty checkout -> Keep (tracked-edits) despite cache!
  const dirtyRes = await retire(
    fx.baseFlags(["--apply", "--path", dirty.target]),
    true,
    fx.env,
    fx.baseOverrides(),
  );
  const dirtyRow = first(dirtyRes.rows);
  assert.equal(dirtyRow.verdict, "keep");
  assert.equal(dirtyRow.reason, "tracked-edits");
  assert.equal(existsSync(dirty.target), true);

  // Landing --branch feat/landed --mode auto with global switch enabled in user config -> Retired!
  const userCfg = join(fx.configDir, "worktree.json");
  writeFileSync(userCfg, JSON.stringify({ retire: "auto", autoRetireEnabled: true }) + "\n", {
    mode: 0o600,
  });
  const { forge } = makeMergedForge("owner/repo", { "feat/landed": { head: clean.head } });
  const landingRes = await retire(
    fx.baseFlags(["--branch", "feat/landed", "--mode", "auto", "--user-config", userCfg]),
    true,
    fx.env,
    fx.baseOverrides({ forge }),
  );
  assert.equal(landingRes.rows.length, 1);
  const landingRow = first(landingRes.rows);
  assert.equal(landingRow.verdict, "retired", JSON.stringify(landingRes.rows));
  assert.equal(landingRow.reason, "retired");
  assert.equal(existsSync(clean.target), false);
  // Local branch ref preserved after landing retirement.
  assert.equal(fx.git(fx.repo, "rev-parse", "--verify", "refs/heads/feat/landed"), clean.head);
});

// =========================================================================
// 7. WL-user-retirement-disabled (retire: "off" wins even on explicit --path!)
// =========================================================================
void test("WL-user-retirement-disabled keeps even explicit --path when user config sets retire: off", async (t) => {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-user-off");
  const userCfg = join(fx.configDir, "worktree.json");
  writeFileSync(userCfg, JSON.stringify({ retire: "off" }) + "\n", { mode: 0o600 });

  let gitCalls = 0;
  const res = await retire(
    fx.baseFlags(["--apply", "--path", target, "--user-config", userCfg]),
    true,
    fx.env,
    fx.baseOverrides({
      preferenceCommand: "cat " + userCfg,
      runner: () => {
        gitCalls++;
        throw new Error("must not run Git discovery when user config sets retire: off");
      },
    }),
  );
  assert.equal(res.rows.length, 1);
  const resRow = first(res.rows);
  assert.equal(resRow.verdict, "keep");
  assert.equal(resRow.reason, "user-retirement-disabled");
  assert.equal(resRow.next, "cat " + userCfg);
  assert.equal(gitCalls, 0, "Step 1.3 retire: off must stop before Git discovery");
  assert.equal(existsSync(target), true);

  // Mid-run flip to retire: "off" between Step 3 and Step 4.1 (caught by Step 4.1, kills M11!).
  writeFileSync(userCfg, JSON.stringify({ retire: "advise" }) + "\n", { mode: 0o600 });
  {
    const basePM = idleProcessMount();
    let scanCalls = 0;
    let beforeSealCalled = false;
    const flipOnStep3PM: typeof basePM = {
      ...basePM,
      scanBatchWithSnapshot: async (candidates, allowlist) => {
        scanCalls++;
        if (scanCalls === 1) {
          writeFileSync(userCfg, JSON.stringify({ retire: "off" }) + "\n", { mode: 0o600 });
        }
        return basePM.scanBatchWithSnapshot(candidates, allowlist);
      },
    };
    const step4Flip = await retire(
      fx.baseFlags(["--apply", "--path", target, "--user-config", userCfg]),
      true,
      fx.env,
      fx.baseOverrides({
        preferenceCommand: "cat " + userCfg,
        processMount: flipOnStep3PM,
        onBeforeSeal: () => {
          beforeSealCalled = true;
        },
      }),
    );
    const step4Row = first(step4Flip.rows);
    assert.equal(step4Row.verdict, "keep");
    assert.equal(step4Row.reason, "user-retirement-disabled");
    assert.equal(scanCalls, 1, "Step 4.1 must stop before Step 5 revalidation scan");
    assert.equal(beforeSealCalled, false, "Step 4.1 must stop before Step 6 seal");
    assert.equal(existsSync(target), true);
  }

  // Mid-run flip to retire: "off" between Step 5 and Step 6 (caught by Step 6.1) keeps checkout!
  writeFileSync(userCfg, JSON.stringify({ retire: "advise" }) + "\n", { mode: 0o600 });
  const midFlip = await retire(
    fx.baseFlags(["--apply", "--path", target, "--user-config", userCfg]),
    true,
    fx.env,
    fx.baseOverrides({
      preferenceCommand: "cat " + userCfg,
      onBeforeSeal: () => {
        writeFileSync(userCfg, JSON.stringify({ retire: "off" }) + "\n", { mode: 0o600 });
      },
    }),
  );
  const midRow = first(midFlip.rows);
  assert.equal(midRow.verdict, "keep");
  assert.equal(midRow.reason, "user-retirement-disabled");
  assert.equal(existsSync(target), true);

  // Malformed user config -> unknown-retirement-preference -> P.
  writeFileSync(userCfg, "{not-json", { mode: 0o600 });
  const bad = await retire(
    fx.baseFlags(["--apply", "--path", target, "--user-config", userCfg]),
    true,
    fx.env,
    fx.baseOverrides({ preferenceCommand: "cat " + userCfg }),
  );
  const badRow = first(bad.rows);
  assert.equal(badRow.reason, "unknown-retirement-preference");
  assert.equal(badRow.next, "cat " + userCfg);
  assert.equal(existsSync(target), true);
});

// =========================================================================
// 8. WL-automatic-retirement-opt-out (opt-out label, missing/stale labels, disabled global switch)
// =========================================================================
void test("WL-automatic-retirement-opt-out blocks --branch and --mode auto on global switch, opt-out label, and incomplete labels", async (t) => {
  const fx = makeFixture(t);
  const { target, head } = fx.addBranch("wt-auto-opt", "feat/opt-out");

  // 1. Disabled global switch -> automatic-retirement-opt-out -> R with ZERO forge calls!
  {
    const { forge, calls } = makeMergedForge("owner/repo", { "feat/opt-out": { head } });
    const res = await retire(
      fx.baseFlags(["--apply", "--branch", "feat/opt-out", "--mode", "advise"]),
      true,
      fx.env,
      fx.baseOverrides({ forge, autoRetireEnabled: false }),
    );
    // --branch forces isAutomatic=true even when --mode advise is passed (non-downgradeable!).
    assert.equal(res.rows.length, 1);
    const row = first(res.rows);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "automatic-retirement-opt-out");
    assert.match(row.next, /swarmready worktree retire .* --path /u);
    assert.equal(calls.length, 0, "disabled global switch must make ZERO forge calls");
    assert.equal(existsSync(target), true);
  }

  // 2. Per-PR opt-out label -> automatic-retirement-opt-out -> R.
  {
    const { forge } = makeMergedForge("owner/repo", {
      "feat/opt-out": { head, labels: ["keep-worktree"] },
    });
    const res = await retire(
      fx.baseFlags(["--branch", "feat/opt-out", "--mode", "auto"]),
      true,
      fx.env,
      fx.baseOverrides({ forge, autoRetireEnabled: true, optOutLabels: ["keep-worktree"] }),
    );
    assert.equal(first(res.rows).reason, "automatic-retirement-opt-out");
    assert.equal(existsSync(target), true);
  }

  // 3. Incomplete labels -> automatic-retirement-opt-out -> R (never masked by unknown-pr!).
  {
    const { forge } = makeMergedForge("owner/repo", {
      "feat/opt-out": { head, labels: [], labelsComplete: false },
    });
    const res = await retire(
      fx.baseFlags(["--mode", "auto"]),
      true,
      fx.env,
      fx.baseOverrides({ forge, autoRetireEnabled: true }),
    );
    const branchRow = res.rows.find((r) => r.path === target);
    assert.equal(branchRow?.reason, "automatic-retirement-opt-out");
    assert.equal(existsSync(target), true);
  }

  // 4. Explicit R (--path without --mode auto / --branch) still retires cleanly!
  {
    const { forge } = makeMergedForge("owner/repo", {
      "feat/opt-out": { head, labels: ["keep-worktree"] },
    });
    const res = await retire(
      fx.baseFlags(["--apply", "--path", target]),
      true,
      fx.env,
      fx.baseOverrides({ forge, autoRetireEnabled: false, optOutLabels: ["keep-worktree"] }),
    );
    assert.equal(first(res.rows).verdict, "retired");
    assert.equal(existsSync(target), false);
  }
});

// =========================================================================
// 9. WL-checkouts-on-pr-branch (multiple registrations on same branch)
// =========================================================================
void test("WL-checkouts-on-pr-branch evaluates all matching checkouts and retires only eligible ones", async (t) => {
  const fx = makeFixture(t);
  const first = fx.addBranch("wt-pr-1", "feat/shared-pr");
  // Create a second registration checked out on the same branch using --force worktree add.
  const wt2 = join(fx.root, "wt-pr-2");
  fx.git(fx.repo, "worktree", "add", "-q", "--force", wt2, "feat/shared-pr");
  const secondTarget = realpathSync(wt2);
  const secondAdmin = realpathSync(fx.git(secondTarget, "rev-parse", "--absolute-git-dir"));
  ageTree(secondTarget, secondAdmin);
  // Make the second checkout dirty so it has an independent Keep reason.
  writeFileSync(join(secondTarget, "README.md"), "dirty-sibling\n");

  const userCfg = join(fx.configDir, "worktree.json");
  writeFileSync(userCfg, JSON.stringify({ retire: "auto", autoRetireEnabled: true }) + "\n", {
    mode: 0o600,
  });
  const { forge } = makeMergedForge("owner/repo", { "feat/shared-pr": { head: first.head } });
  const res = await retire(
    fx.baseFlags(["--branch", "feat/shared-pr", "--mode", "auto", "--user-config", userCfg]),
    true,
    fx.env,
    fx.baseOverrides({ forge }),
  );
  assert.equal(res.rows.length, 2);
  const byPath = new Map(res.rows.map((r) => [r.path, r]));
  assert.equal(byPath.get(first.target)?.verdict, "retired", JSON.stringify(res.rows));
  assert.equal(byPath.get(secondTarget)?.verdict, "keep");
  assert.equal(byPath.get(secondTarget)?.reason, "tracked-edits");
  assert.equal(existsSync(first.target), false);
  assert.equal(existsSync(secondTarget), true);
});

// =========================================================================
// 12. WL-gate-agreement (parameterized: inventory Keep reason/next === retire Keep reason/next)
// =========================================================================
void test("WL-gate-agreement inventory and retire produce identical Keep reason and next with zero removals", async (t) => {
  const cases: {
    name: string;
    expectedReason: string;
    setup: (fx: RepoFixture) => string;
  }[] = [
    {
      name: "primary-checkout",
      expectedReason: "primary-checkout",
      setup: (fx) => fx.repo,
    },
    {
      name: "worktree-lock",
      expectedReason: "worktree-lock",
      setup: (fx) => {
        const wt = fx.addDetached("wt-ga-lock");
        fx.git(fx.repo, "worktree", "lock", wt.target);
        return wt.target;
      },
    },
    {
      name: "tracked-edits",
      expectedReason: "tracked-edits",
      setup: (fx) => {
        const wt = fx.addDetached("wt-ga-tracked");
        writeFileSync(join(wt.target, "README.md"), "modified\n");
        return wt.target;
      },
    },
    {
      name: "untracked-files",
      expectedReason: "untracked-files",
      setup: (fx) => {
        const wt = fx.addDetached("wt-ga-untracked");
        writeFileSync(join(wt.target, "new.txt"), "untracked\n");
        return wt.target;
      },
    },
    {
      name: "git-operation",
      expectedReason: "git-operation",
      setup: (fx) => {
        const wt = fx.addDetached("wt-ga-op");
        writeFileSync(join(wt.admin, "MERGE_HEAD"), fx.head + "\n");
        return wt.target;
      },
    },
    {
      name: "recent-activity",
      expectedReason: "recent-activity",
      setup: (fx) => {
        const wt = fx.addDetached("wt-ga-recent");
        const now = new Date();
        utimesSync(join(wt.target, "README.md"), now, now);
        return wt.target;
      },
    },
    {
      name: "nested-repository",
      expectedReason: "nested-repository",
      setup: (fx) => {
        const wt = fx.addDetached("wt-ga-nested");
        const nested = join(wt.target, "subrepo");
        fx.git(wt.target, "init", "-q", nested);
        writeFileSync(join(fx.common, "info", "exclude"), "subrepo/\n");
        ageTree(wt.target, wt.admin);
        return wt.target;
      },
    },
  ];

  for (const c of cases) {
    const fx = makeFixture(t);
    const target = c.setup(fx);
    const invRows = await inventory({
      repo: fx.repo,
      cwd: fx.repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 1,
      lookupTimeoutMs: 15000,
      trustedRemotes: new Map([["origin", fx.remote]]),
      ignored: {
        unknownBytes: 1024,
        classifyCommand: "echo classify",
        exportCommand: "echo export",
      },
      processMount: idleProcessMount(),
      journalDir: fx.journalDir,
      lockDir: fx.lockDir,
    });
    const invRow = invRows.find((r) => r.path === target);
    assert.ok(invRow !== undefined, c.name + " must exist in inventory");
    assert.equal(invRow.reason, c.expectedReason, c.name);

    const retRes = await retire(
      fx.baseFlags(["--apply", "--path", target]),
      true,
      fx.env,
      fx.baseOverrides(),
    );
    assert.equal(retRes.rows.length, 1, c.name);
    const retRow = first(retRes.rows, c.name);
    assert.equal(retRow.verdict, "keep", c.name);
    assert.equal(retRow.reason, invRow.reason, c.name + " reason must agree");
    assert.equal(retRow.next, invRow.next, c.name + " next must agree");
    assert.equal(existsSync(target), true, c.name + " checkout must survive");
  }
});

// =========================================================================
// 14. WL-validation-children (retires two children Steps 4-7 before parent; dirty child blocks all 3)
// =========================================================================
void test("WL-validation-children retires two verified children before parent and keeps group when a child is dirty", async (t) => {
  // Positive case: two clean children under ignored dirs in parent -> both retired first, then parent!
  {
    const fx = makeFixture(t);
    writeFileSync(join(fx.common, "info", "exclude"), "val-child-1/\nval-child-2/\n");
    const parent = fx.addDetached("wt-val-parent");
    const child1Path = join(parent.target, "val-child-1");
    const child2Path = join(parent.target, "val-child-2");
    fx.git(fx.repo, "worktree", "add", "-q", "--detach", child1Path, "HEAD");
    fx.git(fx.repo, "worktree", "add", "-q", "--detach", child2Path, "HEAD");
    const child1Target = realpathSync(child1Path);
    const child2Target = realpathSync(child2Path);
    ageTree(child1Target, realpathSync(fx.git(child1Target, "rev-parse", "--absolute-git-dir")));
    ageTree(child2Target, realpathSync(fx.git(child2Target, "rev-parse", "--absolute-git-dir")));
    ageTree(parent.target, parent.admin);

    const flags = fx
      .baseFlags(["--apply", "--path", parent.target])
      .map((v, i, arr) => (arr[i - 1] === "--min-idle-hours" ? "0" : v));
    const res = await retire(
      flags,
      true,
      fx.env,
      fx.baseOverrides({
        validationChildren: new Map([[parent.target, [child1Target, child2Target]]]),
      }),
    );
    assert.deepEqual(
      res.rows.map((r) => [r.path, r.verdict]),
      [
        [child1Target, "retired"],
        [child2Target, "retired"],
        [parent.target, "retired"],
      ],
      JSON.stringify(res.rows),
    );
    assert.equal(existsSync(child1Target), false);
    assert.equal(existsSync(child2Target), false);
    assert.equal(existsSync(parent.target), false);
  }

  // Negative case: dirty validation child keeps ALL THREE with zero removals!
  {
    const fx = makeFixture(t);
    writeFileSync(join(fx.common, "info", "exclude"), "val-child-1/\nval-child-2/\n");
    const parent = fx.addDetached("wt-val-parent-dirty");
    const child1Path = join(parent.target, "val-child-1");
    const child2Path = join(parent.target, "val-child-2");
    fx.git(fx.repo, "worktree", "add", "-q", "--detach", child1Path, "HEAD");
    fx.git(fx.repo, "worktree", "add", "-q", "--detach", child2Path, "HEAD");
    const child1Target = realpathSync(child1Path);
    const child2Target = realpathSync(child2Path);
    ageTree(child1Target, realpathSync(fx.git(child1Target, "rev-parse", "--absolute-git-dir")));
    ageTree(child2Target, realpathSync(fx.git(child2Target, "rev-parse", "--absolute-git-dir")));
    ageTree(parent.target, parent.admin);
    writeFileSync(join(child2Target, "README.md"), "dirty-child\n");

    const flags = fx
      .baseFlags(["--apply", "--path", parent.target])
      .map((v, i, arr) => (arr[i - 1] === "--min-idle-hours" ? "0" : v));
    const res = await retire(
      flags,
      true,
      fx.env,
      fx.baseOverrides({
        validationChildren: new Map([[parent.target, [child1Target, child2Target]]]),
      }),
    );
    assert.equal(res.rows.length, 1);
    const row = first(res.rows);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "tracked-edits");
    assert.equal(existsSync(child1Target), true);
    assert.equal(existsSync(child2Target), true);
    assert.equal(existsSync(parent.target), true);
  }
});
