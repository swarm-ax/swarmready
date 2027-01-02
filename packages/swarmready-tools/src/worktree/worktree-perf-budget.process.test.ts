import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { shellQuote } from "../shared/output.ts";
import { cliPath, idleProcessMount } from "../test/retire-e2e-fixture.ts";
import {
  execFileSync,
  lockFixtureRoot,
  restoreGitTemplate,
  testGitPath,
} from "../test/worktree-process.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";
import { retire, type RetireEnvironment, type RetireRuntimeOverrides } from "./retire.ts";

const repoTemplate = {
  commit: { message: "init", email: "test@localhost", files: { "README.md": "hello\n" } },
};
const remoteTemplate = { initArgs: ["--bare", "-b", "main"] };

const baseMountinfo = [
  "20 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
  "21 20 0:4 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
].join("\n");

const generousBudgets = {
  admitBudgetMs: 30_000,
  passBudgetMs: 30_000,
  finalBudgetMs: 30_000,
  sealBudgetMs: 30_000,
  commitBudgetMs: 30_000,
  postBudgetMs: 30_000,
};

function ageRecursive(dir: string, past: Date): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) ageRecursive(full, past);
    else utimesSync(full, past, past);
  }
  utimesSync(dir, past, past);
}

function ageTree(rootDir: string, adminDir: string, ageHours = 48): void {
  const past = new Date(Date.now() - ageHours * 3600 * 1000);
  ageRecursive(rootDir, past);
  ageRecursive(adminDir, past);
}

interface GitLogEntry {
  readonly cwd: string;
  readonly args: string;
}

function isTrustedRemoteGitCall(entry: GitLogEntry): boolean {
  return (
    entry.args.includes("for-each-ref") ||
    entry.args.includes("config --null --name-only --list") ||
    entry.args.includes("config --get-all remote.") ||
    entry.args.includes("remote get-url ") ||
    entry.args.includes("ls-remote ")
  );
}

function makeGitCounterBin(
  root: string,
  realGit: string,
  logPath: string,
): {
  readonly binDir: string;
  readonly readLog: () => GitLogEntry[];
  readonly reset: () => void;
} {
  const binDir = join(root, "git-counter-bin");
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(binDir, "git"),
    [
      "#!/bin/sh",
      'printf "%s\\t%s\\n" "$PWD" "$*" >> ' + shellQuote(logPath),
      "exec " + shellQuote(realGit) + ' "$@"',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  return {
    binDir,
    readLog: () => {
      if (!existsSync(logPath)) return [];
      return readFileSync(logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const tab = line.indexOf("\t");
          return tab < 0
            ? { cwd: "", args: line }
            : { cwd: line.slice(0, tab), args: line.slice(tab + 1) };
        });
    },
    reset: () => rmSync(logPath, { force: true }),
  };
}

function withPathPrefix<T>(prefix: string, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.PATH;
  process.env.PATH = prefix + ":" + (saved ?? "/usr/bin:/bin");
  return fn().finally(() => {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  });
}

function makeCountingProcessMount() {
  let scanCalls = 0;
  let processSourceCalls = 0;
  const inner = createLinuxProcessMountProvider({
    readMountinfo: () => baseMountinfo,
    processSource: () => {
      processSourceCalls += 1;
      return {
        paths: [],
        complete: true,
        partial: false,
        match: () => ({ active: false, exposed: false }),
      };
    },
  });
  const provider: typeof inner = {
    ...inner,
    async scanBatchWithSnapshot(candidates, allowlist, scanOptions) {
      scanCalls += 1;
      return inner.scanBatchWithSnapshot(candidates, allowlist, scanOptions);
    },
  };
  return {
    provider,
    getScanCount: () => scanCalls,
    getProcessSourceCalls: () => processSourceCalls,
  };
}

interface PerfFixture {
  readonly root: string;
  readonly remote: string;
  readonly repo: string;
  readonly common: string;
  readonly configDir: string;
  readonly env: RetireEnvironment;
  readonly detachedTargets: readonly string[];
  readonly attachedTargets: readonly string[];
  readonly baseFlags: (extra?: string[]) => string[];
  readonly baseOverrides: (extra?: Partial<RetireRuntimeOverrides>) => RetireRuntimeOverrides;
}

function makeFleetFixture(
  t: TestContext,
  detachedCount: number,
  attachedCount: number,
): PerfFixture {
  const root = realpathSync(mkdtempSync(join(lockFixtureRoot(), "wt-perf-budget-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, "origin.git");
  const repo = join(root, "repo");
  const lockDir = join(root, "locks");
  const journalDir = join(root, "journal");
  const advisoryDir = join(root, "state", "swarmready");
  const configDir = join(root, "config", "swarmready");
  const wtRoot = join(root, "fleet");
  mkdirSync(lockDir, { mode: 0o700 });
  mkdirSync(journalDir, { mode: 0o700 });
  mkdirSync(advisoryDir, { recursive: true, mode: 0o700 });
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(wtRoot, { mode: 0o700 });

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    AGENT_EVIDENCE_ROOT_WITHIN: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    XDG_STATE_HOME: join(root, "state"),
    XDG_CONFIG_HOME: join(root, "config"),
  };
  delete childEnv.SWARMREADY_NODE;

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, env: childEnv, encoding: "utf8" }).trim();

  restoreGitTemplate(remote, remoteTemplate);
  restoreGitTemplate(repo, repoTemplate);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "-u", "origin", "main");
  const common = realpathSync(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"));

  const detachedTargets: string[] = [];
  for (let i = 0; i < detachedCount; i++) {
    const name = "wt-det-" + String(i).padStart(2, "0");
    const wt = join(wtRoot, name);
    git(repo, "worktree", "add", "-q", "--detach", wt, "HEAD");
    const target = realpathSync(wt);
    const admin = join(common, "worktrees", name);
    ageTree(target, admin);
    detachedTargets.push(target);
  }

  const attachedTargets: string[] = [];
  for (let i = 0; i < attachedCount; i++) {
    const name = "wt-br-" + String(i).padStart(2, "0");
    const wt = join(wtRoot, name);
    git(repo, "worktree", "add", "-q", "-b", "topic/" + name, wt, "HEAD");
    const target = realpathSync(wt);
    const admin = join(common, "worktrees", name);
    ageTree(target, admin);
    attachedTargets.push(target);
  }

  const env: RetireEnvironment = {
    platform: "linux",
    runtime: { argv0: process.execPath, versions: { node: process.versions.node } },
    execPath: process.execPath,
    cwd: repo,
    script: cliPath,
    env: childEnv,
  };

  const baseFlags = (extra: string[] = []) => [
    "--repo-dir",
    repo,
    "--default-branch",
    "main",
    "--ownership",
    "none",
    "--min-idle-hours",
    "1",
    "--trusted-remote",
    "origin=" + remote,
    "--unknown-ignored-bytes",
    "1024",
    "--classify-command",
    "echo classify",
    "--export-command",
    "echo export",
    ...extra,
  ];

  const baseOverrides = (extra: Partial<RetireRuntimeOverrides> = {}): RetireRuntimeOverrides => ({
    processMount: idleProcessMount(),
    lockDir,
    journalDir,
    advisoryDir,
    ...generousBudgets,
    ...extra,
  });

  return {
    root,
    remote,
    repo,
    common,
    configDir,
    env,
    detachedTargets,
    attachedTargets,
    baseFlags,
    baseOverrides,
  };
}

void test("operation-budget regression guard across 65-worktree fleet preview, single-path preview, and single-path apply", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const fx = makeFleetFixture(t, 33, 32);
  const logPath = join(fx.root, "git-ops.log");
  const counter = makeGitCounterBin(fx.root, realGit, logPath);
  const target = fx.detachedTargets[0];
  assert.ok(target !== undefined, "expected at least one detached worktree");

  await t.test(
    "65-worktree fleet preview stays within rev-parse and process-scan budgets",
    async () => {
      counter.reset();
      const pm = makeCountingProcessMount();
      const result = await withPathPrefix(counter.binDir, () =>
        retire(
          fx.baseFlags(["--walk-budget-ms", "10000"]),
          true,
          fx.env,
          fx.baseOverrides({ processMount: pm.provider }),
        ),
      );
      const gitCalls = counter.readLog();
      const revParseCalls = gitCalls.filter((c) => c.args.includes("rev-parse"));
      const revParseGitDirCalls = gitCalls.filter((c) =>
        c.args.includes("rev-parse --absolute-git-dir"),
      );
      const worktreeListCalls = gitCalls.filter((c) => c.args.includes("worktree list"));
      const policyGitCalls = gitCalls.filter(
        (c) => c.args.includes("check-ref-format") || c.args.includes("show-ref"),
      );

      // 1 primary + 33 detached + 32 attached linked worktrees = 66 rows.
      assert.equal(result.rows.length, 66);
      // Exact measured: 2 rev-parse calls total (1 git-common-dir in discovery + 1 --absolute-git-dir
      // for primary checkout in Phase A; 0 on all 65 healthy linked worktrees in Phase A and Gate 40).
      assert.ok(
        revParseCalls.length <= 2,
        `expected <= 2 git rev-parse calls on 65-worktree fleet, got ${revParseCalls.length}`,
      );
      assert.ok(
        revParseGitDirCalls.length <= 1,
        `expected <= 1 git rev-parse --absolute-git-dir call (primary only), got ${revParseGitDirCalls.length}`,
      );
      assert.ok(
        worktreeListCalls.length <= 1,
        `expected <= 1 worktree list call in preview, got ${worktreeListCalls.length}`,
      );
      assert.equal(policyGitCalls.length, 0, "validPolicy fast-path must avoid git ref checks");
      assert.equal(pm.getScanCount(), 1, "expected exactly 1 processObservation scan");
      assert.equal(pm.getProcessSourceCalls(), 1, "expected exactly 1 processSource call");
    },
  );

  await t.test(
    "single-folder --path preview stays within git, worktree-list, and process-scan budgets",
    async () => {
      counter.reset();
      const pm = makeCountingProcessMount();
      const result = await withPathPrefix(counter.binDir, () =>
        retire(
          fx.baseFlags(["--path", target, "--walk-budget-ms", "10000"]),
          true,
          fx.env,
          fx.baseOverrides({ processMount: pm.provider }),
        ),
      );
      const gitCalls = counter.readLog();
      const localGitCalls = gitCalls.filter((c) => !isTrustedRemoteGitCall(c));
      const remoteGitCalls = gitCalls.filter(isTrustedRemoteGitCall);
      const lsRemoteCalls = gitCalls.filter((c) => c.args.includes("ls-remote "));
      const forEachRefCalls = gitCalls.filter((c) => c.args.includes("for-each-ref "));
      const worktreeListCalls = gitCalls.filter((c) => c.args.includes("worktree list"));
      const revParseGitDirCalls = gitCalls.filter((c) =>
        c.args.includes("rev-parse --absolute-git-dir"),
      );
      const policyGitCalls = gitCalls.filter(
        (c) => c.args.includes("check-ref-format") || c.args.includes("show-ref"),
      );

      assert.equal(result.rows.length, 1);
      assert.equal(result.rows[0]?.verdict, "retire", result.rows[0]?.reason);
      assert.equal(pm.getScanCount(), 1, "expected exactly 1 processObservation scan");
      assert.equal(pm.getProcessSourceCalls(), 1, "expected exactly 1 processSource call");
      assert.ok(
        worktreeListCalls.length <= 1,
        `expected <= 1 worktree list call, got ${worktreeListCalls.length}`,
      );
      assert.ok(
        revParseGitDirCalls.length <= 1,
        `expected <= 1 rev-parse --absolute-git-dir call, got ${revParseGitDirCalls.length}`,
      );
      assert.equal(policyGitCalls.length, 0, "validPolicy fast-path must avoid git ref checks");
      // Exact measured local git breakdown (7 calls):
      // 1. worktree list (deduplicated via preDiscovered)
      // 2. rev-parse --git-common-dir (deduplicated)
      // 3. cat-file --batch (coalesced repo-config)
      // 4. rev-parse --absolute-git-dir (Phase A primary only; Gate 40 verifyBatch = 0)
      // 5. config --get-regexp (treeConfig)
      // 6. status --porcelain (Gate 62 edits; Gate 61 index-state uses in-memory fast path; Gate 64 tree-walk is in-process)
      // 7. ls-files --others --ignored (Gate 80 ignored)
      assert.ok(
        localGitCalls.length <= 7,
        `expected <= 7 local git calls on clean detached --path preview, got ${localGitCalls.length}`,
      );
      // Exact measured total (14 calls): 7 local + 7 Gate 210 trusted-remote calls.
      assert.equal(
        remoteGitCalls.length,
        7,
        "preview must execute the full Gate 210 trusted-remote check (7 git calls)",
      );
      assert.equal(lsRemoteCalls.length, 1, "preview must execute 1 live ls-remote call");
      assert.equal(forEachRefCalls.length, 1, "preview must execute 1 for-each-ref call");
      assert.ok(
        gitCalls.length <= 14,
        `expected <= 14 total git calls on clean detached --path preview, got ${gitCalls.length}`,
      );
    },
  );

  await t.test(
    "single-folder --apply --path stays within git budget while keeping all safety scans live",
    async () => {
      counter.reset();
      const pm = makeCountingProcessMount();
      const sealEvents: string[] = [];
      const removeEvents: string[] = [];
      const userConfig = join(fx.configDir, "worktree.json");
      writeFileSync(
        userConfig,
        JSON.stringify({
          containerMountAllowlist: [
            { source: "/", destination: "/host", image: "prom/node-exporter", readOnly: true },
          ],
        }),
        { mode: 0o600 },
      );

      const result = await withPathPrefix(counter.binDir, () =>
        retire(
          fx.baseFlags([
            "--apply",
            "--path",
            target,
            "--user-config",
            userConfig,
            "--walk-budget-ms",
            "10000",
          ]),
          true,
          fx.env,
          fx.baseOverrides({
            processMount: pm.provider,
            onSealEvent: (event) => sealEvents.push(event),
            onRemoveEvent: (event) => {
              removeEvents.push(event);
            },
          }),
        ),
      );
      const gitCalls = counter.readLog();
      const localGitCalls = gitCalls.filter((c) => !isTrustedRemoteGitCall(c));
      const remoteGitCalls = gitCalls.filter(isTrustedRemoteGitCall);
      const lsRemoteCalls = gitCalls.filter((c) => c.args.includes("ls-remote "));
      const forEachRefCalls = gitCalls.filter((c) => c.args.includes("for-each-ref "));
      const sealRevParseCalls = gitCalls.filter(
        (c) =>
          c.args.includes("rev-parse") &&
          c.args.includes("--show-toplevel") &&
          c.args.includes("--absolute-git-dir") &&
          c.args.includes("--git-common-dir") &&
          c.args.includes("HEAD") &&
          c.args.includes("--symbolic-full-name"),
      );
      const worktreeListCalls = gitCalls.filter((c) => c.args.includes("worktree list"));
      const statusCalls = gitCalls.filter((c) => c.args.includes("status --porcelain"));
      const ignoredCalls = gitCalls.filter((c) => c.args.includes("ls-files --others --ignored"));

      assert.equal(result.rows.length, 1);
      assert.equal(result.rows[0]?.verdict, "retired", result.rows[0]?.reason);
      assert.equal(existsSync(target), false, "retired worktree must be removed");

      // Exact measured local git breakdown across apply (24 calls):
      // Step 1 (discovery + admission + pre-Step-3 repo-config): 5
      // Step 3 (evaluateEligibility): 7
      // Step 5 (revalidateCandidates): 7
      // Step 6 (sealCandidate: ls-tree + worktree list + live rev-parse): 3
      // Step 7 (removeCandidate: worktree remove + post worktree list): 2
      assert.ok(
        localGitCalls.length <= 24,
        `expected <= 24 local git calls on --apply --path, got ${localGitCalls.length}`,
      );
      // Exact measured total (38 calls): 24 local + 14 Gate 210 trusted-remote (7 in Step 3 + 7 in Step 5).
      assert.ok(
        gitCalls.length <= 38,
        `expected <= 38 total git calls on --apply --path, got ${gitCalls.length}`,
      );

      // Safety invariants must stay live across every apply step (never cached/skipped):
      // 4 independent processObservation scans: Step 3, Step 5, Step 6.0b (hasMountExceptions: true), Step 7.
      assert.equal(
        pm.getScanCount(),
        4,
        "expected 4 fresh process scans (Step 3, Step 5, Step 6.0b, Step 7)",
      );
      assert.equal(pm.getProcessSourceCalls(), 4, "expected 4 fresh processSource invocations");
      assert.equal(
        worktreeListCalls.length,
        5,
        "Step 1, Step 3, Step 5, Step 6.3, and Step 7 must each run fresh worktree list",
      );
      assert.equal(statusCalls.length, 2, "Step 3 and Step 5 must each run fresh Gate 62 edits");
      assert.equal(ignoredCalls.length, 2, "Step 3 and Step 5 must each run fresh Gate 80 ignored");
      assert.equal(
        remoteGitCalls.length,
        14,
        "Step 3 and Step 5 must each execute the full Gate 210 trusted-remote pass (7 git calls each)",
      );
      assert.equal(
        lsRemoteCalls.length,
        2,
        "Step 3 and Step 5 must each run an independent live ls-remote check",
      );
      assert.equal(
        forEachRefCalls.length,
        2,
        "Step 3 and Step 5 must each run an independent for-each-ref check",
      );
      assert.ok(sealEvents.includes("helper:6.0b-scan"), "Step 6.0b fresh scan must execute");
      assert.ok(sealEvents.includes("diff:6.0b-adopt"), "Step 6.0b mount diff must execute");
      assert.ok(sealEvents.includes("read:6.3-before"), "Step 6.3 pre-rev-parse read must execute");
      assert.ok(
        sealEvents.includes("helper:6.3-rev-parse"),
        "Step 6.3 live git rev-parse event must fire",
      );
      assert.equal(
        sealRevParseCalls.length,
        1,
        "Step 6.3 must execute 1 live git rev-parse (--show-toplevel --absolute-git-dir --git-common-dir HEAD --symbolic-full-name)",
      );
      assert.ok(sealEvents.includes("read:6.3-after"), "Step 6.3 post-rev-parse read must execute");
      assert.ok(removeEvents.includes("mutator:spawn"), "Step 7 removal mutator must execute");
      assert.ok(
        removeEvents.includes("post:worktree-list"),
        "Step 7 post-removal list must execute",
      );
      assert.ok(removeEvents.includes("post:lstat"), "Step 7 post-removal lstat must execute");
      assert.ok(
        removeEvents.includes("post:commit-terminal"),
        "Step 7 terminal commit must execute",
      );
      assert.ok(removeEvents.includes("post:release-locks"), "Step 7 lock release must execute");
    },
  );
});
