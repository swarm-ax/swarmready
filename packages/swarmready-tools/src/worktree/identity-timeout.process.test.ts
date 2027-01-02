import assert from "node:assert/strict";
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
import type { Candidate } from "./identity-batch.ts";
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

    assert.equal(await gitIdentityGate.check(peer, pass), undefined);
    assert.equal(peer.admin, fixture.secondCandidate.admin);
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
