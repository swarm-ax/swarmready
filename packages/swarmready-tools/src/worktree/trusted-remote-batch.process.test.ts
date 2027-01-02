import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { execFileSync, inspectGit, inspectRemote } from "../test/worktree-process.ts";
import type { Context, Options, Pass } from "./gate.ts";
import { gate as trustedRemoteGate } from "./gates/trusted-remote.ts";
import { inventory } from "./inventory.ts";

function setupMultiWorktreeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "trusted-remote-batch-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const remote = join(root, "server");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=fixture@localhost", ...args], {
      cwd: root,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    })
      .toString()
      .trim();
  const main = (...a: string[]) => git("-C", repo, ...a);
  git("init", "-b", "main", repo);
  main("commit", "--allow-empty", "-m", "base");
  const baseSha = main("rev-parse", "HEAD");
  main("commit", "--allow-empty", "-m", "main-tip");
  const mainTip = main("rev-parse", "HEAD");
  git("init", "--bare", remote);
  main("remote", "add", "origin", remote);
  main("push", "origin", "main");

  // Create feature branch with 2 commits, push it so commit 1 is a residual ancestor
  // of origin/feature and commit 2 is an exact tip of origin/feature.
  main("checkout", "-b", "feature", baseSha);
  main("commit", "--allow-empty", "-m", "feature-1");
  const featureAncestor = main("rev-parse", "HEAD");
  main("commit", "--allow-empty", "-m", "feature-2");
  const featureTip = main("rev-parse", "HEAD");
  main("push", "origin", "feature");

  // Create an unpushed commit (unreachable from any remote ref).
  main("checkout", "-b", "unpushed", mainTip);
  main("commit", "--allow-empty", "-m", "local-only");
  const unpushedSha = main("rev-parse", "HEAD");
  main("checkout", "main");

  // Add 4 detached worktrees covering:
  // 1. exact remote tip (featureTip)
  // 2. ancestor of origin/main (baseSha)
  // 3. residual ancestor of non-default remote branch (featureAncestor)
  // 4. unreachable local-only commit (unpushedSha)
  const wtTip = join(root, "wt-tip");
  const wtMainAnc = join(root, "wt-main-anc");
  const wtResidual = join(root, "wt-residual");
  const wtUnpushed = join(root, "wt-unpushed");
  main("worktree", "add", "--detach", wtTip, featureTip);
  main("worktree", "add", "--detach", wtMainAnc, baseSha);
  main("worktree", "add", "--detach", wtResidual, featureAncestor);
  main("worktree", "add", "--detach", wtUnpushed, unpushedSha);

  const now = Date.now() + 48 * 3600 * 1000;
  const runInventory = async (
    overrides: Partial<Options> = {},
  ): Promise<{ rows: Awaited<ReturnType<typeof inventory>>; commands: string[][] }> => {
    const commands: string[][] = [];
    const options: Options = {
      repo,
      cwd: repo,
      refs: [],
      patterns: [],
      defaultBranch: "main",
      detached: true,
      now: () => now,
      ownership: "none",
      processes: () => [],
      trustedRemotes: new Map([["origin", remote]]),
      remoteLookup: (cwd, args, timeout) => inspectRemote(cwd, args, timeout),
      ...overrides,
    };
    const rows = await inventory(options, (cwd, args) => {
      commands.push(args);
      return inspectGit(cwd, args);
    });
    return { rows, commands };
  };

  return {
    root,
    repo,
    remote,
    git,
    main,
    wtTip,
    wtMainAnc,
    wtResidual,
    wtUnpushed,
    baseSha,
    mainTip,
    featureAncestor,
    featureTip,
    unpushedSha,
    runInventory,
  };
}

void test("trusted-remote lstat fast path skips for-each-ref refs/worktree/ when absent and runs it when present", async (t) => {
  const f = setupMultiWorktreeFixture(t);

  // Absent <admin>/refs/worktree and <admin>/packed-refs on refStorage=files => 0 refs/worktree/ spawns.
  const first = await f.runInventory({ remoteReachability: "local-tracking" });
  const worktreeRefCalls = first.commands.filter(
    (args) => args.includes("for-each-ref") && args.includes("refs/worktree/"),
  );
  assert.equal(worktreeRefCalls.length, 0);

  // When <admin>/refs/worktree exists, git for-each-ref refs/worktree/ MUST run.
  f.git("-C", f.wtTip, "update-ref", "refs/worktree/keep", f.unpushedSha);
  const withRef = await f.runInventory({ remoteReachability: "local-tracking" });
  const wtRefCallsAfter = withRef.commands.filter(
    (args) => args.includes("for-each-ref") && args.includes("refs/worktree/"),
  );
  assert.equal(wtRefCallsAfter.length, 1);
  const tipRow = withRef.rows.find((r) => r.path === f.wtTip);
  assert.equal(tipRow?.reason, "unpublished-commit");

  // Clean up the worktree ref and test <admin>/packed-refs presence forces git call.
  f.git("-C", f.wtTip, "update-ref", "-d", "refs/worktree/keep");
  const adminTip = f.git("-C", f.wtTip, "rev-parse", "--absolute-git-dir");
  rmSync(join(adminTip, "refs", "worktree"), { recursive: true, force: true });
  writeFileSync(join(adminTip, "packed-refs"), "# pack-refs with: peeled fully-peeled sorted\n");
  const withPacked = await f.runInventory({ remoteReachability: "local-tracking" });
  const packedCalls = withPacked.commands.filter(
    (args) => args.includes("for-each-ref") && args.includes("refs/worktree/"),
  );
  assert.equal(packedCalls.length, 1);
  rmSync(join(adminTip, "packed-refs"), { force: true });

  // Unreadable <admin>/refs fails closed and invokes git when Gate 210 runs directly.
  mkdirSync(join(adminTip, "refs"), { recursive: true });
  chmodSync(join(adminTip, "refs"), 0o000);
  try {
    const directCalls: string[][] = [];
    const ctx = {
      admin: adminTip,
      common: join(f.repo, ".git"),
      entry: {
        id: "wt-tip",
        path: f.wtTip,
        branch: null,
        head: f.featureTip,
        bare: false,
        locked: false,
        prunable: false,
        pathValid: true,
      },
      git: (cwd: string, args: string[]) => {
        directCalls.push(args);
        return inspectGit(cwd, args);
      },
      gitRepo: "git -C " + f.repo,
      options: {
        repo: f.repo,
        cwd: f.repo,
        refs: [],
        patterns: [],
        remoteReachability: "local-tracking",
      },
    } as unknown as Context;
    const pass: Pass = { candidates: [ctx] };
    const failure = await trustedRemoteGate.check(ctx, pass);
    assert.equal(failure?.reason, "unpublished-commit");
    const unreadableCalls = directCalls.filter(
      (args) => args.includes("for-each-ref") && args.includes("refs/worktree/"),
    );
    assert.equal(unreadableCalls.length, 1);
  } finally {
    chmodSync(join(adminTip, "refs"), 0o755);
  }
});

void test("trusted-remote lstat fast path falls back to git on reftable marker", async (t) => {
  const f = setupMultiWorktreeFixture(t);
  const adminTip = f.git("-C", f.wtTip, "rev-parse", "--absolute-git-dir");
  mkdirSync(join(adminTip, "reftable"), { recursive: true });
  t.after(() => rmSync(join(adminTip, "reftable"), { recursive: true, force: true }));

  const res = await f.runInventory({ remoteReachability: "local-tracking" });
  const calls = res.commands.filter(
    (args) => args.includes("for-each-ref") && args.includes("refs/worktree/"),
  );
  assert.equal(calls.length, 1);
});

void test("trusted-remote batched local-tracking resolves all SHAs with 0 --contains calls", async (t) => {
  const f = setupMultiWorktreeFixture(t);
  const { rows, commands } = await f.runInventory({ remoteReachability: "local-tracking" });

  assert.equal(rows.find((r) => r.path === f.wtTip)?.reason, "inspection-incomplete");
  assert.equal(rows.find((r) => r.path === f.wtMainAnc)?.reason, "inspection-incomplete");
  assert.equal(rows.find((r) => r.path === f.wtResidual)?.reason, "inspection-incomplete");
  assert.equal(rows.find((r) => r.path === f.wtUnpushed)?.reason, "unpublished-commit");

  const containsCalls = commands.filter(
    (args) => args.includes("for-each-ref") && args.some((a) => a.startsWith("--contains=")),
  );
  assert.equal(containsCalls.length, 0);
  const remoteListCalls = commands.filter(
    (args) =>
      args.includes("for-each-ref") &&
      args.includes("refs/remotes/") &&
      !args.some((a) => a.startsWith("--contains=")),
  );
  assert.equal(remoteListCalls.length, 1);
  assert.deepEqual(remoteListCalls[0]?.slice(0, 2), ["-c", "core.commitGraph=false"]);
});

void test("trusted-remote batched trusted-remote mode only runs --contains for residual SHAs", async (t) => {
  const f = setupMultiWorktreeFixture(t);
  const { rows, commands } = await f.runInventory({ remoteReachability: "trusted-remote" });

  assert.equal(rows.find((r) => r.path === f.wtTip)?.reason, "inspection-incomplete");
  assert.equal(rows.find((r) => r.path === f.wtMainAnc)?.reason, "inspection-incomplete");
  assert.equal(rows.find((r) => r.path === f.wtResidual)?.reason, "inspection-incomplete");
  assert.equal(rows.find((r) => r.path === f.wtUnpushed)?.reason, "unpublished-commit");

  const containsCalls = commands.filter(
    (args) => args.includes("for-each-ref") && args.some((a) => a.startsWith("--contains=")),
  );
  // Only featureAncestor is a residual SHA; tip, origin/main ancestor, and unpushed are resolved in batch.
  assert.equal(containsCalls.length, 1);
  assert.equal(containsCalls[0]?.includes("--contains=" + f.featureAncestor), true);
  assert.deepEqual(containsCalls[0].slice(0, 2), ["-c", "core.commitGraph=false"]);
});

void test("trusted-remote rejects non-commit blob SHA in refs/worktree/ in both modes", async (t) => {
  const f = setupMultiWorktreeFixture(t);
  writeFileSync(join(f.root, "blob.txt"), "non-commit-payload\n");
  const realBlob = f.git("-C", f.repo, "hash-object", "-w", join(f.root, "blob.txt"));
  f.git("-C", f.wtTip, "update-ref", "refs/worktree/blob-ref", realBlob);

  for (const mode of ["local-tracking", "trusted-remote"] as const) {
    const { rows } = await f.runInventory({ remoteReachability: mode });
    assert.equal(
      rows.find((r) => r.path === f.wtTip)?.reason,
      "unpublished-commit",
      "blob ref must be rejected in " + mode,
    );
  }
});

void test("trusted-remote handles annotated tag refs under refs/remotes/ (tag-only and mixed)", async (t) => {
  const f = setupMultiWorktreeFixture(t);
  // Create an annotated tag pointing to featureTip, push it to origin, and map it under refs/remotes/origin-tags/.
  f.main("tag", "-a", "v-annotated", "-m", "annotated tag", f.featureTip);
  f.main("push", "origin", "refs/tags/v-annotated");
  f.main("config", "--add", "remote.origin.fetch", "+refs/tags/*:refs/remotes/origin-tags/*");
  const tagOid = f.main("rev-parse", "v-annotated");
  f.main("update-ref", "refs/remotes/origin-tags/v-annotated", tagOid);

  // Case 1: mixed (annotated tag alongside normal branch refs) — featureTip and featureAncestor reachable.
  for (const mode of ["local-tracking", "trusted-remote"] as const) {
    const { rows } = await f.runInventory({ remoteReachability: mode });
    assert.equal(rows.find((r) => r.path === f.wtTip)?.reason, "inspection-incomplete");
    assert.equal(rows.find((r) => r.path === f.wtResidual)?.reason, "inspection-incomplete");
    assert.equal(rows.find((r) => r.path === f.wtUnpushed)?.reason, "unpublished-commit");
  }

  // Case 2: tag-only (remove all commit branch refs under refs/remotes/, leaving ONLY the annotated tag).
  f.main("update-ref", "-d", "refs/remotes/origin/main");
  f.main("update-ref", "-d", "refs/remotes/origin/feature");
  for (const mode of ["local-tracking", "trusted-remote"] as const) {
    const { rows } = await f.runInventory({ remoteReachability: mode });
    assert.equal(
      rows.find((r) => r.path === f.wtTip)?.reason,
      "inspection-incomplete",
      "tag-peeled tip must pass in " + mode,
    );
    assert.equal(
      rows.find((r) => r.path === f.wtResidual)?.reason,
      "inspection-incomplete",
      "ancestor of annotated tag must pass in " + mode,
    );
    assert.equal(
      rows.find((r) => r.path === f.wtMainAnc)?.reason,
      "inspection-incomplete",
      "base ancestor of annotated tag must pass in " + mode,
    );
    assert.equal(
      rows.find((r) => r.path === f.wtUnpushed)?.reason,
      "unpublished-commit",
      "unpushed commit must still be rejected in " + mode,
    );
  }
});
