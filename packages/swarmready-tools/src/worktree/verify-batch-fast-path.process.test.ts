import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { shellQuote } from "../shared/output.ts";
import { childProcess, execFileSync } from "../test/worktree-process.ts";
import { emptyOptions, type Context } from "./gate.ts";
import { gitProgram, requireProgram, withGitSelection } from "./git-program.ts";
import { checkoutCeiling, inspectGit, type GitInspection } from "./git.ts";
import type { Candidate } from "./identity-batch.ts";
import { verifyBatch } from "./identity.ts";
import type { CheckoutPins } from "./journal.ts";
import { registrations, type Registration } from "./registrations.ts";
import { StalledWitnessError } from "./stall-witness.ts";

interface WorktreeItem {
  readonly entry: Registration;
  readonly candidate: Candidate;
  readonly target: string;
  readonly admin: string;
}

interface BatchFixture {
  readonly root: string;
  readonly repo: string;
  readonly common: string;
  readonly head: string;
  readonly env: NodeJS.ProcessEnv;
  readonly git: (...args: string[]) => Buffer;
  readonly addFastWorktree: (name: string, branch: string | null) => WorktreeItem;
  readonly makeContext: (item: WorktreeItem, git: GitInspection) => Context;
}

function makeFixture(t: TestContext): BatchFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "verify-batch-fast-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENT_EVIDENCE_ROOT_WITHIN: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const repo = join(root, "repo");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
  git("init", "-q", "-b", "main", repo);
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "init");
  const common = realpathSync(join(repo, ".git"));
  const head = git("-C", repo, "rev-parse", "HEAD").toString("utf8").trim();
  mkdirSync(join(common, "worktrees"), { recursive: true });

  const addFastWorktree = (name: string, branch: string | null): WorktreeItem => {
    const target = join(root, name);
    const admin = join(common, "worktrees", name);
    mkdirSync(target, { recursive: true });
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(target, ".git"), "gitdir: " + admin + "\n");
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(join(admin, "gitdir"), join(target, ".git") + "\n");
    if (branch === null) {
      writeFileSync(join(admin, "HEAD"), head + "\n");
    } else {
      const refPath = join(common, "refs", "heads", ...branch.split("/"));
      mkdirSync(join(refPath, ".."), { recursive: true });
      writeFileSync(refPath, head + "\n");
      writeFileSync(join(admin, "HEAD"), "ref: refs/heads/" + branch + "\n");
    }
    const adminStat = statSync(admin, { bigint: true });
    const candidate: Candidate = {
      target,
      admin,
      dev: String(adminStat.dev),
      ino: String(adminStat.ino),
    };
    const entry: Registration = {
      id: name,
      path: target,
      raw: target,
      branch,
      head,
      primary: false,
      pathValid: true,
      valid: true,
      locked: false,
      prunable: false,
    };
    return { entry, candidate, target, admin };
  };

  const makeContext = (item: WorktreeItem, gitFn: GitInspection): Context => ({
    admin: undefined,
    treeConfig: undefined,
    ownership: {
      mode: "none",
      check: () => "clear",
      inspect: () => ({ state: "clear", next: "" }),
      next: "swarmready worktree inventory",
    },
    processes: () => Promise.resolve({ paths: [], complete: true, partial: false }),
    entry: item.entry,
    options: emptyOptions(repo, repo),
    common,
    git: gitFn,
    program: gitProgram(),
    target: item.candidate.target,
    sharedTarget: false,
    candidate: item.candidate,
    identityNext: "git -C " + shellQuote(item.entry.path) + " rev-parse --absolute-git-dir",
    registeredPaths: [repo, item.target],
    gitRepo: "git -C " + shellQuote(repo),
    retry: "swarmready worktree inventory --repo-dir " + shellQuote(repo),
  });

  return { root, repo, common, head, env, git, addFastWorktree, makeContext };
}

function expectedPins(target: string, admin: string): CheckoutPins {
  const targetStat = lstatSync(target, { bigint: true });
  const gitStat = lstatSync(join(target, ".git"), { bigint: true });
  const adminStat = lstatSync(admin, { bigint: true });
  return {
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
  };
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

void test("PR-23b (1): 130 healthy detached + attached + packed worktrees verify with 0 git rev-parse calls, 128-row chunks, and identical CheckoutPins", async (t) => {
  const fx = makeFixture(t);
  // Create 2 real git-worktree-add checkouts (detached + attached) plus 128 linked checkouts = 130 total.
  const realDetached = join(fx.root, "real-detached");
  const realAttached = join(fx.root, "real-attached");
  fx.git("-C", fx.repo, "worktree", "add", "-q", "--detach", realDetached);
  fx.git("-C", fx.repo, "worktree", "add", "-q", "-b", "topic/real-attached", realAttached);

  const items: WorktreeItem[] = [];
  const listed = registrations(fx.git("-C", fx.repo, "worktree", "list", "--porcelain", "-z"));
  for (const [target, name] of [
    [realDetached, "real-detached"],
    [realAttached, "real-attached"],
  ] as const) {
    const entry = listed.find((e) => e.path === target);
    assert.ok(entry !== undefined);
    const admin = join(fx.common, "worktrees", name);
    const st = statSync(admin, { bigint: true });
    items.push({
      entry,
      candidate: { target, admin, dev: String(st.dev), ino: String(st.ino) },
      target,
      admin,
    });
  }
  for (let i = 0; i < 128; i++) {
    const branch = i % 2 === 0 ? null : i % 4 === 1 ? "feat/wt-" + String(i) : "wt-" + String(i);
    items.push(fx.addFastWorktree("wt-" + String(i).padStart(3, "0"), branch));
  }
  assert.equal(items.length, 130);

  // Pack all refs so half of attached branches resolve via packed-refs (loose ref ENOENT).
  fx.git("-C", fx.repo, "pack-refs", "--all");
  // Restore one loose branch ref so both loose-ref and packed-ref paths are covered in the same batch.
  const looseItem = items.find((item) => item.entry.branch === "wt-3");
  assert.ok(looseItem !== undefined);
  writeFileSync(join(fx.common, "refs", "heads", "wt-3"), fx.head + "\n");

  await withGitSelection(async () => {
    const program = requireProgram(gitProgram());
    let revParseCalls = 0;
    const countingGit =
      (target: string): GitInspection =>
      (cwd, args) => {
        revParseCalls++;
        return inspectGit(program, cwd, args, checkoutCeiling(target), 2000);
      };
    const contexts = items.map((item) => fx.makeContext(item, countingGit(item.target)));

    let pathsSpawns = 0;
    let lstatSpawns = 0;
    const realSpawn = childProcess.spawn.bind(childProcess);
    t.mock.method(childProcess, "spawn", (...spawnArgs: Parameters<typeof childProcess.spawn>) => {
      if (isPathsHelperArgv(spawnArgs[1])) pathsSpawns++;
      else if (isLstatHelperArgv(spawnArgs[1])) lstatSpawns++;
      return realSpawn(...spawnArgs);
    });
    syncBuiltinESMExports();
    let fastOutcomes: Awaited<ReturnType<typeof verifyBatch>>;
    try {
      fastOutcomes = await verifyBatch(contexts);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }

    assert.equal(revParseCalls, 0, "130 healthy worktrees must invoke 0 git rev-parse calls");
    assert.equal(pathsSpawns, 2, "130 rows must split into 2 chunks (128 + 2) for outsideBatch");
    assert.equal(
      lstatSpawns,
      2,
      "130 rows must split into 2 chunks (128 + 2) for outsideLstatBatch",
    );

    for (let i = 0; i < contexts.length; i++) {
      const ctx = contexts[i] as Context;
      const item = items[i] as WorktreeItem;
      const outcome = fastOutcomes.get(ctx);
      assert.equal(outcome?.kind, "verified", "item " + item.entry.id + " must verify");
      assert.equal(outcome.admin, item.admin);
      assert.deepEqual(outcome.pins, expectedPins(item.target, item.admin));
    }

    // Parity check: force fallback via config.worktree on two sample items (detached + attached)
    // and assert CheckoutPins are byte-for-byte identical to the fast-path result.
    const samples = [items[0] as WorktreeItem, items[1] as WorktreeItem];
    for (const sample of samples) writeFileSync(join(sample.admin, "config.worktree"), "\n");
    let fallbackCalls = 0;
    const fallbackContexts = samples.map((sample) =>
      fx.makeContext(sample, (cwd, args) => {
        fallbackCalls++;
        return inspectGit(program, cwd, args, checkoutCeiling(sample.target), 2000);
      }),
    );
    const fallbackOutcomes = await verifyBatch(fallbackContexts);
    assert.equal(fallbackCalls, 2);
    for (let i = 0; i < samples.length; i++) {
      const fastOut = fastOutcomes.get(contexts[i] as Context);
      const slowOut = fallbackOutcomes.get(fallbackContexts[i] as Context);
      assert.deepEqual(fastOut, slowOut);
    }
  });
});

void test("PR-23b (2): tampering and non-standard layouts fall back to git rev-parse and fail closed when mismatched", async (t) => {
  await withGitSelection(async () => {
    const program = requireProgram(gitProgram());
    const runSingle = async (fx: BatchFixture, item: WorktreeItem) => {
      let gitCalls = 0;
      const ctx = fx.makeContext(item, (cwd, args) => {
        gitCalls++;
        return inspectGit(program, cwd, args, checkoutCeiling(item.target), 2000);
      });
      const out = (await verifyBatch([ctx])).get(ctx);
      return { gitCalls, out };
    };

    // 2a. Stale / mismatched detached HEAD -> falls back to git rev-parse and rejects as unreadable.
    {
      const fx = makeFixture(t);
      const item = fx.addFastWorktree("stale-head", null);
      const otherSha = (fx.head[0] === "a" ? "b" : "a") + fx.head.slice(1);
      writeFileSync(join(item.admin, "HEAD"), otherSha + "\n");
      const res = await runSingle(fx, item);
      assert.equal(res.gitCalls, 1);
      assert.deepEqual(res.out, { kind: "unreadable" });
    }

    // 2b. Detached-vs-attached mismatch (entry says detached, HEAD is attached to same commit) -> falls back and rejects.
    {
      const fx = makeFixture(t);
      const item = fx.addFastWorktree("detach-attach", null);
      writeFileSync(join(fx.common, "refs", "heads", "sneaky"), fx.head + "\n");
      writeFileSync(join(item.admin, "HEAD"), "ref: refs/heads/sneaky\n");
      const res = await runSingle(fx, item);
      assert.equal(res.gitCalls, 1);
      assert.deepEqual(res.out, { kind: "unreadable" });
    }

    // 2c. Attached-vs-detached mismatch (entry says attached, HEAD is detached at same commit) -> falls back and rejects.
    {
      const fx = makeFixture(t);
      const item = fx.addFastWorktree("attach-detach", "br-attach");
      writeFileSync(join(item.admin, "HEAD"), fx.head + "\n");
      const res = await runSingle(fx, item);
      assert.equal(res.gitCalls, 1);
      assert.deepEqual(res.out, { kind: "unreadable" });
    }

    // 2d. Symlinked refs/heads/<branch> -> falls back to git rev-parse (even when target matches).
    {
      const fx = makeFixture(t);
      const item = fx.addFastWorktree("sym-ref", "sym-branch");
      const realRefFile = join(fx.root, "external-ref");
      writeFileSync(realRefFile, fx.head + "\n");
      rmSync(join(fx.common, "refs", "heads", "sym-branch"));
      symlinkSync(realRefFile, join(fx.common, "refs", "heads", "sym-branch"));
      const res = await runSingle(fx, item);
      assert.equal(res.gitCalls, 1, "symlinked loose ref must fall back to git rev-parse");
      assert.equal(res.out?.kind, "verified");
    }

    // 2e. Symlinked intermediate refs/heads/<dir> for nested branch -> falls back to git rev-parse.
    {
      const fx = makeFixture(t);
      const item = fx.addFastWorktree("sym-nested", "nest/sub");
      const realDir = join(fx.root, "real-nest");
      mkdirSync(realDir, { recursive: true });
      writeFileSync(join(realDir, "sub"), fx.head + "\n");
      rmSync(join(fx.common, "refs", "heads", "nest"), { recursive: true, force: true });
      symlinkSync(realDir, join(fx.common, "refs", "heads", "nest"));
      const res = await runSingle(fx, item);
      assert.equal(res.gitCalls, 1, "symlinked parent dir in refs/heads must fall back");
      assert.equal(res.out?.kind, "verified");
    }

    // 2f. Loose ref shadowing packed-refs with stale OID -> falls back and rejects (must NOT trust packed-refs).
    {
      const fx = makeFixture(t);
      const item = fx.addFastWorktree("shadow-packed", "shadow-br");
      fx.git("-C", fx.repo, "pack-refs", "--all");
      const staleSha = (fx.head[0] === "0" ? "1" : "0") + fx.head.slice(1);
      writeFileSync(join(fx.common, "refs", "heads", "shadow-br"), staleSha + "\n");
      const res = await runSingle(fx, item);
      assert.equal(res.gitCalls, 1);
      assert.deepEqual(res.out, { kind: "unreadable" });
    }

    // 2g. core.worktree in common/config -> falls back to git rev-parse (matches Git's verdict).
    {
      const fx = makeFixture(t);
      const item = fx.addFastWorktree("core-wt", null);
      const elsewhere = join(fx.root, "elsewhere");
      mkdirSync(elsewhere, { recursive: true });
      fx.git("-C", fx.repo, "config", "core.worktree", elsewhere);
      const res = await runSingle(fx, item);
      assert.equal(res.gitCalls, 1, "core.worktree must fall back to git rev-parse");
      assert.equal(res.out?.kind, "verified");
    }

    // 2h. [include] in common/config -> falls back to git rev-parse and catches included config tampering.
    {
      const fx = makeFixture(t);
      const item = fx.addFastWorktree("inc-cfg", null);
      const incFile = join(fx.root, "extra.gitconfig");
      writeFileSync(incFile, "[broken\n");
      fx.git("-C", fx.repo, "config", "include.path", incFile);
      const res = await runSingle(fx, item);
      assert.equal(res.gitCalls, 1, "[include] must fall back to git rev-parse");
      assert.deepEqual(res.out, { kind: "unreadable" });
    }

    // 2i. [includeIf] in common/config -> falls back to git rev-parse.
    {
      const fx = makeFixture(t);
      const item = fx.addFastWorktree("inc-if", null);
      const incFile = join(fx.root, "empty.gitconfig");
      writeFileSync(incFile, "\n");
      fx.git("-C", fx.repo, "config", "includeIf.gitdir:" + fx.root + "/.path", incFile);
      const res = await runSingle(fx, item);
      assert.equal(res.gitCalls, 1, "[includeIf] must fall back to git rev-parse");
      assert.equal(res.out?.kind, "verified");
    }

    // 2j. reftable directory in common or admin -> falls back to git rev-parse.
    for (const site of ["common", "admin"] as const) {
      const fx = makeFixture(t);
      const item = fx.addFastWorktree("reftable-" + site, null);
      mkdirSync(join(site === "common" ? fx.common : item.admin, "reftable"), {
        recursive: true,
      });
      const res = await runSingle(fx, item);
      assert.equal(res.gitCalls, 1, site + "/reftable must fall back to git rev-parse");
    }

    // 2k. admin/config.worktree present -> falls back to git rev-parse and catches worktree core.worktree tampering.
    {
      const fx = makeFixture(t);
      const item = fx.addFastWorktree("cfg-wt", null);
      const elsewhere = join(fx.root, "wt-elsewhere");
      mkdirSync(elsewhere, { recursive: true });
      fx.git("-C", fx.repo, "config", "extensions.worktreeConfig", "true");
      writeFileSync(
        join(item.admin, "config.worktree"),
        "[core]\n\tworktree = " + elsewhere + "\n",
      );
      const res = await runSingle(fx, item);
      assert.equal(res.gitCalls, 1, "admin/config.worktree must fall back to git rev-parse");
      assert.deepEqual(res.out, { kind: "unreadable" });
    }

    // 2l. Symlinked admin/HEAD -> falls back to git rev-parse.
    {
      const fx = makeFixture(t);
      const item = fx.addFastWorktree("sym-head", null);
      const extHead = join(fx.root, "ext-head");
      writeFileSync(extHead, fx.head + "\n");
      rmSync(join(item.admin, "HEAD"));
      symlinkSync(extHead, join(item.admin, "HEAD"));
      const res = await runSingle(fx, item);
      assert.equal(res.gitCalls, 1, "symlinked admin/HEAD must fall back to git rev-parse");
    }

    // 2m. Symlinked packed-refs when loose ref is ENOENT -> falls back to git rev-parse.
    {
      const fx = makeFixture(t);
      const item = fx.addFastWorktree("sym-packed", "packed-br");
      fx.git("-C", fx.repo, "pack-refs", "--all");
      const extPacked = join(fx.root, "ext-packed-refs");
      renameSync(join(fx.common, "packed-refs"), extPacked);
      symlinkSync(extPacked, join(fx.common, "packed-refs"));
      const res = await runSingle(fx, item);
      assert.equal(res.gitCalls, 1, "symlinked packed-refs must fall back to git rev-parse");
      assert.equal(res.out?.kind, "verified");
    }

    // 2n. Tampered admin/commondir pointing to another repo -> falls back and rejects.
    {
      const fx = makeFixture(t);
      const other = makeFixture(t);
      const item = fx.addFastWorktree("bad-commondir", null);
      writeFileSync(join(item.admin, "commondir"), other.common + "\n");
      const res = await runSingle(fx, item);
      assert.equal(res.gitCalls, 1, "tampered admin/commondir must fall back to git rev-parse");
      assert.deepEqual(res.out, { kind: "unreadable" });
    }
  });
});

void test("PR-23b (3): post-check .git inode swap is still rejected by outsideLstatBatch on the fast-path", async (t) => {
  const fx = makeFixture(t);
  const item = fx.addFastWorktree("inode-swap", null);

  await withGitSelection(async () => {
    let gitCalls = 0;
    const ctx = fx.makeContext(item, () => {
      gitCalls++;
      return Promise.reject(new Error("healthy checkout must not invoke git rev-parse"));
    });

    const realSpawn = childProcess.spawn.bind(childProcess);
    let swapped = false;
    t.mock.method(childProcess, "spawn", (...spawnArgs: Parameters<typeof childProcess.spawn>) => {
      if (!swapped && isLstatHelperArgv(spawnArgs[1])) {
        swapped = true;
        // Replace target/.git with a new file (new inode) containing identical bytes right before outsideLstatBatch.
        const tmpPointer = join(item.target, ".git.swapped");
        writeFileSync(tmpPointer, "gitdir: " + item.admin + "\n");
        renameSync(tmpPointer, join(item.target, ".git"));
      }
      return realSpawn(...spawnArgs);
    });
    syncBuiltinESMExports();
    try {
      const outcome = (await verifyBatch([ctx])).get(ctx);
      assert.equal(swapped, true);
      assert.equal(gitCalls, 0);
      assert.deepEqual(outcome, { kind: "unreadable" });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
});

void test("PR-23b (4): chunk-0 timeout isolates to chunk 0 while chunk 1 (index 128) still verifies, and StalledWitnessError short-circuits across fallback concurrency 12", async (t) => {
  const fx = makeFixture(t);
  const chunk0Item = fx.addFastWorktree("c0", null);
  const chunk1Item = fx.addFastWorktree("c1", "c1-branch");

  await withGitSelection(async () => {
    const program = requireProgram(gitProgram());

    // 4a. 128 rows in chunk 0 + 1 row in chunk 1: chunk 0 outsideBatch(paths) times out -> chunk 1 still verifies.
    {
      const chunk0 = Array.from({ length: 128 }, () =>
        fx.makeContext(chunk0Item, () =>
          Promise.reject(new Error("fast-path must not invoke git rev-parse")),
        ),
      );
      const chunk1 = fx.makeContext(chunk1Item, () =>
        Promise.reject(new Error("fast-path must not invoke git rev-parse")),
      );

      let clock = 1000;
      let pathsSpawns = 0;
      const realSpawn = childProcess.spawn.bind(childProcess);
      t.mock.method(performance, "now", () => clock);
      t.mock.method(
        childProcess,
        "spawn",
        (...spawnArgs: Parameters<typeof childProcess.spawn>) => {
          const child = realSpawn(...spawnArgs);
          if (isPathsHelperArgv(spawnArgs[1])) {
            pathsSpawns++;
            if (pathsSpawns === 1) clock += 15_000;
          }
          return child;
        },
      );
      syncBuiltinESMExports();
      try {
        const outcomes = await verifyBatch([...chunk0, chunk1]);
        assert.equal(pathsSpawns, 2);
        for (const ctx of chunk0) assert.deepEqual(outcomes.get(ctx), { kind: "timeout" });
        const chunk1Out = outcomes.get(chunk1);
        assert.equal(chunk1Out?.kind, "verified");
        assert.equal(chunk1Out.admin, chunk1Item.admin);
        assert.deepEqual(chunk1Out.pins, expectedPins(chunk1Item.target, chunk1Item.admin));
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
    }

    // 4b. Fallback matches() concurrency is 12, and StalledWitnessError in group 0 short-circuits group 1 (rows 12+) and chunk 1.
    {
      writeFileSync(join(chunk0Item.admin, "config.worktree"), "\n");
      let active = 0;
      let maxActive = 0;
      const concurrentContexts = Array.from({ length: 12 }, () =>
        fx.makeContext(chunk0Item, async (cwd, args) => {
          active++;
          if (active > maxActive) maxActive = active;
          await new Promise((resolve) => setTimeout(resolve, 25));
          active--;
          return inspectGit(program, cwd, args, checkoutCeiling(chunk0Item.target), 2000);
        }),
      );
      const concurrentOut = await verifyBatch(concurrentContexts);
      assert.equal(maxActive, 12, "fallback matches() must run 12 concurrent calls");
      for (const ctx of concurrentContexts) assert.equal(concurrentOut.get(ctx)?.kind, "verified");

      // Now verify StalledWitnessError in wave 0 (index 0..11) short-circuits wave 1 (index 12..127) and chunk 1 (index 128).
      let wave1GitCalls = 0;
      let chunk1GitCalls = 0;
      let lstatSpawns = 0;
      const okPayload = Buffer.from(
        [chunk0Item.target, chunk0Item.admin, fx.common, fx.head, "HEAD", ""].join("\n"),
      );
      const wave0 = Array.from({ length: 12 }, (_, idx) =>
        fx.makeContext(chunk0Item, () =>
          idx === 3
            ? Promise.reject(
                new StalledWitnessError("repo-stalled", "/var/lock/stalled.lock", "fuser -v /lock"),
              )
            : Promise.resolve(okPayload),
        ),
      );
      const wave1 = Array.from({ length: 116 }, () =>
        fx.makeContext(chunk0Item, () => {
          wave1GitCalls++;
          return Promise.resolve(okPayload);
        }),
      );
      const chunk1Row = fx.makeContext(chunk1Item, () => {
        chunk1GitCalls++;
        return Promise.resolve(okPayload);
      });
      const realSpawn = childProcess.spawn.bind(childProcess);
      t.mock.method(
        childProcess,
        "spawn",
        (...spawnArgs: Parameters<typeof childProcess.spawn>) => {
          if (isLstatHelperArgv(spawnArgs[1])) lstatSpawns++;
          return realSpawn(...spawnArgs);
        },
      );
      syncBuiltinESMExports();
      try {
        const stalledOut = await verifyBatch([...wave0, ...wave1, chunk1Row]);
        assert.equal(wave1GitCalls, 0, "wave 1 must be short-circuited after wave 0 stall");
        assert.equal(chunk1GitCalls, 0, "chunk 1 must be short-circuited after wave 0 stall");
        assert.equal(lstatSpawns, 0, "outsideLstatBatch must be skipped after stall");
        for (const ctx of [...wave0, ...wave1, chunk1Row])
          assert.deepEqual(stalledOut.get(ctx), { kind: "timeout" });
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
    }
  });
});

void test("PR-23b (F1): ambiguous HEAD refs (all 5 loose locations + packed-refs) fall back to git rev-parse and fail closed for detached and attached checkouts", async (t) => {
  await withGitSelection(async () => {
    const program = requireProgram(gitProgram());
    const runPair = async (fx: BatchFixture, items: readonly WorktreeItem[]) => {
      let gitCalls = 0;
      const contexts = items.map((item) =>
        fx.makeContext(item, (cwd, args) => {
          gitCalls++;
          return inspectGit(program, cwd, args, checkoutCeiling(item.target), 2000);
        }),
      );
      const outcomes = await verifyBatch(contexts);
      return { gitCalls, outcomes, contexts };
    };

    // 1. All 5 ambiguous loose HEAD locations must fall back to git rev-parse and fail closed.
    const looseAmbiguous = [
      "refs/HEAD",
      "refs/heads/HEAD",
      "refs/tags/HEAD",
      "refs/remotes/HEAD",
      "refs/remotes/HEAD/HEAD",
    ] as const;
    for (const refPath of looseAmbiguous) {
      const fx = makeFixture(t);
      const detached = fx.addFastWorktree("amb-det", null);
      const attached = fx.addFastWorktree("amb-att", "topic-amb");
      const fullPath = join(fx.common, ...refPath.split("/"));
      mkdirSync(join(fullPath, ".."), { recursive: true });
      writeFileSync(fullPath, fx.head + "\n");

      const { gitCalls, outcomes, contexts } = await runPair(fx, [detached, attached]);
      assert.equal(gitCalls, 2, "loose " + refPath + " must fall back to git rev-parse");
      for (const ctx of contexts) {
        assert.deepEqual(
          outcomes.get(ctx),
          { kind: "unreadable" },
          "loose " + refPath + " must reject ambiguous HEAD like Git",
        );
      }
    }

    // 2. Ambiguous HEAD in packed-refs (e.g. refs/tags/HEAD and refs/remotes/HEAD/HEAD) must fall back
    //    even for detached checkouts and attached checkouts with loose branch refs.
    for (const packedRef of ["refs/tags/HEAD", "refs/remotes/HEAD/HEAD"] as const) {
      const fx = makeFixture(t);
      const detached = fx.addFastWorktree("pamb-det", null);
      const attached = fx.addFastWorktree("pamb-att", "topic-pamb");
      writeFileSync(
        join(fx.common, "packed-refs"),
        "# pack-refs with: peeled fully-peeled sorted\n" + fx.head + " " + packedRef + "\n",
      );

      const { gitCalls, outcomes, contexts } = await runPair(fx, [detached, attached]);
      assert.equal(gitCalls, 2, "packed " + packedRef + " must fall back to git rev-parse");
      for (const ctx of contexts) {
        assert.deepEqual(
          outcomes.get(ctx),
          { kind: "unreadable" },
          "packed " + packedRef + " must reject ambiguous HEAD like Git",
        );
      }
    }
  });
});

void test("PR-23b (F3): foreign or non-leading packed-refs comments fall back to git rev-parse while normal repo config keeps 0 rev-parse calls", async (t) => {
  await withGitSelection(async () => {
    const program = requireProgram(gitProgram());

    // Foreign header on line 0 and mid-file/trailing # comment must both fall back to Git.
    const badPackedVariants = [
      {
        label: "foreign-header",
        content: "# foreign header\n" + "0".repeat(40) + " refs/heads/packed-f3\n",
      },
      {
        label: "mid-file-comment",
        content:
          "# pack-refs with: peeled fully-peeled sorted\n" +
          "0".repeat(40) +
          " refs/heads/packed-f3\n" +
          "# trailing note\n",
      },
    ] as const;

    for (const variant of badPackedVariants) {
      const fx = makeFixture(t);
      const detached = fx.addFastWorktree("f3-det", null);
      const attached = fx.addFastWorktree("f3-att", "packed-f3");
      rmSync(join(fx.common, "refs", "heads", "packed-f3"));
      writeFileSync(
        join(fx.common, "packed-refs"),
        variant.content.replace("0".repeat(40), fx.head),
      );
      let gitCalls = 0;
      const contexts = [detached, attached].map((item) =>
        fx.makeContext(item, (cwd, args) => {
          gitCalls++;
          return inspectGit(program, cwd, args, checkoutCeiling(item.target), 2000);
        }),
      );
      await verifyBatch(contexts);
      assert.equal(gitCalls, 2, variant.label + " packed-refs must fall back to git rev-parse");
    }

    // Healthy repo with normal [remote], [branch], and [user] config entries keeps 0 rev-parse calls.
    {
      const fx = makeFixture(t);
      fx.git("-C", fx.repo, "config", "remote.origin.url", "https://example.invalid/repo.git");
      fx.git("-C", fx.repo, "config", "branch.main.remote", "origin");
      fx.git("-C", fx.repo, "config", "branch.main.merge", "refs/heads/main");
      fx.git("-C", fx.repo, "config", "user.name", "Test Agent");
      fx.git("-C", fx.repo, "config", "user.email", "test@localhost");
      const detached = fx.addFastWorktree("cfg-det", null);
      const attached = fx.addFastWorktree("cfg-att", "cfg-branch");
      let gitCalls = 0;
      const contexts = [detached, attached].map((item) =>
        fx.makeContext(item, () => {
          gitCalls++;
          return Promise.reject(new Error("normal config must not invoke git rev-parse"));
        }),
      );
      const outcomes = await verifyBatch(contexts);
      assert.equal(gitCalls, 0);
      for (const ctx of contexts) assert.equal(outcomes.get(ctx)?.kind, "verified");
    }
  });
});

void test("PR-23b (F4): chunks by actual outsideBatch(paths) JSON bytes and isolates single oversized .git rows from healthy neighbors", async (t) => {
  await withGitSelection(async () => {
    // 1. 130 worktrees with 400-level relative pointers (~1,700 B per row in outsideBatch JSON):
    //    total > 220 KiB (> 128 KiB MAX_ARG_STRLEN), so chunking by actual paths JSON bytes verifies 130/130.
    {
      const fx = makeFixture(t);
      const items: WorktreeItem[] = [];
      const padRel = "./".repeat(400);
      for (let i = 0; i < 130; i++) {
        const name = "rel-" + String(i).padStart(3, "0");
        const item = fx.addFastWorktree(name, i % 2 === 0 ? null : "br-" + name);
        writeFileSync(
          join(item.target, ".git"),
          "gitdir: " + padRel + "../repo/.git/worktrees/" + name + "\n",
        );
        writeFileSync(join(item.admin, "gitdir"), padRel + "../../../../" + name + "/.git\n");
        items.push(item);
      }
      let gitCalls = 0;
      const contexts = items.map((item) =>
        fx.makeContext(item, () => {
          gitCalls++;
          return Promise.reject(new Error("healthy relative pointers must stay on fast-path"));
        }),
      );
      const outcomes = await verifyBatch(contexts);
      assert.equal(gitCalls, 0);
      let verifiedCount = 0;
      for (const ctx of contexts) {
        if (outcomes.get(ctx)?.kind === "verified") verifiedCount++;
      }
      assert.equal(verifiedCount, 130, "all 130 deep-relative worktrees must verify without E2BIG");
    }

    // 2. Single 140 KiB .git pointer row must be isolated so all 127 healthy neighbors still verify.
    {
      const fx = makeFixture(t);
      const healthyBefore = Array.from({ length: 50 }, (_, i) =>
        fx.addFastWorktree("hb-" + String(i).padStart(2, "0"), null),
      );
      const oversized = fx.addFastWorktree("huge-dot-git", null);
      writeFileSync(
        join(oversized.target, ".git"),
        "gitdir: " + "./".repeat(70_000) + "../repo/.git/worktrees/huge-dot-git\n",
      );
      const healthyAfter = Array.from({ length: 77 }, (_, i) =>
        fx.addFastWorktree("ha-" + String(i).padStart(2, "0"), null),
      );
      const allItems = [...healthyBefore, oversized, ...healthyAfter];
      assert.equal(allItems.length, 128);
      let gitCalls = 0;
      const contexts = allItems.map((item) =>
        fx.makeContext(item, () => {
          gitCalls++;
          return Promise.reject(new Error("unexpected git rev-parse"));
        }),
      );
      const outcomes = await verifyBatch(contexts);
      assert.equal(gitCalls, 0);
      for (let i = 0; i < contexts.length; i++) {
        const ctx = contexts[i] as Context;
        if (i === 50) {
          assert.deepEqual(
            outcomes.get(ctx),
            { kind: "unreadable" },
            "oversized row must fail closed as unreadable",
          );
        } else {
          assert.equal(
            outcomes.get(ctx)?.kind,
            "verified",
            "healthy neighbor at index " + String(i) + " must not be poisoned by oversized row",
          );
        }
      }
    }
  });
});
