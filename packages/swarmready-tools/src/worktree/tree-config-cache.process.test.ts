import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { execFileSync, inspectGit } from "../test/worktree-process.ts";
import type { Options } from "./gate.ts";
import { inventory } from "./inventory.ts";

function setupWorktrees(t: TestContext, count = 4) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tree-config-cache-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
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
  writeFileSync(join(repo, "file.txt"), "hello\n");
  main("add", "file.txt");
  main("commit", "-m", "base");

  const trees: string[] = [];
  for (let i = 0; i < count; i++) {
    const wt = join(root, "wt-" + String(i));
    main("worktree", "add", "-b", "branch-" + String(i), wt);
    trees.push(wt);
  }
  const now = Date.now() + 48 * 3600 * 1000;
  const runInventory = async (overrides: Partial<Options> = {}) => {
    const commands: { cwd: string; args: string[] }[] = [];
    const options: Options = {
      repo,
      cwd: repo,
      refs: [],
      patterns: [],
      defaultBranch: "main",
      now: () => now,
      ownership: "none",
      processes: () => [],
      ...overrides,
    };
    const rows = await inventory(options, (cwd, args) => {
      commands.push({ cwd, args });
      return inspectGit(cwd, args);
    });
    return { rows, commands };
  };
  return { root, repo, trees, git, main, runInventory };
}

function setupDetachedWithRemote(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "worktree-refs-skip-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=fixture@localhost", ...args], {
      cwd: root,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    })
      .toString()
      .trim();
  const main = (...a: string[]) => git("-C", repo, ...a);
  git("init", "--bare", "-b", "main", origin);
  git("init", "-b", "main", repo);
  main("remote", "add", "origin", origin);
  writeFileSync(join(repo, "file.txt"), "base\n");
  main("add", "file.txt");
  main("commit", "-m", "base");
  main("push", "-u", "origin", "main");
  const baseSha = main("rev-parse", "HEAD");

  // Create an unpushed commit on a temporary branch, then switch back to main.
  main("checkout", "-b", "unpushed");
  writeFileSync(join(repo, "file.txt"), "unpushed\n");
  main("add", "file.txt");
  main("commit", "-m", "unpushed");
  const unpushedSha = main("rev-parse", "HEAD");
  main("checkout", "main");
  main("branch", "-D", "unpushed");

  const wt0 = join(root, "wt-0");
  const wt1 = join(root, "wt-1");
  main("worktree", "add", "--detach", wt0, baseSha);
  main("worktree", "add", "--detach", wt1, baseSha);

  const now = Date.now() + 48 * 3600 * 1000;
  const runInventory = async (overrides: Partial<Options> = {}) => {
    const commands: { cwd: string; args: string[] }[] = [];
    const options: Options = {
      repo,
      cwd: repo,
      refs: [],
      patterns: [],
      defaultBranch: "main",
      detached: true,
      allowDetachedWithoutPolicy: true,
      remoteReachability: "local-tracking",
      now: () => now,
      ownership: "none",
      processes: () => [],
      ...overrides,
    };
    const rows = await inventory(options, (cwd, args) => {
      commands.push({ cwd, args });
      return inspectGit(cwd, args);
    });
    return { rows, commands };
  };
  return { root, repo, wt0, wt1, baseSha, unpushedSha, git, main, runInventory };
}

void test("shared treeConfig runs 1 git config across worktrees without config.worktree or includeIf", async (t) => {
  const f = setupWorktrees(t, 4);
  const { rows, commands } = await f.runInventory();
  for (const wt of f.trees) {
    assert.equal(rows.find((r) => r.path === wt)?.reason, "unknown-pr");
  }
  const treeConfigCalls = commands.filter(
    ({ args }) => args.includes("config") && args.includes("--get-regexp"),
  );
  assert.equal(treeConfigCalls.length, 1);
});

void test("shared treeConfig falls back to per-worktree git config when config.worktree exists or is a symlink", async (t) => {
  const f = setupWorktrees(t, 3);
  const wt1 = f.trees[1] ?? "";
  const wt2 = f.trees[2] ?? "";
  f.main("config", "extensions.worktreeConfig", "true");
  f.git("-C", wt1, "config", "--worktree", "core.sparseCheckout", "false");
  const admin2 = f.git("-C", wt2, "rev-parse", "--absolute-git-dir");
  symlinkSync(join(f.root, "missing-target"), join(admin2, "config.worktree"));

  const { rows, commands } = await f.runInventory();
  assert.equal(rows.find((r) => r.path === f.trees[0])?.reason, "unknown-pr");
  assert.equal(rows.find((r) => r.path === wt1)?.reason, "unknown-pr");
  const treeConfigCalls = commands.filter(
    ({ args }) => args.includes("config") && args.includes("--get-regexp"),
  );
  // wt-0 reads shared config, wt-1 has config.worktree, wt-2 has a dangling symlink config.worktree (fail closed).
  assert.equal(treeConfigCalls.length, 3);
});

void test("shared treeConfig falls back to per-worktree git config when includeIf is configured", async (t) => {
  const f = setupWorktrees(t, 3);
  const wt1 = f.trees[1] ?? "";
  const extraCfg = join(f.root, "extra.gitconfig");
  writeFileSync(extraCfg, "[core]\n\tsparseCheckout = false\n");
  f.main("config", "includeIf.gitdir:" + wt1 + "/.path", extraCfg);

  const { rows, commands } = await f.runInventory();
  for (const wt of f.trees) {
    assert.equal(rows.find((r) => r.path === wt)?.reason, "unknown-pr");
  }
  const treeConfigCalls = commands.filter(
    ({ args }) => args.includes("config") && args.includes("--get-regexp"),
  );
  // includeIf disables sharing, so all 3 worktrees read their own config.
  assert.equal(treeConfigCalls.length, 3);
});

void test("shared treeConfig ignores valueless boolean core.sparseCheckoutCone", async (t) => {
  const f = setupWorktrees(t, 3);
  const configPath = join(f.repo, ".git", "config");
  writeFileSync(configPath, "[core]\n\tsparseCheckoutCone\n", { flag: "a" });

  const { rows, commands } = await f.runInventory();
  for (const wt of f.trees) {
    assert.equal(rows.find((r) => r.path === wt)?.reason, "unknown-pr");
  }
  const treeConfigCalls = commands.filter(
    ({ args }) => args.includes("config") && args.includes("--get-regexp"),
  );
  assert.equal(treeConfigCalls.length, 1);
});

void test("shared treeConfig falls back cleanly without sharing when inactive includeIf has unexpandable user path", async (t) => {
  const f = setupWorktrees(t, 3);
  f.main(
    "config",
    "includeIf.gitdir:/nonexistent-worktree-prefix/.path",
    "~nonexistent_user_xyz/extra.gitconfig",
  );

  const { rows, commands } = await f.runInventory();
  for (const wt of f.trees) {
    assert.equal(rows.find((r) => r.path === wt)?.reason, "unknown-pr");
  }
  // Combined query fails on ~nonexistent_user_xyz and falls back to per-worktree readTreeConfig without sharing:
  // 1 failed combined query + 3 per-worktree fallback queries = 4 calls total.
  const treeConfigCalls = commands.filter(
    ({ args }) => args.includes("config") && args.includes("--get-regexp"),
  );
  assert.equal(treeConfigCalls.length, 4);
});

void test("trusted-remote skips for-each-ref refs/worktree/ when absent and falls back on admin refs or packed-refs", async (t) => {
  const f = setupDetachedWithRemote(t);

  // Absent <common>/packed-refs, <admin>/packed-refs, and <admin>/refs/worktree => 0 spawns.
  const clean = await f.runInventory();
  const cleanCalls = clean.commands.filter(
    ({ args }) => args.includes("for-each-ref") && args.includes("refs/worktree/"),
  );
  assert.equal(cleanCalls.length, 0);
  assert.equal(clean.rows.find((r) => r.path === f.wt0)?.reason, "inspection-incomplete");
  assert.equal(clean.rows.find((r) => r.path === f.wt1)?.reason, "inspection-incomplete");

  // <admin>/refs/worktree present => git for-each-ref refs/worktree/ runs for wt0 and catches unpushed commit.
  f.git("-C", f.wt0, "update-ref", "refs/worktree/keep", f.unpushedSha);
  const withRef = await f.runInventory();
  const refCalls = withRef.commands.filter(
    ({ args }) => args.includes("for-each-ref") && args.includes("refs/worktree/"),
  );
  assert.equal(refCalls.length, 1);
  assert.equal(withRef.rows.find((r) => r.path === f.wt0)?.reason, "unpublished-commit");
  assert.equal(withRef.rows.find((r) => r.path === f.wt1)?.reason, "inspection-incomplete");

  // Clean up <admin>/refs/worktree and create <admin>/packed-refs => forces fallback for wt0.
  f.git("-C", f.wt0, "update-ref", "-d", "refs/worktree/keep");
  const admin0 = f.git("-C", f.wt0, "rev-parse", "--absolute-git-dir");
  rmSync(join(admin0, "refs", "worktree"), { recursive: true, force: true });
  writeFileSync(join(admin0, "packed-refs"), "# pack-refs with: peeled fully-peeled sorted\n");
  const withAdminPacked = await f.runInventory();
  const adminPackedCalls = withAdminPacked.commands.filter(
    ({ args }) => args.includes("for-each-ref") && args.includes("refs/worktree/"),
  );
  assert.equal(adminPackedCalls.length, 1);
});

void test("trusted-remote falls back to for-each-ref refs/worktree/ when <common>/packed-refs exists", async (t) => {
  const f = setupDetachedWithRemote(t);

  // Confirm fast-path skips when <common>/packed-refs is ENOENT.
  const before = await f.runInventory();
  const beforeCalls = before.commands.filter(
    ({ args }) => args.includes("for-each-ref") && args.includes("refs/worktree/"),
  );
  assert.equal(beforeCalls.length, 0);

  // Populate <common>/packed-refs with a refs/worktree/* entry; both worktrees MUST fall back to git for-each-ref.
  const common = f.git("-C", f.repo, "rev-parse", "--path-format=absolute", "--git-common-dir");
  writeFileSync(
    join(common, "packed-refs"),
    "# pack-refs with: peeled fully-peeled sorted\n" + f.unpushedSha + " refs/worktree/packed\n",
  );
  const after = await f.runInventory();
  const afterCalls = after.commands.filter(
    ({ args }) => args.includes("for-each-ref") && args.includes("refs/worktree/"),
  );
  assert.equal(afterCalls.length, 2);
});
