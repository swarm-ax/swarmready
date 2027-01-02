import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  execFileSync,
  persistentFixtureRoot,
  testGitPath,
  withTestGit,
} from "../test/worktree-process.ts";
import { schema as worktreeSchema } from "../tools/worktree.ts";
import { adminAdmissionKey, createLinuxAdmissionProvider, pathAdmissionKey } from "./admission.ts";
import { contract } from "./contract.ts";
import { evaluateEligibility } from "./eligibility.ts";
import { github } from "./forge.ts";
import { emptyOptions } from "./gate.ts";
import { gitProgram, requireProgram } from "./git-program.ts";
import { inspectGit, InspectionTimeoutError, type GitInspection } from "./git.ts";
import { lookupIdentities, type Lookup } from "./identity-batch.ts";
import {
  formatInventoryRowHuman,
  formatTimeoutDiagnostic,
  inventory,
  timeoutStages,
  type TimeoutStage,
} from "./inventory.ts";
import { createDispatchRecord, utf8PathBytes, writeDispatchRecord } from "./journal.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";
import { captureCheckoutPins } from "./recovery.ts";
import { formatRetireRowHuman, type RetireRuntimeOverrides } from "./retire-run.ts";
import { retire, retireEnvironment, type RetireEnvironment } from "./retire.ts";
import { revalidateCandidates } from "./revalidation.ts";
import { createLinuxStallWitness, StalledWitnessError } from "./stall-witness.ts";

const baseEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

const baseMountinfo = [
  "20 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
  "21 20 0:4 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
].join("\n");

const baseIgnored = {
  disposable: [],
  evidence: [],
  unknownBytes: 1024,
  classifyCommand: "echo classify",
  exportCommand: "echo export",
};

function first<T>(items: readonly T[], label: string): T {
  const item = items[0];
  assert.ok(item !== undefined, "expected " + label);
  return item;
}

function ageTree(rootPath: string, secondsAgo = 7200): void {
  const when = new Date(Date.now() - secondsAgo * 1000);
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (!entry.isSymbolicLink()) utimesSync(full, when, when);
    }
    utimesSync(dir, when, when);
  };
  visit(rootPath);
}

function makeFixture(t: TestContext, userConfig: Record<string, unknown> = {}) {
  const root = realpathSync(mkdtempSync(join(persistentFixtureRoot(), "sr-p6b-diag-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixtureEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    AGENT_EVIDENCE_ROOT_WITHIN: root,
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], {
      cwd,
      env: { ...baseEnv, AGENT_EVIDENCE_ROOT_WITHIN: root },
      stdio: ["ignore", "pipe", "pipe"],
    });

  const remote = join(root, "remote.git");
  const repo = join(root, "repo");
  const journalDir = join(root, "journal");
  const lockDir = join(root, "locks");
  const witnessDir = join(root, "witness");
  const userConfigPath = join(root, "user-config.json");
  mkdirSync(remote, { recursive: true });
  mkdirSync(journalDir, { mode: 0o700 });
  mkdirSync(lockDir, { mode: 0o700 });
  mkdirSync(witnessDir, { mode: 0o700 });
  writeFileSync(userConfigPath, JSON.stringify(userConfig), { mode: 0o600 });

  git(root, "init", "--bare", "-q", "-b", "main", remote);
  git(root, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "README.md"), "hello\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "initial");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "-u", "origin", "main");

  const common = realpathSync(join(repo, ".git"));
  const head = git(repo, "rev-parse", "HEAD").toString("utf8").trim();
  const witness = createLinuxStallWitness({ witnessDir });
  const containersConfig = userConfig.containers === "none" ? "none" : "default";
  const processMount = createLinuxProcessMountProvider({
    readMountinfo: () => baseMountinfo,
    processSource: () => ({
      paths: [],
      complete: true,
      partial: false,
      match: () => ({ active: false, exposed: false }),
    }),
    witness,
    monotonic: () => 0,
    containersConfig,
  });

  const addDetached = (name: string) => {
    const target = join(root, name);
    git(repo, "worktree", "add", "-q", "--detach", target, "HEAD");
    const realTarget = realpathSync(target);
    const admin = realpathSync(
      git(realTarget, "rev-parse", "--absolute-git-dir").toString("utf8").trim(),
    );
    ageTree(realTarget);
    ageTree(admin);
    return { target: realTarget, admin };
  };

  const env: RetireEnvironment = {
    ...retireEnvironment(),
    cwd: repo,
    platform: "linux",
    env: fixtureEnv,
  };

  const baseFlags = (extra: string[] = []): string[] => [
    "--repo-dir",
    repo,
    "--default-branch",
    "main",
    "--ownership",
    "none",
    "--min-idle-hours",
    "1",
    "--remote-reachability",
    "local-tracking",
    "--unknown-ignored-bytes",
    "1024",
    "--classify-command",
    "echo classify",
    "--export-command",
    "echo export",
    "--user-config",
    userConfigPath,
    ...extra,
  ];

  const baseOverrides = (extra: Partial<RetireRuntimeOverrides> = {}): RetireRuntimeOverrides => ({
    journalDir,
    lockDir,
    stallWitness: witness,
    processMount,
    ...extra,
  });

  return {
    root,
    repo,
    common,
    head,
    journalDir,
    lockDir,
    fixtureEnv,
    witness,
    processMount,
    userConfigPath,
    env,
    addDetached,
    baseFlags,
    baseOverrides,
  };
}

void test("F8: containers: none + identity inspection-timeout preserves both diagnostic and container_inspection in preview (mutated === undefined) and --apply (mutated !== undefined)", async (t) => {
  const fx = makeFixture(t, { containers: "none" });
  const wt = fx.addDetached("wt-f8");

  // 1. Preview branch (mutated === undefined) + identity inspection-timeout.
  {
    let clock = 1000;
    const previewRes = await retire(
      fx.baseFlags(["--path", wt.target]),
      true,
      fx.env,
      fx.baseOverrides({
        monotonic: () => clock,
        identityLookup: () => {
          clock += 1234;
          return Promise.reject(new InspectionTimeoutError("preview identity timeout"));
        },
      }),
    );
    const previewRow = first(previewRes.rows, "F8 preview row");
    assert.equal(previewRow.verdict, "keep");
    assert.equal(previewRow.reason, "inspection-timeout");
    assert.match(previewRow.diagnostic ?? "", /^timeout: identity-batch \(1234ms\/\d+ms\)$/u);
    assert.equal(previewRow.container_inspection, "skipped-by-config");
    assert.equal(Object.hasOwn(previewRow, "mutated"), false);

    const humanLine = formatRetireRowHuman(previewRow);
    assert.ok(humanLine.includes("container_inspection=skipped-by-config"), humanLine);
    assert.ok(humanLine.includes(" # timeout: identity-batch (1234ms/"), humanLine);
    assert.equal(humanLine.includes("diagnostic="), false);
  }

  // 2. Direct-keep Step 1 branch (mutated === undefined) under --apply + containers: none.
  {
    let clock = 1000;
    let calls = 0;
    const directRes = await retire(
      fx.baseFlags(["--apply", "--path", wt.target]),
      true,
      fx.env,
      fx.baseOverrides({
        monotonic: () => clock,
        identityLookup: (data) => {
          calls += 1;
          if (calls === 1) {
            clock += 2345;
            return Promise.reject(new InspectionTimeoutError("step1 identity timeout"));
          }
          return lookupIdentities(data, gitProgram() ?? null);
        },
      }),
    );
    const directRow = first(directRes.rows, "F8 direct-keep row");
    assert.equal(directRow.verdict, "keep");
    assert.equal(directRow.reason, "inspection-timeout");
    assert.equal(directRow.diagnostic, "timeout: identity-batch (2345ms/6000ms)");
    assert.equal(directRow.container_inspection, "skipped-by-config");
    assert.equal(Object.hasOwn(directRow, "mutated"), false);
  }

  const sr1TimeoutForTarget = (data: string[]) => {
    const headerCount = data[1] === "peer-git" ? 2 : 1;
    const tokens = data.slice(headerCount);
    const repoStat = statSync(fx.common, { bigint: true });
    const targetHex = Buffer.from(wt.target).toString("hex");
    const lines: string[] = [];
    let count = 0;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i] as string;
      const hex = token.startsWith("p:") ? token.slice(2) : token;
      lines.push(`SR1 BEGIN ${i}`);
      count += 1;
      if (hex === targetHex) {
        lines.push(`SR1 TIMEOUT ${i} ${targetHex}`);
        break;
      }
      const adminHex = Buffer.from(fx.common).toString("hex");
      lines.push(`SR1 FOUND ${i} ${hex} ${adminHex} ${repoStat.dev} ${repoStat.ino}`);
    }
    lines.push(`SR1 END ${count}`);
    return {
      status: 0,
      signal: null,
      error: undefined,
      stdout: Buffer.from(lines.join("\n") + "\n", "latin1"),
      stderr: Buffer.alloc(0),
    };
  };

  // 3. Admitted Step 3 branch (mutated !== undefined, false) under --apply + containers: none.
  {
    let clock = 1000;
    let calls = 0;
    const step3Res = await retire(
      fx.baseFlags(["--apply", "--path", wt.target]),
      true,
      fx.env,
      fx.baseOverrides({
        monotonic: () => clock,
        identityLookup: (data) => {
          calls += 1;
          if (calls === 2) {
            clock += 1450;
            return sr1TimeoutForTarget(data);
          }
          return lookupIdentities(data, gitProgram() ?? null);
        },
      }),
    );
    const step3Row = first(step3Res.rows, "F8 step3 admitted keep row");
    assert.equal(step3Row.verdict, "keep");
    assert.equal(step3Row.reason, "inspection-timeout");
    assert.equal(step3Row.mutated, false);
    assert.match(step3Row.diagnostic ?? "", /^timeout: identity-batch \(1450ms\/\d+ms\)$/u);
    assert.equal(step3Row.container_inspection, "skipped-by-config");
  }

  // 4. Admitted Step 5 revalidation branch (mutated !== undefined, false) under --apply + containers: none.
  {
    let clock = 1000;
    let calls = 0;
    const step5Res = await retire(
      fx.baseFlags(["--apply", "--path", wt.target]),
      true,
      fx.env,
      fx.baseOverrides({
        monotonic: () => clock,
        identityLookup: (data) => {
          calls += 1;
          if (calls === 3) {
            clock += 1600;
            return sr1TimeoutForTarget(data);
          }
          return lookupIdentities(data, gitProgram() ?? null);
        },
      }),
    );
    const step5Row = first(step5Res.rows, "F8 step5 revalidation keep row");
    assert.equal(step5Row.verdict, "keep");
    assert.equal(step5Row.reason, "inspection-timeout");
    assert.equal(step5Row.mutated, false);
    assert.match(step5Row.diagnostic ?? "", /^timeout: identity-batch \(1600ms\/\d+ms\)$/u);
    assert.equal(step5Row.container_inspection, "skipped-by-config");
  }

  // 5. Non-timeout keep with containers: none preserves container_inspection and omits diagnostic.
  {
    const nonTimeoutRes = await retire(
      fx.baseFlags(["--path", fx.repo]),
      true,
      fx.env,
      fx.baseOverrides(),
    );
    const primaryRow = first(nonTimeoutRes.rows, "F8 non-timeout primary row");
    assert.equal(primaryRow.verdict, "keep");
    assert.equal(primaryRow.reason, "primary-checkout");
    assert.equal(primaryRow.container_inspection, "skipped-by-config");
    assert.equal(Object.hasOwn(primaryRow, "diagnostic"), false);
  }
});

void test("worktree.schema stays 1,015 / 1,024 B, contract().reasons stays closed, and human formatting sanitizes diagnostics", () => {
  const schemaBytes = Buffer.byteLength(JSON.stringify(worktreeSchema), "utf8");
  assert.ok(schemaBytes <= 1024, "worktree.schema must stay <= 1024 B, got " + String(schemaBytes));
  assert.equal(schemaBytes, 1015);

  assert.equal(timeoutStages.length, 14);
  assert.equal(timeoutStages.includes("ownership-realpath" as TimeoutStage), false);
  const docsText = readFileSync(
    join(import.meta.dirname, "../../../../docs/worktree-lifecycle-cases.md"),
    "utf8",
  );
  const catalogLine = docsText
    .split("\n")
    .find((line) => line.includes("The closed stage catalog is "));
  assert.ok(catalogLine !== undefined, "expected closed stage catalog sentence in docs");
  const catalogMatches = catalogLine.match(/The closed stage catalog is ([^.]+(?:\.[^.]+)*?)\. /u);
  assert.ok(catalogMatches?.[1] !== undefined, "expected stage list in catalog sentence");
  const docStages = [...catalogMatches[1].matchAll(/`([^`]+)`/gu)].map((m) => m[1]);
  assert.deepEqual(docStages, [...timeoutStages]);

  const c = contract();
  assert.ok(c.reasons.includes("inspection-timeout"));
  for (const stage of timeoutStages) {
    assert.equal(c.reasons.includes(stage), false, "stage must never enter contract().reasons");
  }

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

  const unsafeRetireLine = formatRetireRowHuman({
    id: "wt-1",
    verdict: "keep",
    reason: "inspection-timeout",
    next: "retry",
    diagnostic: "timeout: repo-config https://user:secret@localhost\n(10ms/5000ms)",
  });
  assert.equal(unsafeRetireLine.includes("secret"), false);
  assert.equal(unsafeRetireLine.includes("\n"), false);
});

void test("closed-catalog stage diagnostics cover inventory, eligibility, revalidation (elapsed > 0), seal, discovery, and step1Budget with p: peers", async (t) => {
  const fx = makeFixture(t);
  const { target, admin } = fx.addDetached("wt-diag");

  // Non-timeout failures omit `diagnostic` completely in inventory.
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

  // Stage: repo-config timeout in inventory.
  const repoConfigRows = await inventory(
    {
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: "none",
      processes: () => ({ paths: [], complete: true, partial: false }),
    },
    (_cwd, args) => {
      if (args.includes("rev-parse") && args.includes("--git-common-dir"))
        return Promise.resolve(Buffer.from(fx.common + "\n"));
      if (args.includes("worktree") && args.includes("list"))
        return Promise.resolve(
          Buffer.from(
            execFileSync("git", ["-C", fx.repo, "worktree", "list", "--porcelain", "-z"], {
              env: { ...baseEnv, AGENT_EVIDENCE_ROOT_WITHIN: fx.root },
            }),
          ),
        );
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

  // Stages in evaluateEligibility: ownership-pr-lookup, process-scan, gate-40-git-identity, step5-peer-git-snapshot.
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

  await withTestGit(async () => {
    const prElig = await evaluateEligibility({
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: cfgPath,
      forge: prForge,
      passBudgetMs: 10_000,
      now: () => now,
      monotonic: () => prClock,
      stallWitness: fx.witness,
      processMount: fx.processMount,
      selectedTarget: target,
    });
    const prCand = prElig.candidates.find((c) => c.target === target);
    assert.ok(prCand !== undefined && prCand.decision.verdict === "keep");
    assert.equal(prCand.decision.reason, "inspection-timeout");
    assert.equal(prCand.decision.diagnostic, "timeout: ownership-pr-lookup (12000ms/10000ms)");

    const procElig = await evaluateEligibility({
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: "none",
      remoteReachability: "local-tracking",
      passBudgetMs: 5000,
      monotonic: () => 500,
      stallWitness: fx.witness,
      selectedTarget: target,
      processMount: {
        ...fx.processMount,
        scanBatchWithSnapshot: () =>
          Promise.reject(new StalledWitnessError("proc", "/tmp/stalled.lock", "fuser -v")),
      },
    });
    const procCand = procElig.candidates.find((c) => c.target === target);
    assert.ok(procCand !== undefined && procCand.decision.verdict === "keep");
    assert.equal(procCand.decision.reason, "inspection-timeout");
    assert.match(procCand.decision.diagnostic ?? "", /^timeout: process-scan \(\d+ms\/5000ms\)$/u);

    const realGit = (await testGitPath()) ?? assert.fail("Git is required");
    const adminStatBeforeGate40 = statSync(admin);
    const gate40ConfigWorktree = join(admin, "config.worktree");
    writeFileSync(gate40ConfigWorktree, "\n");
    let gate40Elig: Awaited<ReturnType<typeof evaluateEligibility>>;
    try {
      gate40Elig = await evaluateEligibility({
        ...emptyOptions(fx.repo, fx.repo),
        defaultBranch: "main",
        ownership: "none",
        minIdleHours: 1,
        remoteReachability: "local-tracking",
        passBudgetMs: 3000,
        monotonic: () => 500,
        stallWitness: fx.witness,
        processMount: fx.processMount,
        selectedTarget: target,
        runner: (cwd, args) => {
          if (args.includes("--show-toplevel") && args.includes("--absolute-git-dir"))
            return Promise.reject(new InspectionTimeoutError("gate-40 timeout"));
          return Promise.resolve(
            execFileSync(realGit, args, {
              cwd,
              env: { ...baseEnv, AGENT_EVIDENCE_ROOT_WITHIN: fx.root },
              stdio: ["ignore", "pipe", "pipe"],
            }),
          );
        },
      });
    } finally {
      rmSync(gate40ConfigWorktree, { force: true });
      utimesSync(admin, adminStatBeforeGate40.atime, adminStatBeforeGate40.mtime);
    }
    const gate40Cand = gate40Elig.candidates.find((c) => c.target === target);
    assert.ok(gate40Cand !== undefined && gate40Cand.decision.verdict === "keep");
    assert.equal(gate40Cand.decision.reason, "inspection-timeout");
    assert.match(
      gate40Cand.decision.diagnostic ?? "",
      /^timeout: gate-40-git-identity \(\d+ms\/3000ms\)$/u,
    );

    let seenFinalGate = false;
    let ticksAfterFinalGate = 0;
    const snapElig = await evaluateEligibility({
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: "none",
      ignored: baseIgnored,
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
        if (args.includes("for-each-ref") && args.includes("refs/remotes/")) seenFinalGate = true;
        return out;
      },
      stallWitness: fx.witness,
      processMount: fx.processMount,
      selectedTarget: target,
    });
    assert.equal(seenFinalGate, true);
    const snapCand = snapElig.candidates.find((c) => c.target === target);
    assert.ok(snapCand !== undefined && snapCand.decision.verdict === "keep");
    assert.equal(snapCand.decision.reason, "inspection-timeout");
    assert.equal(
      snapCand.decision.diagnostic,
      "timeout: step5-peer-git-snapshot (15000ms/10000ms)",
    );

    // Revalidation: real elapsed > 0 on pin capture timeout (gate-40-git-identity)
    // and on deadline exhaustion before pin capture (step5-peer-git-snapshot).
    const captured = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
    assert.equal(captured.ok, true);
    const expectedPinsByTarget = new Map([[target, captured.pins]]);

    let pinClock = 1000;
    const pinRes = await revalidateCandidates({
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: "none",
      ignored: baseIgnored,
      minIdleHours: 1,
      remoteReachability: "local-tracking",
      releasedAt: 0,
      expectedPinsByTarget,
      passBudgetMs: 5000,
      monotonic: () => pinClock,
      stallWitness: fx.witness,
      processMount: fx.processMount,
      selectedTarget: target,
      lstatBatch: () => {
        pinClock += 1200;
        return Promise.reject(new InspectionTimeoutError("pin lstat timeout"));
      },
    });
    const pinCand = pinRes.candidates.find((c) => c.target === target);
    assert.ok(pinCand !== undefined && pinCand.decision.verdict === "keep");
    assert.equal(pinCand.decision.reason, "inspection-timeout");
    assert.equal(pinCand.decision.diagnostic, "timeout: gate-40-git-identity (1200ms/5000ms)");

    let revalClock = 1000;
    let pinLookupTriggered = false;
    const expiringPinsByTarget: ReadonlyMap<string, (typeof captured)["pins"]> = {
      size: expectedPinsByTarget.size,
      has: (key) => expectedPinsByTarget.has(key),
      get: (key) => {
        if (key === target) {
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
      ignored: baseIgnored,
      minIdleHours: 1,
      remoteReachability: "local-tracking",
      releasedAt: 0,
      expectedPinsByTarget: expiringPinsByTarget,
      passBudgetMs: 5000,
      monotonic: () => revalClock,
      stallWitness: fx.witness,
      processMount: fx.processMount,
      selectedTarget: target,
    });
    assert.equal(pinLookupTriggered, true);
    const expiredCand = expiredReval.candidates.find((c) => c.target === target);
    assert.ok(expiredCand !== undefined && expiredCand.decision.verdict === "keep");
    assert.equal(expiredCand.decision.reason, "inspection-timeout");
    assert.equal(
      expiredCand.decision.diagnostic,
      "timeout: step5-peer-git-snapshot (6200ms/5000ms)",
    );
  });

  // Stages: step6.0-seal and step6.3-peer-drift via retire --apply.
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
    const res = await retire(
      fx.baseFlags(["--apply", "--path", wt.target]),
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
    assert.equal(row.diagnostic, "timeout: " + sc.expectedStage + " (3000ms/2000ms)");
  }

  // Stage: discovery timeout in retire().
  {
    let discoveryClock = 1000;
    const discRes = await retire(
      fx.baseFlags(["--path", target]),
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

  // step1Budget includes `p:` peers: 41 registrations (1 selected + 40 `p:` peers) ->
  // max(5000, 1*1500 + 40*250) + 1000 = 12500ms, NOT selected-only 6000ms.
  {
    const peers = Array.from({ length: 39 }, (_, i) => {
      const peerPath = join(fx.root, "peer-" + String(i).padStart(2, "0"));
      const peerAdmin = join(fx.common, "worktrees", "peer-" + String(i).padStart(2, "0"));
      return { path: peerPath, admin: peerAdmin };
    });
    const porcelain41 =
      `worktree ${fx.repo}\0HEAD ${fx.head}\0branch refs/heads/main\0\0` +
      `worktree ${target}\0HEAD ${fx.head}\0detached\0\0` +
      peers.map((p) => `worktree ${p.path}\0HEAD ${fx.head}\0detached\0\0`).join("");
    const mockRunner41: GitInspection = (cwd, args, ceiling) => {
      if (args.includes("worktree") && args.includes("list"))
        return Promise.resolve(Buffer.from(porcelain41, "latin1"));
      if (args.includes("--git-common-dir") && !args.includes("--show-toplevel"))
        return Promise.resolve(Buffer.from(fx.common + "\n", "utf8"));
      return inspectGit(requireProgram(gitProgram()), cwd, args, ceiling);
    };
    const commonStat = statSync(fx.common, { bigint: true });
    const targetAdminStat = statSync(admin, { bigint: true });
    const mockLookup41: Lookup = (data) => {
      const headerCount = data[1] === "peer-git" ? 2 : 1;
      const tokens = data.slice(headerCount);
      const lines: string[] = [];
      for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i] as string;
        const hex = token.startsWith("p:") ? token.slice(2) : token;
        lines.push(`SR1 BEGIN ${i}`);
        if (i === 0) {
          const adminHex = Buffer.from(fx.common).toString("hex");
          lines.push(`SR1 FOUND ${i} ${hex} ${adminHex} ${commonStat.dev} ${commonStat.ino}`);
        } else if (i === 1) {
          const adminHex = Buffer.from(admin).toString("hex");
          lines.push(
            `SR1 FOUND ${i} ${hex} ${adminHex} ${targetAdminStat.dev} ${targetAdminStat.ino}`,
          );
        } else {
          const peerAdmin = peers[i - 2]?.admin ?? admin;
          const adminHex = Buffer.from(peerAdmin).toString("hex");
          lines.push(`SR1 FOUND ${i} ${hex} ${adminHex} 1 ${500 + i}`);
        }
      }
      lines.push(`SR1 END ${tokens.length}`);
      return {
        status: 0,
        signal: null,
        error: undefined,
        stdout: Buffer.from(lines.join("\n") + "\n", "latin1"),
        stderr: Buffer.alloc(0),
      };
    };

    let clock41 = 1000;
    let calls41 = 0;
    let seenPeerTokens = 0;
    const res41 = await retire(
      fx.baseFlags(["--apply", "--path", target]),
      true,
      fx.env,
      fx.baseOverrides({
        monotonic: () => clock41,
        runner: mockRunner41,
        identityLookup: (data) => {
          calls41 += 1;
          if (calls41 === 1) {
            seenPeerTokens = data.filter((token) => token.startsWith("p:")).length;
            clock41 += 2345;
            return Promise.reject(new InspectionTimeoutError("41-entry step1 identity timeout"));
          }
          return mockLookup41(data);
        },
      }),
    );
    assert.equal(seenPeerTokens, 40, "expected 40 p: peer tokens in 41-entry Step 1 batch");
    const row41 = first(res41.rows, "41-entry step1 direct-keep identity timeout row");
    assert.equal(row41.verdict, "keep");
    assert.equal(row41.reason, "inspection-timeout");
    assert.equal(row41.diagnostic, "timeout: identity-batch (2345ms/12500ms)");
  }
});

void test("F1: overriding inspection-timeout rows to recovery-required or in-progress drops stale diagnostic in inventory and retire", async (t) => {
  const fx = makeFixture(t, { containers: "none" });
  const wt = fx.addDetached("wt-f1");
  const commonBytes = utf8PathBytes(fx.common);
  const targetBytes = utf8PathBytes(wt.target);
  const adminBytes = utf8PathBytes(wt.admin);
  const captured = await captureCheckoutPins(targetBytes, adminBytes);
  assert.equal(captured.ok, true);

  // Write a Branch-4 mismatched dispatch record (stale gitFile inode) so free admission ->
  // recovery-required and held admission -> in-progress.
  const dispatch = createDispatchRecord({
    commonBytes,
    canonicalTargetBytes: targetBytes,
    rawTargetBytes: targetBytes,
    canonicalAdminBytes: adminBytes,
    branch: null,
    headOid: fx.head,
    pins: {
      target: captured.pins.target,
      gitFile: { ...captured.pins.gitFile, ino: "999999999" },
      admin: captured.pins.admin,
    },
  });
  const written = writeDispatchRecord(fx.journalDir, dispatch);
  assert.equal(written.ok, true);

  // 1. Free admission -> recovery-required drops stale identity-batch diagnostic.
  {
    const invRows = await inventory({
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: "none",
      journalDir: fx.journalDir,
      lockDir: fx.lockDir,
      admissionProbe: () => Promise.resolve("free"),
      processes: () => ({ paths: [], complete: true, partial: false }),
      identityLookup: () => Promise.reject(new InspectionTimeoutError("identity timeout")),
    });
    const invRow = invRows.find((r) => r.path === wt.target);
    assert.ok(invRow !== undefined);
    assert.equal(invRow.reason, "recovery-required");
    assert.equal(Object.hasOwn(invRow, "diagnostic"), false);

    const retireRes = await retire(
      fx.baseFlags(["--path", wt.target]),
      true,
      fx.env,
      fx.baseOverrides({
        identityLookup: () => Promise.reject(new InspectionTimeoutError("identity timeout")),
      }),
    );
    const retireRow = first(retireRes.rows, "F1 retire recovery-required row");
    assert.equal(retireRow.reason, "recovery-required");
    assert.equal(retireRow.container_inspection, "skipped-by-config");
    assert.equal(Object.hasOwn(retireRow, "diagnostic"), false);
  }

  // 2. Held admission -> in-progress drops stale identity-batch diagnostic.
  {
    const admission = createLinuxAdmissionProvider({ lockDir: fx.lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(commonBytes, targetBytes), adminAdmissionKey(commonBytes, adminBytes)],
      "exclusive",
      performance.now() + 5000,
    );
    assert.ok(hold !== undefined, "expected exclusive admission hold");
    try {
      const invRows = await inventory({
        ...emptyOptions(fx.repo, fx.repo),
        defaultBranch: "main",
        ownership: "none",
        journalDir: fx.journalDir,
        lockDir: fx.lockDir,
        admissionProbe: () => Promise.resolve("busy"),
        processes: () => ({ paths: [], complete: true, partial: false }),
        identityLookup: () => Promise.reject(new InspectionTimeoutError("identity timeout")),
      });
      const invRow = invRows.find((r) => r.path === wt.target);
      assert.ok(invRow !== undefined);
      assert.equal(invRow.reason, "retirement-in-progress");
      assert.equal(Object.hasOwn(invRow, "diagnostic"), false);

      const retireRes = await retire(
        fx.baseFlags(["--path", wt.target]),
        true,
        fx.env,
        fx.baseOverrides({
          identityLookup: () => Promise.reject(new InspectionTimeoutError("identity timeout")),
        }),
      );
      const retireRow = first(retireRes.rows, "F1 retire in-progress row");
      assert.equal(retireRow.reason, "retirement-in-progress");
      assert.equal(retireRow.container_inspection, "skipped-by-config");
      assert.equal(Object.hasOwn(retireRow, "diagnostic"), false);
    } finally {
      await admission.release(hold);
    }
  }
});

void test("F3: ownership timeout without pending PRs emits ownership-adapter from the 14-stage catalog", async (t) => {
  const fx = makeFixture(t);
  const wt = fx.addDetached("wt-f3-own");
  const now = Date.now();
  const snapPath = join(fx.root, "own-snap.json");
  const cfgPath = join(fx.root, "own-cfg.json");
  writeFileSync(
    snapPath,
    JSON.stringify({
      repo: "github.com/org/f3-own",
      observed_at: new Date(now).toISOString(),
      valid_until: new Date(now + 600_000).toISOString(),
      complete: true,
      sources: [{ id: "harness", status: "ok" }],
      claims: [{ owner_ref: "agent-1", state: "active", path: wt.target }],
    }),
  );
  writeFileSync(
    cfgPath,
    JSON.stringify({
      repo: "github.com/org/f3-own",
      requiredSources: ["harness"],
      maxAgeMs: 600_000,
      file: snapPath,
    }),
  );

  // Advance the monotonic clock during ownershipPass (after resolveIdentities succeeds)
  // so ownershipTimedOut triggers without pending PRs -> ownership-adapter.
  let clock = 1000;
  let ownershipChecked = false;

  await withTestGit(async () => {
    const elig = await evaluateEligibility({
      ...emptyOptions(fx.repo, fx.repo),
      defaultBranch: "main",
      ownership: cfgPath,
      passBudgetMs: 5000,
      now: () => {
        ownershipChecked = true;
        clock = 8000;
        return now;
      },
      monotonic: () => clock,
      stallWitness: fx.witness,
      processMount: fx.processMount,
      selectedTarget: wt.target,
    });
    assert.equal(ownershipChecked, true);
    const cand = elig.candidates.find((c) => c.target === wt.target);
    assert.ok(cand !== undefined && cand.decision.verdict === "keep");
    assert.equal(cand.decision.reason, "inspection-timeout");
    assert.equal(cand.decision.diagnostic, "timeout: ownership-adapter (7000ms/5000ms)");
  });
});
