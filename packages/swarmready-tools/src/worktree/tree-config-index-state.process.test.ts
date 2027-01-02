import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { execFileSync, inspectGit } from "../test/worktree-process.ts";
import type { Options } from "./gate.ts";
import { inventory } from "./inventory.ts";

function setupWorktrees(t: TestContext, count = 4) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tree-config-index-")));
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

void test("shared treeConfig falls back to per-worktree git config when config.worktree exists", async (t) => {
  const f = setupWorktrees(t, 3);
  const wt1 = f.trees[1] ?? "";
  f.main("config", "extensions.worktreeConfig", "true");
  f.git("-C", wt1, "config", "--worktree", "core.sparseCheckout", "false");

  const { rows, commands } = await f.runInventory();
  for (const wt of f.trees) {
    assert.equal(rows.find((r) => r.path === wt)?.reason, "unknown-pr");
  }
  const treeConfigCalls = commands.filter(
    ({ args }) => args.includes("config") && args.includes("--get-regexp"),
  );
  // 1 shared config for wt-0 & wt-2, plus 1 dedicated config for wt-1 which has config.worktree.
  assert.equal(treeConfigCalls.length, 2);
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

void test("index-state uses parseGitIndex in memory for clean indexes and avoids git ls-files -v --stage", async (t) => {
  const f = setupWorktrees(t, 3);
  const { rows, commands } = await f.runInventory();
  for (const wt of f.trees) {
    assert.equal(rows.find((r) => r.path === wt)?.reason, "unknown-pr");
  }
  const lsFilesStage = commands.filter(
    ({ args }) => args.includes("ls-files") && args.includes("--stage"),
  );
  assert.equal(lsFilesStage.length, 0);
});

void test("index-state parseGitIndex detects assume-unchanged and gitlink without git ls-files", async (t) => {
  const f = setupWorktrees(t, 2);
  const wt0 = f.trees[0] ?? "";
  const wt1 = f.trees[1] ?? "";
  // wt-0: assume-unchanged => hidden-index-edits
  f.git("-C", wt0, "update-index", "--assume-unchanged", "file.txt");

  // wt-1: gitlink (mode 160000) => nested-repository
  const subRepo = join(f.root, "sub");
  f.git("init", "-b", "main", subRepo);
  f.git("-C", subRepo, "commit", "--allow-empty", "-m", "sub");
  const subHead = f.git("-C", subRepo, "rev-parse", "HEAD");
  mkdirSync(join(wt1, "sub"));
  f.git("-C", wt1, "update-index", "--add", "--cacheinfo", "160000," + subHead + ",sub");

  const { rows, commands } = await f.runInventory();
  assert.equal(rows.find((r) => r.path === wt0)?.reason, "hidden-index-edits");
  assert.equal(rows.find((r) => r.path === wt1)?.reason, "nested-repository");
  const lsFilesStage = commands.filter(
    ({ args }) => args.includes("ls-files") && args.includes("--stage"),
  );
  assert.equal(lsFilesStage.length, 0);
});

void test("index-state falls back to git ls-files on skip-worktree and corrupt/unsupported index", async (t) => {
  const f = setupWorktrees(t, 2);
  const wt0 = f.trees[0] ?? "";
  const wt1 = f.trees[1] ?? "";
  // wt-0: skip-worktree => falls back to git ls-files -v --stage
  f.git("-C", wt0, "update-index", "--skip-worktree", "file.txt");

  // wt-1: corrupt index checksum => parseGitIndex returns ok:false => falls back to git ls-files
  const admin1 = f.git("-C", wt1, "rev-parse", "--absolute-git-dir");
  const idxPath = join(admin1, "index");
  const original = readFileSync(idxPath);
  const corrupt = Buffer.from(original);
  corrupt[corrupt.length - 1] = (corrupt[corrupt.length - 1] ?? 0) ^ 0xff;
  writeFileSync(idxPath, corrupt);

  const { rows, commands } = await f.runInventory();
  assert.equal(rows.find((r) => r.path === wt0)?.reason, "hidden-index-edits");
  // Checksum-mismatched index falls back to git ls-files (matching git ls-files verdict).
  assert.equal(rows.find((r) => r.path === wt1)?.reason, "unknown-pr");
  const lsFilesStage = commands.filter(
    ({ args }) => args.includes("ls-files") && args.includes("--stage"),
  );
  assert.equal(lsFilesStage.length, 2);

  // Restore valid index and verify unreadable index also falls back.
  writeFileSync(idxPath, original);
  chmodSync(idxPath, 0o000);
  t.after(() => {
    try {
      chmodSync(idxPath, 0o644);
    } catch {
      // already cleaned up
    }
  });
  const unreadable = await f.runInventory();
  const unreadableLs = unreadable.commands.filter(
    ({ args }) => args.includes("ls-files") && args.includes("--stage"),
  );
  assert.equal(unreadableLs.length, 2);
  chmodSync(idxPath, 0o644);
});

void test("index-state parseGitIndex detects conflicted stage-2 entry as hidden-index-edits", async (t) => {
  const f = setupWorktrees(t, 1);
  const wt0 = f.trees[0] ?? "";
  const blobOid = f.git("-C", wt0, "rev-parse", "HEAD:file.txt");
  execFileSync("git", ["-C", wt0, "update-index", "--index-info"], {
    input: "100644 " + blobOid + " 2\tfile.txt\n",
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const { rows, commands } = await f.runInventory();
  assert.equal(rows.find((r) => r.path === wt0)?.reason, "hidden-index-edits");
  const lsFilesStage = commands.filter(
    ({ args }) => args.includes("ls-files") && args.includes("--stage"),
  );
  assert.equal(lsFilesStage.length, 0);
});

void test("index-state falls back to git ls-files on unknown mandatory extension with valid checksum", async (t) => {
  const f = setupWorktrees(t, 1);
  const wt0 = f.trees[0] ?? "";
  const admin0 = f.git("-C", wt0, "rev-parse", "--absolute-git-dir");
  const idxPath = join(admin0, "index");
  const original = readFileSync(idxPath);
  const body = original.subarray(0, original.length - 20);
  const extHeader = Buffer.alloc(8);
  extHeader.write("abcd", 0, "latin1");
  extHeader.writeUInt32BE(0, 4);
  const nextBody = Buffer.concat([body, extHeader]);
  const checksum = createHash("sha1").update(nextBody).digest();
  writeFileSync(idxPath, Buffer.concat([nextBody, checksum]));

  const { rows, commands } = await f.runInventory();
  // Git rejects unknown mandatory lowercase extension `abcd` => inspection-incomplete.
  assert.equal(rows.find((r) => r.path === wt0)?.reason, "inspection-incomplete");
  const lsFilesStage = commands.filter(
    ({ args }) => args.includes("ls-files") && args.includes("--stage"),
  );
  assert.equal(lsFilesStage.length, 1);
});

void test("index-state falls back to git ls-files on v3 index with unknown extended flag 0x0001", async (t) => {
  const f = setupWorktrees(t, 1);
  const wt0 = f.trees[0] ?? "";
  // Create a v3 index via `git add -N` (sets CE_EXTENDED + CE_INTENT_TO_ADD = 0x2000).
  writeFileSync(join(wt0, "intent.txt"), "new\n");
  f.git("-C", wt0, "add", "-N", "intent.txt");
  const admin0 = f.git("-C", wt0, "rev-parse", "--absolute-git-dir");
  const idxPath = join(admin0, "index");
  const raw = Buffer.from(readFileSync(idxPath));
  assert.equal(raw.readUInt32BE(4), 3);

  // Locate the extended entry and set unknown extended flag bit 0x0001 with a valid SHA-1 checksum.
  const entryCount = raw.readUInt32BE(8);
  const bodyEnd = raw.length - 20;
  let offset = 12;
  let patched = false;
  for (let i = 0; i < entryCount; i++) {
    const entryStart = offset;
    const flags = raw.readUInt16BE(offset + 60);
    offset += 62;
    if ((flags & 0x4000) !== 0) {
      raw.writeUInt16BE(0x0001, offset);
      patched = true;
      offset += 2;
    }
    const nul = raw.indexOf(0, offset);
    assert.ok(nul >= 0 && nul < bodyEnd);
    offset = nul + 1;
    offset += (8 - ((offset - entryStart) % 8)) % 8;
  }
  assert.equal(patched, true);
  createHash("sha1").update(raw.subarray(0, bodyEnd)).digest().copy(raw, bodyEnd);
  writeFileSync(idxPath, raw);

  const { rows, commands } = await f.runInventory();
  // Git rejects unknown extended flag 0x0001 with `unknown index entry format` => inspection-incomplete.
  assert.equal(rows.find((r) => r.path === wt0)?.reason, "inspection-incomplete");
  const lsFilesStage = commands.filter(
    ({ args }) => args.includes("ls-files") && args.includes("--stage"),
  );
  assert.equal(lsFilesStage.length, 1);
});
