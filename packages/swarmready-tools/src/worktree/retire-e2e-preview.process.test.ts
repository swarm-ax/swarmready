import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { shellQuote } from "../shared/output.ts";
import {
  ageTree,
  cliPath,
  first,
  makeFixture,
  makeMergedForge,
} from "../test/retire-e2e-fixture.ts";
import { childProcess } from "../test/worktree-process.ts";
import { adminAdmissionKey, createLinuxAdmissionProvider, pathAdmissionKey } from "./admission.ts";
import {
  advisoryCachePath,
  advisoryPathKey,
  publishAdvisoryCache,
  readAdvisoryCache,
} from "./advisory.ts";
import { rowsError } from "./contract.ts";
import {
  createDispatchRecord,
  dispatchRecordPath,
  utf8PathBytes,
  writeDispatchRecord,
} from "./journal.ts";
import { platformSeams } from "./platform.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";
import { captureCheckoutPins } from "./recovery.ts";
import { retire, type RetireRow } from "./retire.ts";

const { execFileSync } = childProcess;

const detachedTestBudgets = {
  passBudgetMs: 30_000,
  finalBudgetMs: 30_000,
  sealBudgetMs: 30_000,
};

void test("retire --detached previews and automatically retires only eligible linked detached checkouts", async (t) => {
  const fx = makeFixture(t);
  const attached = fx.addBranch("wt-attached", "feature");
  fx.git(fx.repo, "switch", "--detach");
  const clean = fx.addDetached("wt-clean");
  const logs = join(clean.admin, "logs");
  const headLog = join(logs, "HEAD");
  const idleSeconds = Math.floor(Date.now() / 1000) - 48 * 3600;
  const oldLog = readFileSync(headLog, "utf8").replace(
    / [0-9]+ (?=[+-][0-9]{4}[\t\n])/u,
    " " + idleSeconds + " ",
  );
  writeFileSync(headLog, oldLog);
  fx.git(clean.target, "reflog", "expire", "--expire=never", "--expire-unreachable=never", "HEAD");
  const recentMtime = new Date();
  utimesSync(clean.admin, recentMtime, recentMtime);
  utimesSync(logs, recentMtime, recentMtime);
  const dirty = fx.addDetached("wt-dirty");
  const unpublished = fx.addDetached("wt-unpublished");
  const recent = fx.addDetached("wt-recent");
  writeFileSync(join(dirty.target, "README.md"), "local edit\n");
  fx.git(
    unpublished.target,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@localhost",
    "commit",
    "--allow-empty",
    "-m",
    "Local commit",
  );
  ageTree(unpublished.target, unpublished.admin);
  writeFileSync(join(recent.target, "README.md"), "hello\n");
  const userConfig = join(fx.configDir, "retire.json");
  writeFileSync(userConfig, JSON.stringify({ retire: "auto", autoRetireEnabled: true }), {
    mode: 0o600,
  });
  const flags = fx.baseFlags([
    "--detached",
    "--user-config",
    userConfig,
    "--walk-budget-ms",
    "10000",
  ]);
  flags.splice(flags.indexOf("--default-branch"), 2);
  const { forge, calls } = makeMergedForge("example/project", {
    feature: { head: attached.head },
  });
  const overrides = fx.baseOverrides({ forge, ...detachedTestBudgets });
  const cache = () =>
    readAdvisoryCache({
      commonBytes: utf8PathBytes(fx.common),
      expectedMinIdleHours: 1,
      stateDir: fx.advisoryDir,
    });

  const preview = await retire(flags, true, fx.env, overrides);
  const byPath = new Map(preview.rows.map((row) => [row.path, row]));
  assert.equal(byPath.size, 4);
  assert.equal(byPath.has(attached.target), false);
  assert.equal(byPath.has(fx.repo), false);
  assert.equal(byPath.get(clean.target)?.verdict, "retire", byPath.get(clean.target)?.reason);
  const next = byPath.get(clean.target)?.next ?? "";
  assert.match(next, /--apply/u);
  assert.ok(next.includes(clean.target));
  for (const target of [attached.target, dirty.target, unpublished.target, recent.target])
    assert.equal(next.includes(target), false);
  assert.doesNotMatch(next, /--detached/u);
  assert.equal(cache()?.count, 1);
  assert.deepEqual(calls, []);

  const auto = await retire([...flags, "--mode", "auto"], true, fx.env, overrides);
  const autoByPath = new Map(auto.rows.map((row) => [row.path, row]));
  assert.equal(autoByPath.size, 4);
  assert.equal(
    autoByPath.get(clean.target)?.verdict,
    "retired",
    autoByPath.get(clean.target)?.reason,
  );
  assert.equal(autoByPath.get(dirty.target)?.reason, "tracked-edits");
  assert.equal(autoByPath.get(unpublished.target)?.reason, "unpublished-commit");
  assert.equal(autoByPath.get(recent.target)?.reason, "recent-activity");
  assert.equal(existsSync(clean.target), false);
  for (const target of [fx.repo, attached.target, dirty.target, unpublished.target, recent.target])
    assert.equal(existsSync(target), true);
  assert.equal(cache()?.count, 0);
  assert.deepEqual(calls, []);

  const withoutOwnership = flags.toSpliced(flags.indexOf("--ownership"), 2);
  const unknownOwner = await retire(withoutOwnership, true, fx.env, overrides);
  assert.equal(
    unknownOwner.rows.find(({ path }) => path === unpublished.target)?.reason,
    "unknown-orchestration-owner",
  );

  const discard = await retire(
    [...flags, "--path", dirty.target, "--discard-evidence", "file=" + "a".repeat(64)],
    true,
    fx.env,
    overrides,
  );
  assert.equal(first(discard.rows).reason, "discard-rejected");
});

void test("retire --detached keeps a checkout that attaches to a branch before revalidation", async (t) => {
  const fx = makeFixture(t);
  const converted = fx.addDetached("wt-converted");
  const userConfig = join(fx.configDir, "retire.json");
  writeFileSync(userConfig, JSON.stringify({ retire: "auto", autoRetireEnabled: true }), {
    mode: 0o600,
  });
  const { forge, calls } = makeMergedForge("example/project", {
    converted: { head: fx.head },
  });

  const result = await retire(
    fx.baseFlags([
      "--detached",
      "--mode",
      "auto",
      "--user-config",
      userConfig,
      "--walk-budget-ms",
      "10000",
    ]),
    true,
    fx.env,
    fx.baseOverrides({
      forge,
      ...detachedTestBudgets,
      onAfterRelease: () => {
        fx.git(converted.target, "switch", "-q", "-c", "converted");
      },
    }),
  );
  assert.equal(result.rows.length, 1);
  assert.equal(first(result.rows).branch, null);
  assert.equal(first(result.rows).reason, "checkout-changed");
  assert.equal(fx.git(converted.target, "branch", "--show-current"), "converted");
  assert.deepEqual(calls, []);
});

for (const attaches of [false, true]) {
  void test(
    attaches
      ? "retire --detached next keeps a checkout that attaches without branch policy"
      : "retire --detached next removes an eligible checkout without branch policy",
    (t) => {
      const fx = makeFixture(t);
      const { target } = fx.addDetached("wt-preview");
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
      const env = {
        ...fx.env.env,
        PATH: fx.root + ":" + process.env.PATH,
        AGENT_EVIDENCE_ROOT_WITHIN: fx.root,
      };
      const flags = fx.baseFlags(["--detached", "--walk-budget-ms", "10000", "--json"]);
      flags.splice(flags.indexOf("--default-branch"), 2);
      const preview = childProcess.spawnSync("swarmready", ["worktree", "retire", ...flags], {
        cwd: fx.repo,
        env,
        encoding: "utf8",
      });
      assert.equal(preview.status, 0, preview.stdout + preview.stderr);
      const row = first((JSON.parse(preview.stdout) as { data: RetireRow[] }).data);
      assert.equal(row.path, target);
      assert.equal(row.verdict, "retire", preview.stdout);
      assert.equal(row.reason, "eligible");

      if (attaches) fx.git(target, "switch", "-q", "-c", "switched");
      const applied = childProcess.spawnSync("/bin/sh", ["-c", row.next], {
        cwd: fx.repo,
        env,
        encoding: "utf8",
      });
      assert.equal(applied.status, 0, applied.stdout + applied.stderr);
      const result = first((JSON.parse(applied.stdout) as { data: RetireRow[] }).data);
      assert.equal(result.path, target);
      assert.equal(result.verdict, attaches ? "keep" : "retired", applied.stdout);
      if (attaches) assert.equal(result.reason, "unverified-policy");
      assert.equal(existsSync(target), attaches);
    },
  );
}

const localReachabilityFlags = ["--remote-reachability", "local-tracking"];

function localDetachedFlags(fx: ReturnType<typeof makeFixture>): string[] {
  const flags = fx.baseFlags([
    "--detached",
    ...localReachabilityFlags,
    "--walk-budget-ms",
    "10000",
  ]);
  return flags.toSpliced(flags.indexOf("--trusted-remote"), 2);
}

void test("detached inventory and literal retire next use local tracking while offline", (t) => {
  const fx = makeFixture(t);
  const clean = fx.addDetached("wt-clean");
  const localHead = fx.addDetached("wt-local-head");
  const localRef = fx.addDetached("wt-local-ref");
  fx.git(
    localHead.target,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@localhost",
    "commit",
    "--allow-empty",
    "-m",
    "Unpublished tip",
  );
  fx.git(clean.target, "update-ref", "refs/worktree/published", fx.head);
  fx.git(
    localRef.target,
    "update-ref",
    "refs/worktree/local",
    fx.git(localHead.target, "rev-parse", "HEAD"),
  );
  for (const { target, admin } of [clean, localHead, localRef]) ageTree(target, admin);
  fx.git(fx.repo, "remote", "set-url", "origin", join(fx.root, "missing-origin.git"));

  const trace = join(fx.root, "git-trace.log");
  const forgeLog = join(fx.root, "forge.log");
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
  writeFileSync(join(fx.root, "gh"), "#!/bin/sh\ntouch " + shellQuote(forgeLog) + "\nexit 1\n", {
    mode: 0o755,
  });
  const env = {
    ...fx.env.env,
    PATH: fx.root + ":" + process.env.PATH,
    AGENT_EVIDENCE_ROOT_WITHIN: fx.root,
  };
  const git = execFileSync("/bin/sh", ["-c", "command -v git"], {
    env: { ...fx.env.env, AGENT_EVIDENCE_ROOT_WITHIN: fx.root },
    encoding: "utf8",
  }).trim();
  writeFileSync(
    join(fx.root, "git"),
    "#!/bin/sh\nprintf '%s\\n' \"$@\" >> " +
      shellQuote(trace) +
      "\nexec " +
      shellQuote(git) +
      ' "$@"\n',
    { mode: 0o755 },
  );
  function runRows(command: string, args: string[]) {
    const result = childProcess.spawnSync(command, args, { cwd: fx.repo, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return (JSON.parse(result.stdout) as { data: RetireRow[] }).data;
  }
  const flags = [...localDetachedFlags(fx), "--github-repo", "example/project", "--json"];
  const inventoryRows = runRows("swarmready", ["worktree", "inventory", ...flags]);
  const preview = runRows("swarmready", ["worktree", "retire", ...flags]);
  const defaultFlags = flags.toSpliced(flags.indexOf("--remote-reachability"), 2);
  for (const command of ["inventory", "retire"]) {
    const strict = runRows("swarmready", ["worktree", command, ...defaultFlags]);
    assert.equal(strict.find(({ path }) => path === clean.target)?.reason, "unpublished-commit");
  }

  assert.equal(
    inventoryRows.find(({ path }) => path === clean.target)?.next,
    "swarmready worktree contract --json",
  );
  for (const checkout of [localHead, localRef]) {
    for (const rows of [inventoryRows, preview]) {
      assert.equal(rows.find(({ path }) => path === checkout.target)?.reason, "unpublished-commit");
    }
  }
  const eligible = preview.find(({ path }) => path === clean.target);
  assert.equal(eligible?.verdict, "retire");
  assert.match(eligible.next, /--remote-reachability local-tracking/u);
  assert.equal(existsSync(clean.target), true);
  const applied = runRows("/bin/sh", ["-c", eligible.next]);
  assert.deepEqual(
    applied.map(({ path, verdict }) => [path, verdict]),
    [[clean.target, "retired"]],
  );
  assert.equal(existsSync(clean.target), false);
  for (const checkout of [localHead, localRef]) assert.equal(existsSync(checkout.target), true);
  const gitArgs = readFileSync(trace, "utf8").split("\n");
  assert.ok(gitArgs.includes("--contains=" + fx.head));
  assert.equal(gitArgs.includes("ls-remote"), false);
  assert.equal(existsSync(forgeLog), false);
});

void test("detached auto retirement requires a trusted caller-managed user config", async (t) => {
  const fx = makeFixture(t);
  const { target, admin } = fx.addDetached("wt-auto");
  fx.git(target, "update-ref", "refs/worktree/published", fx.head);
  ageTree(target, admin);
  fx.git(fx.repo, "remote", "set-url", "origin", join(fx.root, "missing-origin.git"));
  const config = join(fx.root, "retire.json");
  const repoConfig = join(fx.repo, "retire.json");
  const symlinkConfig = join(fx.root, "symlink.json");
  const writableConfig = join(fx.root, "writable.json");
  for (const path of [config, repoConfig, writableConfig]) {
    writeFileSync(path, JSON.stringify({ retire: "auto", autoRetireEnabled: true }), {
      mode: 0o600,
    });
  }
  symlinkSync(config, symlinkConfig);
  chmodSync(writableConfig, 0o662);
  assert.equal(existsSync(join(fx.configDir, "worktree.json")), false);

  const flags = [...localDetachedFlags(fx), "--mode", "auto"];
  const { forge, calls } = makeMergedForge("example/project", {});
  const remoteCalls: string[][] = [];
  const overrides = fx.baseOverrides({
    ...detachedTestBudgets,
    forge,
    remoteLookup: (_cwd, args) => {
      remoteCalls.push(args);
      throw new Error("Unexpected remote lookup");
    },
  });
  for (const invalid of [repoConfig, symlinkConfig, writableConfig]) {
    const result = await retire([...flags, "--user-config", invalid], true, fx.env, overrides);
    const row = first(result.rows);
    assert.equal(row.verdict, "keep", invalid);
    assert.equal(row.reason, "unknown-retirement-preference", invalid);
    assert.equal(existsSync(target), true);
  }

  const result = await retire([...flags, "--user-config", config], true, fx.env, overrides);
  const row = first(result.rows);
  assert.equal(row.path, target);
  assert.equal(row.verdict, "retired", row.reason);
  assert.equal(existsSync(target), false);
  assert.deepEqual(remoteCalls, []);
  assert.deepEqual(calls, []);
});

void test("inventory and retire reject invalid or conflicting remote reachability flags", (t) => {
  const fx = makeFixture(t);
  const env = { ...fx.env.env, AGENT_EVIDENCE_ROOT_WITHIN: fx.root };
  const trusted = ["--trusted-remote", "origin=" + fx.remote];
  for (const command of ["inventory", "retire"]) {
    for (const args of [
      ["--remote-reachability", "unknown"],
      [...localReachabilityFlags, ...localReachabilityFlags],
      [...trusted, ...localReachabilityFlags],
      [...localReachabilityFlags, ...trusted],
    ]) {
      const result = childProcess.spawnSync(
        process.execPath,
        [cliPath, "worktree", command, ...args],
        { cwd: fx.repo, env, encoding: "utf8" },
      );
      assert.equal(result.status, 2, result.stdout + result.stderr);
      assert.match(result.stderr, /^WORKTREE_USAGE /u);
    }
  }
});

void test("retire --detached rejects conflicting flags and values with exit 2", (t) => {
  const fx = makeFixture(t);
  const env = { ...fx.env.env, AGENT_EVIDENCE_ROOT_WITHIN: fx.root };
  for (const args of [
    ["--detached", "--branch", "feat"],
    ["--path", "/x", "--detached"],
    ["--detached", "--apply", "--path", "/x"],
    ["--detached", "--detached"],
    ["--detached", "true"],
  ]) {
    const usage = childProcess.spawnSync(
      process.execPath,
      [cliPath, "worktree", "retire", ...args],
      { env, encoding: "utf8" },
    );
    assert.equal(usage.status, 2, args.join(" "));
    assert.match(usage.stderr, /^WORKTREE_USAGE /u);
  }
});

// =========================================================================
// 10. WL-bulk-preview (zero mutations, scoped --apply --path ..., advisory only on complete unfiltered)
// =========================================================================
void test("WL-bulk-preview makes zero mutations, prints scoped --apply, and writes advisory only on unfiltered runs", async (t) => {
  const fx = makeFixture(t);
  const wt1 = fx.addDetached("wt-bulk-1");
  const wt2 = fx.addDetached("wt-bulk-2");
  const idx1Before = lstatSync(join(wt1.admin, "index")).mtimeMs;
  const idx2Before = lstatSync(join(wt2.admin, "index")).mtimeMs;

  // Step 1: Unfiltered preview -> zero mutations, both marked retire/eligible, scoped --apply command!
  const preview = await retire(fx.baseFlags(), true, fx.env, fx.baseOverrides());
  assert.equal(existsSync(wt1.target), true);
  assert.equal(existsSync(wt2.target), true);
  assert.equal(lstatSync(join(wt1.admin, "index")).mtimeMs, idx1Before);
  assert.equal(lstatSync(join(wt2.admin, "index")).mtimeMs, idx2Before);

  const row1 = preview.rows.find((r) => r.path === wt1.target);
  const row2 = preview.rows.find((r) => r.path === wt2.target);
  assert.ok(row1 !== undefined);
  assert.ok(row2 !== undefined);
  assert.equal(row1.verdict, "retire");
  assert.equal(row1.reason, "eligible");
  assert.equal(row2.verdict, "retire");
  assert.equal(row2.reason, "eligible");
  assert.match(row1.next, /--apply/u);
  assert.ok(row1.next.includes(wt1.target));
  assert.ok(row1.next.includes(wt2.target));

  // Complete unfiltered preview MUST publish advisory cache v1 with both detached paths.
  const cached = readAdvisoryCache({
    commonBytes: utf8PathBytes(fx.common),
    expectedMinIdleHours: 1,
    stateDir: fx.advisoryDir,
  });
  assert.ok(cached !== undefined);
  assert.equal(cached.schema, 1);
  assert.equal(cached.count, 2);

  // Step 2: Add a 3rd eligible checkout and lock wt2 after preview!
  const wt3 = fx.addDetached("wt-bulk-3");
  fx.git(fx.repo, "worktree", "lock", wt2.target);

  // Run scoped --apply --path wt1 --path wt2: retires wt1, keeps wt2 (worktree-lock), leaves wt3 untouched!
  const applied = await retire(
    fx.baseFlags(["--apply", "--path", wt1.target, "--path", wt2.target]),
    true,
    fx.env,
    fx.baseOverrides(),
  );
  assert.equal(applied.rows.length, 2);
  const appByPath = new Map(applied.rows.map((r) => [r.path, r]));
  assert.equal(appByPath.get(wt1.target)?.verdict, "retired");
  assert.equal(appByPath.get(wt2.target)?.verdict, "keep");
  assert.equal(appByPath.get(wt2.target)?.reason, "worktree-lock");
  assert.equal(existsSync(wt1.target), false);
  assert.equal(existsSync(wt2.target), true);
  assert.equal(existsSync(wt3.target), true);

  // Filtered --apply MUST NOT overwrite the advisory cache (count still 2 from unfiltered preview!).
  const cachedAfterApply = readAdvisoryCache({
    commonBytes: utf8PathBytes(fx.common),
    expectedMinIdleHours: 1,
    stateDir: fx.advisoryDir,
  });
  assert.equal(cachedAfterApply?.count, 2);
});

void test("unfiltered --mode auto advertises a failed removal only when the checkout is intact", async (t) => {
  const fx = makeFixture(t);
  const gone = fx.addDetached("wt-adv-gone");
  const intact = fx.addDetached("wt-adv-intact");
  const userConfig = join(fx.configDir, "worktree.json");
  writeFileSync(userConfig, JSON.stringify({ retire: "auto", autoRetireEnabled: true }), {
    mode: 0o600,
  });

  const res = await retire(
    fx.baseFlags(["--mode", "auto", "--user-config", userConfig]),
    true,
    fx.env,
    fx.baseOverrides({
      // Git refuses to remove the dirty checkout, which stays intact.
      onBeforeRemove: ({ target }) => {
        if (target === intact.target) writeFileSync(join(target, "late.txt"), "keep\n");
      },
      // Git removes the other checkout, but the post-removal check cannot confirm it.
      lstatPath: (path) => {
        if (path === gone.target || path === gone.admin) return { status: "error", code: "EIO" };
        const stat = lstatSync(path, { bigint: true });
        return {
          status: "present",
          kind: stat.isDirectory() ? "dir" : "file",
          dev: String(stat.dev),
          ino: String(stat.ino),
          birthtimeNs: String(stat.birthtimeNs),
        };
      },
    }),
  );

  for (const { target } of [gone, intact])
    assert.equal(res.rows.find((row) => row.path === target)?.reason, "remove-failed");
  assert.equal(existsSync(gone.target), false);
  assert.equal(existsSync(intact.target), true);
  const cached = readAdvisoryCache({
    commonBytes: utf8PathBytes(fx.common),
    expectedMinIdleHours: 1,
    stateDir: fx.advisoryDir,
  });
  assert.deepEqual(cached?.eligible, [advisoryPathKey(utf8PathBytes(intact.target))]);
});

for (const selector of ["path", "paths", "branch"]) {
  void test(
    "retire previews only the selected " + selector + " without changing state",
    async (t) => {
      const fx = makeFixture(t);
      const attached = fx.addBranch("wt-branch", "feature");
      const one = fx.addDetached("wt-one");
      const two = fx.addDetached("wt-two");
      const selected =
        selector === "branch" ? [attached] : selector === "path" ? [one] : [one, two];
      const flags =
        selector === "branch"
          ? ["--branch", "feature"]
          : selected.flatMap((w) => ["--path", w.target]);
      const cache = advisoryCachePath(fx.advisoryDir, utf8PathBytes(fx.common));
      writeFileSync(cache, "sentinel");
      const snapshot = () => ({
        cache: readFileSync(cache),
        cacheTime: lstatSync(cache, { bigint: true }).mtimeNs,
        journal: readdirSync(fx.journalDir, { recursive: true }),
        indexes: [attached, one, two].map(
          (w) => lstatSync(join(w.admin, "index"), { bigint: true }).mtimeNs,
        ),
      });
      const before = snapshot();
      const { forge, calls } = makeMergedForge("example/project", {
        feature: { head: attached.head },
      });
      const { rows } = await retire(
        fx.baseFlags(flags),
        true,
        fx.env,
        fx.baseOverrides({ forge, autoRetireEnabled: false }),
      );
      assert.deepEqual(
        rows.map((r) => r.path),
        selected.map((w) => w.target),
      );
      if (selector !== "branch") assert.deepEqual(calls, []);
      for (const row of rows) {
        assert.equal(row.reason, "eligible");
        assert.ok(row.next.includes("--apply " + flags.map(shellQuote).join(" ")), row.next);
      }
      assert.deepEqual(snapshot(), before);
      for (const w of [attached, one, two]) assert.ok(existsSync(join(w.target, ".git")));
    },
  );
}

void test("retire --branch leaves the existing advisory cache bytes unchanged", async (t) => {
  const fx = makeFixture(t);
  const attached = fx.addBranch("wt-adv-branch", "feature");
  const detached = fx.addDetached("wt-adv-detached");
  const userConfig = join(fx.configDir, "worktree.json");
  writeFileSync(userConfig, JSON.stringify({ retire: "auto", autoRetireEnabled: true }), {
    mode: 0o600,
  });
  const published = publishAdvisoryCache({
    commonBytes: utf8PathBytes(fx.common),
    eligiblePaths: [utf8PathBytes(detached.target)],
    minIdleHours: 1,
    completeUnfilteredRun: true,
    stateDir: fx.advisoryDir,
  });
  assert.equal(published.ok, true);
  const cachePath = advisoryCachePath(fx.advisoryDir, utf8PathBytes(fx.common));
  const before = readFileSync(cachePath);
  const { forge } = makeMergedForge("example/project", { feature: { head: attached.head } });

  const res = await retire(
    fx.baseFlags(["--apply", "--branch", "feature", "--user-config", userConfig]),
    true,
    fx.env,
    fx.baseOverrides({ forge }),
  );

  assert.equal(first(res.rows).verdict, "retired", first(res.rows).reason);
  assert.deepEqual(readFileSync(cachePath), before);
});

void test(
  "a non-UTF-8 peer worktree keeps every retire candidate and publishes none",
  { skip: process.platform !== "linux" },
  async (t) => {
    const fx = makeFixture(t);
    const clean = fx.addDetached("wt-clean");
    const userConfig = join(fx.configDir, "worktree.json");
    writeFileSync(userConfig, JSON.stringify({ retire: "auto", autoRetireEnabled: true }), {
      mode: 0o600,
    });
    // Node encodes argument strings as UTF-8, so the shell must build the raw bytes.
    execFileSync(
      "sh",
      ["-c", 'git worktree add -q --detach "$(printf "%s/peer-\\377\\376" "$1")"', "sh", fx.root],
      { cwd: fx.repo, env: { ...fx.env.env, AGENT_EVIDENCE_ROOT_WITHIN: fx.root } },
    );

    for (const flags of [
      fx.baseFlags(),
      fx.baseFlags(["--mode", "auto", "--user-config", userConfig]),
      fx.baseFlags(["--apply", "--path", clean.target]),
    ]) {
      const res = await retire(flags, true, fx.env, fx.baseOverrides());
      assert.equal(
        res.rows.find((row) => row.path === clean.target)?.reason,
        "unreadable-git-identity",
      );
      assert.ok(res.rows.every((row) => row.verdict === "keep"));
      assert.equal(existsSync(clean.target), true);
    }
    const cached = readAdvisoryCache({
      commonBytes: utf8PathBytes(fx.common),
      expectedMinIdleHours: 1,
      stateDir: fx.advisoryDir,
    });
    assert.equal(cached?.count, 0);
  },
);

void test("unfiltered retire publishes the default and explicit idle thresholds", async (t) => {
  const fx = makeFixture(t);
  fx.addDetached("wt-advisory-idle");
  const flags = fx.baseFlags();
  flags.splice(flags.indexOf("--min-idle-hours"), 2);
  const commonBytes = utf8PathBytes(fx.common);

  for (const minIdleHours of [undefined, 0, 1]) {
    const idleFlags = minIdleHours === undefined ? [] : ["--min-idle-hours", String(minIdleHours)];
    const expectedMinIdleHours = minIdleHours ?? 24;
    await retire([...flags, ...idleFlags], true, fx.env, fx.baseOverrides());

    const cached = readAdvisoryCache({
      commonBytes,
      expectedMinIdleHours,
      stateDir: fx.advisoryDir,
    });
    assert.equal(cached?.min_idle_hours, expectedMinIdleHours);
  }
});

// =========================================================================
// 11. WL-invalid-advisory-cache (retire never reads advisory cache, even FIFO / bad mode)
// =========================================================================
void test("WL-invalid-advisory-cache retire never reads FIFO or non-0600 advisory cache and replaces atomically on unfiltered run", async (t) => {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-adv-fifo");
  const cachePath = advisoryCachePath(fx.advisoryDir, utf8PathBytes(fx.common));
  execFileSync("mkfifo", ["-m", "0644", cachePath]);

  // Explicit --path retire must NOT open/hang on FIFO and must NOT overwrite it.
  const explicitRes = await retire(
    fx.baseFlags(["--apply", "--path", target]),
    true,
    fx.env,
    fx.baseOverrides(),
  );
  assert.equal(first(explicitRes.rows).verdict, "retired");
  assert.equal(lstatSync(cachePath).isFIFO(), true);

  // Complete unfiltered run atomically replaces FIFO with a valid 0600 schema v1 cache!
  const previewRes = await retire(fx.baseFlags(), true, fx.env, fx.baseOverrides());
  assert.ok(previewRes.rows.length >= 1);
  assert.equal(lstatSync(cachePath).isFile(), true);
  assert.equal(lstatSync(cachePath).mode & 0o7777, 0o600);
  const fresh = readAdvisoryCache({
    commonBytes: utf8PathBytes(fx.common),
    expectedMinIdleHours: 1,
    stateDir: fx.advisoryDir,
  });
  assert.ok(fresh !== undefined);
  assert.equal(fresh.count, 0);
});

void test("WL-invalid-advisory-cache unwritable advisory dir emits advisory-unavailable warning without changing exit 0", async (t) => {
  const fx = makeFixture(t);
  fx.addDetached("wt-adv-warn");
  chmodSync(fx.advisoryDir, 0o500);
  try {
    const res = await retire(fx.baseFlags(), true, fx.env, fx.baseOverrides());
    assert.equal(rowsError(res.rows.map((r) => ({ reason: r.reason, next: r.next }))), null);
    assert.equal(res.warnings.length, 1);
    assert.equal(first(res.warnings).code, "advisory-unavailable");
    assert.equal(readFileSync(join(fx.repo, "README.md"), "utf8"), "hello\n");
  } finally {
    chmodSync(fx.advisoryDir, 0o700);
  }
});

// =========================================================================
// rev662-r1 F3: WL-bulk-preview computes applyCmd AFTER scanOrphanJournal findings
// =========================================================================
void test("rev662-r1 F3: WL-bulk-preview excludes orphan recovery-required targets from applyCmd and preserves branch-1-intact", async (t) => {
  const fx = makeFixture(t);
  const wtB4 = fx.addDetached("wt-f3-b4");
  const wtB1 = fx.addDetached("wt-f3-b1");
  const wtClean = fx.addDetached("wt-f3-clean");

  // Branch 4 mismatched-pin dispatch on wtB4 -> recovery-required.
  const pinB4 = await captureCheckoutPins(utf8PathBytes(wtB4.target), utf8PathBytes(wtB4.admin));
  assert.equal(pinB4.ok, true);
  const dispB4 = createDispatchRecord({
    commonBytes: utf8PathBytes(fx.common),
    canonicalTargetBytes: utf8PathBytes(wtB4.target),
    rawTargetBytes: utf8PathBytes(wtB4.target),
    canonicalAdminBytes: utf8PathBytes(wtB4.admin),
    branch: null,
    headOid: fx.head,
    pins: { ...pinB4.pins, target: { ...pinB4.pins.target, ino: "999999999999" } },
  });
  assert.equal(writeDispatchRecord(fx.journalDir, dispB4).ok, true);

  // Branch 1 intact dispatch on wtB1 -> stays eligible for live Step 2.5 reconciliation.
  const pinB1 = await captureCheckoutPins(utf8PathBytes(wtB1.target), utf8PathBytes(wtB1.admin));
  assert.equal(pinB1.ok, true);
  const dispB1 = createDispatchRecord({
    commonBytes: utf8PathBytes(fx.common),
    canonicalTargetBytes: utf8PathBytes(wtB1.target),
    rawTargetBytes: utf8PathBytes(wtB1.target),
    canonicalAdminBytes: utf8PathBytes(wtB1.admin),
    branch: null,
    headOid: fx.head,
    pins: pinB1.pins,
  });
  assert.equal(writeDispatchRecord(fx.journalDir, dispB1).ok, true);

  const res = await retire(fx.baseFlags(), true, fx.env, fx.baseOverrides());
  const rowB4 = res.rows.find((r) => r.path === wtB4.target);
  const rowB1 = res.rows.find((r) => r.path === wtB1.target);
  const rowClean = res.rows.find((r) => r.path === wtClean.target);
  assert.ok(rowB4 !== undefined);
  assert.ok(rowB1 !== undefined);
  assert.ok(rowClean !== undefined);
  assert.equal(rowB4.verdict, "keep");
  assert.equal(rowB4.reason, "recovery-required");
  assert.equal(rowB1.verdict, "retire");
  assert.equal(rowClean.verdict, "retire");
  assert.equal(
    rowClean.next.includes(wtB4.target),
    false,
    "applyCmd must NOT include recovery-required target wtB4: " + rowClean.next,
  );
  assert.equal(rowClean.next.includes(wtClean.target), true);
  assert.equal(rowClean.next.includes(wtB1.target), true);
  assert.equal(rowB1.next, rowClean.next);
});

// =========================================================================
// rev662-r1 F4: incomplete WL-bulk-preview & partial --mode auto must NOT overwrite advisory cache
// =========================================================================
void test("rev662-r1 F4: incomplete bulk preview and partial --mode auto do not overwrite advisory cache", async (t) => {
  // 1. Incomplete WL-bulk-preview (unreadable mountinfo -> unknown-checkout-process) preserves existing cache.
  {
    const fx = makeFixture(t);
    const wt1 = fx.addDetached("wt-f4-prev");
    const pub = publishAdvisoryCache({
      commonBytes: utf8PathBytes(fx.common),
      eligiblePaths: [utf8PathBytes(wt1.target)],
      minIdleHours: 1,
      completeUnfilteredRun: true,
      stateDir: fx.advisoryDir,
    });
    assert.equal(pub.ok, true);
    let mountReads = 0;
    const brokenPM = createLinuxProcessMountProvider({
      readMountinfo: () => {
        mountReads++;
        throw new Error("EACCES");
      },
      processSource: () => ({ paths: [], complete: false, partial: true }),
    });
    const res = await retire(fx.baseFlags(), true, fx.env, {
      lockDir: fx.lockDir,
      journalDir: fx.journalDir,
      advisoryDir: fx.advisoryDir,
      seams: {
        ...platformSeams("linux"),
        processMount: { supported: true, create: () => brokenPM },
      },
    });
    assert.ok(mountReads > 0);
    const row = res.rows.find((r) => r.path === wt1.target);
    assert.equal(row?.reason, "unknown-checkout-process");
    const after = readAdvisoryCache({
      commonBytes: utf8PathBytes(fx.common),
      expectedMinIdleHours: 1,
      stateDir: fx.advisoryDir,
    });
    assert.equal(after?.count, 1, "incomplete bulk preview must not overwrite existing cache");
  }

  // 2. Incomplete WL-bulk-preview (corrupt invalid-journal finding) preserves existing cache.
  {
    const fx = makeFixture(t);
    const wt1 = fx.addDetached("wt-f4-jcorrupt");
    const pub = publishAdvisoryCache({
      commonBytes: utf8PathBytes(fx.common),
      eligiblePaths: [utf8PathBytes(wt1.target)],
      minIdleHours: 1,
      completeUnfilteredRun: true,
      stateDir: fx.advisoryDir,
    });
    assert.equal(pub.ok, true);
    const badJournal = dispatchRecordPath(
      fx.journalDir,
      utf8PathBytes(fx.common),
      utf8PathBytes(wt1.target),
    );
    mkdirSync(join(badJournal, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(badJournal, "{corrupt-json", { mode: 0o600 });
    await retire(fx.baseFlags(), true, fx.env, fx.baseOverrides());
    const after = readAdvisoryCache({
      commonBytes: utf8PathBytes(fx.common),
      expectedMinIdleHours: 1,
      stateDir: fx.advisoryDir,
    });
    assert.equal(after?.count, 1, "bulk preview with invalid-journal must not overwrite cache");
  }

  // 3. Partial unfiltered --mode auto (one candidate hits admission-timeout) does not publish/overwrite cache.
  {
    const fx = makeFixture(t);
    const wtA = fx.addDetached("wt-f4-auto-a");
    const wtB = fx.addDetached("wt-f4-auto-b");
    const userCfg = join(fx.configDir, "worktree.json");
    writeFileSync(userCfg, JSON.stringify({ retire: "auto", autoRetireEnabled: true }) + "\n", {
      mode: 0o600,
    });
    const pub = publishAdvisoryCache({
      commonBytes: utf8PathBytes(fx.common),
      eligiblePaths: [utf8PathBytes(wtB.target)],
      minIdleHours: 1,
      completeUnfilteredRun: true,
      stateDir: fx.advisoryDir,
    });
    assert.equal(pub.ok, true);

    const adm = createLinuxAdmissionProvider({ lockDir: fx.lockDir });
    const holdB = await adm.acquire(
      [pathAdmissionKey(fx.common, wtB.target), adminAdmissionKey(fx.common, wtB.admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(holdB);
    try {
      const res = await retire(
        fx.baseFlags(["--mode", "auto", "--user-config", userCfg]),
        true,
        fx.env,
        fx.baseOverrides({ admitBudgetMs: 60 }),
      );
      const rowA = res.rows.find((r) => r.path === wtA.target);
      const rowB = res.rows.find((r) => r.path === wtB.target);
      assert.equal(rowA?.verdict, "retired");
      assert.equal(rowB?.reason, "admission-timeout");
      const after = readAdvisoryCache({
        commonBytes: utf8PathBytes(fx.common),
        expectedMinIdleHours: 1,
        stateDir: fx.advisoryDir,
      });
      assert.equal(
        after?.count,
        1,
        "partial --mode auto with admission-timeout must not overwrite cache",
      );
    } finally {
      await adm.release(holdB);
    }
  }
});

void test("preview and unfiltered auto probe orphan admission through the platform", async (t) => {
  const fx = makeFixture(t);
  const { target, admin } = fx.addDetached("wt-probe");
  const pins = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
  assert.ok(pins.ok);
  const record = createDispatchRecord({
    commonBytes: utf8PathBytes(fx.common),
    canonicalTargetBytes: utf8PathBytes(target),
    rawTargetBytes: utf8PathBytes(target),
    canonicalAdminBytes: utf8PathBytes(admin),
    branch: null,
    headOid: fx.head,
    pins: pins.pins,
  });
  assert.ok(writeDispatchRecord(fx.journalDir, record).ok);
  fx.git(fx.repo, "worktree", "remove", target);
  const linux = platformSeams("linux");
  assert.ok(linux.admission.supported);
  const expected = {
    lockDir: fx.lockDir,
    keys: [pathAdmissionKey(fx.common, target), adminAdmissionKey(fx.common, admin)],
  };
  const probes: unknown[] = [];
  const overrides = fx.baseOverrides({
    autoRetireEnabled: true,
    seams: {
      ...linux,
      admission: {
        ...linux.admission,
        async probe(keys, options) {
          probes.push({ lockDir: options.lockDir, keys });
          return "busy";
        },
      },
      processMount: {
        supported: true,
        create() {
          assert.fail("explicit provider takes precedence");
        },
      },
    },
  });
  const preview = await retire(fx.baseFlags(), true, fx.env, overrides);
  assert.equal(preview.rows.find((row) => row.path === target)?.reason, "retirement-in-progress");
  assert.deepEqual(probes, [expected]);
  await retire(fx.baseFlags(["--mode", "auto"]), true, fx.env, overrides);
  assert.deepEqual(probes, [expected, expected]);
});
