import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { shellQuote } from "../shared/output.ts";
import { childProcess, execFileSync, testGitPath } from "../test/worktree-process.ts";
import { emptyOptions, type Context, type Pass } from "./gate.ts";
import { gate as gitIdentityGate } from "./gates/git-identity.ts";
import { gitProgram, requireProgram, shellProgram, withGitSelection } from "./git-program.ts";
import {
  checkoutCeiling,
  inspectGit,
  InspectionTimeoutError,
  outsideBatch,
  type GitInspection,
} from "./git.ts";
import {
  identityWorkerArgs,
  lookupIdentities,
  parseBatch,
  resolveIdentities,
  type Candidate,
} from "./identity-batch.ts";
import { worker, writeIdentityBatch } from "./identity-worker.ts";
import { verified, verifyBatch } from "./identity.ts";
import { inventory } from "./inventory.ts";
import { registrations, type Registration } from "./registrations.ts";
import { StalledWitnessError } from "./stall-witness.ts";
import { superviseProcess, superviseProcessResult } from "./supervise-process.ts";
import { runWithWitnessContext } from "./witness-context.ts";

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

interface IdentityFixture {
  readonly root: string;
  readonly repo: string;
  readonly common: string;
  readonly first: string;
  readonly second: string;
  readonly firstEntry: Registration;
  readonly secondEntry: Registration;
  readonly firstCandidate: Candidate;
  readonly secondCandidate: Candidate;
}

function makeFixture(t: TestContext): IdentityFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "identity-timeout-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const first = join(root, "first");
  const second = join(root, "second");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
  git("init", "-q", "-b", "main", repo);
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "init");
  git("-C", repo, "worktree", "add", "-q", "--detach", first);
  git("-C", repo, "worktree", "add", "-q", "--detach", second);
  const common = realpathSync(join(repo, ".git"));
  const entries = registrations(git("-C", repo, "worktree", "list", "--porcelain", "-z"));
  const firstEntry = entries.find((entry) => entry.path === first);
  const secondEntry = entries.find((entry) => entry.path === second);
  assert.ok(firstEntry !== undefined && secondEntry !== undefined);

  const candidateFor = (target: string, name: string): Candidate => {
    const admin = join(common, "worktrees", name);
    const st = statSync(admin, { bigint: true });
    return { target, admin, dev: String(st.dev), ino: String(st.ino) };
  };
  return {
    root,
    repo,
    common,
    first,
    second,
    firstEntry,
    secondEntry,
    firstCandidate: candidateFor(first, "first"),
    secondCandidate: candidateFor(second, "second"),
  };
}

function makeContext(
  fixture: IdentityFixture,
  entry: Registration,
  candidate: Candidate,
  git: GitInspection,
): Context {
  return {
    admin: undefined,
    treeConfig: undefined,
    ownership: {
      mode: "none",
      check: () => "clear",
      inspect: () => ({ state: "clear", next: "" }),
      next: "swarmready worktree inventory",
    },
    processes: () => Promise.resolve({ paths: [], complete: true, partial: false }),
    entry,
    options: emptyOptions(fixture.repo, fixture.repo),
    common: fixture.common,
    git,
    program: gitProgram(),
    target: candidate.target,
    sharedTarget: false,
    candidate,
    identityNext: "git -C " + shellQuote(entry.path) + " rev-parse --absolute-git-dir",
    registeredPaths: [fixture.repo, fixture.first, fixture.second],
    gitRepo: "git -C " + shellQuote(fixture.repo),
    retry: "swarmready worktree inventory --repo-dir " + shellQuote(fixture.repo),
  };
}

void test("git-identity reports inspection-timeout on real git rev-parse deadline and keeps verified peer isolated", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const fixture = makeFixture(t);
  // Trigger matches() fallback so this test exercises real git rev-parse deadline handling.
  writeFileSync(join(fixture.firstCandidate.admin, "config.worktree"), "\n");
  writeFileSync(join(fixture.secondCandidate.admin, "config.worktree"), "\n");
  const binDir = join(fixture.root, "bin");
  const savedPath = process.env.PATH;
  t.after(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  });
  execFileSync("mkdir", ["-p", binDir]);
  writeFileSync(
    join(binDir, "git"),
    [
      "#!/bin/sh",
      'if [ "$PWD" = ' + shellQuote(fixture.first) + " ]; then",
      "  exec sleep 15",
      "fi",
      "exec " + shellQuote(realGit) + ' "$@"',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  process.env.PATH = binDir + ":/usr/bin:/bin";

  await withGitSelection(async () => {
    const program = requireProgram(gitProgram());
    const boundedGit =
      (target: string): GitInspection =>
      (cwd, args) =>
        inspectGit(
          program,
          cwd,
          args,
          checkoutCeiling(target),
          target === fixture.first ? 150 : 2000,
        );
    const slowCtx = makeContext(
      fixture,
      fixture.firstEntry,
      fixture.firstCandidate,
      boundedGit(fixture.first),
    );
    const fastCtx = makeContext(
      fixture,
      fixture.secondEntry,
      fixture.secondCandidate,
      boundedGit(fixture.second),
    );
    const pass: Pass = { candidates: [slowCtx, fastCtx] };
    const [slowFailure, fastFailure] = await Promise.all([
      gitIdentityGate.check(slowCtx, pass),
      gitIdentityGate.check(fastCtx, pass),
    ]);

    assert.deepEqual(slowFailure, { reason: "inspection-timeout", next: slowCtx.retry });
    assert.equal(slowCtx.admin, undefined);
    assert.equal(fastFailure, undefined);
    assert.equal(fastCtx.admin, fixture.secondCandidate.admin);
  });
});

void test("git-identity keeps fast non-zero git rev-parse exit and malformed output as unreadable-git-identity", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const fixture = makeFixture(t);
  writeFileSync(join(fixture.firstCandidate.admin, "config.worktree"), "\n");
  writeFileSync(join(fixture.secondCandidate.admin, "config.worktree"), "\n");
  const binDir = join(fixture.root, "bin");
  const savedPath = process.env.PATH;
  t.after(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  });
  execFileSync("mkdir", ["-p", binDir]);
  writeFileSync(
    join(binDir, "git"),
    [
      "#!/bin/sh",
      'if [ "$PWD" = ' + shellQuote(fixture.first) + " ]; then",
      '  printf "fatal: corrupted gitfile\\n" >&2',
      "  exit 128",
      "fi",
      'if [ "$PWD" = ' + shellQuote(fixture.second) + " ]; then",
      '  printf "malformed-identity\\n"',
      "  exit 0",
      "fi",
      "exec " + shellQuote(realGit) + ' "$@"',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  process.env.PATH = binDir;

  await withGitSelection(async () => {
    const program = requireProgram(gitProgram());
    const boundedGit =
      (target: string): GitInspection =>
      (cwd, args) =>
        inspectGit(program, cwd, args, checkoutCeiling(target), 2000);
    const exitCtx = makeContext(
      fixture,
      fixture.firstEntry,
      fixture.firstCandidate,
      boundedGit(fixture.first),
    );
    const malformedCtx = makeContext(
      fixture,
      fixture.secondEntry,
      fixture.secondCandidate,
      boundedGit(fixture.second),
    );
    const pass: Pass = { candidates: [exitCtx, malformedCtx] };
    const [exitFailure, malformedFailure] = await Promise.all([
      gitIdentityGate.check(exitCtx, pass),
      gitIdentityGate.check(malformedCtx, pass),
    ]);

    assert.deepEqual(exitFailure, {
      reason: "unreadable-git-identity",
      next: exitCtx.identityNext,
    });
    assert.deepEqual(malformedFailure, {
      reason: "unreadable-git-identity",
      next: malformedCtx.identityNext,
    });
  });
});

void test("git-identity reports inspection-timeout on StalledWitnessError and blocked witness", async (t) => {
  const fixture = makeFixture(t);
  writeFileSync(join(fixture.firstCandidate.admin, "config.worktree"), "\n");

  const stalledCtx = makeContext(fixture, fixture.firstEntry, fixture.firstCandidate, () =>
    Promise.reject(new StalledWitnessError("repo-test", "/tmp/stalled.lock", "fuser -v /lock")),
  );
  await withGitSelection(async () => {
    const program = requireProgram(gitProgram());
    const peer = makeContext(fixture, fixture.secondEntry, fixture.secondCandidate, (cwd, args) =>
      inspectGit(program, cwd, args, checkoutCeiling(fixture.second), 2000),
    );
    const pass: Pass = { candidates: [stalledCtx, peer] };
    const stalledFailure = await gitIdentityGate.check(stalledCtx, pass);
    assert.deepEqual(stalledFailure, { reason: "inspection-timeout", next: stalledCtx.retry });

    // Repo-scoped StalledWitnessError short-circuits outsideLstatBatch, so peers in the same pass fail closed.
    assert.deepEqual(await gitIdentityGate.check(peer, pass), {
      reason: "inspection-timeout",
      next: peer.retry,
    });
    assert.equal(peer.admin, undefined);
    const blockedCtx = makeContext(
      fixture,
      fixture.secondEntry,
      fixture.secondCandidate,
      (cwd, args) => inspectGit(program, cwd, args, checkoutCeiling(fixture.second), 2000),
    );
    const blockedFailure = await runWithWitnessContext(
      {
        scope: "repo-blocked",
        prepareHelper: () =>
          Promise.resolve({
            action: "blocked",
            witnessPath: "/lock",
            diagnostic: "fuser -v /lock",
          }),
        finishHelper: () => Promise.resolve(),
      },
      async () => gitIdentityGate.check(blockedCtx, { candidates: [blockedCtx] }),
    );
    assert.deepEqual(blockedFailure, { reason: "inspection-timeout", next: blockedCtx.retry });
  });
});

for (const phase of ["paths", "lstat"] as const)
  void test(
    "git-identity fails closed with inspection-timeout when shared " +
      (phase === "paths" ? "outsideBatch(paths)" : "outsideLstatBatch") +
      " hits its deadline",
    async (t) => {
      const fixture = makeFixture(t);
      await withGitSelection(async () => {
        const program = requireProgram(gitProgram());
        const firstCtx = makeContext(
          fixture,
          fixture.firstEntry,
          fixture.firstCandidate,
          (cwd, args) => inspectGit(program, cwd, args, checkoutCeiling(fixture.first), 2000),
        );
        const secondCtx = makeContext(
          fixture,
          fixture.secondEntry,
          fixture.secondCandidate,
          (cwd, args) => inspectGit(program, cwd, args, checkoutCeiling(fixture.second), 2000),
        );

        let clock = 1000;
        const realSpawn = childProcess.spawn.bind(childProcess);
        t.mock.method(performance, "now", () => clock);
        t.mock.method(
          childProcess,
          "spawn",
          (...spawnArgs: Parameters<typeof childProcess.spawn>) => {
            const argv = spawnArgs[1];
            const isTargetBatch =
              Array.isArray(argv) &&
              (phase === "paths"
                ? argv.includes("paths")
                : argv.includes("lstat-batch") ||
                  argv.some((item) => typeof item === "string" && item.includes("lstatSync(raw")));
            const child = realSpawn(...spawnArgs);
            if (isTargetBatch) clock += 3000;
            return child;
          },
        );
        syncBuiltinESMExports();
        try {
          const pass: Pass = { candidates: [firstCtx, secondCtx] };
          const [firstFailure, secondFailure] = await Promise.all([
            gitIdentityGate.check(firstCtx, pass),
            gitIdentityGate.check(secondCtx, pass),
          ]);
          assert.deepEqual(firstFailure, {
            reason: "inspection-timeout",
            next: firstCtx.retry,
          });
          assert.deepEqual(secondFailure, {
            reason: "inspection-timeout",
            next: secondCtx.retry,
          });
          assert.equal(firstCtx.admin, undefined);
          assert.equal(secondCtx.admin, undefined);
        } finally {
          t.mock.restoreAll();
          syncBuiltinESMExports();
        }
      });
    },
  );

void test("verifyBatch returns typed outcomes, preserves verified() contract, and keeps non-timeout outsideBatch unreadable", async (t) => {
  const fixture = makeFixture(t);
  writeFileSync(join(fixture.firstCandidate.admin, "config.worktree"), "\n");
  await withGitSelection(async () => {
    const program = requireProgram(gitProgram());
    const realGit =
      (target: string): GitInspection =>
      (cwd, args) =>
        inspectGit(program, cwd, args, checkoutCeiling(target), 2000);

    const timedOutCtx = makeContext(fixture, fixture.firstEntry, fixture.firstCandidate, () =>
      Promise.reject(new InspectionTimeoutError()),
    );
    const healthyCtx = makeContext(
      fixture,
      fixture.secondEntry,
      fixture.secondCandidate,
      realGit(fixture.second),
    );
    const outcomes = await verifyBatch([timedOutCtx, healthyCtx]);
    assert.deepEqual(outcomes.get(timedOutCtx), { kind: "timeout" });
    const healthyOutcome = outcomes.get(healthyCtx);
    assert.equal(healthyOutcome?.kind, "verified");
    assert.equal(healthyOutcome.admin, fixture.secondCandidate.admin);
    const targetStat = statSync(fixture.secondCandidate.target, { bigint: true });
    const gitStat = statSync(join(fixture.secondCandidate.target, ".git"), { bigint: true });
    const adminStat = statSync(fixture.secondCandidate.admin, { bigint: true });
    assert.deepEqual(healthyOutcome.pins, {
      target: {
        dev: String(targetStat.dev),
        ino: String(targetStat.ino),
        birthtimeNs: String(targetStat.birthtimeNs),
      },
      gitFile: {
        dev: String(gitStat.dev),
        ino: String(gitStat.ino),
        birthtimeNs: String(gitStat.birthtimeNs),
      },
      admin: {
        dev: String(adminStat.dev),
        ino: String(adminStat.ino),
        birthtimeNs: String(adminStat.birthtimeNs),
      },
    });

    // Existing verified() callers keep their string | false contract.
    assert.equal(
      await verified(
        fixture.secondEntry,
        fixture.secondCandidate,
        fixture.common,
        realGit(fixture.second),
      ),
      fixture.secondCandidate.admin,
    );
    assert.equal(
      await verified(fixture.firstEntry, fixture.firstCandidate, fixture.common, () =>
        Promise.reject(new InspectionTimeoutError()),
      ),
      false,
    );

    // Non-timeout outsideBatch failures stay fail-closed as unreadable-git-identity.
    const failedPass: Pass = {
      candidates: [healthyCtx],
      verified: Promise.reject(new Error("Incomplete path inspection")),
    };
    const nonTimeoutFailure = await gitIdentityGate.check(healthyCtx, failedPass);
    assert.deepEqual(nonTimeoutFailure, {
      reason: "unreadable-git-identity",
      next: healthyCtx.identityNext,
    });

    // Real outsideBatch rejects with InspectionTimeoutError when its deadline expires.
    let clock = 5000;
    const realSpawn = childProcess.spawn.bind(childProcess);
    t.mock.method(performance, "now", () => clock);
    t.mock.method(childProcess, "spawn", (...spawnArgs: Parameters<typeof childProcess.spawn>) => {
      const child = realSpawn(...spawnArgs);
      clock += 3000;
      return child;
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        () => outsideBatch("paths", [fixture.first]),
        (error: unknown) => error instanceof InspectionTimeoutError,
      );
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
});

void test("superviseProcessResult distinguishes real deadline from non-zero exit, strict stderr, and blocked witness on Node", async () => {
  const ok = await superviseProcessResult(shellProgram(), ["-c", "printf ok"], 2000, false);
  assert.equal(ok.ok, true);
  assert.equal(ok.output.toString(), "ok");

  const nonZero = await superviseProcessResult(shellProgram(), ["-c", "exit 128"], 2000, false);
  assert.deepEqual(nonZero, { ok: false, kind: "failed" });

  const strictStderr = await superviseProcessResult(
    shellProgram(),
    ["-c", "printf err >&2"],
    2000,
    false,
    { rejectStderr: true },
  );
  assert.deepEqual(strictStderr, { ok: false, kind: "failed" });

  const survivingGroup = await superviseProcessResult(
    shellProgram(),
    ["-c", "sleep 5 >/dev/null & exit 0"],
    2000,
    false,
  );
  assert.deepEqual(survivingGroup, { ok: false, kind: "failed" });

  const timedOut = await superviseProcessResult(shellProgram(), ["-c", "exec sleep 15"], 80, false);
  assert.deepEqual(timedOut, { ok: false, kind: "timeout" });

  const blocked = await runWithWitnessContext(
    {
      scope: "repo-native-check",
      prepareHelper: () =>
        Promise.resolve({
          action: "blocked",
          witnessPath: "/var/lock/stalled.lock",
          diagnostic: "fuser -v /var/lock/stalled.lock",
        }),
      finishHelper: () => Promise.resolve(),
    },
    () => superviseProcessResult(shellProgram(), ["-c", "printf ok"], 2000, false),
  );
  assert.deepEqual(blocked, {
    ok: false,
    kind: "blocked",
    scope: "repo-native-check",
    witnessPath: "/var/lock/stalled.lock",
    diagnostic: "fuser -v /var/lock/stalled.lock",
  });
  // Existing superviseProcess returns undefined for all non-ok outcomes.
  assert.equal(await superviseProcess(shellProgram(), ["-c", "exit 128"], 2000, false), undefined);
});

void test("superviseProcessResult classifies native observer deadlines vs non-timeout failures deterministically", async (t) => {
  const globals = globalThis as Record<string, unknown>;
  const names = [
    "__srProcStart",
    "__srProcPid",
    "__srProcStep",
    "__srProcReadStdout",
    "__srProcReadStderr",
    "__srProcCancel",
    "__srProcClose",
    "__srProcReap",
  ] as const;
  const saved = new Map<string, unknown>(names.map((name) => [name, globals[name]]));
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete globals[name];
      else globals[name] = value;
    }
  });

  let clock = 1000;
  t.mock.method(performance, "now", () => clock);

  const installFfi = (config: {
    start?: () => number;
    step?: (meta: Buffer) => number;
    readStdout?: (dst: Buffer) => number;
  }) => {
    globals.__srProcStart = config.start ?? (() => 1);
    globals.__srProcPid = () => 4242;
    globals.__srProcStep = (_handle: number, meta: Buffer) => config.step?.(meta) ?? 0;
    globals.__srProcReadStdout = (_handle: number, dst: Buffer) =>
      config.readStdout?.(dst) ?? dst.length;
    globals.__srProcReadStderr = () => 0;
    globals.__srProcCancel = () => 0;
    globals.__srProcClose = () => undefined;
    globals.__srProcReap = () => 0;
  };

  // 1. Native SR_TIMEOUT (flags bit 0) -> timeout.
  installFfi({
    step: (meta) => {
      meta.writeUInt32LE(2, 0); // SR_FAILED
      meta.writeUInt32LE(1, 4); // SR_TIMEOUT
      return 0;
    },
  });
  assert.deepEqual(await superviseProcessResult(shellProgram(), ["-c", "exit 0"], 2000, true), {
    ok: false,
    kind: "timeout",
  });

  // 2. Native non-zero exit (exitCode 128, no SR_TIMEOUT) stays failed even if teardown crosses deadline.
  clock = 1000;
  installFfi({
    step: (meta) => {
      meta.writeUInt32LE(1, 0); // SR_DONE
      meta.writeUInt32LE(0, 4); // flags = 0
      meta.writeInt32LE(128, 8); // exitCode = 128
      meta.writeUInt32LE(0, 12); // signal = 0
      clock = 5000; // simulate clock crossing deadline during cleanup
      return 0;
    },
  });
  assert.deepEqual(await superviseProcessResult(shellProgram(), ["-c", "exit 128"], 2000, true), {
    ok: false,
    kind: "failed",
  });

  // 3. Native SR_FAILED without SR_TIMEOUT (e.g. strict stderr EPROTO) -> failed.
  clock = 1000;
  installFfi({
    step: (meta) => {
      meta.writeUInt32LE(2, 0); // SR_FAILED
      meta.writeUInt32LE(0, 4); // no SR_TIMEOUT
      return 0;
    },
  });
  assert.deepEqual(
    await superviseProcessResult(shellProgram(), ["-c", "exit 0"], 2000, true, {
      rejectStderr: true,
    }),
    { ok: false, kind: "failed" },
  );

  // 4. Native SR_DONE exit 0 whose stdout read completes past deadline -> timeout.
  clock = 1000;
  installFfi({
    step: (meta) => {
      meta.writeUInt32LE(1, 0); // SR_DONE
      meta.writeUInt32LE(0, 4);
      meta.writeInt32LE(0, 8);
      meta.writeUInt32LE(0, 12);
      meta.writeUInt32LE(2, 20); // stdout size
      return 0;
    },
    readStdout: (dst) => {
      Buffer.from("ok").copy(dst);
      clock = 5000;
      return 2;
    },
  });
  assert.deepEqual(await superviseProcessResult(shellProgram(), ["-c", "printf ok"], 2000, true), {
    ok: false,
    kind: "timeout",
  });

  // 5. Native start returning -ETIMEDOUT -> timeout; -ENOENT -> failed.
  clock = 1000;
  installFfi({ start: () => (process.platform === "darwin" ? -60 : -110) });
  assert.deepEqual(await superviseProcessResult(shellProgram(), ["-c", "exit 0"], 2000, true), {
    ok: false,
    kind: "timeout",
  });

  clock = 1000;
  installFfi({ start: () => -2 });
  assert.deepEqual(await superviseProcessResult(shellProgram(), ["-c", "exit 0"], 2000, true), {
    ok: false,
    kind: "failed",
  });
});

void test("classifier Git deadline keeps every checkout with inspection-timeout", async (t) => {
  const { root, repo, first, second, common } = makeFixture(t);
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const saved = process.env.PATH;
  t.after(() => {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  });
  writeFileSync(
    join(root, "git"),
    [
      "#!/bin/sh",
      'if [ "$PWD" = ' +
        shellQuote(first) +
        ' ] && [ "$3" = --absolute-git-dir ]; then exec /bin/sleep 10; fi',
      "exec " + shellQuote(realGit) + ' "$@"',
    ].join("\n"),
    { mode: 0o700 },
  );
  process.env.PATH = root + ":/usr/bin:/bin";
  const rows = await inventory({ repo, cwd: repo, defaultBranch: "main", refs: [], patterns: [] });
  for (const path of [first, second])
    assert.equal(rows.find((row) => row.path === path)?.reason, "inspection-timeout");
  // Exercise the native worker entry under Node with the same slow Git.
  const hex = (path: string) => Buffer.from(path).toString("hex");
  const worker = new URL("./git.ts", import.meta.url);
  const output = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "const {writeNativeIdentity} = await import(process.argv[1]); writeNativeIdentity(process.argv.slice(2));",
      worker.href,
      ...[join(root, "git"), common, first, second].map(hex),
    ],
    { timeout: 10000 },
  );
  assert.equal(output.toString(), "SR1 BEGIN 0\nSR1 TIMEOUT 0 " + hex(first) + "\nSR1 END 1\n");
});

for (const error of [
  new InspectionTimeoutError(),
  new StalledWitnessError("scope", "/lock", "blocked"),
  new Error("Inspection failed or exceeded its deadline"),
])
  void test("classifier fails closed on " + error.name, async (t) => {
    const { repo, first, second } = makeFixture(t);
    const rows = await inventory({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      identityLookup: () => Promise.reject(error),
    });
    for (const path of [first, second])
      assert.equal(
        rows.find((row) => row.path === path)?.reason,
        error.name === "Error" ? "unreadable-git-identity" : "inspection-timeout",
      );
  });

void test("Node keeps timely output when witness cleanup crosses the deadline", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const output = await runWithWitnessContext(
    {
      scope: "test",
      prepareHelper: () =>
        Promise.resolve({
          action: "launch",
          launch: { program: shellProgram(), args: ["-c", 'exec "$@"', "test"], file: "/lock" },
        }),
      finishHelper: () => {
        now += 3000;
        return Promise.resolve();
      },
    },
    () => superviseProcess(shellProgram(), ["-c", "printf ok"], 2000, false),
  );
  assert.equal(output?.toString(), "ok");
});

void test("unavailable witness keeps identity unreadable without claiming a stall", async (t) => {
  const f = makeFixture(t);
  const ctx = makeContext(f, f.firstEntry, f.firstCandidate, () =>
    assert.fail("blocked before Git"),
  );
  const failure = await runWithWitnessContext(
    {
      scope: "test",
      prepareHelper: () => Promise.resolve({ action: "blocked", diagnostic: undefined }),
      finishHelper: () => Promise.resolve(),
    },
    async () => gitIdentityGate.check(ctx, { candidates: [ctx] }),
  );
  assert.deepEqual(failure, { reason: "unreadable-git-identity", next: ctx.identityNext });
});

void test("two-level budget: single 2,000 ms git call and 2x1,800 ms small batch succeed via lookupIdentities", async (t) => {
  const { root, first, second, common } = makeFixture(t);
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const hex = (value: string) => Buffer.from(value).toString("hex");
  const savedPath = process.env.PATH;
  t.after(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  });

  // 1. Single git call taking 2,000 ms in a 1-entry batch (Node + native parity).
  const slowOneDir = join(root, "bin-slow-one");
  execFileSync("mkdir", ["-p", slowOneDir]);
  const slowOneGit = join(slowOneDir, "git");
  writeFileSync(
    slowOneGit,
    [
      "#!/bin/sh",
      'if [ "$PWD" = ' +
        shellQuote(first) +
        ' ] && [ "$3" = --absolute-git-dir ]; then /bin/sleep 2; fi',
      "exec " + shellQuote(realGit) + ' "$@"',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  process.env.PATH = slowOneDir + ":/usr/bin:/bin";
  await withGitSelection(async () => {
    const program = requireProgram(gitProgram());
    const transport = await lookupIdentities([hex(common), hex(first)], program);
    const parsed = parseBatch(transport, 1);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.rows[0]?.kind, "found");
    assert.equal(parsed.rows[0].target, first);
  });

  // Native writeIdentityBatch parity for the same 2,000 ms git call.
  const nativeWorkerUrl = new URL("./git.ts", import.meta.url).href;
  const nativeArgs = identityWorkerArgs([hex(common), hex(first)]).workerData;
  const nativeOneOut = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "const {writeNativeIdentity} = await import(process.argv[1]); writeNativeIdentity(process.argv.slice(2));",
      nativeWorkerUrl,
      hex(slowOneGit),
      ...nativeArgs,
    ],
    { timeout: 10000 },
  );
  const parsedNativeOne = parseBatch(
    {
      status: 0,
      signal: null,
      error: undefined,
      stdout: nativeOneOut,
      stderr: Buffer.alloc(0),
    },
    1,
  );
  assert.equal(parsedNativeOne.ok, true);
  assert.equal(parsedNativeOne.rows[0]?.kind, "found");
  assert.equal(parsedNativeOne.rows[0].target, first);

  // 2. Small batch (2 git entries x 1,800 ms = 3.6 s) succeeds for both.
  const slowTwoDir = join(root, "bin-slow-two");
  execFileSync("mkdir", ["-p", slowTwoDir]);
  writeFileSync(
    join(slowTwoDir, "git"),
    [
      "#!/bin/sh",
      'if [ "$3" = --absolute-git-dir ]; then /bin/sleep 1.8; fi',
      "exec " + shellQuote(realGit) + ' "$@"',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  process.env.PATH = slowTwoDir + ":/usr/bin:/bin";
  await withGitSelection(async () => {
    const program = requireProgram(gitProgram());
    const transport = await lookupIdentities([hex(common), hex(first), hex(second)], program);
    const parsed = parseBatch(transport, 2);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.rows[0]?.kind, "found");
    assert.equal(parsed.rows[0].target, first);
    assert.equal(parsed.rows[1]?.kind, "found");
    assert.equal(parsed.rows[1].target, second);
  });
});

void test("two-level budget: short timeoutMs=800 emits clean SR1 TIMEOUT and WL-stalled-fuse sleep 10 cuts off at ~5 s", async (t) => {
  const { root, first, common } = makeFixture(t);
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const hex = (value: string) => Buffer.from(value).toString("hex");
  const savedPath = process.env.PATH;
  t.after(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  });

  const stallDir = join(root, "bin-stall");
  execFileSync("mkdir", ["-p", stallDir]);
  const stallGit = join(stallDir, "git");
  writeFileSync(
    stallGit,
    [
      "#!/bin/sh",
      'if [ "$PWD" = ' +
        shellQuote(first) +
        ' ] && [ "$3" = --absolute-git-dir ]; then exec /bin/sleep 10; fi',
      "exec " + shellQuote(realGit) + ' "$@"',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  process.env.PATH = stallDir + ":/usr/bin:/bin";

  // 4. Short caller timeoutMs = 800 caps budget/call < 800 (budget:600, call:600), and executing
  //    the worker directly with those emitted tokens returns clean SR1 TIMEOUT without a
  //    supervisor startup-jitter race under heavy host load.
  const shortPlan = identityWorkerArgs([hex(common), hex(first)], 800);
  assert.deepEqual(shortPlan.workerData.slice(0, 3), [hex(common), "budget:600", "call:600"]);
  assert.equal(shortPlan.effectiveTimeoutMs, 800);
  const shortOut = execFileSync(
    process.execPath,
    ["-e", worker, "--", hex(stallGit), ...shortPlan.workerData],
    { timeout: 10000 },
  );
  const shortParsed = parseBatch(
    {
      status: 0,
      signal: null,
      error: undefined,
      stdout: shortOut,
      stderr: Buffer.alloc(0),
    },
    1,
  );
  assert.equal(shortParsed.ok, true);
  assert.deepEqual(shortParsed.rows, [{ kind: "unknown", target: first, timedOut: true }]);

  await withGitSelection(async () => {
    const program = requireProgram(gitProgram());

    // 5. Real hang (WL-stalled-fuse): sleep 10 via lookupIdentities cuts off at ~5 s with SR1 TIMEOUT.
    const hangTransport = await lookupIdentities([hex(common), hex(first)], program);
    const hangParsed = parseBatch(hangTransport, 1);
    assert.equal(hangParsed.ok, true);
    assert.deepEqual(hangParsed.rows, [{ kind: "unknown", target: first, timedOut: true }]);
  });
});

void test("two-level budget: differentiated scaling, 45 s cap, headroom scaling, and explicit token preservation", () => {
  const hex = (value: string) => Buffer.from(value).toString("hex");
  const root = hex("/r/.git");
  const gitEntry = hex("/w/g");
  const peerEntry = "p:" + hex("/w/p");
  const makeBatch = (gitCount: number, peerCount: number, prefix: string[] = []) => [
    root,
    ...prefix,
    ...Array.from({ length: gitCount }, () => gitEntry),
    ...Array.from({ length: peerCount }, () => peerEntry),
  ];

  // Differentiated scaling & 45 s cap:
  // (1 git, 0 p) -> 5000/5000
  const oneGit = identityWorkerArgs(makeBatch(1, 0));
  assert.deepEqual(oneGit.workerData.slice(0, 3), [root, "budget:5000", "call:5000"]);
  assert.equal(oneGit.effectiveTimeoutMs, 6000);

  // (1 git, 19 p) -> 6250/5000
  const twentyMixed = identityWorkerArgs(makeBatch(1, 19, ["peer-git"]));
  assert.deepEqual(twentyMixed.workerData.slice(0, 4), [
    root,
    "budget:6250",
    "call:5000",
    "peer-git",
  ]);
  assert.equal(twentyMixed.effectiveTimeoutMs, 7250);

  // (1 git, 63 p) -> 17250/5000
  const sixtyFourMixed = identityWorkerArgs(makeBatch(1, 63, ["peer-git"]));
  assert.deepEqual(sixtyFourMixed.workerData.slice(0, 4), [
    root,
    "budget:17250",
    "call:5000",
    "peer-git",
  ]);
  assert.equal(sixtyFourMixed.effectiveTimeoutMs, 18250);

  // (64 git, 0 p) -> 45000/5000
  const sixtyFourGit = identityWorkerArgs(makeBatch(64, 0));
  assert.deepEqual(sixtyFourGit.workerData.slice(0, 3), [root, "budget:45000", "call:5000"]);
  assert.equal(sixtyFourGit.effectiveTimeoutMs, 46000);

  // Short caller timeoutMs = 800 caps both budget: and call: below 800 (and below 1500).
  const shortCap = identityWorkerArgs(makeBatch(1, 0), 800);
  assert.deepEqual(shortCap.workerData.slice(0, 3), [root, "budget:600", "call:600"]);
  assert.equal(shortCap.effectiveTimeoutMs, 800);
  assert.ok(shortCap.effectiveWorkerMs < 800 && shortCap.effectiveCallMs < 800);

  // Caller timeoutMs = 2000 lands on default 1500/1500 -> omits redundant tokens.
  const defaultCap = identityWorkerArgs(makeBatch(1, 0), 2000);
  assert.deepEqual(defaultCap.workerData, [root, gitEntry]);
  assert.equal(defaultCap.effectiveTimeoutMs, 2000);

  // Caller-provided explicit budget: or call: tokens are preserved without duplication/override.
  const explicitBudget = identityWorkerArgs(makeBatch(1, 0, ["budget:9000"]));
  assert.deepEqual(explicitBudget.workerData.slice(0, 3), [root, "call:5000", "budget:9000"]);
  const explicitCall = identityWorkerArgs(makeBatch(1, 0, ["call:2500"]));
  assert.deepEqual(explicitCall.workerData.slice(0, 3), [root, "budget:5000", "call:2500"]);
  const explicitBoth = identityWorkerArgs(makeBatch(1, 0, ["budget:9000", "call:2500"]));
  assert.deepEqual(explicitBoth.workerData.slice(0, 3), [root, "budget:9000", "call:2500"]);
});

void test("two-level budget: invalid call:<ms> tokens and deterministic per-call cap parity in Node and native", async (t) => {
  const { first, second, common } = makeFixture(t);
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const hex = (value: string) => Buffer.from(value).toString("hex");

  const queries = {
    stat: (p: string) => fs.statSync(p, { bigint: true }),
    realpath: (p: string) => fs.realpathSync.native(p, { encoding: "buffer" }),
    gitAdmin: () => assert.fail("gitAdmin must not run for invalid call tokens"),
  };

  // call:0 and call:x fail closed with SR1 UNKNOWN 0 - in both Node and native.
  for (const badToken of ["call:0", "call:x"]) {
    const nodeOut = execFileSync(
      process.execPath,
      ["-e", worker, "--", hex(realGit), hex(common), badToken, hex(first)],
      { encoding: "utf8" },
    );
    assert.equal(nodeOut, "SR1 BEGIN 0\nSR1 UNKNOWN 0 -\nSR1 END 1\n", "Node " + badToken);

    const nativeOut = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          "const { writeIdentityBatch } = await import(process.argv[1]);",
          "writeIdentityBatch(process.argv.slice(2), {",
          '  stat: () => { throw new Error("unexpected stat"); },',
          '  realpath: () => { throw new Error("unexpected realpath"); },',
          '  gitAdmin: () => { throw new Error("unexpected gitAdmin"); },',
          "});",
        ].join("\n"),
        new URL("./identity-worker.ts", import.meta.url).href,
        hex(realGit),
        hex(common),
        badToken,
        hex(first),
      ],
      { encoding: "utf8" },
    );
    assert.equal(nativeOut, "SR1 BEGIN 0\nSR1 UNKNOWN 0 -\nSR1 END 1\n", "Native " + badToken);
  }

  // call:60001 exceeds 60_000 ms range -> worker exits non-zero (ok: false) in Node and throws in native.
  const badNodeRun = childProcess.spawnSync(
    process.execPath,
    ["-e", worker, "--", hex(realGit), hex(common), "call:60001", hex(first)],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  assert.notEqual(badNodeRun.status, 0);
  assert.equal(
    parseBatch(
      {
        status: badNodeRun.status,
        signal: badNodeRun.signal,
        error: badNodeRun.error,
        stdout: badNodeRun.stdout,
        stderr: badNodeRun.stderr,
      },
      1,
    ).ok,
    false,
  );
  assert.throws(
    () => writeIdentityBatch([hex(realGit), hex(common), "call:60001", hex(first)], queries),
    /Uncertain Git identity/u,
  );

  // Deterministic clock parity: budget:5000 + call:5000 with 2x 1,800 ms calls passes [5000, 3200]
  // in both Node worker and native writeIdentityBatch.
  const tmpDir = mkdtempSync(join(tmpdir(), "two-level-budget-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const nodeRecordPath = join(tmpDir, "node-record.json");
  const nodeHarness = [
    'const cp = require("node:child_process");',
    'const nodeFs = require("node:fs");',
    "const recordPath = process.env.SR_RECORD_PATH;",
    "let nowNs = 1000000000n;",
    "process.hrtime.bigint = () => nowNs;",
    "const seen = [];",
    "const realSpawnSync = cp.spawnSync;",
    "cp.spawnSync = (file, argv, options) => {",
    "  seen.push(Number(options.timeout));",
    "  nowNs += 1800000000n;",
    "  return realSpawnSync(file, argv, options);",
    "};",
    worker,
    "nodeFs.writeFileSync(recordPath, JSON.stringify(seen));",
  ].join("\n");
  const nodeStdout = execFileSync(
    process.execPath,
    [
      "-e",
      nodeHarness,
      "--",
      hex(realGit),
      hex(common),
      "budget:5000",
      "call:5000",
      hex(first),
      hex(second),
    ],
    { encoding: "utf8", env: { ...process.env, SR_RECORD_PATH: nodeRecordPath } },
  );
  const parsedNode = parseBatch(
    {
      status: 0,
      signal: null,
      error: undefined,
      stdout: Buffer.from(nodeStdout, "latin1"),
      stderr: Buffer.alloc(0),
    },
    2,
  );
  assert.equal(parsedNode.ok, true);
  assert.equal(parsedNode.rows[0]?.kind, "found");
  assert.equal(parsedNode.rows[1]?.kind, "found");
  assert.deepEqual(JSON.parse(fs.readFileSync(nodeRecordPath, "utf8")), [5000, 3200]);

  const nativeRecordPath = join(tmpDir, "native-record.json");
  const nativeStdout = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        'import { spawnSync } from "node:child_process";',
        'import { realpathSync, statSync, writeFileSync } from "node:fs";',
        "const { writeIdentityBatch } = await import(process.argv[1]);",
        "const recordPath = process.argv[2];",
        "let nowMs = 1000;",
        "performance.now = () => nowMs;",
        "const seen = [];",
        "writeIdentityBatch(process.argv.slice(3), {",
        "  stat: (p) => statSync(p, { bigint: true }),",
        '  realpath: (p) => realpathSync.native(p, { encoding: "buffer" }),',
        "  gitAdmin(prog, cwd, timeout) {",
        "    seen.push(timeout);",
        "    nowMs += 1800;",
        '    const r = spawnSync(prog, ["--no-optional-locks", "rev-parse", "--absolute-git-dir"], { cwd, env: { LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, timeout, stdio: ["ignore", "pipe", "pipe"] });',
        '    if (r.status !== 0) throw new Error("git failed");',
        "    return r.stdout.subarray(0, r.stdout.length - 1);",
        "  },",
        "});",
        "writeFileSync(recordPath, JSON.stringify(seen));",
      ].join("\n"),
      new URL("./identity-worker.ts", import.meta.url).href,
      nativeRecordPath,
      hex(realGit),
      hex(common),
      "budget:5000",
      "call:5000",
      hex(first),
      hex(second),
    ],
    { encoding: "utf8" },
  );
  const parsedNative = parseBatch(
    {
      status: 0,
      signal: null,
      error: undefined,
      stdout: Buffer.from(nativeStdout, "latin1"),
      stderr: Buffer.alloc(0),
    },
    2,
  );
  assert.equal(parsedNative.ok, true);
  assert.equal(parsedNative.rows[0]?.kind, "found");
  assert.equal(parsedNative.rows[1]?.kind, "found");
  assert.deepEqual(JSON.parse(fs.readFileSync(nativeRecordPath, "utf8")), [5000, 3200]);
});

function fastMatchingGit(entry: Registration, candidate: Candidate, common: string): GitInspection {
  const ref = entry.branch === null ? "HEAD" : "refs/heads/" + entry.branch;
  const payload = Buffer.from(
    [candidate.target, candidate.admin, common, entry.head, ref, ""].join("\n"),
  );
  return () => Promise.resolve(payload);
}

function isPathsHelperArgv(argv: readonly string[] | undefined): boolean {
  return Array.isArray(argv) && argv.includes("paths");
}

function isLstatHelperArgv(argv: readonly string[] | undefined): boolean {
  return (
    Array.isArray(argv) &&
    (argv.includes("lstat-batch") ||
      argv.some((item) => typeof item === "string" && item.includes("lstatSync(raw")))
  );
}

void test("T1: verifyBatch isolates chunk 0 outsideBatch(paths) timeout so healthy chunk 1 still verifies", async (t) => {
  const fixture = makeFixture(t);
  await withGitSelection(async () => {
    const program = requireProgram(gitProgram());
    const chunk0 = Array.from({ length: 128 }, () =>
      makeContext(
        fixture,
        fixture.firstEntry,
        fixture.firstCandidate,
        fastMatchingGit(fixture.firstEntry, fixture.firstCandidate, fixture.common),
      ),
    );
    const chunk1 = makeContext(fixture, fixture.secondEntry, fixture.secondCandidate, (cwd, args) =>
      inspectGit(program, cwd, args, checkoutCeiling(fixture.second), 2000),
    );
    const all = [...chunk0, chunk1];

    let clock = 1000;
    let pathsSpawns = 0;
    const realSpawn = childProcess.spawn.bind(childProcess);
    t.mock.method(performance, "now", () => clock);
    t.mock.method(childProcess, "spawn", (...spawnArgs: Parameters<typeof childProcess.spawn>) => {
      const child = realSpawn(...spawnArgs);
      if (isPathsHelperArgv(spawnArgs[1])) {
        pathsSpawns++;
        if (pathsSpawns === 1) clock += 15_000;
      }
      return child;
    });
    syncBuiltinESMExports();
    try {
      const outcomes = await verifyBatch(all);
      assert.equal(pathsSpawns, 2);
      for (const ctx of chunk0) assert.deepEqual(outcomes.get(ctx), { kind: "timeout" });
      const chunk1Outcome = outcomes.get(chunk1);
      assert.equal(chunk1Outcome?.kind, "verified");
      assert.equal(chunk1Outcome.admin, fixture.secondCandidate.admin);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
});

void test("T2: verifyBatch isolates chunk 0 outsideLstatBatch timeout while preserving unreadable rows and verifying chunk 1", async (t) => {
  const fixture = makeFixture(t);
  writeFileSync(join(fixture.firstCandidate.admin, "config.worktree"), "\n");
  await withGitSelection(async () => {
    const program = requireProgram(gitProgram());
    // Row 0 fails links() (admin outside <common>/worktrees); row 1 fails matches() (bad output).
    const linksFail = makeContext(
      fixture,
      fixture.firstEntry,
      { ...fixture.firstCandidate, admin: join(fixture.root, "not-in-worktrees") },
      fastMatchingGit(fixture.firstEntry, fixture.firstCandidate, fixture.common),
    );
    const matchesFail = makeContext(fixture, fixture.firstEntry, fixture.firstCandidate, () =>
      Promise.resolve(Buffer.from("wrong-output\n")),
    );
    const matchedChunk0 = Array.from({ length: 126 }, () =>
      makeContext(
        fixture,
        fixture.firstEntry,
        fixture.firstCandidate,
        fastMatchingGit(fixture.firstEntry, fixture.firstCandidate, fixture.common),
      ),
    );
    const chunk1 = makeContext(fixture, fixture.secondEntry, fixture.secondCandidate, (cwd, args) =>
      inspectGit(program, cwd, args, checkoutCeiling(fixture.second), 2000),
    );
    const all = [linksFail, matchesFail, ...matchedChunk0, chunk1];

    let clock = 1000;
    let lstatSpawns = 0;
    const realSpawn = childProcess.spawn.bind(childProcess);
    t.mock.method(performance, "now", () => clock);
    t.mock.method(childProcess, "spawn", (...spawnArgs: Parameters<typeof childProcess.spawn>) => {
      const child = realSpawn(...spawnArgs);
      if (isLstatHelperArgv(spawnArgs[1])) {
        lstatSpawns++;
        if (lstatSpawns === 1) clock += 15_000;
      }
      return child;
    });
    syncBuiltinESMExports();
    try {
      const outcomes = await verifyBatch(all);
      assert.equal(lstatSpawns, 2);
      assert.deepEqual(outcomes.get(linksFail), { kind: "unreadable" });
      assert.deepEqual(outcomes.get(matchesFail), { kind: "unreadable" });
      for (const ctx of matchedChunk0) assert.deepEqual(outcomes.get(ctx), { kind: "timeout" });
      const chunk1Outcome = outcomes.get(chunk1);
      assert.equal(chunk1Outcome?.kind, "verified");
      assert.equal(chunk1Outcome.admin, fixture.secondCandidate.admin);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
});

void test("T3: verifyBatch scales helper timeouts by path count, preserves 2 s small-batch bound, and clamps to options.deadlineMs", async (t) => {
  const fixture = makeFixture(t);
  await withGitSelection(async () => {
    const make32 = (deadlineMs?: number, monotonic?: () => number) =>
      Array.from({ length: 32 }, () => {
        const ctx = makeContext(
          fixture,
          fixture.firstEntry,
          fixture.firstCandidate,
          fastMatchingGit(fixture.firstEntry, fixture.firstCandidate, fixture.common),
        );
        if (deadlineMs !== undefined) ctx.options.deadlineMs = deadlineMs;
        if (monotonic !== undefined) ctx.options.monotonic = monotonic;
        return ctx;
      });

    // 1. Direct outsideBatch optional timeoutMs honors caller budget past 2,000 ms.
    let clock = 1000;
    const realSpawn = childProcess.spawn.bind(childProcess);
    t.mock.method(performance, "now", () => clock);
    let pathsDelta = 2500;
    let lstatDelta = 0;
    let helperSpawns = 0;
    t.mock.method(childProcess, "spawn", (...spawnArgs: Parameters<typeof childProcess.spawn>) => {
      const child = realSpawn(...spawnArgs);
      if (isPathsHelperArgv(spawnArgs[1])) {
        helperSpawns++;
        clock += pathsDelta;
      } else if (isLstatHelperArgv(spawnArgs[1])) {
        helperSpawns++;
        clock += lstatDelta;
      }
      return child;
    });
    syncBuiltinESMExports();
    try {
      const resolved = await outsideBatch("paths", [fixture.first], 4000);
      assert.deepEqual(resolved, [fixture.first]);

      // 2. 32-row chunk: 64-path outsideBatch gets 6,300 ms and 96-path outsideLstatBatch gets 8,700 ms.
      pathsDelta = 2500; // > 2000, < 6300
      lstatDelta = 7000; // > 2000, < 8700
      const fullChunk = make32();
      const fullOutcomes = await verifyBatch(fullChunk);
      for (const ctx of fullChunk) assert.equal(fullOutcomes.get(ctx)?.kind, "verified");

      // 3. Exceeding scaled cap (6,400 ms > 6,300 ms for 64 paths) times out.
      pathsDelta = 6400;
      lstatDelta = 0;
      const cappedPaths = make32();
      const cappedPathsOut = await verifyBatch(cappedPaths);
      for (const ctx of cappedPaths) assert.deepEqual(cappedPathsOut.get(ctx), { kind: "timeout" });

      // 4. Exceeding scaled lstat cap (8,800 ms > 8,700 ms for 96 paths) times out.
      pathsDelta = 0;
      lstatDelta = 8800;
      const cappedLstat = make32();
      const cappedLstatOut = await verifyBatch(cappedLstat);
      for (const ctx of cappedLstat) assert.deepEqual(cappedLstatOut.get(ctx), { kind: "timeout" });

      // 5. Small 2-row batch (4 paths / 6 lstat paths) stays tightly capped at 2,000 ms.
      pathsDelta = 2100;
      lstatDelta = 0;
      const smallTwo = [
        makeContext(
          fixture,
          fixture.firstEntry,
          fixture.firstCandidate,
          fastMatchingGit(fixture.firstEntry, fixture.firstCandidate, fixture.common),
        ),
        makeContext(
          fixture,
          fixture.secondEntry,
          fixture.secondCandidate,
          fastMatchingGit(fixture.secondEntry, fixture.secondCandidate, fixture.common),
        ),
      ];
      const smallOut = await verifyBatch(smallTwo);
      for (const ctx of smallTwo) assert.deepEqual(smallOut.get(ctx), { kind: "timeout" });

      // 6. Pass deadline clamping: remaining = 1,200 ms clamps chunk 0 below 10,000 ms and
      //    skips chunk 1 with 0 helper spawns once expired.
      clock = 10_000;
      pathsDelta = 1300;
      lstatDelta = 0;
      helperSpawns = 0;
      const deadline = clock + 1200;
      const clampedChunk0 = Array.from({ length: 128 }, () => {
        const ctx = makeContext(
          fixture,
          fixture.firstEntry,
          fixture.firstCandidate,
          fastMatchingGit(fixture.firstEntry, fixture.firstCandidate, fixture.common),
        );
        ctx.options.deadlineMs = deadline;
        ctx.options.monotonic = () => clock;
        return ctx;
      });
      const clampedChunk1 = makeContext(
        fixture,
        fixture.secondEntry,
        fixture.secondCandidate,
        fastMatchingGit(fixture.secondEntry, fixture.secondCandidate, fixture.common),
      );
      clampedChunk1.options.deadlineMs = deadline;
      clampedChunk1.options.monotonic = () => clock;
      const clampedOut = await verifyBatch([...clampedChunk0, clampedChunk1]);
      assert.equal(helperSpawns, 1, "expired deadline must not spawn chunk 1 helpers");
      for (const ctx of clampedChunk0) assert.deepEqual(clampedOut.get(ctx), { kind: "timeout" });
      assert.deepEqual(clampedOut.get(clampedChunk1), { kind: "timeout" });

      // 7. Already-expired deadline spawns 0 helpers and marks only candidate-bearing rows timeout.
      helperSpawns = 0;
      const expiredCand = makeContext(
        fixture,
        fixture.firstEntry,
        fixture.firstCandidate,
        fastMatchingGit(fixture.firstEntry, fixture.firstCandidate, fixture.common),
      );
      expiredCand.options.deadlineMs = clock;
      expiredCand.options.monotonic = () => clock;
      const expiredNoCand: Context = {
        ...makeContext(
          fixture,
          fixture.secondEntry,
          fixture.secondCandidate,
          fastMatchingGit(fixture.secondEntry, fixture.secondCandidate, fixture.common),
        ),
        candidate: undefined,
      };
      expiredNoCand.options.deadlineMs = clock;
      expiredNoCand.options.monotonic = () => clock;
      const expiredOut = await verifyBatch([expiredCand, expiredNoCand]);
      assert.equal(helperSpawns, 0);
      assert.deepEqual(expiredOut.get(expiredCand), { kind: "timeout" });
      assert.deepEqual(expiredOut.get(expiredNoCand), { kind: "unreadable" });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
});

for (const phase of ["paths", "lstat"] as const)
  void test(
    "T4: verifyBatch isolates chunk 0 non-timeout " +
      (phase === "paths" ? "Incomplete path inspection" : "Incomplete lstat inspection") +
      " as unreadable while verifying chunk 1",
    async (t) => {
      const fixture = makeFixture(t);
      await withGitSelection(async () => {
        const program = requireProgram(gitProgram());
        const chunk0 = Array.from({ length: 128 }, () =>
          makeContext(
            fixture,
            fixture.firstEntry,
            fixture.firstCandidate,
            fastMatchingGit(fixture.firstEntry, fixture.firstCandidate, fixture.common),
          ),
        );
        const chunk1 = makeContext(
          fixture,
          fixture.secondEntry,
          fixture.secondCandidate,
          (cwd, args) => inspectGit(program, cwd, args, checkoutCeiling(fixture.second), 2000),
        );

        let targetSpawns = 0;
        const realSpawn = childProcess.spawn.bind(childProcess);
        t.mock.method(
          childProcess,
          "spawn",
          (...spawnArgs: Parameters<typeof childProcess.spawn>) => {
            const isTarget =
              phase === "paths" ? isPathsHelperArgv(spawnArgs[1]) : isLstatHelperArgv(spawnArgs[1]);
            if (isTarget) {
              targetSpawns++;
              if (targetSpawns === 1) {
                const payload =
                  phase === "paths"
                    ? 'process.stdout.write(JSON.stringify("[]"))'
                    : 'process.stdout.write("[]")';
                return realSpawn(process.execPath, ["-e", payload], spawnArgs[2]);
              }
            }
            return realSpawn(...spawnArgs);
          },
        );
        syncBuiltinESMExports();
        try {
          const outcomes = await verifyBatch([...chunk0, chunk1]);
          assert.equal(targetSpawns, 2);
          for (const ctx of chunk0) assert.deepEqual(outcomes.get(ctx), { kind: "unreadable" });
          const chunk1Outcome = outcomes.get(chunk1);
          assert.equal(chunk1Outcome?.kind, "verified");
          assert.equal(chunk1Outcome.admin, fixture.secondCandidate.admin);
        } finally {
          t.mock.restoreAll();
          syncBuiltinESMExports();
        }
      });
    },
  );

void test("T5 (adversarial): Phase A resolveIdentities stays globally fail-closed across batches on batch-2 SR1 TIMEOUT", async () => {
  const common = "/repo/.git";
  const hex = (value: string) => Buffer.from(value).toString("hex");
  const head = "a".repeat(40);
  const entries: Registration[] = Array.from({ length: 65 }, (_, index) => {
    const path = "/worktrees/wt-" + String(index);
    return {
      id: "wt-" + String(index),
      path,
      raw: path,
      branch: null,
      head,
      primary: index === 0,
      pathValid: true,
      valid: true,
      locked: false,
      prunable: false,
    };
  });

  let batchCalls = 0;
  const resolved = await resolveIdentities(entries, common, "git -C /repo", (data) => {
    batchCalls++;
    const items = data.slice(1);
    if (batchCalls === 1) {
      assert.equal(items.length, 64);
      const lines: string[] = [];
      for (let i = 0; i < items.length; i++) {
        const wtPath = "/worktrees/wt-" + String(i);
        const adminPath = common + "/worktrees/wt-" + String(i);
        lines.push("SR1 BEGIN " + String(i));
        lines.push(
          "SR1 FOUND " +
            String(i) +
            " " +
            hex(wtPath) +
            " " +
            hex(adminPath) +
            " 100 " +
            String(1000 + i),
        );
      }
      lines.push("SR1 END " + String(items.length));
      return {
        status: 0,
        signal: null,
        error: undefined,
        stdout: Buffer.from(lines.join("\n") + "\n", "latin1"),
        stderr: Buffer.alloc(0),
      };
    }
    // Batch 2 (entry 64, potentially sharing admin or aliasing entry 0) hits SR1 TIMEOUT.
    assert.equal(items.length, 1);
    return {
      status: 0,
      signal: null,
      error: undefined,
      stdout: Buffer.from(
        "SR1 BEGIN 0\nSR1 TIMEOUT 0 " + hex("/worktrees/wt-64") + "\nSR1 END 1\n",
        "latin1",
      ),
      stderr: Buffer.alloc(0),
    };
  });

  assert.equal(batchCalls, 2);
  assert.equal(resolved.identities.length, 65);
  assert.equal(
    resolved.identities.every((id) => id.candidate === undefined && id.timedOut === true),
    true,
  );
});

for (const phase of ["paths", "lstat"] as const)
  void test(
    "T6 (adversarial WL-stalled-fuse): repo-scoped StalledWitnessError on chunk 0 " +
      phase +
      " short-circuits chunk 1 with 0 additional helper spawns",
    async (t) => {
      const fixture = makeFixture(t);
      await withGitSelection(async () => {
        const chunk0 = Array.from({ length: 128 }, () =>
          makeContext(
            fixture,
            fixture.firstEntry,
            fixture.firstCandidate,
            fastMatchingGit(fixture.firstEntry, fixture.firstCandidate, fixture.common),
          ),
        );
        const chunk1 = makeContext(
          fixture,
          fixture.secondEntry,
          fixture.secondCandidate,
          fastMatchingGit(fixture.secondEntry, fixture.secondCandidate, fixture.common),
        );
        const all = [...chunk0, chunk1];

        let prepareCalls = 0;
        let spawnCalls = 0;
        const realSpawn = childProcess.spawn.bind(childProcess);
        t.mock.method(
          childProcess,
          "spawn",
          (...spawnArgs: Parameters<typeof childProcess.spawn>) => {
            if (isPathsHelperArgv(spawnArgs[1]) || isLstatHelperArgv(spawnArgs[1])) spawnCalls++;
            return realSpawn(...spawnArgs);
          },
        );
        syncBuiltinESMExports();
        try {
          const pass: Pass = { candidates: all };
          const results = await runWithWitnessContext(
            {
              scope: "repo-stalled",
              prepareHelper: () => {
                prepareCalls++;
                if (phase === "paths" || prepareCalls >= 2)
                  return Promise.resolve({
                    action: "blocked",
                    witnessPath: "/var/lock/stalled.lock",
                    diagnostic: "fuser -v /var/lock/stalled.lock",
                  });
                return Promise.resolve({ action: "bypass" });
              },
              finishHelper: () => Promise.resolve(),
            },
            () => Promise.all(all.map((ctx) => Promise.resolve(gitIdentityGate.check(ctx, pass)))),
          );

          assert.equal(prepareCalls, phase === "paths" ? 1 : 2);
          assert.equal(spawnCalls, phase === "paths" ? 0 : 1);
          for (let i = 0; i < all.length; i++) {
            const ctx = all[i] as Context;
            assert.deepEqual(results[i], { reason: "inspection-timeout", next: ctx.retry });
            assert.equal(ctx.admin, undefined);
          }
        } finally {
          t.mock.restoreAll();
          syncBuiltinESMExports();
        }
      });
    },
  );

void test("T6b: verifyBatch resolves repo-scoped StalledWitnessError short-circuit while preserving unreadable rows and skipping chunk 1", async (t) => {
  const fixture = makeFixture(t);
  await withGitSelection(async () => {
    const linksFail = makeContext(
      fixture,
      fixture.firstEntry,
      { ...fixture.firstCandidate, admin: join(fixture.root, "not-in-worktrees") },
      fastMatchingGit(fixture.firstEntry, fixture.firstCandidate, fixture.common),
    );
    const chunk0Active = Array.from({ length: 127 }, () =>
      makeContext(
        fixture,
        fixture.firstEntry,
        fixture.firstCandidate,
        fastMatchingGit(fixture.firstEntry, fixture.firstCandidate, fixture.common),
      ),
    );
    const chunk1Active = makeContext(
      fixture,
      fixture.secondEntry,
      fixture.secondCandidate,
      fastMatchingGit(fixture.secondEntry, fixture.secondCandidate, fixture.common),
    );
    const chunk1NoCand: Context = {
      ...makeContext(
        fixture,
        fixture.secondEntry,
        fixture.secondCandidate,
        fastMatchingGit(fixture.secondEntry, fixture.secondCandidate, fixture.common),
      ),
      candidate: undefined,
    };

    let prepareCalls = 0;
    const outcomes = await runWithWitnessContext(
      {
        scope: "repo-stalled",
        prepareHelper: () => {
          prepareCalls++;
          return Promise.resolve({
            action: "blocked",
            witnessPath: "/var/lock/stalled.lock",
            diagnostic: "fuser -v /var/lock/stalled.lock",
          });
        },
        finishHelper: () => Promise.resolve(),
      },
      () => verifyBatch([linksFail, ...chunk0Active, chunk1Active, chunk1NoCand]),
    );

    assert.equal(prepareCalls, 1);
    assert.deepEqual(outcomes.get(linksFail), { kind: "unreadable" });
    for (const ctx of chunk0Active) assert.deepEqual(outcomes.get(ctx), { kind: "timeout" });
    assert.deepEqual(outcomes.get(chunk1Active), { kind: "timeout" });
    assert.deepEqual(outcomes.get(chunk1NoCand), { kind: "unreadable" });
  });
});

void test("T6c (F1): verifyBatch short-circuits matches() on repo-scoped StalledWitnessError with 0 extra rev-parse/lstat/chunk-1 spawns", async (t) => {
  const fixture = makeFixture(t);
  writeFileSync(join(fixture.firstCandidate.admin, "config.worktree"), "\n");
  await withGitSelection(async () => {
    const okGit = fastMatchingGit(fixture.firstEntry, fixture.firstCandidate, fixture.common);
    let laterGroupGitCalls = 0;
    let chunk1GitCalls = 0;
    let pathsSpawns = 0;
    let lstatSpawns = 0;

    // Chunk 0 (128 contexts):
    // - row 0 (skipped before rows[]): links() fails -> unreadable
    const linksFail = makeContext(
      fixture,
      fixture.firstEntry,
      { ...fixture.firstCandidate, admin: join(fixture.root, "not-in-worktrees") },
      okGit,
    );
    // - resolvedFailGroup0: passes links(), fails outsideBatch("paths") resolved check -> unreadable
    const resolvedFailGroup0 = makeContext(
      fixture,
      fixture.firstEntry,
      { ...fixture.firstCandidate, target: fixture.second },
      () => assert.fail("resolved-failed row must not invoke git"),
    );
    // - fallbackRows[0] (wave 0): matches() returns false -> unreadable
    const matchesFalseGroup0 = makeContext(
      fixture,
      fixture.firstEntry,
      fixture.firstCandidate,
      () => Promise.resolve(Buffer.from("wrong-output\n")),
    );
    // - fallbackRows[1] (wave 0): matches() throws repo-scoped StalledWitnessError -> triggers short-circuit
    const stalledGroup0 = makeContext(fixture, fixture.firstEntry, fixture.firstCandidate, () =>
      Promise.reject(
        new StalledWitnessError("repo-stalled", "/var/lock/stalled.lock", "fuser -v /lock"),
      ),
    );
    // - fallbackRows[2..11] (wave 0, 10 rows): matches() succeeds in same wave, skipped before outsideLstatBatch -> timeout
    const matchedGroup0 = Array.from({ length: 10 }, () =>
      makeContext(fixture, fixture.firstEntry, fixture.firstCandidate, okGit),
    );
    // - resolvedFailLaterGroup: passes links(), fails resolved check -> MUST stay unreadable
    const resolvedFailLaterGroup = makeContext(
      fixture,
      fixture.firstEntry,
      { ...fixture.firstCandidate, target: fixture.second },
      () => {
        laterGroupGitCalls++;
        return okGit(fixture.first, []);
      },
    );
    // - fallbackRows[12..124] (waves 1+, 113 rows): healthy rows after wave 0 -> 0 git calls, timeout
    const laterGroupsHealthy = Array.from({ length: 113 }, () =>
      makeContext(fixture, fixture.firstEntry, fixture.firstCandidate, () => {
        laterGroupGitCalls++;
        return okGit(fixture.first, []);
      }),
    );

    // Chunk 1 (2 contexts: 1 candidate-bearing + 1 without candidate):
    const chunk1Active = makeContext(fixture, fixture.secondEntry, fixture.secondCandidate, () => {
      chunk1GitCalls++;
      return fastMatchingGit(
        fixture.secondEntry,
        fixture.secondCandidate,
        fixture.common,
      )(fixture.second, []);
    });
    const chunk1NoCand: Context = {
      ...makeContext(fixture, fixture.secondEntry, fixture.secondCandidate, () => {
        chunk1GitCalls++;
        return Promise.resolve(Buffer.alloc(0));
      }),
      candidate: undefined,
    };

    const all = [
      linksFail,
      resolvedFailGroup0,
      matchesFalseGroup0,
      stalledGroup0,
      ...matchedGroup0,
      resolvedFailLaterGroup,
      ...laterGroupsHealthy,
      chunk1Active,
      chunk1NoCand,
    ];
    assert.equal(all.length, 130);

    const realSpawn = childProcess.spawn.bind(childProcess);
    t.mock.method(childProcess, "spawn", (...spawnArgs: Parameters<typeof childProcess.spawn>) => {
      if (isPathsHelperArgv(spawnArgs[1])) pathsSpawns++;
      else if (isLstatHelperArgv(spawnArgs[1])) lstatSpawns++;
      return realSpawn(...spawnArgs);
    });
    syncBuiltinESMExports();
    try {
      const outcomes = await verifyBatch(all);

      assert.equal(pathsSpawns, 1, "must not spawn chunk 1 outsideBatch(paths)");
      assert.equal(laterGroupGitCalls, 0, "must not run remaining rev-parse groups");
      assert.equal(lstatSpawns, 0, "must skip outsideLstatBatch for stalled chunk");
      assert.equal(chunk1GitCalls, 0, "must not run chunk 1 rev-parse");

      assert.deepEqual(outcomes.get(linksFail), { kind: "unreadable" });
      assert.deepEqual(outcomes.get(resolvedFailGroup0), { kind: "unreadable" });
      assert.deepEqual(outcomes.get(matchesFalseGroup0), { kind: "unreadable" });
      assert.deepEqual(outcomes.get(stalledGroup0), { kind: "timeout" });
      for (const ctx of matchedGroup0) assert.deepEqual(outcomes.get(ctx), { kind: "timeout" });
      assert.deepEqual(outcomes.get(resolvedFailLaterGroup), { kind: "unreadable" });
      for (const ctx of laterGroupsHealthy)
        assert.deepEqual(outcomes.get(ctx), { kind: "timeout" });
      assert.deepEqual(outcomes.get(chunk1Active), { kind: "timeout" });
      assert.deepEqual(outcomes.get(chunk1NoCand), { kind: "unreadable" });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
});
