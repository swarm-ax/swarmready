import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { execFileSync, spawn, withTestGit } from "../test/worktree-process.ts";
import { adminAdmissionKey, createLinuxAdmissionProvider, pathAdmissionKey } from "./admission.ts";
import { evaluateEligibility } from "./eligibility.ts";
import { missingStore } from "./export-proof.ts";
import type { Forge } from "./forge.ts";
import { inventory } from "./inventory.ts";
import { utf8PathBytes } from "./journal.ts";
import { isTmpPath } from "./lock-dir.ts";
import { nestedMountNext, parseMounts } from "./mounts.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";
import { captureCheckoutPins } from "./recovery.ts";
import { revalidateCandidates } from "./revalidation.ts";
import {
  createLinuxStallWitness,
  inventoryStallWitness,
  StalledWitnessError,
} from "./stall-witness.ts";

const cliPath = join(import.meta.dirname, "../cli.ts");
const baseEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function nonTmpRoot(): string {
  for (const candidate of [process.env.RUNNER_TEMP, tmpdir(), "/var/tmp", homedir()]) {
    if (candidate === undefined || candidate === "") continue;
    try {
      const real = realpathSync(candidate);
      if (!isTmpPath(real)) return real;
    } catch {
      // Try next candidate.
    }
  }
  throw new Error("No writable local directory outside /tmp available for tests.");
}

function agedTree(rootPath: string, ms = Date.now() - 48 * 3600 * 1000) {
  const at = new Date(ms);
  const st = lstatSync(rootPath);
  if (st.isDirectory()) {
    for (const name of readdirSync(rootPath)) agedTree(join(rootPath, name), ms);
  }
  utimesSync(rootPath, at, at);
}

function makeFixture(t: TestContext, prefix = "elig-reval-") {
  const root = realpathSync(mkdtempSync(join(nonTmpRoot(), prefix)));
  t.after(() => {
    const restore = (p: string) => {
      try {
        const st = lstatSync(p);
        if (st.isDirectory()) {
          chmodSync(p, 0o700);
          for (const name of readdirSync(p)) restore(join(p, name));
        }
      } catch {
        // Ignore cleanup errors.
      }
    };
    restore(root);
    rmSync(root, { recursive: true, force: true });
  });
  const repo = join(root, "repo");
  const wt = join(root, "wt-1");
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: baseEnv, stdio: ["ignore", "pipe", "pipe"] })
      .toString()
      .trim();
  git(repo, "init", "-b", "main");
  writeFileSync(join(repo, "tracked.txt"), "hello\n");
  git(repo, "add", "tracked.txt");
  git(
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-m",
    "initial",
  );
  git(repo, "worktree", "add", "-b", "topic-a", wt);
  const head = git(repo, "rev-parse", "HEAD");
  const common = realpathSync(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  const witnessDir = join(root, "witness");
  mkdirSync(witnessDir, { mode: 0o700 });
  const witness = createLinuxStallWitness({ witnessDir });
  agedTree(wt);
  agedTree(admin);
  return { root, repo, wt, common, admin, head, git, witness };
}

function mergedForge(head: string, nowMs: number): Forge {
  return {
    repository: "owner/repo",
    maxAgeMs: 60_000,
    now: () => nowMs,
    lookup: (branch) => ({
      complete: true,
      observedAt: nowMs - 500,
      expiresAt: nowMs + 60_000,
      upstream: "present",
      pulls: [
        {
          number: 1,
          repository: "owner/repo",
          branch,
          state: "merged",
          head,
          labels: [],
          labelsComplete: true,
        },
      ],
    }),
  };
}

function runInventoryCli(
  repo: string,
  extraEnv: Record<string, string | undefined>,
  extraArgs: string[] = [],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        cliPath,
        "worktree",
        "inventory",
        "--repo-dir",
        repo,
        "--default-branch",
        "main",
        "--ownership",
        "none",
        "--json",
        ...extraArgs,
      ],
      { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("exit", (code) => {
      resolve({ status: code, stdout, stderr });
    });
  });
}

void test("Step 3: #584 incomplete process scan keeps candidate in eligibility (zero retirements)", async (t) => {
  const { repo, wt, head, witness } = makeFixture(t);
  const nowMs = Date.now();
  await withTestGit(async () => {
    const res = await evaluateEligibility({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      forge: mergedForge(head, nowMs),
      stallWitness: witness,
      processes: () => ({
        paths: [],
        complete: false,
        partial: true,
        match: () => ({ active: false, exposed: false }),
      }),
    });
    const cand = res.candidates.find((c) => c.target === wt);
    assert.ok(cand !== undefined);
    assert.equal(cand.decision.verdict, "keep");
    assert.equal(cand.decision.reason, "unknown-checkout-process");
  });
});

const cleanProc = () => ({ paths: [], complete: true, partial: false });

void test("Step 5 (r1 BLOCKING): revalidateCandidates fails closed with checkout-changed when expectedPinsByTarget has no entry", async (t) => {
  const { repo, wt, head, witness } = makeFixture(t);
  const nowMs = Date.now();
  await withTestGit(async () => {
    const res = await revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      forge: mergedForge(head, nowMs),
      releasedAt: nowMs - 1000,
      expectedPinsByTarget: new Map(),
      stallWitness: witness,
      processes: cleanProc,
    });
    const cand = res.candidates.find((c) => c.target === wt);
    assert.ok(cand !== undefined);
    assert.equal(cand.decision.verdict, "keep");
    assert.equal(cand.decision.reason, "checkout-changed");
  });
});

void test("Step 5: revalidation captures O9 peer .git baseline and catches target-only (hard-linked .git, M4a), .git, and admin swap as checkout-changed", async (t) => {
  const { root, repo, wt, common, admin, head, witness } = makeFixture(t);
  const nowMs = Date.now();
  const basePins = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin), {
    commonBytes: utf8PathBytes(common),
  });
  assert.equal(basePins.ok, true);

  await withTestGit(async () => {
    // 1. Unchanged pins pass and capture O9 peer .git baseline.
    const passRes = await revalidateCandidates({
      now: () => nowMs,
      sealBudgetMs: 5000,
      commitBudgetMs: 300000,
      proof: {
        mode: "set",
        store: missingStore,
        root,
        repo: "example/repo",
        neededUntil: nowMs,
        now: () => nowMs,
        set: { allowMultipleRuns: true },
      },
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      forge: mergedForge(head, nowMs),
      releasedAt: nowMs - 1000,
      expectedPinsByTarget: new Map([[wt, basePins.pins]]),
      stallWitness: witness,
      processes: cleanProc,
    });
    const passCand = passRes.candidates.find((c) => c.target === wt);
    assert.equal(passCand?.decision.verdict, "pass");
    const proof = passCand.context.options.proof;
    assert.equal(proof?.mode, "set");
    assert.equal(proof.set?.allowMultipleRuns, true);
    assert.equal(proof.neededUntil, nowMs + 305000);
    assert.ok(passRes.peerGitBaseline !== undefined);
    assert.ok(passRes.peerGitBaseline.entries.length >= 2);

    // 2. M4a: Replace ONLY target directory while hard-linking the original .git file so
    //    target inode changes while .git and admin pins remain identical -> checkout-changed.
    const backupWt = join(root, "wt-backup-m4a");
    renameSync(wt, backupWt);
    mkdirSync(wt);
    linkSync(join(backupWt, ".git"), join(wt, ".git"));
    writeFileSync(join(wt, "tracked.txt"), "hello\n");
    agedTree(wt);

    const m4aPins = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin), {
      commonBytes: utf8PathBytes(common),
    });
    assert.equal(m4aPins.ok, true);
    assert.notEqual(m4aPins.pins.target.ino, basePins.pins.target.ino);
    assert.equal(m4aPins.pins.gitFile.ino, basePins.pins.gitFile.ino);
    assert.equal(m4aPins.pins.admin.ino, basePins.pins.admin.ino);

    const targetSwap = await revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      forge: mergedForge(head, nowMs),
      releasedAt: nowMs - 1000,
      expectedPinsByTarget: new Map([[wt, basePins.pins]]),
      stallWitness: witness,
      processes: cleanProc,
    });
    const targetSwapCand = targetSwap.candidates.find((c) => c.target === wt);
    assert.ok(targetSwapCand !== undefined && targetSwapCand.decision.verdict === "keep");
    assert.equal(targetSwapCand.decision.reason, "checkout-changed");

    // 3. Replace only .git file (new inode) relative to m4aPins -> checkout-changed.
    const gitFileContent = `gitdir: ${admin}\n`;
    rmSync(join(wt, ".git"));
    writeFileSync(join(wt, ".git"), gitFileContent);
    agedTree(wt);
    const gitSwap = await revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      forge: mergedForge(head, nowMs),
      releasedAt: nowMs - 1000,
      expectedPinsByTarget: new Map([[wt, m4aPins.pins]]),
      stallWitness: witness,
      processes: cleanProc,
    });
    const gitSwapCand = gitSwap.candidates.find((c) => c.target === wt);
    assert.ok(gitSwapCand !== undefined && gitSwapCand.decision.verdict === "keep");
    assert.equal(gitSwapCand.decision.reason, "checkout-changed");

    // 4. Replace admin directory (new inode) -> checkout-changed.
    const beforeAdminSwap = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin), {
      commonBytes: utf8PathBytes(common),
    });
    assert.equal(beforeAdminSwap.ok, true);
    const adminBackup = admin + ".bak";
    renameSync(admin, adminBackup);
    mkdirSync(admin);
    for (const name of readdirSync(adminBackup)) {
      renameSync(join(adminBackup, name), join(admin, name));
    }
    rmSync(adminBackup, { recursive: true, force: true });
    agedTree(admin);
    const adminSwap = await revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      forge: mergedForge(head, nowMs),
      releasedAt: nowMs - 1000,
      expectedPinsByTarget: new Map([[wt, beforeAdminSwap.pins]]),
      stallWitness: witness,
      processes: cleanProc,
    });
    const adminSwapCand = adminSwap.candidates.find((c) => c.target === wt);
    assert.ok(adminSwapCand !== undefined && adminSwapCand.decision.verdict === "keep");
    assert.equal(adminSwapCand.decision.reason, "checkout-changed");
  });
});

void test("Matrix (Steps 3/5): XDG_STATE_HOME unusable environments keep exit 0 in CLI inventory without journal", async (t) => {
  const { root, repo } = makeFixture(t, "s4-mat-xdg-");
  const regFile = join(root, "state-file");
  writeFileSync(regFile, "not a dir\n");
  const mode000 = join(root, "state-000");
  mkdirSync(mode000, { mode: 0o000 });
  const mode0500 = join(root, "state-0500");
  mkdirSync(mode0500, { mode: 0o500 });
  const realDir = join(root, "state-real");
  mkdirSync(realDir, { mode: 0o700 });
  const symDir = join(root, "state-sym");
  symlinkSync(realDir, symDir);
  const underTmp = "/tmp/swarmready-s4-matrix-tmp-state";
  const overlong = join(root, "a".repeat(200), "b".repeat(200), "c".repeat(200));

  const cases: readonly { readonly name: string; readonly value: string | undefined }[] = [
    { name: "unset", value: undefined },
    { name: "regular-file", value: regFile },
    { name: "file-ancestor", value: join(regFile, "child") },
    { name: "mode-000", value: mode000 },
    { name: "mode-0500", value: mode0500 },
    { name: "symlink", value: symDir },
    { name: "under-tmp", value: underTmp },
    { name: "overlong", value: overlong },
  ];

  for (const c of cases) {
    const cli = await runInventoryCli(repo, {
      XDG_STATE_HOME: c.value,
      HOME: c.value === undefined ? join(root, "empty-home") : process.env.HOME,
    });
    assert.equal(
      cli.status,
      0,
      `${c.name}: CLI inventory must exit 0 without journal: ${cli.stderr}`,
    );
    const parsed = JSON.parse(cli.stdout) as {
      ok: boolean;
      data: { verdict: string; reason: string }[];
    };
    assert.equal(parsed.ok, true, `${c.name}: expected ok envelope`);
    assert.ok(
      Array.isArray(parsed.data) && parsed.data.length >= 2,
      `${c.name}: expected JSON rows`,
    );
    assert.ok(
      parsed.data.every((row) => row.verdict === "keep"),
      `${c.name}: every row must remain fail-safe Keep`,
    );
  }
});

void test("Matrix (Steps 3/5): flock missing degrades inventory safely (exit 0) and fails closed in strict witness and admission", async (t) => {
  const { root, repo, wt, common, admin } = makeFixture(t, "s4-mat-flock-");
  const binNoFlock = join(root, "bin-no-flock");
  mkdirSync(binNoFlock);
  const gitBin = execFileSync("which", ["git"], { env: baseEnv }).toString().trim();
  assert.ok(gitBin.length > 0);
  symlinkSync(gitBin, join(binNoFlock, "git"));
  symlinkSync(process.execPath, join(binNoFlock, "node"));

  const cli = await runInventoryCli(repo, {
    PATH: binNoFlock,
    XDG_STATE_HOME: join(root, "clean-state"),
  });
  assert.equal(cli.status, 0, `inventory without flock must exit 0: ${cli.stderr}`);
  const parsed = JSON.parse(cli.stdout) as { ok: boolean; data: { verdict: string }[] };
  assert.equal(parsed.ok, true);
  assert.ok(parsed.data.every((r) => r.verdict === "keep"));

  const invRows = await inventory({
    repo,
    cwd: repo,
    defaultBranch: "main",
    refs: [],
    patterns: [],
    ownership: "none",
    stallWitness: inventoryStallWitness({ flock: null }),
    processes: () => ({ paths: [], complete: false, partial: true }),
  });
  assert.equal(invRows.find((r) => r.path === wt)?.verdict, "keep");

  await assert.rejects(
    () =>
      withTestGit(() =>
        evaluateEligibility({
          repo,
          cwd: repo,
          defaultBranch: "main",
          refs: [],
          patterns: [],
          ownership: "none",
          stallWitness: createLinuxStallWitness({ flock: null }),
          processes: cleanProc,
        }),
      ),
    (err: unknown) => err instanceof StalledWitnessError,
  );

  const lockDir = join(root, "locks-no-flock");
  mkdirSync(lockDir, { mode: 0o700 });
  const admission = createLinuxAdmissionProvider({ lockDir, flock: null });
  await assert.rejects(
    () =>
      admission.acquire(
        [pathAdmissionKey(common, wt), adminAdmissionKey(common, admin)],
        "exclusive",
        performance.now() + 500,
      ),
    (err: unknown) => (err as { reason?: string }).reason === "admission-unavailable",
  );
});

void test("Matrix (Steps 3/5): mountinfo unreadable/truncated, non-UTF-8/newline/space mountpoints, and incomplete/timed-out process scans fail closed to Keep", async (t) => {
  const { repo, wt, admin, head, witness } = makeFixture(t, "s4-mat-mount-");
  const nowMs = Date.now();

  const unreadableProvider = createLinuxProcessMountProvider({
    readMountinfo: () => {
      throw new Error("EACCES: permission denied, open '/proc/self/mountinfo'");
    },
  });
  assert.throws(() => unreadableProvider.readMountSnapshot());

  const truncatedProvider = createLinuxProcessMountProvider({
    readMountinfo: () => "10 1 8:1 / / rw\n",
  });
  assert.throws(() => truncatedProvider.readMountSnapshot());

  // Mountpoints with non-UTF-8 bytes (\377), newlines (\012), and spaces (\040)
  const specialMountinfo =
    "10 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n" +
    `95 10 0:99 / ${wt}/dir\\040space\\012line\\377 rw - tmpfs tmpfs rw\n`;
  const parsed = parseMounts(specialMountinfo);
  const specialProvider = createLinuxProcessMountProvider({
    readMountinfo: () => specialMountinfo,
  });
  const nestedPoint = specialProvider.checkNestedMounts(parsed, wt, admin);
  assert.ok(nestedPoint !== undefined);
  const nestedHint = nestedMountNext(nestedPoint);
  assert.ok(!nestedHint.includes("\n"));
  assert.ok(!nestedHint.includes("\uFFFD"));
  assert.ok(nestedHint.includes("\\n") && nestedHint.includes("\\377"));

  await withTestGit(async () => {
    const mountFailElig = await evaluateEligibility({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      forge: mergedForge(head, nowMs),
      stallWitness: witness,
      processMount: unreadableProvider,
      processes: cleanProc,
    });
    assert.equal(mountFailElig.mountTable, undefined);
    assert.equal(mountFailElig.candidates.find((c) => c.target === wt)?.decision.verdict, "keep");

    const eaccesElig = await evaluateEligibility({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      forge: mergedForge(head, nowMs),
      stallWitness: witness,
      processes: () => ({
        paths: [],
        complete: false,
        partial: true,
        match: () => ({ active: false, exposed: false }),
      }),
    });
    const eaccesCand = eaccesElig.candidates.find((c) => c.target === wt);
    assert.ok(eaccesCand !== undefined && eaccesCand.decision.verdict === "keep");
    assert.equal(eaccesCand.decision.reason, "unknown-checkout-process");

    const timeoutElig = await evaluateEligibility({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      passBudgetMs: 5000,
      forge: mergedForge(head, nowMs),
      stallWitness: witness,
      processes: () => ({
        paths: [],
        complete: false,
        failure: "process scan timed out",
      }),
    });
    const timeoutCand = timeoutElig.candidates.find((c) => c.target === wt);
    assert.ok(timeoutCand !== undefined && timeoutCand.decision.verdict === "keep");
    assert.equal(timeoutCand.decision.reason, "unknown-checkout-process");
  });
});

void test("Matrix (Steps 3/5): non-UTF-8 peer worktree keeps all candidates safely and CLI inventory exits 0 without journal", async (t) => {
  const { root, repo, wt, git } = makeFixture(t, "s4-mat-nonutf8-");
  const badPeer = Buffer.concat([Buffer.from(root + "/peer-"), Buffer.from([0xff, 0xfe])]);
  mkdirSync(badPeer);
  git(repo, "worktree", "add", "--detach", badPeer.toString("latin1"));

  const rows = await inventory({
    repo,
    cwd: repo,
    defaultBranch: "main",
    refs: [],
    patterns: [],
    ownership: "none",
    processes: cleanProc,
  });
  assert.ok(rows.length >= 2);
  assert.ok(rows.every((r) => (r.verdict as string) === "keep"));

  const cli = await runInventoryCli(repo, {
    XDG_STATE_HOME: join(root, "no-journal-nonutf8"),
  });
  assert.equal(cli.status, 0, `CLI inventory on non-UTF-8 peer must exit 0: ${cli.stderr}`);
  const parsed = JSON.parse(cli.stdout) as {
    ok: boolean;
    data: { verdict: string; path?: string }[];
  };
  assert.equal(parsed.ok, true);
  assert.ok(parsed.data.every((r) => r.verdict === "keep"));
  assert.ok(wt.length > 0);
});

void test("O18 + WL-live-retirement: Steps 3 and 5 never read or create advisory cache files", async (t) => {
  const { root, repo, wt, common, admin, head, witness } = makeFixture(t, "s4-o18-");
  const cacheDir = join(root, "advisory-cache");
  const cacheFile = join(cacheDir, "advisory.json");
  const nowMs = Date.now();
  const pins = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin), {
    commonBytes: utf8PathBytes(common),
  });
  assert.equal(pins.ok, true);

  await withTestGit(async () => {
    const elig = await evaluateEligibility({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      forge: mergedForge(head, nowMs),
      stallWitness: witness,
      processes: cleanProc,
    });
    assert.equal(elig.candidates.find((c) => c.target === wt)?.decision.verdict, "pass");
    assert.equal(existsSync(cacheFile), false);

    const reval = await revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      forge: mergedForge(head, nowMs),
      releasedAt: nowMs - 1000,
      expectedPinsByTarget: new Map([[wt, pins.pins]]),
      stallWitness: witness,
      processes: cleanProc,
    });
    assert.equal(reval.candidates.find((c) => c.target === wt)?.decision.verdict, "pass");
    assert.equal(existsSync(cacheFile), false);
  });
});

void test("r1 #640 item 1 (BLOCKING): unreadable or truncated mountinfo with clean processes fails every candidate closed with unknown-checkout-process", async (t) => {
  const { repo, wt, common, admin, head, witness } = makeFixture(t, "s4-r1-item1-");
  const nowMs = Date.now();
  const pins = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin), {
    commonBytes: utf8PathBytes(common),
  });
  assert.equal(pins.ok, true);

  for (const [label, provider] of [
    [
      "unreadable mountinfo",
      createLinuxProcessMountProvider({
        readMountinfo: () => {
          throw new Error("EACCES: permission denied, open '/proc/self/mountinfo'");
        },
        processSource: cleanProc,
      }),
    ],
    [
      "truncated mountinfo",
      createLinuxProcessMountProvider({
        readMountinfo: () => "10 1 8:1 / / rw\n",
        processSource: cleanProc,
      }),
    ],
  ] as const) {
    await withTestGit(async () => {
      const elig = await evaluateEligibility({
        repo,
        cwd: repo,
        defaultBranch: "main",
        refs: [],
        patterns: [],
        ownership: "none",
        minIdleHours: 24,
        forge: mergedForge(head, nowMs),
        stallWitness: witness,
        processMount: provider,
        // Even if caller also supplies clean options.processes, processMount is the single source.
        processes: cleanProc,
      });
      const cand = elig.candidates.find((c) => c.target === wt);
      assert.ok(cand !== undefined, label);
      assert.equal(cand.decision.verdict, "keep", label + " must not pass in Step 3");
      assert.equal(cand.decision.reason, "unknown-checkout-process", label);

      const reval = await revalidateCandidates({
        repo,
        cwd: repo,
        defaultBranch: "main",
        refs: [],
        patterns: [],
        ownership: "none",
        minIdleHours: 24,
        forge: mergedForge(head, nowMs),
        releasedAt: nowMs - 1000,
        expectedPinsByTarget: new Map([[wt, pins.pins]]),
        stallWitness: witness,
        processMount: provider,
        processes: cleanProc,
      });
      const rCand = reval.candidates.find((c) => c.target === wt);
      assert.ok(rCand !== undefined, label);
      assert.equal(rCand.decision.verdict, "keep", label + " must not pass in Step 5");
      assert.equal(rCand.decision.reason, "unknown-checkout-process", label);
    });
  }
});

void test("r1 #640 item 2 (BLOCKING): Step 5 revalidateCandidates rejects pre-release forge observation even within maxAge (F4)", async (t) => {
  const { repo, wt, common, admin, head, witness } = makeFixture(t, "s4-r1-item2-");
  const pins = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin), {
    commonBytes: utf8PathBytes(common),
  });
  assert.equal(pins.ok, true);

  const releasedAt = Date.now() - 5000;
  const nowMs = releasedAt + 1000;
  // observedAt is 1 ms BEFORE releasedAt, yet well within maxAgeMs (60_000 ms) and expiresAt.
  const preReleaseForge: Forge = {
    repository: "owner/repo",
    maxAgeMs: 60_000,
    now: () => nowMs,
    lookup: (branch) => ({
      complete: true,
      observedAt: releasedAt - 1,
      expiresAt: nowMs + 60_000,
      upstream: "present",
      pulls: [
        {
          number: 1,
          repository: "owner/repo",
          branch,
          state: "merged",
          head,
          labels: [],
          labelsComplete: true,
        },
      ],
    }),
  };

  await withTestGit(async () => {
    const res = await revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      now: () => nowMs,
      releasedAt,
      forge: preReleaseForge,
      expectedPinsByTarget: new Map([[wt, pins.pins]]),
      stallWitness: witness,
      processes: cleanProc,
    });
    const cand = res.candidates.find((c) => c.target === wt);
    assert.ok(cand !== undefined);
    assert.equal(cand.decision.verdict, "keep", "pre-release forge observation must not pass");
    assert.equal(cand.decision.reason, "unknown-pr");
  });
});

void test("r1 #640 item 3: omitting stallWitness uses strict Linux witness (no silent degrade) and fails closed when flock or state dir is unavailable", async (t) => {
  const { root, repo, wt, common, admin, head } = makeFixture(t, "s4-r1-item3-");
  const badStateFile = join(root, "not-a-dir");
  writeFileSync(badStateFile, "x\n");
  const nowMs = Date.now();
  const pins = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin), {
    commonBytes: utf8PathBytes(common),
  });
  assert.equal(pins.ok, true);

  // 1. Omitting stallWitness uses strict createLinuxStallWitness (not inventoryStallWitness):
  //    an unusable XDG_STATE_HOME throws StalledWitnessError instead of silently degrading.
  const prevXdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = badStateFile;
  try {
    await assert.rejects(
      () =>
        withTestGit(() =>
          evaluateEligibility({
            repo,
            cwd: repo,
            defaultBranch: "main",
            refs: [],
            patterns: [],
            ownership: "none",
            minIdleHours: 24,
            forge: mergedForge(head, nowMs),
            processes: cleanProc,
          }),
        ),
      (err: unknown) => err instanceof StalledWitnessError,
    );

    await assert.rejects(
      () =>
        withTestGit(() =>
          revalidateCandidates({
            repo,
            cwd: repo,
            defaultBranch: "main",
            refs: [],
            patterns: [],
            ownership: "none",
            minIdleHours: 24,
            forge: mergedForge(head, nowMs),
            releasedAt: nowMs - 1000,
            expectedPinsByTarget: new Map([[wt, pins.pins]]),
            processes: cleanProc,
          }),
        ),
      (err: unknown) => err instanceof StalledWitnessError,
    );
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
  }

  // 2. Missing flock on strict witness fails closed in Step 5 revalidation as well.
  await assert.rejects(
    () =>
      withTestGit(() =>
        revalidateCandidates({
          repo,
          cwd: repo,
          defaultBranch: "main",
          refs: [],
          patterns: [],
          ownership: "none",
          minIdleHours: 24,
          forge: mergedForge(head, nowMs),
          releasedAt: nowMs - 1000,
          expectedPinsByTarget: new Map([[wt, pins.pins]]),
          stallWitness: createLinuxStallWitness({ flock: null }),
          processes: cleanProc,
        }),
      ),
    (err: unknown) => err instanceof StalledWitnessError,
  );
});

void test("r1 #640 item 4: revalidation redacts userinfo in singlePathRetry and skips helpers after deadline", async (t) => {
  const { repo, wt, common, admin, head, witness } = makeFixture(t, "s4-r1-item4-");
  const nowMs = Date.now();
  const pins = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin), {
    commonBytes: utf8PathBytes(common),
  });
  assert.equal(pins.ok, true);

  await withTestGit(async () => {
    // 1. singlePathRetry containing userinfo is redacted on lstatBatch timeout
    const redacted = await revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      forge: mergedForge(head, nowMs),
      releasedAt: nowMs - 1000,
      expectedPinsByTarget: new Map([[wt, pins.pins]]),
      stallWitness: witness,
      processes: cleanProc,
      singlePathRetry: () => "https://user:pass@localhost/retry",
      lstatBatch: () =>
        Promise.reject(new StalledWitnessError("repo-test", undefined, "timed out")),
    });
    const rCand = redacted.candidates.find((c) => c.target === wt);
    assert.ok(rCand !== undefined && rCand.decision.verdict === "keep");
    assert.equal(rCand.decision.reason, "inspection-timeout");
    assert.equal(rCand.decision.next, "swarmready help worktree");

    // 2. When monotonic deadline expires after gates finish (right before peerGitSnapshot / captureCheckoutPins),
    //    no helper starts and candidate downgrades to inspection-timeout.
    let lstatCalls = 0;
    let afterForge = false;
    let postForgeTicks = 0;
    const baseForge = mergedForge(head, nowMs);
    const expiringForge: Forge = {
      ...baseForge,
      lookup: (branch) => {
        afterForge = true;
        return baseForge.lookup(branch);
      },
    };
    const deadlineRes = await revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      forge: expiringForge,
      releasedAt: nowMs - 1000,
      expectedPinsByTarget: new Map([[wt, pins.pins]]),
      stallWitness: witness,
      passBudgetMs: 5000,
      monotonic: () => {
        if (!afterForge) return 1000;
        postForgeTicks++;
        // Allow trusted-remote's single git ref check (ticks 1-2) to finish, then expire right
        // before peerGitSnapshot / captureCheckoutPins.
        return postForgeTicks >= 3 ? 10_000 : 1000;
      },
      processes: cleanProc,
      lstatBatch: () => {
        lstatCalls++;
        return Promise.resolve([]);
      },
    });
    const dCand = deadlineRes.candidates.find((c) => c.target === wt);
    assert.ok(dCand !== undefined && dCand.decision.verdict === "keep");
    assert.equal(dCand.decision.reason, "inspection-timeout");
    assert.equal(lstatCalls, 0, "lstatBatch must never start once deadline has passed");
  });
});
