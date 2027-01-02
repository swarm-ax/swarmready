import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { execFileSync, inspectGit, inspectRemote } from "../test/worktree-process.ts";
import type { Options } from "./gate.ts";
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
    customGit?: (cwd: string, args: string[]) => Promise<Buffer>,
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
      return customGit === undefined ? inspectGit(cwd, args) : customGit(cwd, args);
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

void test("trusted-remote exact-parity fallback re-expands --contains when fast-path tip branch is deleted on server", async (t) => {
  const f = setupMultiWorktreeFixture(t);
  // Push a second branch `backup` that builds on top of featureTip, then delete `feature` on the
  // server while leaving local refs/remotes/origin/feature intact. The tip fast-path only sees
  // origin/feature (now deleted on server), so exact-parity fallback must expand --contains and
  // verify featureTip via origin/backup.
  f.main("checkout", "-b", "backup", f.featureTip);
  f.main("commit", "--allow-empty", "-m", "backup-head");
  f.main("push", "origin", "backup");
  f.main("checkout", "main");
  f.git("-C", f.remote, "branch", "-D", "feature");

  const { rows, commands } = await f.runInventory({ remoteReachability: "trusted-remote" });
  assert.equal(rows.find((r) => r.path === f.wtTip)?.reason, "inspection-incomplete");
  assert.equal(rows.find((r) => r.path === f.wtMainAnc)?.reason, "inspection-incomplete");
  assert.equal(rows.find((r) => r.path === f.wtResidual)?.reason, "inspection-incomplete");
  assert.equal(rows.find((r) => r.path === f.wtUnpushed)?.reason, "unpublished-commit");

  const tipFallback = commands.filter(
    (args) => args.includes("for-each-ref") && args.includes("--contains=" + f.featureTip),
  );
  assert.equal(tipFallback.length, 1);
});

void test("trusted-remote rejects non-commit blob SHA and preserves commit-tag SHA in refs/worktree/ in both modes", async (t) => {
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

  // Replace the blob ref with an annotated tag pointing to a published commit; non-commit routing
  // through --contains must still accept it with exact git parity.
  f.git("-C", f.wtTip, "update-ref", "-d", "refs/worktree/blob-ref");
  f.main("tag", "-a", "v-wt-commit", "-m", "annotated commit tag", f.featureTip);
  const tagOid = f.main("rev-parse", "v-wt-commit");
  f.git("-C", f.wtTip, "update-ref", "refs/worktree/tag-ref", tagOid);

  for (const mode of ["local-tracking", "trusted-remote"] as const) {
    const { rows } = await f.runInventory({ remoteReachability: mode });
    assert.equal(
      rows.find((r) => r.path === f.wtTip)?.reason,
      "inspection-incomplete",
      "annotated tag to published commit must pass in " + mode,
    );
  }
});

void test("trusted-remote handles annotated tag refs under refs/remotes/ (mixed, tag-only, nested, and blob/tree tags)", async (t) => {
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
    assert.equal(rows.find((r) => r.path === f.wtMainAnc)?.reason, "inspection-incomplete");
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

  // Case 3: nested annotated tag (tag -> tag -> commit), leaving ONLY the nested tag under refs/remotes/.
  f.main("tag", "-a", "v-nested", "-m", "nested annotated tag", tagOid);
  f.main("push", "origin", "refs/tags/v-nested");
  const nestedOid = f.main("rev-parse", "v-nested");
  f.main("update-ref", "refs/remotes/origin-tags/v-nested", nestedOid);
  f.main("update-ref", "-d", "refs/remotes/origin-tags/v-annotated");
  for (const mode of ["local-tracking", "trusted-remote"] as const) {
    const { rows } = await f.runInventory({ remoteReachability: mode });
    assert.equal(
      rows.find((r) => r.path === f.wtTip)?.reason,
      "inspection-incomplete",
      "nested tag tip must pass in " + mode,
    );
    assert.equal(
      rows.find((r) => r.path === f.wtResidual)?.reason,
      "inspection-incomplete",
      "nested tag ancestor must pass in " + mode,
    );
    assert.equal(
      rows.find((r) => r.path === f.wtMainAnc)?.reason,
      "inspection-incomplete",
      "nested tag base ancestor must pass in " + mode,
    );
    assert.equal(
      rows.find((r) => r.path === f.wtUnpushed)?.reason,
      "unpublished-commit",
      "unpushed commit must still be rejected with nested tag in " + mode,
    );
  }

  // Case 4: annotated tags pointing to a blob and to a tree under refs/remotes/.
  writeFileSync(join(f.root, "tagged-blob.txt"), "tagged blob payload\n");
  const blobOid = f.main("hash-object", "-w", join(f.root, "tagged-blob.txt"));
  const treeOid = f.main("rev-parse", f.featureTip + "^{tree}");
  f.main("tag", "-a", "v-blob", "-m", "blob tag", blobOid);
  f.main("tag", "-a", "v-tree", "-m", "tree tag", treeOid);
  f.main("push", "origin", "refs/tags/v-blob", "refs/tags/v-tree");
  const blobTagOid = f.main("rev-parse", "v-blob");
  const treeTagOid = f.main("rev-parse", "v-tree");
  f.main("update-ref", "refs/remotes/origin-tags/v-blob", blobTagOid);
  f.main("update-ref", "refs/remotes/origin-tags/v-tree", treeTagOid);

  // Mixed with v-nested: commit worktrees still pass; a worktree ref pointing to v-blob is rejected.
  f.git("-C", f.wtMainAnc, "update-ref", "refs/worktree/blob-tag", blobTagOid);
  for (const mode of ["local-tracking", "trusted-remote"] as const) {
    const { rows } = await f.runInventory({ remoteReachability: mode });
    assert.equal(rows.find((r) => r.path === f.wtTip)?.reason, "inspection-incomplete");
    assert.equal(rows.find((r) => r.path === f.wtResidual)?.reason, "inspection-incomplete");
    assert.equal(
      rows.find((r) => r.path === f.wtMainAnc)?.reason,
      "unpublished-commit",
      "refs/worktree/ pointing to blob tag must be rejected in " + mode,
    );
    assert.equal(rows.find((r) => r.path === f.wtUnpushed)?.reason, "unpublished-commit");
  }
  f.git("-C", f.wtMainAnc, "update-ref", "-d", "refs/worktree/blob-tag");

  // Only blob/tree tags left under refs/remotes/ (no commit-peeled remote refs at all):
  // every worktree must fail closed as unpublished-commit.
  f.main("update-ref", "-d", "refs/remotes/origin-tags/v-nested");
  for (const mode of ["local-tracking", "trusted-remote"] as const) {
    const { rows } = await f.runInventory({ remoteReachability: mode });
    assert.equal(rows.find((r) => r.path === f.wtTip)?.reason, "unpublished-commit");
    assert.equal(rows.find((r) => r.path === f.wtMainAnc)?.reason, "unpublished-commit");
    assert.equal(rows.find((r) => r.path === f.wtResidual)?.reason, "unpublished-commit");
    assert.equal(rows.find((r) => r.path === f.wtUnpushed)?.reason, "unpublished-commit");
  }
});

void test("trusted-remote falls back to per-SHA --contains when an unrelated remote ref has a non-UTF-8 byte", async (t) => {
  const f = setupMultiWorktreeFixture(t);
  // Create an unrelated orphan commit so the non-UTF-8 remote ref does NOT contain
  // baseSha, featureAncestor, or featureTip. The global for-each-ref refs/remotes/ query
  // fails UTF-8 decoding, while per-SHA --contains queries for published SHAs succeed.
  f.main("checkout", "--orphan", "unrelated-orphan");
  f.main("commit", "--allow-empty", "-m", "unrelated-orphan");
  const orphanSha = f.main("rev-parse", "HEAD");
  f.main("checkout", "main");

  const originRefsDir = join(f.repo, ".git", "refs", "remotes", "origin");
  mkdirSync(originRefsDir, { recursive: true });
  const badRefPath = Buffer.concat([
    Buffer.from(originRefsDir + "/bad-"),
    Buffer.from([0xff]),
    Buffer.from("-ref"),
  ]);
  writeFileSync(badRefPath, orphanSha + "\n");

  for (const mode of ["local-tracking", "trusted-remote"] as const) {
    const { rows, commands } = await f.runInventory({ remoteReachability: mode });
    assert.equal(
      rows.find((r) => r.path === f.wtTip)?.reason,
      "inspection-incomplete",
      "published tip must not drop to unpublished-commit on non-UTF-8 remote ref in " + mode,
    );
    assert.equal(
      rows.find((r) => r.path === f.wtMainAnc)?.reason,
      "inspection-incomplete",
      "published main ancestor must not drop to unpublished-commit on non-UTF-8 remote ref in " +
        mode,
    );
    assert.equal(
      rows.find((r) => r.path === f.wtResidual)?.reason,
      "inspection-incomplete",
      "published feature ancestor must not drop to unpublished-commit on non-UTF-8 remote ref in " +
        mode,
    );
    assert.equal(
      rows.find((r) => r.path === f.wtUnpushed)?.reason,
      "unpublished-commit",
      "unpushed commit must remain unpublished-commit in " + mode,
    );

    const globalListCalls = commands.filter(
      (args) =>
        args.includes("for-each-ref") &&
        args.includes("refs/remotes/") &&
        !args.some((a) => a.startsWith("--contains=")),
    );
    assert.equal(globalListCalls.length, 1);

    const containsCalls = commands.filter(
      (args) => args.includes("for-each-ref") && args.some((a) => a.startsWith("--contains=")),
    );
    assert.equal(containsCalls.length, 4);
    for (const call of containsCalls) {
      assert.deepEqual(call.slice(0, 2), ["-c", "core.commitGraph=false"]);
    }
  }
});

void test("trusted-remote falls back to per-SHA --contains when rev-list fails or returns unexpected output", async (t) => {
  const f = setupMultiWorktreeFixture(t);

  // Subcase A: rev-list --no-walk=unsorted fails.
  for (const mode of ["local-tracking", "trusted-remote"] as const) {
    const { rows, commands } = await f.runInventory({ remoteReachability: mode }, (cwd, args) => {
      if (args.includes("rev-list") && args.includes("--no-walk=unsorted")) {
        return Promise.reject(new Error("simulated rev-list --no-walk failure"));
      }
      return inspectGit(cwd, args);
    });
    assert.equal(rows.find((r) => r.path === f.wtTip)?.reason, "inspection-incomplete");
    assert.equal(rows.find((r) => r.path === f.wtMainAnc)?.reason, "inspection-incomplete");
    assert.equal(rows.find((r) => r.path === f.wtResidual)?.reason, "inspection-incomplete");
    assert.equal(rows.find((r) => r.path === f.wtUnpushed)?.reason, "unpublished-commit");
    const containsCalls = commands.filter(
      (args) => args.includes("for-each-ref") && args.some((a) => a.startsWith("--contains=")),
    );
    // 3 non-tip SHAs fall back to --contains.
    assert.equal(containsCalls.length, 3);
  }

  // Subcase B: rev-list --not returns unexpected non-SHA output.
  for (const mode of ["local-tracking", "trusted-remote"] as const) {
    const { rows, commands } = await f.runInventory({ remoteReachability: mode }, (cwd, args) => {
      if (args.includes("rev-list") && args.includes("--not")) {
        return Promise.resolve(Buffer.from("not-a-valid-sha\n"));
      }
      return inspectGit(cwd, args);
    });
    assert.equal(rows.find((r) => r.path === f.wtTip)?.reason, "inspection-incomplete");
    assert.equal(rows.find((r) => r.path === f.wtMainAnc)?.reason, "inspection-incomplete");
    assert.equal(rows.find((r) => r.path === f.wtResidual)?.reason, "inspection-incomplete");
    assert.equal(rows.find((r) => r.path === f.wtUnpushed)?.reason, "unpublished-commit");
    const containsCalls = commands.filter(
      (args) => args.includes("for-each-ref") && args.some((a) => a.startsWith("--contains=")),
    );
    assert.equal(containsCalls.length, 3);
  }

  // Subcase C (F1): isolated rev-list --not <defaultTip> failure must fall back immediately to
  // per-SHA --contains for all remaining candidates without continuing to rev-list --not --remotes.
  {
    const { rows, commands } = await f.runInventory(
      { remoteReachability: "trusted-remote" },
      (cwd, args) => {
        if (args.includes("rev-list") && args.includes("--not") && args.includes(f.mainTip)) {
          return Promise.reject(new Error("simulated defaultTip rev-list failure"));
        }
        return inspectGit(cwd, args);
      },
    );
    assert.equal(rows.find((r) => r.path === f.wtTip)?.reason, "inspection-incomplete");
    assert.equal(rows.find((r) => r.path === f.wtMainAnc)?.reason, "inspection-incomplete");
    assert.equal(rows.find((r) => r.path === f.wtResidual)?.reason, "inspection-incomplete");
    assert.equal(rows.find((r) => r.path === f.wtUnpushed)?.reason, "unpublished-commit");
    const remotesRevListCalls = commands.filter(
      (args) => args.includes("rev-list") && args.includes("--not") && args.includes("--remotes"),
    );
    assert.equal(remotesRevListCalls.length, 0);
    const containsCalls = commands.filter(
      (args) => args.includes("for-each-ref") && args.some((a) => a.startsWith("--contains=")),
    );
    assert.equal(containsCalls.length, 3);
  }

  // Subcase D (F2): rev-list returning a bare newline ("\n") must be treated as unexpected output
  // and fall back to per-SHA --contains rather than treating the empty line as 0 excluded commits.
  for (const mode of ["local-tracking", "trusted-remote"] as const) {
    const { rows, commands } = await f.runInventory({ remoteReachability: mode }, (cwd, args) => {
      if (args.includes("rev-list") && args.includes("--not")) {
        return Promise.resolve(Buffer.from("\n"));
      }
      return inspectGit(cwd, args);
    });
    assert.equal(rows.find((r) => r.path === f.wtTip)?.reason, "inspection-incomplete");
    assert.equal(rows.find((r) => r.path === f.wtMainAnc)?.reason, "inspection-incomplete");
    assert.equal(rows.find((r) => r.path === f.wtResidual)?.reason, "inspection-incomplete");
    assert.equal(
      rows.find((r) => r.path === f.wtUnpushed)?.reason,
      "unpublished-commit",
      "bare newline rev-list output must not accept unpushed commit in " + mode,
    );
    const containsCalls = commands.filter(
      (args) => args.includes("for-each-ref") && args.some((a) => a.startsWith("--contains=")),
    );
    assert.equal(containsCalls.length, 3);
  }
});
