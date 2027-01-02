import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { execFileSync, inspectGit } from "../test/worktree-process.ts";
import type { Options } from "./gate.ts";
import { inventory } from "./inventory.ts";

function setupWorktrees(t: TestContext, count = 2) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "index-state-fast-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=fixture@localhost", ...args], {
      cwd: root,
      env,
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
  const lsFilesCalls = (commands: { cwd: string; args: string[] }[]) =>
    commands.filter(({ args }) => args.includes("ls-files") && args.includes("--stage"));
  const adminOf = (wt: string) => git("-C", wt, "rev-parse", "--absolute-git-dir");
  return { root, repo, trees, env, git, main, runInventory, lsFilesCalls, adminOf };
}

function appendExtension(idxPath: string, sig: string, payload: Buffer = Buffer.alloc(0)): void {
  const original = readFileSync(idxPath);
  const body = original.subarray(0, original.length - 20);
  const extHeader = Buffer.alloc(8);
  extHeader.write(sig, 0, "latin1");
  extHeader.writeUInt32BE(payload.length, 4);
  const nextBody = Buffer.concat([body, extHeader, payload]);
  const checksum = createHash("sha1").update(nextBody).digest();
  writeFileSync(idxPath, Buffer.concat([nextBody, checksum]));
}

function patchExtendedFlag(idxPath: string, expectedVersion: 3 | 4, flagValue: number): void {
  const raw = Buffer.from(readFileSync(idxPath));
  assert.equal(raw.readUInt32BE(4), expectedVersion);
  const entryCount = raw.readUInt32BE(8);
  const bodyEnd = raw.length - 20;
  let offset = 12;
  let patched = false;
  for (let i = 0; i < entryCount; i++) {
    const entryStart = offset;
    const flags = raw.readUInt16BE(offset + 60);
    offset += 62;
    if ((flags & 0x4000) !== 0) {
      raw.writeUInt16BE(flagValue, offset);
      patched = true;
      offset += 2;
    }
    if (expectedVersion === 4) {
      let byte = raw[offset++] ?? 0;
      while ((byte & 0x80) !== 0) byte = raw[offset++] ?? 0;
      const nul = raw.indexOf(0, offset);
      assert.ok(nul >= 0 && nul < bodyEnd);
      offset = nul + 1;
    } else {
      const nul = raw.indexOf(0, offset);
      assert.ok(nul >= 0 && nul < bodyEnd);
      offset = nul + 1;
      offset += (8 - ((offset - entryStart) % 8)) % 8;
    }
  }
  assert.equal(patched, true);
  createHash("sha1").update(raw.subarray(0, bodyEnd)).digest().copy(raw, bodyEnd);
  writeFileSync(idxPath, raw);
}

void test("index-state skips git ls-files for clean v2 and v4 indexes", async (t) => {
  const f = setupWorktrees(t, 2);
  const wt1 = f.trees[1] ?? "";
  f.git("-C", wt1, "update-index", "--index-version", "4");

  const { rows, commands } = await f.runInventory();
  for (const wt of f.trees) {
    assert.equal(rows.find((r) => r.path === wt)?.reason, "unknown-pr");
  }
  assert.equal(f.lsFilesCalls(commands).length, 0);
});

void test("index-state accepts v3 intent-to-add (0x2000) and detects gitlink without git ls-files", async (t) => {
  const f = setupWorktrees(t, 2);
  const wt0 = f.trees[0] ?? "";
  const wt1 = f.trees[1] ?? "";
  writeFileSync(join(wt0, "intent.txt"), "new\n");
  f.git("-C", wt0, "add", "-N", "intent.txt");
  const head = f.git("-C", wt1, "rev-parse", "HEAD");
  f.git("-C", wt1, "update-index", "--add", "--cacheinfo", "160000", head, "sub");

  const { rows, commands } = await f.runInventory();
  assert.equal(rows.find((r) => r.path === wt0)?.reason, "tracked-edits");
  assert.equal(rows.find((r) => r.path === wt1)?.reason, "nested-repository");
  assert.equal(f.lsFilesCalls(commands).length, 0);
});

for (const stage of [1, 2, 3]) {
  void test(
    "index-state detects conflict stage " + String(stage) + " matching git ls-files",
    async (t) => {
      const f = setupWorktrees(t, 1);
      const wt0 = f.trees[0] ?? "";
      const blobOid = f.git("-C", wt0, "rev-parse", "HEAD:file.txt");
      execFileSync("git", ["-C", wt0, "update-index", "--index-info"], {
        input: "100644 " + blobOid + " " + String(stage) + "\tfile.txt\n",
        encoding: "utf8",
        env: { ...f.env, AGENT_EVIDENCE_ROOT_WITHIN: f.root },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const lsOut = f.git(
        "-C",
        wt0,
        "-c",
        "core.sparseCheckout=false",
        "ls-files",
        "-v",
        "--stage",
      );
      assert.match(
        lsOut,
        new RegExp("^M 100644 " + blobOid + " " + String(stage) + "\tfile\\.txt$", "mu"),
      );

      const { rows, commands } = await f.runInventory();
      assert.equal(rows.find((r) => r.path === wt0)?.reason, "hidden-index-edits");
      assert.equal(f.lsFilesCalls(commands).length, 0);
    },
  );
}

void test("index-state falls back on unknown mandatory extension with valid checksum", async (t) => {
  const f = setupWorktrees(t, 1);
  const wt0 = f.trees[0] ?? "";
  appendExtension(join(f.adminOf(wt0), "index"), "abcd");

  const { rows, commands } = await f.runInventory();
  assert.equal(rows.find((r) => r.path === wt0)?.reason, "inspection-incomplete");
  assert.equal(f.lsFilesCalls(commands).length, 1);
});

for (const version of [3, 4] as const) {
  void test(
    "index-state falls back on v" + String(version) + " index with unknown extended flag 0x0001",
    async (t) => {
      const f = setupWorktrees(t, 1);
      const wt0 = f.trees[0] ?? "";
      writeFileSync(join(wt0, "intent.txt"), "new\n");
      f.git("-C", wt0, "add", "-N", "intent.txt");
      if (version === 4) f.git("-C", wt0, "update-index", "--index-version", "4");
      patchExtendedFlag(join(f.adminOf(wt0), "index"), version, 0x0001);

      const { rows, commands } = await f.runInventory();
      assert.equal(rows.find((r) => r.path === wt0)?.reason, "inspection-incomplete");
      assert.equal(f.lsFilesCalls(commands).length, 1);
    },
  );
}

for (const sig of ["TREE", "REUC", "UNTR", "FSMN", "EOIE", "IEOT"] as const) {
  void test("index-state stays on fast path for optional extension " + sig, async (t) => {
    const f = setupWorktrees(t, 1);
    const wt0 = f.trees[0] ?? "";
    const idxPath = join(f.adminOf(wt0), "index");
    // Valid minimal FSMN v1 extension: version=1, timestamp=0 (8B), ewahSize=12 (4B), empty ewah bitmap (12B).
    const payload =
      sig === "FSMN"
        ? (() => {
            const buf = Buffer.alloc(28);
            buf.writeUInt32BE(1, 0);
            buf.writeUInt32BE(12, 12);
            return buf;
          })()
        : Buffer.alloc(0);
    appendExtension(idxPath, sig, payload);
    const lsOut = f.git("-C", wt0, "-c", "core.sparseCheckout=false", "ls-files", "-v", "--stage");
    assert.match(lsOut, /^H 100644 /u);

    const { rows, commands } = await f.runInventory();
    assert.equal(rows.find((r) => r.path === wt0)?.reason, "unknown-pr");
    assert.equal(f.lsFilesCalls(commands).length, 0);
  });
}

for (const flag of ["skip-worktree", "assume-unchanged"] as const) {
  void test("index-state falls back to git ls-files on " + flag, async (t) => {
    const f = setupWorktrees(t, 1);
    const wt0 = f.trees[0] ?? "";
    f.git("-C", wt0, "update-index", "--" + flag, "file.txt");

    const { rows, commands } = await f.runInventory();
    assert.equal(rows.find((r) => r.path === wt0)?.reason, "hidden-index-edits");
    assert.equal(f.lsFilesCalls(commands).length, 1);
  });
}

void test("index-state falls back on symlink entry and symlink index file", async (t) => {
  const f = setupWorktrees(t, 2);
  const wt0 = f.trees[0] ?? "";
  const wt1 = f.trees[1] ?? "";
  symlinkSync("file.txt", join(wt0, "link.txt"));
  f.git("-C", wt0, "add", "link.txt");
  f.git("-C", wt0, "commit", "-m", "add symlink");

  const idx1 = join(f.adminOf(wt1), "index");
  const movedIdx = join(f.root, "wt1-index");
  copyFileSync(idx1, movedIdx);
  unlinkSync(idx1);
  symlinkSync(movedIdx, idx1);

  const { rows, commands } = await f.runInventory();
  assert.equal(rows.find((r) => r.path === wt0)?.reason, "unknown-pr");
  assert.equal(rows.find((r) => r.path === wt1)?.reason, "unknown-pr");
  assert.equal(f.lsFilesCalls(commands).length, 2);
});

void test("index-state falls back on bad checksum, unsupported version, split-index, and unreadable index", async (t) => {
  const f = setupWorktrees(t, 3);
  const wt0 = f.trees[0] ?? "";
  const wt1 = f.trees[1] ?? "";
  const wt2 = f.trees[2] ?? "";

  const idx0 = join(f.adminOf(wt0), "index");
  const orig0 = readFileSync(idx0);
  const badChecksum = Buffer.from(orig0);
  badChecksum[badChecksum.length - 1] = (badChecksum[badChecksum.length - 1] ?? 0) ^ 0xff;
  writeFileSync(idx0, badChecksum);

  const idx1 = join(f.adminOf(wt1), "index");
  const badVersion = Buffer.from(readFileSync(idx1));
  badVersion.writeUInt32BE(5, 4);
  const body1 = badVersion.subarray(0, badVersion.length - 20);
  createHash("sha1").update(body1).digest().copy(badVersion, body1.length);
  writeFileSync(idx1, badVersion);

  f.git("-C", wt2, "config", "core.splitIndex", "true");
  f.git("-C", wt2, "update-index", "--split-index");

  const first = await f.runInventory();
  assert.equal(first.rows.find((r) => r.path === wt0)?.reason, "unknown-pr");
  assert.equal(first.rows.find((r) => r.path === wt1)?.reason, "inspection-incomplete");
  assert.equal(first.rows.find((r) => r.path === wt2)?.reason, "unknown-pr");
  assert.equal(f.lsFilesCalls(first.commands).length, 3);

  writeFileSync(idx0, orig0);
  chmodSync(idx0, 0o000);
  t.after(() => {
    try {
      chmodSync(idx0, 0o644);
    } catch {
      // already cleaned up
    }
  });
  const unreadable = await f.runInventory();
  assert.equal(f.lsFilesCalls(unreadable.commands).length, 3);
  chmodSync(idx0, 0o644);
});
