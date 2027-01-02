import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { shellQuote } from "../shared/output.ts";
import { ageTree, baseEnv, first, makeFixture } from "../test/retire-e2e-fixture.ts";
import {
  childProcess,
  execFileSync,
  persistentFixtureRoot,
  restoreGitTemplate,
  testGitPath,
  withTestGit,
} from "../test/worktree-process.ts";
import { schema as worktreeSchema } from "../tools/worktree.ts";
import { containerMounts } from "./containers.ts";
import { contract } from "./contract.ts";
import {
  adaptivePassBudgetMs,
  defaultPassBudgetMs,
  defaultProcessScanBudgetMs,
  evaluateEligibility,
} from "./eligibility.ts";
import { github, type Forge, type Observation } from "./forge.ts";
import { emptyOptions } from "./gate.ts";
import { gitProgram, requireProgram } from "./git-program.ts";
import { inspectGit, InspectionTimeoutError, inspectionTimeout } from "./git.ts";
import { identitySupervisorBudgetMs, lookupIdentities } from "./identity-batch.ts";
import {
  formatInventoryRowHuman,
  formatTimeoutDiagnostic,
  gateWaveSize,
  inventory,
  timeoutStages,
  type TimeoutStage,
} from "./inventory.ts";
import { utf8PathBytes } from "./journal.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";
import { captureCheckoutPins } from "./recovery.ts";
import { formatRetireRowHuman } from "./retire-run.ts";
import { retire, type RetireEnvironment, type RetireRuntimeOverrides } from "./retire.ts";
import { revalidateCandidates } from "./revalidation.ts";
import { createLinuxStallWitness, StalledWitnessError } from "./stall-witness.ts";

const baseMountinfo = [
  "20 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
  "21 20 0:4 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
].join("\n");

const repoTemplate = {
  commit: { message: "init", email: "test@localhost", files: { "README.md": "hello\n" } },
};
const remoteTemplate = { initArgs: ["--bare", "-b", "main"] };
const cliPath = join(import.meta.dirname, "../cli.ts");

interface ContainerSocketFixture {
  readonly socketPath: string;
  readonly counts: {
    list: number;
    inspect: number;
    volume: number;
    info: number;
  };
  reset(): void;
  close(): Promise<void>;
}

async function makeContainerSocketFixture(
  t: TestContext,
  containerCount = 16,
  uniqueVolumeCount = 8,
): Promise<ContainerSocketFixture> {
  // Keep Unix socket path short (< 108 bytes).
  const sockDir = realpathSync(mkdtempSync(join(tmpdir(), "sr-p6-sock-")));
  const dataRoot = join(sockDir, "docker-root");
  mkdirSync(dataRoot, { mode: 0o700 });
  const socketPath = join(sockDir, "docker.sock");
  const counts = { list: 0, inspect: 0, volume: 0, info: 0 };

  const containers = Array.from({ length: containerCount }, (_, i) => ({
    Id: "c" + String(i).padStart(4, "0"),
    Names: ["/svc-" + String(i)],
    Image: "alpine:3",
  }));

  const server: Server = createServer((req, res) => {
    const url = req.url ?? "";
    res.setHeader("content-type", "application/json");
    if (url === "/containers/json") {
      counts.list += 1;
      res.end(JSON.stringify(containers));
      return;
    }
    if (url === "/info") {
      counts.info += 1;
      res.end(JSON.stringify({ DockerRootDir: dataRoot }));
      return;
    }
    if (url.startsWith("/containers/") && url.endsWith("/json")) {
      counts.inspect += 1;
      const id = url.slice("/containers/".length, -"/json".length);
      const index = Number(id.slice(1));
      const volName = "vol-" + String(index % uniqueVolumeCount);
      res.end(
        JSON.stringify({
          Id: id,
          Name: "/svc-" + String(index),
          Mounts: [
            {
              Type: "volume",
              Name: volName,
              Destination: "/data",
              RW: true,
            },
          ],
        }),
      );
      return;
    }
    if (url.startsWith("/volumes/")) {
      counts.volume += 1;
      const volName = url.slice("/volumes/".length);
      res.end(
        JSON.stringify({
          Name: volName,
          Driver: "local",
          Options: null,
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => {
        rmSync(sockDir, { recursive: true, force: true });
        resolve();
      });
    });
  t.after(close);
  return {
    socketPath,
    counts,
    reset() {
      counts.list = 0;
      counts.inspect = 0;
      counts.volume = 0;
      counts.info = 0;
    },
    close,
  };
}

interface GitCounter {
  readonly binDir: string;
  readonly logPath: string;
  clear(): void;
  lines(): string[];
  summary(): {
    readonly total: number;
    readonly identityRevParse: number;
    readonly gate40RevParse: number;
    readonly revParseAdmin: number;
    readonly treeConfig: number;
    readonly config: number;
    readonly lsFilesStage: number;
    readonly lsFilesIgnored: number;
    readonly status: number;
    readonly forEachRefWorktree: number;
    readonly forEachRefContains: number;
    readonly revListStdin: number;
    readonly revListNoWalk: number;
    readonly revListNotRemotes: number;
  };
}

function makeGitCounter(root: string, realGit: string): GitCounter {
  const binDir = join(root, "git-counter-bin");
  const logPath = join(root, "git-calls.log");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(logPath, "");
  writeFileSync(
    join(binDir, "git"),
    [
      "#!/bin/sh",
      'printf "%s\\n" "$*" >> ' + shellQuote(logPath),
      "exec " + shellQuote(realGit) + ' "$@"',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  const readLines = () =>
    existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .split("\n")
          .filter((line) => line.length > 0)
      : [];
  return {
    binDir,
    logPath,
    clear() {
      writeFileSync(logPath, "");
    },
    lines: readLines,
    summary() {
      const all = readLines();
      let identityRevParse = 0;
      let gate40RevParse = 0;
      let revParseAdmin = 0;
      let treeConfig = 0;
      let config = 0;
      let lsFilesStage = 0;
      let lsFilesIgnored = 0;
      let status = 0;
      let forEachRefWorktree = 0;
      let forEachRefContains = 0;
      let revListStdin = 0;
      let revListNoWalk = 0;
      let revListNotRemotes = 0;
      for (const line of all) {
        if (line.includes("rev-parse --absolute-git-dir")) identityRevParse += 1;
        if (line.includes("--show-toplevel") && line.includes("--absolute-git-dir"))
          gate40RevParse += 1;
        if (line.includes("rev-parse") && line.includes("--absolute-git-dir")) revParseAdmin += 1;
        if (line.includes("config") && line.includes("--get-regexp")) treeConfig += 1;
        if (/(?:^|\s)config(?:\s|$)/u.test(line)) config += 1;
        if (line.includes("ls-files") && line.includes("--stage")) lsFilesStage += 1;
        if (line.includes("ls-files") && line.includes("--ignored")) lsFilesIgnored += 1;
        if (/(?:^|\s)status(?:\s|$)/u.test(line)) status += 1;
        if (line.includes("for-each-ref") && line.includes("refs/worktree/"))
          forEachRefWorktree += 1;
        if (line.includes("for-each-ref") && line.includes("--contains=")) forEachRefContains += 1;
        if (line.includes("rev-list") && line.includes("--stdin")) revListStdin += 1;
        if (line.includes("rev-list") && line.includes("--no-walk=unsorted")) revListNoWalk += 1;
        if (line.includes("rev-list") && line.includes("--not") && line.includes("--remotes"))
          revListNotRemotes += 1;
      }
      return {
        total: all.length,
        identityRevParse,
        gate40RevParse,
        revParseAdmin,
        treeConfig,
        config,
        lsFilesStage,
        lsFilesIgnored,
        status,
        forEachRefWorktree,
        forEachRefContains,
        revListStdin,
        revListNoWalk,
        revListNotRemotes,
      };
    },
  };
}

async function withPathPrefix<T>(binDir: string, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.PATH;
  process.env.PATH = binDir + (saved === undefined ? "" : ":" + saved);
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  }
}

interface PerfFleetFixture {
  readonly root: string;
  readonly remote: string;
  readonly repo: string;
  readonly common: string;
  readonly head: string;
  readonly lockDir: string;
  readonly journalDir: string;
  readonly advisoryDir: string;
  readonly ownershipConfigPath: string;
  readonly ownershipSnapshotPath: string;
  readonly attached: readonly {
    readonly target: string;
    readonly admin: string;
    readonly branch: string;
    readonly head: string;
  }[];
  readonly detached: readonly {
    readonly target: string;
    readonly admin: string;
    readonly head: string;
  }[];
  readonly allLinkedPaths: readonly string[];
  readonly env: RetireEnvironment;
  writeOwnershipSnapshot(observedAtMs: number): void;
  makeBatchedForge(nowFn?: () => number): {
    readonly forge: Forge;
    readonly calls: { lookup: number; lookupBranches: number; branchesQueried: number };
  };
  makeRemoteLookup(): {
    readonly remoteLookup: (cwd: string, args: string[], timeoutMs: number) => Promise<Buffer>;
    readonly calls: { count: number };
  };
  makeProcessMount(
    containerSocket: ContainerSocketFixture,
    monotonic?: () => number,
  ): {
    readonly processMount: ReturnType<typeof createLinuxProcessMountProvider>;
    readonly counts: { scans: number };
  };
  baseFlags(extra?: string[]): string[];
  baseOverrides(
    processMount: ReturnType<typeof createLinuxProcessMountProvider>,
    extra?: Partial<RetireRuntimeOverrides>,
  ): RetireRuntimeOverrides;
}

function makePerfFleetFixture(
  t: TestContext,
  realGit: string,
  attachedCount: number,
  detachedCount: number,
  claimDuplication = 5,
): PerfFleetFixture {
  const root = realpathSync(mkdtempSync(join(persistentFixtureRoot(), "sr-perf-budget-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, "origin.git");
  const repo = join(root, "repo");
  const lockDir = join(root, "locks");
  const journalDir = join(root, "journal");
  const advisoryDir = join(root, "state", "swarmready");
  const configDir = join(root, "config", "swarmready");
  mkdirSync(lockDir, { mode: 0o700 });
  mkdirSync(journalDir, { mode: 0o700 });
  mkdirSync(advisoryDir, { recursive: true, mode: 0o700 });
  mkdirSync(configDir, { recursive: true, mode: 0o700 });

  const runRealGit = (cwd: string, ...args: string[]): string =>
    execFileSync(realGit, args, {
      cwd,
      env: { ...baseEnv, AGENT_EVIDENCE_ROOT_WITHIN: root },
      encoding: "utf8",
    }).trim();

  restoreGitTemplate(remote, remoteTemplate);
  restoreGitTemplate(repo, repoTemplate);
  runRealGit(repo, "remote", "add", "origin", remote);
  runRealGit(repo, "push", "-q", "-u", "origin", "main");
  const baseHead = runRealGit(repo, "rev-parse", "HEAD");
  const common = realpathSync(
    runRealGit(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"),
  );

  // Create distinct published commits for detached worktrees so every detached
  // worktree has a unique commit reachable from refs/remotes/origin/main.
  const detachedCommits: string[] = [];
  for (let i = 0; i < detachedCount; i++) {
    writeFileSync(join(repo, "README.md"), "commit-" + String(i) + "\n");
    runRealGit(
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@localhost",
      "commit",
      "-q",
      "-am",
      "commit " + String(i),
    );
    detachedCommits.push(runRealGit(repo, "rev-parse", "HEAD"));
  }
  if (detachedCount > 0) runRealGit(repo, "push", "-q", "origin", "main");
  const head = runRealGit(repo, "rev-parse", "HEAD");

  const wtRoot = join(root, "wts");
  mkdirSync(wtRoot, { recursive: true });

  const attached: { target: string; admin: string; branch: string; head: string }[] = [];
  const branchNames: string[] = [];
  for (let i = 0; i < attachedCount; i++) {
    const branch = "topic-" + String(i).padStart(2, "0");
    const wt = join(wtRoot, "att-" + String(i).padStart(2, "0"));
    runRealGit(repo, "worktree", "add", "-q", "-b", branch, wt, head);
    const target = realpathSync(wt);
    const admin = realpathSync(join(common, "worktrees", "att-" + String(i).padStart(2, "0")));
    ageTree(target, admin);
    attached.push({ target, admin, branch, head });
    branchNames.push(branch);
  }
  if (branchNames.length > 0) {
    runRealGit(repo, "push", "-q", "origin", ...branchNames);
  }

  const detached: { target: string; admin: string; head: string }[] = [];
  for (let i = 0; i < detachedCount; i++) {
    const commit = detachedCommits[i] ?? baseHead;
    const wt = join(wtRoot, "det-" + String(i).padStart(2, "0"));
    runRealGit(repo, "worktree", "add", "-q", "--detach", wt, commit);
    const target = realpathSync(wt);
    const admin = realpathSync(join(common, "worktrees", "det-" + String(i).padStart(2, "0")));
    ageTree(target, admin);
    detached.push({ target, admin, head: commit });
  }

  // Ensure common/packed-refs is absent so P4a's empty worktree refs fast-path applies.
  assert.equal(existsSync(join(common, "packed-refs")), false);

  const allLinkedPaths = [...attached.map((a) => a.target), ...detached.map((d) => d.target)];
  // Pad unique claim paths to 40 when N < 40 (e.g. N = 10 invariance comparison)
  // so both N = 10 and N = 40 validate the exact same M = 200 claims over 40 unique paths.
  const claimPaths = [...allLinkedPaths];
  if (claimPaths.length < 40) {
    const padDir = join(root, "pad-claims");
    mkdirSync(padDir, { recursive: true });
    while (claimPaths.length < 40) {
      const p = join(padDir, "p-" + String(claimPaths.length).padStart(2, "0"));
      mkdirSync(p);
      claimPaths.push(realpathSync(p));
    }
  }

  const ownershipSnapshotPath = join(root, "ownership-snapshot.json");
  const ownershipConfigPath = join(root, "ownership-config.json");
  writeFileSync(
    ownershipConfigPath,
    JSON.stringify({
      repo: "github.com/org/perf-repo",
      requiredSources: ["harness"],
      maxAgeMs: 600_000,
      file: ownershipSnapshotPath,
    }),
  );

  const writeOwnershipSnapshot = (observedAtMs: number) => {
    const claims: { owner_ref: string; state: "clear"; path: string }[] = [];
    for (let copy = 0; copy < claimDuplication; copy++) {
      for (let i = 0; i < claimPaths.length; i++) {
        claims.push({
          owner_ref: "owner-" + String(copy) + "-" + String(i),
          state: "clear",
          path: claimPaths[i] as string,
        });
      }
    }
    writeFileSync(
      ownershipSnapshotPath,
      JSON.stringify({
        repo: "github.com/org/perf-repo",
        observed_at: new Date(observedAtMs).toISOString(),
        valid_until: new Date(observedAtMs + 600_000).toISOString(),
        complete: true,
        sources: [{ id: "harness", status: "ok" }],
        claims,
      }),
    );
  };
  writeOwnershipSnapshot(Date.now());

  const env: RetireEnvironment = {
    platform: "linux",
    runtime: { argv0: process.execPath, versions: { node: process.versions.node } },
    execPath: process.execPath,
    cwd: repo,
    script: cliPath,
    env: {
      ...baseEnv,
      XDG_STATE_HOME: join(root, "state"),
      XDG_CONFIG_HOME: join(root, "config"),
    },
  };

  const makeBatchedForge = (nowFn: () => number = Date.now) => {
    const calls = { lookup: 0, lookupBranches: 0, branchesQueried: 0 };
    const byBranch = new Map(attached.map((a, idx) => [a.branch, { head: a.head, num: idx + 1 }]));
    const obsFor = (branch: string): Observation => {
      const spec = byBranch.get(branch);
      const t = nowFn();
      if (spec === undefined) {
        return {
          pulls: [],
          complete: true,
          observedAt: t,
          expiresAt: t + 60_000,
          upstream: "present",
        };
      }
      return {
        pulls: [
          {
            number: spec.num,
            repository: "org/perf-repo",
            branch,
            state: "merged",
            head: spec.head,
            labels: [],
            labelsComplete: true,
          },
        ],
        complete: true,
        observedAt: t,
        expiresAt: t + 60_000,
        upstream: "present",
      };
    };
    const forge: Forge = {
      repository: "org/perf-repo",
      maxAgeMs: 60_000,
      now: nowFn,
      lookup(branch: string) {
        calls.lookup += 1;
        calls.branchesQueried += 1;
        return obsFor(branch);
      },
      lookupBranches(branches: readonly string[]) {
        // Mirror P5's 25-branch GraphQL batching ceiling.
        const batches = Math.max(1, Math.ceil(branches.length / 25));
        calls.lookupBranches += batches;
        calls.branchesQueried += branches.length;
        const map = new Map<string, Observation>();
        for (const branch of branches) map.set(branch, obsFor(branch));
        return map;
      },
    };
    return { forge, calls };
  };

  const makeRemoteLookup = () => {
    const calls = { count: 0 };
    const remoteLookup = (_cwd: string, args: string[], _timeoutMs: number): Promise<Buffer> => {
      calls.count += 1;
      const sepIdx = args.indexOf("--");
      const patterns = sepIdx >= 0 ? args.slice(sepIdx + 2) : [];
      const lines: string[] = [];
      for (const pattern of patterns) {
        if (pattern === "refs/heads/main") {
          lines.push(head + "\trefs/heads/main");
        } else if (pattern.startsWith("refs/heads/")) {
          const branch = pattern.slice("refs/heads/".length);
          const found = attached.find((a) => a.branch === branch);
          if (found !== undefined) lines.push(found.head + "\t" + pattern);
        }
      }
      return Promise.resolve(Buffer.from(lines.join("\n") + (lines.length ? "\n" : ""), "utf8"));
    };
    return { remoteLookup, calls };
  };

  const makeProcessMount = (
    containerSocket: ContainerSocketFixture,
    monotonic: () => number = () => performance.now(),
  ) => {
    const counts = { scans: 0 };
    const base = createLinuxProcessMountProvider({
      readMountinfo: () => baseMountinfo,
      processSource: () => ({
        paths: [],
        complete: true,
        partial: false,
        match: () => ({ active: false, exposed: false }),
      }),
      monotonic,
    });
    const processMount: ReturnType<typeof createLinuxProcessMountProvider> = {
      ...base,
      async scanBatchWithSnapshot(candidates, allowlist, scanOptions) {
        counts.scans += 1;
        // Exercise real P2 container socket querying against 16 simulated containers / 8 volumes.
        const matcher = await containerMounts([containerSocket.socketPath]);
        const targetList = candidates
          .map((c) => c.target)
          .filter((p): p is string => p !== undefined);
        assert.equal(matcher.matches(targetList).length, 0);
        return base.scanBatchWithSnapshot(candidates, allowlist, scanOptions);
      },
    };
    return { processMount, counts };
  };

  const baseFlags = (extra: string[] = []) => [
    "--repo-dir",
    repo,
    "--default-branch",
    "main",
    "--ownership",
    ownershipConfigPath,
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

  const baseOverrides = (
    processMount: ReturnType<typeof createLinuxProcessMountProvider>,
    extra: Partial<RetireRuntimeOverrides> = {},
  ): RetireRuntimeOverrides => ({
    processMount,
    lockDir,
    journalDir,
    advisoryDir,
    ...extra,
  });

  return {
    root,
    remote,
    repo,
    common,
    head,
    lockDir,
    journalDir,
    advisoryDir,
    ownershipConfigPath,
    ownershipSnapshotPath,
    attached,
    detached,
    allLinkedPaths,
    env,
    writeOwnershipSnapshot,
    makeBatchedForge,
    makeRemoteLookup,
    makeProcessMount,
    baseFlags,
    baseOverrides,
  };
}

// =========================================================================
// 1. Stage-aware adaptivePassBudgetMs() & explicit override enforcement
// =========================================================================
void test("adaptivePassBudgetMs scales explicitly by stage and honors explicit passBudgetMs overrides", async (t) => {
  // Base + identity (P3 worker scaling) + ownership (command + pending PRs) +
  // processScan (4000 ms) + gateWaves (waveSize 12) + forgeBatches (25/batch) + remoteLookups.
  const fullFleet = adaptivePassBudgetMs({
    identityBatches: 18,
    identityEntries: 1096,
    ownershipMode: "command",
    ownershipTimeoutMs: 60_000,
    ownershipHasPendingPrs: true,
    activeCount: 40,
    walkBudgetMs: 1_000,
    hasForge: true,
    uniqueAttachedBranches: 40,
    trustedRemoteCount: 1,
    remoteReachability: "trusted-remote",
    branchPublication: "remote-reachable",
    lookupTimeoutMs: 15_000,
  });
  const expectedWaves = Math.ceil(40 / gateWaveSize);
  const expectedForgeBatches = Math.ceil(40 / 25);
  assert.equal(
    fullFleet,
    defaultPassBudgetMs +
      18 * 46_000 + // ceil(1096/18)=61 -> min(45000, 61*1500) + 1000 headroom
      60_000 +
      15_000 + // ownership command + pending PR lookup
      defaultProcessScanBudgetMs +
      expectedWaves * (2 * inspectionTimeout + 1_000) +
      expectedForgeBatches * 15_000 +
      2 * 15_000, // 1 trusted remote + 1 origin publication lookup
  );

  // Small repo file ownership: 2 entries -> min worker floor 5000ms + 1000ms headroom = 6000ms, file -> inspectionTimeout.
  const fileOwnership = adaptivePassBudgetMs({
    identityBatches: 1,
    identityEntries: 2,
    ownershipMode: "file",
    activeCount: 1,
    hasForge: false,
    uniqueAttachedBranches: 0,
    trustedRemoteCount: 0,
    remoteReachability: "local-tracking",
  });
  assert.equal(
    fileOwnership,
    defaultPassBudgetMs +
      6_000 +
      inspectionTimeout +
      defaultProcessScanBudgetMs +
      (2 * inspectionTimeout + 1_000),
  );

  // F2: Pending PR lookup budget scales by Math.ceil(pendingPrCount / 50) * lookupTimeoutMs.
  const basePendingBudget = adaptivePassBudgetMs({
    identityBatches: 1,
    ownershipMode: "file",
    activeCount: 0,
    hasForge: true,
    uniqueAttachedBranches: 0,
    trustedRemoteCount: 0,
    lookupTimeoutMs: 15_000,
  });
  const pending50 = adaptivePassBudgetMs({
    identityBatches: 1,
    ownershipMode: "file",
    ownershipPendingPrCount: 50,
    activeCount: 0,
    hasForge: true,
    uniqueAttachedBranches: 0,
    trustedRemoteCount: 0,
    lookupTimeoutMs: 15_000,
  });
  const pending51 = adaptivePassBudgetMs({
    identityBatches: 1,
    ownershipMode: "file",
    ownershipPendingPrCount: 51,
    activeCount: 0,
    hasForge: true,
    uniqueAttachedBranches: 0,
    trustedRemoteCount: 0,
    lookupTimeoutMs: 15_000,
  });
  const pending101 = adaptivePassBudgetMs({
    identityBatches: 1,
    ownershipMode: "file",
    ownershipPendingPrCount: 101,
    activeCount: 0,
    hasForge: true,
    uniqueAttachedBranches: 0,
    trustedRemoteCount: 0,
    lookupTimeoutMs: 15_000,
  });
  assert.equal(pending50 - basePendingBudget, 15_000, "50 PRs = 1 batch of 50");
  assert.equal(pending51 - basePendingBudget, 30_000, "51 PRs = 2 batches of 50");
  assert.equal(pending101 - basePendingBudget, 45_000, "101 PRs = 3 batches of 50");

  // F3: Positive overflow / Infinity summands saturate to maxAdaptiveBudgetMs (2_147_483_647).
  assert.equal(
    adaptivePassBudgetMs({
      identityBatches: 1,
      activeCount: 12,
      walkBudgetMs: 1e308,
      hasForge: false,
      uniqueAttachedBranches: 0,
      trustedRemoteCount: 0,
    }),
    2_147_483_647,
  );
  assert.equal(
    adaptivePassBudgetMs({
      identityBatches: 1,
      activeCount: 13,
      walkBudgetMs: 1e308,
      hasForge: false,
      uniqueAttachedBranches: 0,
      trustedRemoteCount: 0,
    }),
    2_147_483_647,
  );
  assert.equal(
    adaptivePassBudgetMs({
      identityBatches: 1,
      ownershipMode: "file",
      ownershipPendingPrCount: 1e308,
      activeCount: 0,
      hasForge: true,
      uniqueAttachedBranches: 0,
      trustedRemoteCount: 0,
      lookupTimeoutMs: 15_000,
    }),
    2_147_483_647,
  );

  // Verify live evaluateEligibility: slow ownership.command (15 s with timeoutMs=60 s)
  // succeeds under adaptivePassBudgetMs on --path <1>, while explicit passBudgetMs=5000 fails closed.
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-slow-own");
  const snapPath = join(fx.root, "own-snap.json");
  const cfgPath = join(fx.root, "own-cfg.json");
  const now = Date.now();
  const snapBody = JSON.stringify({
    repo: "github.com/org/slow-own",
    observed_at: new Date(now).toISOString(),
    valid_until: new Date(now + 600_000).toISOString(),
    complete: true,
    sources: [{ id: "harness", status: "ok" }],
    claims: [{ owner_ref: "o1", state: "clear", path: target }],
  });
  writeFileSync(snapPath, snapBody);
  const producer = join(fx.root, "producer.sh");
  writeFileSync(producer, "#!/bin/sh\ncat " + shellQuote(snapPath) + "\n", { mode: 0o700 });
  writeFileSync(
    cfgPath,
    JSON.stringify({
      repo: "github.com/org/slow-own",
      requiredSources: ["harness"],
      maxAgeMs: 600_000,
      command: [producer],
      timeoutMs: 60_000,
    }),
  );

  const witnessDir = join(fx.root, "budget-witness");
  mkdirSync(witnessDir, { mode: 0o700 });
  const witness = createLinuxStallWitness({ witnessDir });

  // Simulate 15 s elapsed during ownership adapter: adaptive budget covers 60 s command timeout.
  await withTestGit(async () => {
    let adaptiveClock = 1000;
    const adaptiveRes = await evaluateEligibility({
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: cfgPath,
      minIdleHours: 1,
      remoteReachability: "local-tracking",
      now: () => now,
      monotonic: () => adaptiveClock,
      stallWitness: witness,
      processMount: fx.baseOverrides().processMount,
      selectedTarget: target,
      onOutside: (op) => {
        if (op === "paths") adaptiveClock += 15_000;
      },
    });
    const adaptiveCand = adaptiveRes.candidates.find((c) => c.target === target);
    assert.equal(adaptiveCand?.decision.verdict, "pass");
    assert.ok(adaptiveRes.deadlineMs >= 1000 + 60_000);

    // Same 15 s delay with explicit passBudgetMs: 5000 MUST NOT expand and MUST fail closed.
    let explicitClock = 1000;
    const explicitRes = await evaluateEligibility({
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: cfgPath,
      minIdleHours: 1,
      remoteReachability: "local-tracking",
      passBudgetMs: 5_000,
      now: () => now,
      monotonic: () => explicitClock,
      stallWitness: witness,
      processMount: fx.baseOverrides().processMount,
      selectedTarget: target,
      onOutside: (op) => {
        if (op === "paths") explicitClock += 15_000;
      },
    });
    assert.equal(explicitRes.deadlineMs, 6_000);
    const explicitCand = explicitRes.candidates.find((c) => c.target === target);
    assert.ok(explicitCand !== undefined && explicitCand.decision.verdict === "keep");
    assert.equal(explicitCand.decision.reason, "inspection-timeout");
    assert.equal(explicitCand.decision.diagnostic, "timeout: ownership-realpath (15000ms/5000ms)");

    // Explicit deadlineMs during ownership-adapter reports ownership-adapter stage.
    let adapterClock = 1000;
    const adapterRes = await evaluateEligibility({
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: cfgPath,
      minIdleHours: 1,
      remoteReachability: "local-tracking",
      deadlineMs: 6_000,
      now: () => now,
      monotonic: () => adapterClock,
      stallWitness: witness,
      processMount: fx.baseOverrides().processMount,
      selectedTarget: target,
      onOutside: (op) => {
        if (op === "record") adapterClock += 6_000;
      },
    });
    assert.equal(adapterRes.deadlineMs, 6_000);
    const adapterCand = adapterRes.candidates.find((c) => c.target === target);
    assert.ok(adapterCand !== undefined && adapterCand.decision.verdict === "keep");
    assert.equal(adapterCand.decision.reason, "inspection-timeout");
    assert.equal(adapterCand.decision.diagnostic, "timeout: ownership-adapter (6000ms/5000ms)");
  });
});

// =========================================================================
// 2. Closed stage diagnostics, schema/contract invariants, & human formatting
// =========================================================================
void test("inspection-timeout reports closed stage diagnostics without altering reason, contract, schema, or non-timeout rows", async (t) => {
  // 0 B added to worktree.schema (< 1024 B) and contract().reasons untouched.
  const schemaBytes = Buffer.byteLength(JSON.stringify(worktreeSchema), "utf8");
  assert.ok(schemaBytes < 1024, "worktree.schema must stay < 1024 B, got " + String(schemaBytes));
  const c = contract();
  assert.ok(c.reasons.includes("inspection-timeout"));
  for (const stage of timeoutStages) {
    assert.equal(c.reasons.includes(stage), false, "stage must never enter contract().reasons");
  }

  // Human formatting helper tests + sanitization.
  const sampleDiag = formatTimeoutDiagnostic("ownership-pr-lookup", 1234.6, 5000);
  assert.equal(sampleDiag, "timeout: ownership-pr-lookup (1235ms/5000ms)");
  const invLine = formatInventoryRowHuman({
    id: "wt-1",
    path: "/tmp/wt-1",
    head: "a".repeat(40),
    branch: null,
    ownership: "none",
    verdict: "keep",
    reason: "inspection-timeout",
    next: "swarmready worktree inventory",
    diagnostic: sampleDiag,
  });
  assert.ok(invLine.endsWith(" # timeout: ownership-pr-lookup (1235ms/5000ms)"), invLine);
  const invNonTimeoutLine = formatInventoryRowHuman({
    id: "wt-1",
    path: "/tmp/wt-1",
    head: "a".repeat(40),
    branch: null,
    ownership: "none",
    verdict: "keep",
    reason: "tracked-edits",
    next: "git status",
  });
  assert.equal(invNonTimeoutLine.includes("# timeout:"), false);

  const retireLine = formatRetireRowHuman({
    id: "wt-1",
    verdict: "keep",
    reason: "inspection-timeout",
    ownership: "none",
    next: "swarmready worktree retire --apply --path /tmp/wt-1 --json",
    diagnostic: sampleDiag,
  });
  assert.ok(retireLine.endsWith(" # timeout: ownership-pr-lookup (1235ms/5000ms)"), retireLine);
  assert.equal(retireLine.includes("diagnostic="), false);

  // Control characters / userinfo are sanitized out of human comment output.
  const unsafeRetireLine = formatRetireRowHuman({
    id: "wt-1",
    verdict: "keep",
    reason: "inspection-timeout",
    next: "retry",
    diagnostic: "timeout: repo-config https://user:secret@localhost\n(10ms/5000ms)",
  });
  assert.equal(unsafeRetireLine.includes("secret"), false);
  assert.equal(unsafeRetireLine.includes("\n"), false);

  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-diag");
  const witnessDir = join(fx.root, "diag-witness");
  mkdirSync(witnessDir, { mode: 0o700 });
  const witness = createLinuxStallWitness({ witnessDir });

  // Non-timeout failures omit `diagnostic` completely.
  const cleanRows = await inventory({
    ...emptyOptions(fx.repo, fx.repo),
    defaultBranch: "main",
    ownership: "none",
    remoteReachability: "local-tracking",
    processes: () => ({ paths: [], complete: true, partial: false }),
  });
  const primaryRow = cleanRows.find((r) => r.path === fx.repo);
  assert.ok(primaryRow !== undefined);
  assert.equal(primaryRow.reason, "primary-checkout");
  assert.equal(Object.hasOwn(primaryRow, "diagnostic"), false);

  // Stage: repo-config timeout in inventory & evaluateEligibility.
  const repoConfigRows = await inventory(
    {
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: "none",
      processes: () => ({ paths: [], complete: true, partial: false }),
    },
    (_cwd, args) => {
      if (args.includes("rev-parse") && args.includes("--git-common-dir")) {
        return Promise.resolve(Buffer.from(fx.common + "\n"));
      }
      if (args.includes("worktree") && args.includes("list")) {
        return Promise.resolve(
          Buffer.from(
            execFileSync("git", ["-C", fx.repo, "worktree", "list", "--porcelain", "-z"], {
              env: { ...baseEnv, AGENT_EVIDENCE_ROOT_WITHIN: fx.root },
            }),
          ),
        );
      }
      return Promise.reject(new InspectionTimeoutError("simulated repo-config timeout"));
    },
  );
  assert.ok(repoConfigRows.length > 0);
  for (const row of repoConfigRows) {
    assert.equal(row.reason, "inspection-timeout");
    assert.match(row.diagnostic ?? "", /^timeout: repo-config \(\d+ms\/\d+ms\)$/u);
  }

  // Stage: identity-batch timeout in inventory.
  const idBatchRows = await inventory({
    ...emptyOptions(fx.repo, fx.repo),
    defaultBranch: "main",
    ownership: "none",
    processes: () => ({ paths: [], complete: true, partial: false }),
    identityLookup: () => Promise.reject(new InspectionTimeoutError("identity timeout")),
  });
  const idBatchRow = idBatchRows.find((r) => r.path === target);
  assert.ok(idBatchRow !== undefined);
  assert.equal(idBatchRow.reason, "inspection-timeout");
  assert.match(idBatchRow.diagnostic ?? "", /^timeout: identity-batch \(\d+ms\/\d+ms\)$/u);

  // Stage: ownership-pr-lookup timeout in evaluateEligibility.
  const snapPath = join(fx.root, "pr-snap.json");
  const cfgPath = join(fx.root, "pr-cfg.json");
  const now = Date.now();
  writeFileSync(
    snapPath,
    JSON.stringify({
      repo: "github.com/org/pr-diag",
      observed_at: new Date(now).toISOString(),
      valid_until: new Date(now + 600_000).toISOString(),
      complete: true,
      sources: [{ id: "harness", status: "ok" }],
      claims: [
        {
          owner_ref: "pr-7",
          state: "active",
          pr: { forge: "github", repo: "github.com/org/pr-diag", id: 7 },
        },
      ],
    }),
  );
  writeFileSync(
    cfgPath,
    JSON.stringify({
      repo: "github.com/org/pr-diag",
      requiredSources: ["harness"],
      maxAgeMs: 600_000,
      file: snapPath,
    }),
  );
  let prClock = 0;
  const prForge = github(
    "org/pr-diag",
    100,
    60_000,
    () => now,
    () => {
      prClock = 12_000;
      return Promise.resolve(
        JSON.stringify({
          data: {
            repository: {
              p0: {
                number: 7,
                state: "OPEN",
                headRefName: "other",
                headRefOid: "b".repeat(40),
                headRepository: { nameWithOwner: "org/pr-diag" },
                labels: { nodes: [], pageInfo: { hasNextPage: false } },
              },
            },
          },
        }),
      );
    },
  );
  const baseMount = fx.baseOverrides().processMount;
  assert.ok(baseMount !== undefined);
  await withTestGit(async () => {
    const prElig = await evaluateEligibility({
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: cfgPath,
      forge: prForge,
      passBudgetMs: 10_000,
      now: () => now,
      monotonic: () => prClock,
      stallWitness: witness,
      processMount: baseMount,
      selectedTarget: target,
    });
    const prCand = prElig.candidates.find((c) => c.target === target);
    assert.ok(prCand !== undefined && prCand.decision.verdict === "keep");
    assert.equal(prCand.decision.reason, "inspection-timeout");
    assert.equal(prCand.decision.diagnostic, "timeout: ownership-pr-lookup (12000ms/10000ms)");

    // Stage: process-scan timeout via StalledWitnessError inside Gate 55.
    const procElig = await evaluateEligibility({
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: "none",
      remoteReachability: "local-tracking",
      passBudgetMs: 5000,
      monotonic: () => 500,
      stallWitness: witness,
      selectedTarget: target,
      processMount: {
        ...baseMount,
        scanBatchWithSnapshot: () =>
          Promise.reject(new StalledWitnessError("proc", "/tmp/stalled.lock", "fuser -v")),
      },
    });
    const procCand = procElig.candidates.find((c) => c.target === target);
    assert.ok(procCand !== undefined && procCand.decision.verdict === "keep");
    assert.equal(procCand.decision.reason, "inspection-timeout");
    assert.match(procCand.decision.diagnostic ?? "", /^timeout: process-scan \(\d+ms\/5000ms\)$/u);

    // Stage: gate-40-git-identity timeout inside Gate 40 verifyBatch (--show-toplevel).
    const realGit = (await testGitPath()) ?? assert.fail("Git is required");
    const gate40Elig = await evaluateEligibility({
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: "none",
      minIdleHours: 1,
      remoteReachability: "local-tracking",
      passBudgetMs: 3000,
      monotonic: () => 500,
      stallWitness: witness,
      processMount: baseMount,
      selectedTarget: target,
      runner: (cwd, args) => {
        if (args.includes("--show-toplevel") && args.includes("--absolute-git-dir")) {
          return Promise.reject(new InspectionTimeoutError("gate-40 timeout"));
        }
        return Promise.resolve(
          execFileSync(realGit, args, {
            cwd,
            env: { ...baseEnv, AGENT_EVIDENCE_ROOT_WITHIN: fx.root },
            stdio: ["ignore", "pipe", "pipe"],
          }),
        );
      },
    });
    const gate40Cand = gate40Elig.candidates.find((c) => c.target === target);
    assert.ok(gate40Cand !== undefined && gate40Cand.decision.verdict === "keep");
    assert.equal(gate40Cand.decision.reason, "inspection-timeout");
    assert.match(
      gate40Cand.decision.diagnostic ?? "",
      /^timeout: gate-40-git-identity \(\d+ms\/3000ms\)$/u,
    );

    // Stage: step5-peer-git-snapshot when monotonic deadline expires right at peer snapshot capture.
    // Anchor expiry deterministically after Gate 210's final `for-each-ref refs/remotes/` completes
    // (wt-diag is at origin/main tip so P4b fast-paths without rev-list; 1st monotonic() after
    // Gate 210 = gateVerdicts end check, 2nd = eligibility post-gate check, 3rd = remainingTimeout()
    // at step5-peer-git-snapshot).
    let seenFinalGate = false;
    let ticksAfterFinalGate = 0;
    const snapElig = await evaluateEligibility({
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: "none",
      minIdleHours: 1,
      remoteReachability: "local-tracking",
      capturePeerGitBaseline: true,
      passBudgetMs: 10_000,
      monotonic: () => {
        if (seenFinalGate) {
          ticksAfterFinalGate += 1;
          if (ticksAfterFinalGate >= 3) return 15_000;
        }
        return 0;
      },
      runner: async (cwd, args, ceiling) => {
        const out = await inspectGit(requireProgram(gitProgram()), cwd, args, ceiling);
        if (args.includes("for-each-ref") && args.includes("refs/remotes/")) {
          seenFinalGate = true;
        }
        return out;
      },
      stallWitness: witness,
      processMount: baseMount,
      selectedTarget: target,
    });
    assert.equal(
      seenFinalGate,
      true,
      "Gate 210 refs/remotes/ must run before step5 snapshot expiry",
    );
    const snapCand = snapElig.candidates.find((c) => c.target === target);
    assert.ok(snapCand !== undefined && snapCand.decision.verdict === "keep");
    assert.equal(snapCand.decision.reason, "inspection-timeout");
    assert.equal(
      snapCand.decision.diagnostic,
      "timeout: step5-peer-git-snapshot (15000ms/10000ms)",
    );
  });

  // Trigger step6.0-seal and step6.3-peer-drift stage diagnostics via retire --apply.
  const sealCases: readonly {
    readonly triggerEvent: string;
    readonly expectedStage: TimeoutStage;
    readonly name: string;
  }[] = [
    { triggerEvent: "diff:6.0a", expectedStage: "step6.0-seal", name: "wt-seal-60" },
    { triggerEvent: "helper:6.3-list", expectedStage: "step6.3-peer-drift", name: "wt-seal-63" },
  ];
  for (const sc of sealCases) {
    const wt = fx.addDetached(sc.name);
    let sealClock = 1000;
    const flags = fx.baseFlags([
      "--apply",
      "--path",
      wt.target,
      "--remote-reachability",
      "local-tracking",
    ]);
    const tIdx = flags.indexOf("--trusted-remote");
    if (tIdx >= 0) flags.splice(tIdx, 2);
    const res = await retire(
      flags,
      true,
      fx.env,
      fx.baseOverrides({
        sealBudgetMs: 2000,
        monotonic: () => sealClock,
        onSealEvent: (event) => {
          if (event === sc.triggerEvent) sealClock += 3000;
        },
      }),
    );
    const row = first(res.rows, sc.name);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "inspection-timeout");
    assert.equal(
      row.diagnostic,
      "timeout: " + sc.expectedStage + " (3000ms/2000ms)",
      sc.name + " diagnostic mismatch",
    );
  }

  // F4: Stage `discovery` timeout in retire() emits real elapsed/budget diagnostic.
  {
    let discoveryClock = 1000;
    const discFlags = fx.baseFlags(["--path", target, "--remote-reachability", "local-tracking"]);
    const tIdx = discFlags.indexOf("--trusted-remote");
    if (tIdx >= 0) discFlags.splice(tIdx, 2);
    const discRes = await retire(
      discFlags,
      true,
      fx.env,
      fx.baseOverrides({
        monotonic: () => discoveryClock,
        runner: () => {
          discoveryClock += 6000;
          return Promise.reject(new InspectionTimeoutError("discovery runner timed out"));
        },
      }),
    );
    const discRow = first(discRes.rows, "discovery timeout row");
    assert.equal(discRow.verdict, "keep");
    assert.equal(discRow.reason, "inspection-timeout");
    assert.equal(discRow.diagnostic, "timeout: discovery (6000ms/5000ms)");
  }

  // F4: revalidateCandidates emits stage + real elapsed/budget diagnostics on pin capture
  // timeout (gate-40-git-identity) and on deadline exhaustion before pin capture
  // (step5-peer-git-snapshot).
  {
    const wtReval = fx.addDetached("wt-reval-diag");
    const captured = await captureCheckoutPins(
      utf8PathBytes(wtReval.target),
      utf8PathBytes(wtReval.admin),
    );
    assert.equal(captured.ok, true);
    const expectedPinsByTarget = new Map([[wtReval.target, captured.pins]]);

    await withTestGit(async () => {
      let pinClock = 1000;
      const pinRes = await revalidateCandidates({
        ...emptyOptions(fx.repo, fx.repo),
        defaultBranch: "main",
        ownership: "none",
        minIdleHours: 1,
        remoteReachability: "local-tracking",
        releasedAt: 0,
        expectedPinsByTarget,
        passBudgetMs: 5000,
        monotonic: () => pinClock,
        stallWitness: witness,
        processMount: baseMount,
        selectedTarget: wtReval.target,
        lstatBatch: () => {
          pinClock += 1200;
          return Promise.reject(new InspectionTimeoutError("pin lstat timeout"));
        },
      });
      const pinCand = pinRes.candidates.find((c) => c.target === wtReval.target);
      assert.ok(pinCand !== undefined && pinCand.decision.verdict === "keep");
      assert.equal(pinCand.decision.reason, "inspection-timeout");
      assert.equal(pinCand.decision.diagnostic, "timeout: gate-40-git-identity (1200ms/5000ms)");

      // F6: Expire the monotonic clock deterministically when revalidateCandidates looks up
      // expectedPinsByTarget.get(target) immediately before its `remaining <= 0` check
      // (zero cross-run tick counting; evaluateEligibility always sees clock = 1000).
      let revalClock = 1000;
      let pinLookupTriggered = false;
      const expiringPinsByTarget: ReadonlyMap<string, (typeof captured)["pins"]> = {
        size: expectedPinsByTarget.size,
        has: (key) => expectedPinsByTarget.has(key),
        get: (key) => {
          if (key === wtReval.target) {
            pinLookupTriggered = true;
            revalClock = 7200;
          }
          return expectedPinsByTarget.get(key);
        },
        entries: () => expectedPinsByTarget.entries(),
        keys: () => expectedPinsByTarget.keys(),
        values: () => expectedPinsByTarget.values(),
        forEach: (cb, thisArg) => expectedPinsByTarget.forEach(cb, thisArg),
        [Symbol.iterator]: () => expectedPinsByTarget[Symbol.iterator](),
      };
      const expiredReval = await revalidateCandidates({
        ...emptyOptions(fx.repo, fx.repo),
        defaultBranch: "main",
        ownership: "none",
        minIdleHours: 1,
        remoteReachability: "local-tracking",
        releasedAt: 0,
        expectedPinsByTarget: expiringPinsByTarget,
        passBudgetMs: 5000,
        monotonic: () => revalClock,
        stallWitness: witness,
        processMount: baseMount,
        selectedTarget: wtReval.target,
      });
      assert.equal(
        pinLookupTriggered,
        true,
        "expectedPinsByTarget.get must fire before remaining <= 0",
      );
      const expiredCand = expiredReval.candidates.find((c) => c.target === wtReval.target);
      assert.ok(expiredCand !== undefined && expiredCand.decision.verdict === "keep");
      assert.equal(expiredCand.decision.reason, "inspection-timeout");
      assert.equal(
        expiredCand.decision.diagnostic,
        "timeout: step5-peer-git-snapshot (6200ms/5000ms)",
      );
    });
  }

  // F4 (r2): identitySupervisorBudgetMs shares #898's two-level formula (1500ms/git + 250ms/peer,
  // clamped to [5000, 45000] + 1000ms supervisor headroom). With 1 selected among 41 entries
  // (1 git + 40 `p:` peers), lookupIdentities allows 1*1500 + 40*250 + 1000 = 12_500 ms.
  {
    const raw41 = Array.from(
      { length: 41 },
      (_, i) => "/tmp/repo/wt-" + String(i).padStart(2, "0"),
    );
    assert.equal(identitySupervisorBudgetMs(raw41, "/tmp/repo/.git", new Set([1])), 12_500);
    assert.equal(identitySupervisorBudgetMs(raw41, "/tmp/repo/.git"), 46_000);
    const raw3 = raw41.slice(0, 3);
    assert.equal(identitySupervisorBudgetMs(raw3, "/tmp/repo/.git", new Set([1])), 6_000);
    const raw70 = Array.from(
      { length: 70 },
      (_, i) => "/tmp/repo/wt-" + String(i).padStart(2, "0"),
    );
    assert.equal(identitySupervisorBudgetMs(raw70, "/tmp/repo/.git", new Set([1])), 18_250 + 6_000);
  }

  // F4: retire --apply direct-keep identity timeout reports real elapsed AND real supervisor
  // budget counting all batch entries (including `p:` peers), not hardcoded 0ms or selected-only 2000ms.
  {
    const wtId = fx.addDetached("wt-step1-id-timeout");
    let step1Clock = 1000;
    let idCallCount = 0;
    const idFlags = fx.baseFlags([
      "--apply",
      "--path",
      wtId.target,
      "--remote-reachability",
      "local-tracking",
    ]);
    const tIdx = idFlags.indexOf("--trusted-remote");
    if (tIdx >= 0) idFlags.splice(tIdx, 2);
    const idRes = await retire(
      idFlags,
      true,
      fx.env,
      fx.baseOverrides({
        monotonic: () => step1Clock,
        identityLookup: (data) => {
          idCallCount += 1;
          if (idCallCount === 1) {
            // Step 1 resolveEntries times out after 2345ms.
            step1Clock += 2345;
            return Promise.reject(new InspectionTimeoutError("step1 identity timeout"));
          }
          // Step 3 direct-keep re-evaluation resolves cleanly via real lookupIdentities so
          // the Step 1 fallback branch at retire-run.ts triggers with real step1Elapsed & step1Budget.
          return lookupIdentities(data, gitProgram() ?? null);
        },
      }),
    );
    const idRow = first(idRes.rows, "step1 direct-keep identity timeout row");
    assert.equal(idRow.verdict, "keep");
    assert.equal(idRow.reason, "inspection-timeout");
    // fx has 6 total registrations (1 selected + 5 `p:` peers) ->
    // max(5000, 1*1500 + 5*250) + 1000 = 6000ms supervisor budget.
    assert.equal(idRow.diagnostic, "timeout: identity-batch (2345ms/6000ms)");
  }

  // F4 (r2): live 41-entry repo (1 primary + 40 linked, 1 selected via --path -> 1 git + 40 `p:` peers)
  // reports 12500ms supervisor budget (matching #898 lookupIdentities), NOT selected-only 6000ms.
  {
    const realGit = (await testGitPath()) ?? assert.fail("Git is required");
    const fleet41 = makePerfFleetFixture(t, realGit, 20, 20, 1);
    const target41 = first(fleet41.detached, "41-entry target").target;
    const containerSocket41 = await makeContainerSocketFixture(t, 1, 1);
    const mount41 = fleet41.makeProcessMount(containerSocket41);
    let clock41 = 1000;
    let calls41 = 0;
    const flags41 = fleet41.baseFlags([
      "--apply",
      "--path",
      target41,
      "--remote-reachability",
      "local-tracking",
    ]);
    const tr41 = flags41.indexOf("--trusted-remote");
    if (tr41 >= 0) flags41.splice(tr41, 2);
    const res41 = await retire(
      flags41,
      true,
      fleet41.env,
      fleet41.baseOverrides(mount41.processMount, {
        monotonic: () => clock41,
        identityLookup: (data) => {
          calls41 += 1;
          if (calls41 === 1) {
            clock41 += 2345;
            return Promise.reject(new InspectionTimeoutError("41-entry step1 identity timeout"));
          }
          return lookupIdentities(data, gitProgram() ?? null);
        },
      }),
    );
    const row41 = first(res41.rows, "41-entry step1 direct-keep identity timeout row");
    assert.equal(row41.verdict, "keep");
    assert.equal(row41.reason, "inspection-timeout");
    assert.equal(row41.diagnostic, "timeout: identity-batch (2345ms/12500ms)");
  }
});

// =========================================================================
// 3. Scenario A: inventory --path <1> O(1) invariance (N = 10 vs N = 40)
// =========================================================================
void test("Scenario A: inventory --path <1> satisfies O(1) operation budgets and exact N=10 vs N=40 invariance", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const containerSocket = await makeContainerSocketFixture(t, 16, 8);

  let countingSpawns = false;
  let parentSpawns = 0;
  const origSpawn = childProcess.spawn;
  const origSpawnSync = childProcess.spawnSync;
  const origExecFile = childProcess.execFile;
  const origExecFileSync = childProcess.execFileSync;
  t.mock.method(childProcess, "spawn", (...args: Parameters<typeof origSpawn>) => {
    if (countingSpawns) parentSpawns += 1;
    return origSpawn(...args);
  });
  t.mock.method(childProcess, "spawnSync", (...args: Parameters<typeof origSpawnSync>) => {
    if (countingSpawns) parentSpawns += 1;
    return origSpawnSync(...args);
  });
  t.mock.method(childProcess, "execFile", (...args: Parameters<typeof origExecFile>) => {
    if (countingSpawns) parentSpawns += 1;
    return origExecFile(...args);
  });
  t.mock.method(childProcess, "execFileSync", (...args: Parameters<typeof origExecFileSync>) => {
    if (countingSpawns) parentSpawns += 1;
    return origExecFileSync(...args);
  });
  syncBuiltinESMExports();
  t.after(() => syncBuiltinESMExports());

  const runScenarioA = async (attachedCount: number, detachedCount: number) => {
    const fx = makePerfFleetFixture(t, realGit, attachedCount, detachedCount, 5);
    const gitCounter = makeGitCounter(fx.root, realGit);
    const { forge, calls: forgeCalls } = fx.makeBatchedForge();
    const { remoteLookup, calls: remoteCalls } = fx.makeRemoteLookup();
    const { processMount, counts: procCounts } = fx.makeProcessMount(containerSocket);
    const outsideCounts = { paths: 0, pathItems: 0, real: 0, record: 0 };
    const selected = first(fx.attached, "attached target");
    containerSocket.reset();
    gitCounter.clear();
    parentSpawns = 0;

    let rows: Awaited<ReturnType<typeof inventory>>;
    countingSpawns = true;
    try {
      rows = await withPathPrefix(gitCounter.binDir, () =>
        inventory({
          ...emptyOptions(fx.repo, fx.repo),
          inventoryPath: selected.target,
          defaultBranch: "main",
          ownership: fx.ownershipConfigPath,
          minIdleHours: 1,
          forge,
          branchPublication: "exact-pr",
          remoteReachability: "local-tracking",
          remoteLookup,
          processMount,
          onOutside: (op, count) => {
            if (op === "paths") {
              outsideCounts.paths += 1;
              outsideCounts.pathItems += count;
            } else if (op === "real") outsideCounts.real += 1;
            else if (op === "record") outsideCounts.record += 1;
          },
        }),
      );
    } finally {
      countingSpawns = false;
    }

    assert.equal(rows.length, 1);
    const row = first(rows, "inventory --path row");
    assert.equal(row.path, selected.target);
    // Clean eligible candidate in standalone inventory returns inspection-incomplete (report-only).
    assert.equal(row.reason, "inspection-incomplete");

    const gitSummary = gitCounter.summary();
    return {
      git: gitSummary,
      parentSpawns,
      // Total subprocesses = every parent spawn (git + node helpers/workers) + nested git calls in identity-worker.
      totalSubprocesses: parentSpawns + gitSummary.identityRevParse,
      outsideCounts,
      procCounts,
      forgeCalls,
      remoteCalls,
      dockerInfo: containerSocket.counts.info,
      dockerVolumes: containerSocket.counts.volume,
    };
  };

  const r10 = await runScenarioA(5, 5);
  const r40 = await runScenarioA(20, 20);

  // Hard O(1) ceilings on N = 40, M = 200 claims / 40 unique paths, 16 containers / 8 volumes.
  assert.ok(
    r40.outsideCounts.paths + r40.outsideCounts.real <= 2,
    "expected ownership outside(paths+real) <= 2, got " + JSON.stringify(r40.outsideCounts),
  );
  assert.equal(r40.outsideCounts.pathItems, 40, "200 claims must deduplicate to 40 unique paths");
  assert.ok(
    r40.git.identityRevParse <= 2,
    "expected identity-worker rev-parse <= 2, got " + r40.git.identityRevParse,
  );
  assert.ok(
    r40.git.gate40RevParse <= 1,
    "expected Gate 40 rev-parse <= 1, got " + r40.git.gate40RevParse,
  );
  assert.ok(
    r40.git.treeConfig <= 2,
    "expected treeConfig git config <= 2, got " + r40.git.treeConfig,
  );
  assert.ok(r40.git.config <= 2, "expected git config <= 2, got " + r40.git.config);
  assert.ok(
    r40.git.lsFilesStage <= 1,
    "expected git ls-files --stage <= 1, got " + r40.git.lsFilesStage,
  );
  assert.ok(r40.git.status <= 1, "expected git status <= 1, got " + r40.git.status);
  assert.ok(r40.procCounts.scans <= 1, "expected processScans <= 1, got " + r40.procCounts.scans);
  assert.equal(r40.dockerInfo, 1, "expected Docker GET /info === 1/socket");
  assert.equal(
    r40.dockerVolumes,
    8,
    "expected Docker GET /volumes deduplicated to 8 unique volumes",
  );
  assert.ok(
    r40.forgeCalls.lookup + r40.forgeCalls.lookupBranches <= 1,
    "expected forgeCalls <= 1, got " + JSON.stringify(r40.forgeCalls),
  );
  assert.ok(r40.remoteCalls.count <= 1, "expected remoteCalls <= 1, got " + r40.remoteCalls.count);

  // Exact O(1) invariance across ALL subprocesses (git + node outside/worker helpers): N=40 === N=10.
  assert.ok(r40.parentSpawns > 0, "parent subprocess instrumentation must observe real spawns");
  assert.equal(
    r40.totalSubprocesses,
    r10.totalSubprocesses,
    `expected exact O(1) all-subprocess invariance (N=40: ${r40.totalSubprocesses} vs N=10: ${r10.totalSubprocesses})`,
  );
  assert.equal(
    r40.parentSpawns,
    r10.parentSpawns,
    `expected exact O(1) parent-spawn invariance (N=40: ${r40.parentSpawns} vs N=10: ${r10.parentSpawns})`,
  );
  assert.equal(
    r40.git.total,
    r10.git.total,
    `expected exact O(1) git subprocess invariance (N=40: ${r40.git.total} vs N=10: ${r10.git.total})`,
  );
  assert.equal(r40.outsideCounts.paths, r10.outsideCounts.paths);
  assert.equal(r40.procCounts.scans, r10.procCounts.scans);
  assert.equal(
    r40.forgeCalls.lookup + r40.forgeCalls.lookupBranches,
    r10.forgeCalls.lookup + r10.forgeCalls.lookupBranches,
  );
});

// =========================================================================
// 4. Scenario B: retire --path <1> preview + --apply on N = 40, M = 200
// =========================================================================
void test("Scenario B: retire --path <1> preview and --apply enforce O(1) budgets across N = 40 worktrees", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const containerSocket = await makeContainerSocketFixture(t, 16, 8);
  const fx = makePerfFleetFixture(t, realGit, 20, 20, 5);
  const gitCounter = makeGitCounter(fx.root, realGit);
  const selected = first(fx.detached, "detached target");

  // 1. Preview (local-tracking): strict O(1) <= 18 git subprocess budget (exact breakdown below).
  const previewOutside = { paths: 0, real: 0 };
  const previewMount = fx.makeProcessMount(containerSocket);
  const previewRemote = fx.makeRemoteLookup();
  containerSocket.reset();
  gitCounter.clear();

  const previewFlags = fx.baseFlags([
    "--path",
    selected.target,
    "--remote-reachability",
    "local-tracking",
  ]);
  const trIdx = previewFlags.indexOf("--trusted-remote");
  if (trIdx >= 0) previewFlags.splice(trIdx, 2);
  const previewRes = await withPathPrefix(gitCounter.binDir, () =>
    retire(
      previewFlags,
      true,
      fx.env,
      fx.baseOverrides(previewMount.processMount, {
        remoteLookup: previewRemote.remoteLookup,
        onOutside: (op) => {
          if (op === "paths") previewOutside.paths += 1;
          else if (op === "real") previewOutside.real += 1;
        },
      }),
    ),
  );
  assert.equal(previewRes.rows.length, 1);
  const previewRow = first(previewRes.rows, "preview row");
  assert.equal(previewRow.verdict, "retire", previewRow.reason);
  assert.equal(previewRow.reason, "eligible");
  const previewGit = gitCounter.summary();
  assert.ok(previewOutside.paths + previewOutside.real <= 2);
  assert.ok(
    previewGit.identityRevParse <= 2,
    "preview identity-worker rev-parse <= 2, got " + previewGit.identityRevParse,
  );
  assert.ok(
    previewGit.gate40RevParse <= 1,
    "preview Gate 40 rev-parse <= 1, got " + previewGit.gate40RevParse,
  );
  assert.ok(previewGit.treeConfig <= 2, "preview treeConfig <= 2, got " + previewGit.treeConfig);
  assert.ok(previewGit.status <= 1, "preview git status <= 1, got " + previewGit.status);
  assert.equal(previewMount.counts.scans, 1);
  assert.ok(previewRemote.calls.count <= 1);
  // Exact O(1) preview git subprocess breakdown (18 calls, independent of N=40; preview returns
  // before Step 1 resolveEntries):
  //   Step 1.5 discovery (2: worktree list, rev-parse --git-common-dir)
  // + Step 3 evaluateEligibility discovery (2: worktree list, rev-parse --git-common-dir)
  // + loadRepoWorktreeConfig (3: config --name-only --list, for-each-ref refs/remotes/origin/main, ls-tree -- .swarmready)
  // + validPolicy (2: check-ref-format, show-ref --verify)
  // + Step 3 resolveIdentities / identity-worker (2: rev-parse --absolute-git-dir for primary checkout's .git dir + 1 selected linked checkout; remaining 39 peers fast-verified without spawning git)
  // + Gate 40 git-identity / verifyBatch (1: rev-parse --show-toplevel --absolute-git-dir ...)
  // + Gate 62 edits via treeGate (2: readTreeConfig config --get-regexp + status --porcelain --untracked-files=all -z; Gate 64 index-state runs parseGitIndex with ls-files --stage === 0)
  // + Gate 80 ignored (1: ls-files --others --ignored ...)
  // + Gate 210 trusted-remote local-tracking (3: for-each-ref refs/remotes/, rev-list --no-walk=unsorted, rev-list --not --remotes)
  // = 18 total.
  assert.ok(
    previewGit.total <= 18,
    "preview git subprocesses must be <= 18 (exact O(1) breakdown), got " +
      String(previewGit.total) +
      ":\n" +
      gitCounter.lines().join("\n"),
  );

  // 2. Apply (Steps 1-7): outside(paths) <= 4, identity rev-parse <= 6, processScans <= 3.
  const applyOutside = { paths: 0, real: 0 };
  const applyMount = fx.makeProcessMount(containerSocket);
  const applyRemote = fx.makeRemoteLookup();
  containerSocket.reset();
  gitCounter.clear();

  const applyRes = await withPathPrefix(gitCounter.binDir, () =>
    retire(
      fx.baseFlags(["--apply", "--path", selected.target]),
      true,
      fx.env,
      fx.baseOverrides(applyMount.processMount, {
        sealBudgetMs: 30_000,
        remoteLookup: applyRemote.remoteLookup,
        onOutside: (op) => {
          if (op === "paths") applyOutside.paths += 1;
          else if (op === "real") applyOutside.real += 1;
        },
        onAfterRelease: ({ releasedAt }) => {
          fx.writeOwnershipSnapshot(releasedAt + 1);
        },
      }),
    ),
  );
  assert.equal(applyRes.rows.length, 1);
  const applyRow = first(applyRes.rows, "apply row");
  assert.equal(
    applyRow.verdict,
    "retired",
    applyRow.reason + ": " + (applyRow.diagnostic ?? applyRow.message ?? ""),
  );
  assert.equal(existsSync(selected.target), false);

  const applyGit = gitCounter.summary();
  assert.ok(
    applyOutside.paths <= 4,
    "expected apply outside(paths) <= 4 (Step 3 + Step 5), got " + applyOutside.paths,
  );
  assert.ok(
    applyGit.identityRevParse <= 6,
    "expected apply identity-worker rev-parse <= 6 (not 3x40=120), got " +
      applyGit.identityRevParse,
  );
  assert.ok(
    applyGit.gate40RevParse <= 3,
    "expected apply Gate 40 / Step 6.3 rev-parse <= 3, got " + applyGit.gate40RevParse,
  );
  assert.ok(
    applyMount.counts.scans <= 3,
    "expected apply processScans <= 3, got " + applyMount.counts.scans,
  );
});

// =========================================================================
// 5. Scenario C: retire --apply batch K=10 + concurrent new peer before 6.3
// =========================================================================
void test("Scenario C: batch retire K=10 shares ownership/remote passes and handles concurrent Step 6.3 peerDrift in O(1)", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const containerSocket = await makeContainerSocketFixture(t, 16, 8);
  const fx = makePerfFleetFixture(t, realGit, 20, 20, 5);
  const gitCounter = makeGitCounter(fx.root, realGit);

  const K = 10;
  const batchTargets = fx.detached.slice(0, K).map((d) => d.target);
  const outsideCounts = { paths: 0, record: 0 };
  const batchMount = fx.makeProcessMount(containerSocket);
  const batchRemote = fx.makeRemoteLookup();
  let driftAdded = false;
  let revParseBeforeDriftSeal = 0;
  let revParseAfterDriftSeal = 0;
  const concurrentPeer = join(fx.root, "wts", "concurrent-peer-63");

  gitCounter.clear();
  containerSocket.reset();

  const batchRes = await withPathPrefix(gitCounter.binDir, () =>
    retire(
      fx.baseFlags(["--apply", ...batchTargets.flatMap((p) => ["--path", p])]),
      true,
      fx.env,
      fx.baseOverrides(batchMount.processMount, {
        sealBudgetMs: 30_000,
        remoteLookup: batchRemote.remoteLookup,
        onOutside: (op) => {
          if (op === "paths") outsideCounts.paths += 1;
          else if (op === "record") outsideCounts.record += 1;
        },
        onAfterRelease: ({ releasedAt }) => {
          fx.writeOwnershipSnapshot(releasedAt + 1);
        },
        onBeforeSeal: ({ candidateIndex }) => {
          if (candidateIndex === 1 && !driftAdded) {
            driftAdded = true;
            // Create 1 concurrent peer using realGit directly (not logged to gitCounter)
            // so Step 6.3 triggers peerDrift = true on candidate #1.
            execFileSync(
              realGit,
              ["-C", fx.repo, "worktree", "add", "-q", "--detach", concurrentPeer, fx.head],
              {
                env: { ...baseEnv, AGENT_EVIDENCE_ROOT_WITHIN: fx.root },
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            revParseBeforeDriftSeal = gitCounter.summary().revParseAdmin;
          }
        },
        onBeforeRemove: ({ candidateIndex }) => {
          if (candidateIndex === 1) {
            revParseAfterDriftSeal = gitCounter.summary().revParseAdmin;
          }
        },
      }),
    ),
  );

  assert.equal(driftAdded, true, "concurrent peer must have been injected before Step 6.3");
  assert.equal(batchRes.rows.length, K);
  for (const row of batchRes.rows) {
    assert.equal(
      row.verdict,
      "retired",
      row.path + ": " + row.reason + " " + (row.diagnostic ?? row.message ?? ""),
    );
  }
  assert.equal(existsSync(concurrentPeer), true, "concurrent peer must remain intact");

  // Hard batch operation ceilings:
  // Each file-mode ownershipPass reads 2 records (config + snapshot) and 1 deduplicated paths batch.
  const ownershipPasses = Math.ceil(outsideCounts.record / 2);
  assert.ok(
    ownershipPasses <= 2,
    "expected ownershipPass <= 2 (Step 3 + Step 5, not 2*K=20), got " +
      String(ownershipPasses) +
      " (record calls=" +
      String(outsideCounts.record) +
      ")",
  );
  assert.ok(
    outsideCounts.paths <= 4,
    "expected shared ownership outside(paths) <= 4 (not 20), got " + outsideCounts.paths,
  );
  assert.ok(
    batchMount.counts.scans <= K + 2,
    `expected processScans <= K+2 (${K + 2}), got ${batchMount.counts.scans}`,
  );
  assert.ok(
    batchRemote.calls.count <= 2,
    "expected remoteCalls <= 2 (Step 3 + Step 5), got " + batchRemote.calls.count,
  );
  const driftRevParses = revParseAfterDriftSeal - revParseBeforeDriftSeal;
  assert.ok(
    driftRevParses > 0 && driftRevParses <= 3,
    `expected positive bounded Step 6.3 peerDrift delta rev-parse (1..3, not 40), got ${driftRevParses}`,
  );
});

// =========================================================================
// 6. Scenario D: Full fleet (N = 40: 20 attached, 20 detached, M = 200)
// =========================================================================
void test("Scenario D: full fleet (N = 40, 20 attached + 20 detached, M = 200 claims) enforces fleet batching budgets", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const containerSocket = await makeContainerSocketFixture(t, 16, 8);
  const fx = makePerfFleetFixture(t, realGit, 20, 20, 5);
  const gitCounter = makeGitCounter(fx.root, realGit);

  // 1. Full fleet in local-tracking + exact-pr mode.
  const outsideCounts = { paths: 0, pathItems: 0 };
  const { forge, calls: forgeCalls } = fx.makeBatchedForge();
  const { remoteLookup, calls: remoteCalls } = fx.makeRemoteLookup();
  const { processMount, counts: procCounts } = fx.makeProcessMount(containerSocket);
  containerSocket.reset();
  gitCounter.clear();

  const rows = await withPathPrefix(gitCounter.binDir, () =>
    inventory({
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: fx.ownershipConfigPath,
      minIdleHours: 1,
      forge,
      branchPublication: "exact-pr",
      remoteReachability: "local-tracking",
      remoteLookup,
      processMount,
      onOutside: (op, count) => {
        if (op === "paths") {
          outsideCounts.paths += 1;
          outsideCounts.pathItems += count;
        }
      },
    }),
  );

  assert.equal(rows.length, 41, "1 primary + 20 attached + 20 detached");
  assert.equal(rows.filter((r) => r.reason === "inspection-timeout").length, 0);

  const summary = gitCounter.summary();

  // Strictly enforced P1 / P2 / P3 / P4a / P5 assertions:
  assert.ok(outsideCounts.paths <= 2, "P1: outside(paths) <= 2, got " + outsideCounts.paths);
  assert.equal(outsideCounts.pathItems, 40, "P1: 200 claims deduplicated to 40 unique paths");
  assert.ok(
    summary.treeConfig <= 2,
    "P4a: shared repo TreeConfig keeps git config --get-regexp <= 2 (not 40), got " +
      summary.treeConfig,
  );
  assert.ok(
    summary.config <= 2,
    "P4a: total git config across 40-worktree fleet <= 2 (not 40), got " + summary.config,
  );
  assert.equal(
    summary.forEachRefWorktree,
    0,
    "P4a: git for-each-ref refs/worktree/ === 0 when refs/worktree and packed-refs absent",
  );
  assert.ok(
    forgeCalls.lookup + forgeCalls.lookupBranches <= 2,
    "P5: batched GraphQL forgeCalls <= 2 (not 20), got " + JSON.stringify(forgeCalls),
  );
  assert.equal(procCounts.scans, 1, "P2: processScans === 1 across full fleet");
  assert.equal(containerSocket.counts.info, 1, "P2: Docker GET /info === 1/socket");
  assert.ok(remoteCalls.count <= 1, "remoteCalls <= 1 in local-tracking");

  // Strictly enforced P4c (parseGitIndex fast-path) & P4b (batched trusted-remote reachability):
  assert.equal(
    summary.lsFilesStage,
    0,
    "P4c: parseGitIndex fast-path keeps git ls-files --stage === 0 on clean indexes, got " +
      summary.lsFilesStage,
  );
  assert.equal(
    summary.forEachRefContains,
    0,
    "P4b: batched rev-list reachability keeps git for-each-ref --contains === 0 in local-tracking, got " +
      summary.forEachRefContains,
  );
  assert.equal(
    summary.revListNoWalk,
    1,
    "P4b: batched commit verification runs 1 rev-list --no-walk=unsorted, got " +
      summary.revListNoWalk,
  );
  assert.equal(
    summary.revListNotRemotes,
    1,
    "P4b: batched local-tracking reachability runs 1 rev-list <shas> --not --remotes, got " +
      summary.revListNotRemotes,
  );

  // 2. Full fleet in trusted-remote mode verifies remoteCalls <= 1 across all 20 detached checkouts.
  const trustedRemote = fx.makeRemoteLookup();
  const trustedMount = fx.makeProcessMount(containerSocket);
  const trustedForge = fx.makeBatchedForge();
  const trustedRows = await withPathPrefix(gitCounter.binDir, () =>
    inventory({
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: fx.ownershipConfigPath,
      minIdleHours: 1,
      forge: trustedForge.forge,
      branchPublication: "exact-pr",
      remoteReachability: "trusted-remote",
      trustedRemotes: new Map([["origin", fx.remote]]),
      remoteLookup: trustedRemote.remoteLookup,
      processMount: trustedMount.processMount,
    }),
  );
  assert.equal(trustedRows.length, 41);
  assert.equal(trustedRows.filter((r) => r.reason === "inspection-timeout").length, 0);
  assert.ok(
    trustedRemote.calls.count <= 1,
    "expected remoteCalls <= 1 across full fleet in trusted-remote mode, got " +
      trustedRemote.calls.count,
  );
});
