import assert from "node:assert/strict";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { execFileSync, spawn } from "../test/worktree-process.ts";
import type { MergeStep } from "./setup-config.ts";
import {
  copyFileAnchored,
  maxMergeDepth,
  maxSymlinkHops,
  mergeDirectoryAnchored,
} from "./setup-fs.ts";
import type { VerifiedSource } from "./setup-preflight.ts";

function makeTempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const base =
    process.env.XDG_STATE_HOME !== undefined &&
    process.env.XDG_STATE_HOME !== "" &&
    !process.env.XDG_STATE_HOME.startsWith("/tmp")
      ? process.env.XDG_STATE_HOME
      : join(homedir(), ".local", "state");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(base, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFixture(t: { after: (fn: () => void) => void }): {
  root: string;
  primary: string;
  target: string;
} {
  const root = makeTempDir(t, "w7-2a-fs-");
  const primary = join(root, "primary");
  const target = join(root, "target");
  mkdirSync(primary, { mode: 0o700 });
  mkdirSync(target, { mode: 0o700 });
  return { root, primary, target };
}

function makeCopySource(
  primary: string,
  relPath: string,
  canonicalRel = relPath,
  isSymlink = false,
): VerifiedSource {
  return {
    stepId: "copy-step",
    kind: "copy",
    relPath,
    canonicalPath: join(primary, canonicalRel),
    isSymlink,
  };
}

function makeMergeStep(overrides: Partial<MergeStep> = {}): MergeStep {
  return {
    kind: "merge",
    id: "merge-step",
    from: "primary",
    sourceDir: ".worktree",
    targetDir: ".worktree",
    missing: "skip",
    fileMode: 0o600,
    dirMode: 0o700,
    symlinks: "preserve",
    exclude: [".worktree/records", "*.secret"],
    ...overrides,
  };
}

function makeMergeSource(primary: string, relPath = ".worktree"): VerifiedSource {
  return {
    stepId: "merge-step",
    kind: "merge",
    relPath,
    canonicalPath: join(primary, relPath),
    isSymlink: false,
  };
}

function modeBits(path: string): number {
  return Number(lstatSync(path, { bigint: true }).mode & 0o777n);
}

function hasTempFiles(dir: string): boolean {
  const walk = (cur: string): boolean => {
    for (const entry of readdirSync(cur)) {
      if (entry.startsWith(".tmp-setup-")) return true;
      const full = join(cur, entry);
      if (lstatSync(full).isDirectory() && walk(full)) return true;
    }
    return false;
  };
  return walk(dir);
}

function createFifo(path: string): void {
  execFileSync("mkfifo", [path]);
}

void test("copyFileAnchored preserve copies missing file with 0600 file and 0700 dirs", (t) => {
  const { primary, target } = makeFixture(t);
  mkdirSync(join(primary, "config"), { mode: 0o755 });
  writeFileSync(join(primary, "config", "app.env"), "KEY=value\n", { mode: 0o644 });

  const result = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeCopySource(primary, "config/app.env"),
    existing: "preserve",
    excludes: [],
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, "copied");
  assert.equal(result.path, "config/app.env");
  assert.equal(readFileSync(join(target, "config", "app.env"), "utf8"), "KEY=value\n");
  assert.equal(modeBits(join(target, "config")), 0o700);
  assert.equal(modeBits(join(target, "config", "app.env")), 0o600);
  assert.equal(hasTempFiles(target), false);
});

void test("copyFileAnchored enforces 0600/0700 even under umask 0000", (t) => {
  const { primary, target } = makeFixture(t);
  mkdirSync(join(primary, "sub"), { mode: 0o755 });
  writeFileSync(join(primary, "sub", "secret.env"), "TOKEN=abc\n", { mode: 0o666 });

  const moduleUrl = new URL("./setup-fs.ts", import.meta.url).href;
  const script = `
    import { copyFileAnchored } from ${JSON.stringify(moduleUrl)};
    process.umask(0o000);
    const res = copyFileAnchored({
      canonicalPrimary: ${JSON.stringify(primary)},
      canonicalTarget: ${JSON.stringify(target)},
      source: {
        stepId: "copy-step",
        kind: "copy",
        relPath: "sub/secret.env",
        canonicalPath: ${JSON.stringify(join(primary, "sub", "secret.env"))},
        isSymlink: false,
      },
      existing: "preserve",
      excludes: [],
    });
    if (!res.ok || res.status !== "copied") {
      console.error(JSON.stringify(res));
      process.exit(1);
    }
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script]);

  assert.equal(modeBits(join(target, "sub")), 0o700);
  assert.equal(modeBits(join(target, "sub", "secret.env")), 0o600);
});

void test("copyFileAnchored preserve keeps regular file, symlink, dangling symlink, dir, and FIFO", (t) => {
  const { primary, target } = makeFixture(t);
  writeFileSync(join(primary, "a.env"), "SRC_A\n");
  writeFileSync(join(primary, "b.env"), "SRC_B\n");
  writeFileSync(join(primary, "c.env"), "SRC_C\n");
  writeFileSync(join(primary, "d.env"), "SRC_D\n");
  writeFileSync(join(primary, "e.env"), "SRC_E\n");

  writeFileSync(join(target, "a.env"), "EXISTING_A\n");
  symlinkSync("a.env", join(target, "b.env"));
  symlinkSync("does-not-exist", join(target, "c.env"));
  mkdirSync(join(target, "d.env"), { mode: 0o700 });
  createFifo(join(target, "e.env"));

  for (const name of ["a.env", "b.env", "c.env", "d.env", "e.env"]) {
    const res = copyFileAnchored({
      canonicalPrimary: primary,
      canonicalTarget: target,
      source: makeCopySource(primary, name),
      existing: "preserve",
      excludes: [],
    });
    assert.deepEqual(res, { ok: true, status: "preserved", path: name });
  }

  assert.equal(readFileSync(join(target, "a.env"), "utf8"), "EXISTING_A\n");
  assert.equal(lstatSync(join(target, "b.env")).isSymbolicLink(), true);
  assert.equal(readlinkSync(join(target, "b.env")), "a.env");
  assert.equal(lstatSync(join(target, "c.env")).isSymbolicLink(), true);
  assert.equal(readlinkSync(join(target, "c.env")), "does-not-exist");
  assert.equal(lstatSync(join(target, "d.env")).isDirectory(), true);
  assert.equal(lstatSync(join(target, "e.env")).isFIFO(), true);
  assert.equal(hasTempFiles(target), false);
});

void test("copyFileAnchored copies verified primary symlink as regular file with 0600", (t) => {
  const { primary, target } = makeFixture(t);
  mkdirSync(join(primary, "real"), { mode: 0o700 });
  writeFileSync(join(primary, "real", "env.txt"), "FROM_SYMLINK\n", { mode: 0o644 });
  symlinkSync("real/env.txt", join(primary, ".env.local"));

  const res = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeCopySource(primary, ".env.local", "real/env.txt", true),
    existing: "preserve",
    excludes: [],
  });

  assert.deepEqual(res, { ok: true, status: "copied", path: ".env.local" });
  const st = lstatSync(join(target, ".env.local"), { bigint: true });
  assert.equal(st.isSymbolicLink(), false);
  assert.equal(st.isFile(), true);
  assert.equal(Number(st.mode & 0o777n), 0o600);
  assert.equal(readFileSync(join(target, ".env.local"), "utf8"), "FROM_SYMLINK\n");
});

void test("copyFileAnchored overwrite replaces regular file with 0600 and refuses non-regular entries", (t) => {
  const { primary, target } = makeFixture(t);
  writeFileSync(join(primary, "reg.env"), "SUPER_SECRET_SRC_VALUE\n");
  writeFileSync(join(primary, "sym.env"), "SUPER_SECRET_SRC_VALUE\n");
  writeFileSync(join(primary, "dangling.env"), "SUPER_SECRET_SRC_VALUE\n");
  writeFileSync(join(primary, "dir.env"), "SUPER_SECRET_SRC_VALUE\n");
  writeFileSync(join(primary, "fifo.env"), "SUPER_SECRET_SRC_VALUE\n");

  writeFileSync(join(target, "reg.env"), "OLD_SECRET_DST_VALUE\n", { mode: 0o644 });
  symlinkSync("reg.env", join(target, "sym.env"));
  symlinkSync("nowhere", join(target, "dangling.env"));
  mkdirSync(join(target, "dir.env"), { mode: 0o700 });
  createFifo(join(target, "fifo.env"));

  const okRes = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeCopySource(primary, "reg.env"),
    existing: "overwrite",
    excludes: [],
  });
  assert.deepEqual(okRes, { ok: true, status: "copied", path: "reg.env" });
  assert.equal(readFileSync(join(target, "reg.env"), "utf8"), "SUPER_SECRET_SRC_VALUE\n");
  assert.equal(modeBits(join(target, "reg.env")), 0o600);

  for (const name of ["sym.env", "dangling.env", "dir.env", "fifo.env"]) {
    const res = copyFileAnchored({
      canonicalPrimary: primary,
      canonicalTarget: target,
      source: makeCopySource(primary, name),
      existing: "overwrite",
      excludes: [],
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "setup-copy-failed");
    assert.equal(res.detail.includes("SUPER_SECRET"), false);
    assert.equal(res.detail.includes("OLD_SECRET"), false);
  }

  assert.equal(lstatSync(join(target, "sym.env")).isSymbolicLink(), true);
  assert.equal(readlinkSync(join(target, "sym.env")), "reg.env");
  assert.equal(lstatSync(join(target, "dangling.env")).isSymbolicLink(), true);
  assert.equal(readlinkSync(join(target, "dangling.env")), "nowhere");
  assert.equal(lstatSync(join(target, "dir.env")).isDirectory(), true);
  assert.equal(lstatSync(join(target, "fifo.env")).isFIFO(), true);
  assert.equal(hasTempFiles(target), false);
});

void test("copyFileAnchored rejects exclusions, symlinked dest parents, escape, and bad procfs seams", (t) => {
  const { root, primary, target } = makeFixture(t);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  writeFileSync(join(outside, "escape.env"), "OUTSIDE\n");
  mkdirSync(join(primary, "records"), { mode: 0o700 });
  writeFileSync(join(primary, "records", "r.json"), "{}\n");
  writeFileSync(join(primary, "ok.env"), "OK\n");
  mkdirSync(join(primary, "nested"), { mode: 0o700 });
  writeFileSync(join(primary, "nested", "a.env"), "A\n");
  symlinkSync(outside, join(target, "nested"));

  const exRel = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeCopySource(primary, "records/r.json"),
    existing: "preserve",
    excludes: ["records"],
  });
  assert.equal(exRel.ok, false);
  assert.equal(exRel.reason, "setup-exclusion-violation");

  const exCanon = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeCopySource(primary, "alias.env", "records/r.json", true),
    existing: "preserve",
    excludes: ["records"],
  });
  assert.equal(exCanon.ok, false);
  assert.equal(exCanon.reason, "setup-exclusion-violation");

  const outsideSrc = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: {
      stepId: "copy-step",
      kind: "copy",
      relPath: "escape.env",
      canonicalPath: join(outside, "escape.env"),
      isSymlink: true,
    },
    existing: "preserve",
    excludes: [],
  });
  assert.equal(outsideSrc.ok, false);
  assert.equal(outsideSrc.reason, "setup-symlink-escape");

  const symParent = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeCopySource(primary, "nested/a.env"),
    existing: "preserve",
    excludes: [],
  });
  assert.equal(symParent.ok, false);
  assert.equal(symParent.reason, "setup-symlink-escape");
  assert.deepEqual(readdirSync(outside), ["escape.env"]);

  const badMountinfo = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeCopySource(primary, "ok.env"),
    existing: "preserve",
    excludes: [],
    platform: "linux",
    readMountinfo: () => "1 1 0:1 / /proc rw,nosuid - tmpfs tmpfs rw\n",
  });
  assert.equal(badMountinfo.ok, false);
  assert.equal(badMountinfo.reason, "setup-copy-failed");

  const badFdinfo = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeCopySource(primary, "ok.env"),
    existing: "preserve",
    excludes: [],
    platform: "linux",
    readFdinfo: () => "pos:\t0\n",
  });
  assert.equal(badFdinfo.ok, false);
  assert.equal(badFdinfo.reason, "setup-copy-failed");

  const escapedFdPath = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeCopySource(primary, "ok.env"),
    existing: "preserve",
    excludes: [],
    platform: "linux",
    readFdPath: () => outside,
  });
  assert.equal(escapedFdPath.ok, false);
  assert.equal(escapedFdPath.reason, "setup-copy-failed");

  const darwinNoSeams = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeCopySource(primary, "ok.env"),
    existing: "preserve",
    excludes: [],
    platform: "darwin",
  });
  assert.equal(darwinNoSeams.ok, false);
  assert.equal(darwinNoSeams.reason, "setup-copy-failed");
  assert.equal(hasTempFiles(target), false);
});

void test("copyFileAnchored preserve leaves target clean across concurrent writers", async (t) => {
  const { primary, target } = makeFixture(t);
  writeFileSync(join(primary, "shared.env"), "PAYLOAD_ONE\n");
  const moduleUrl = new URL("./setup-fs.ts", import.meta.url).href;
  const script = `
    import { copyFileAnchored } from ${JSON.stringify(moduleUrl)};
    const res = copyFileAnchored({
      canonicalPrimary: ${JSON.stringify(primary)},
      canonicalTarget: ${JSON.stringify(target)},
      source: {
        stepId: "copy-step",
        kind: "copy",
        relPath: "shared.env",
        canonicalPath: ${JSON.stringify(join(primary, "shared.env"))},
        isSymlink: false,
      },
      existing: "preserve",
      excludes: [],
    });
    console.log(JSON.stringify(res));
  `;
  const runChild = (): Promise<{ ok: boolean; status: string }> =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        err += chunk.toString("utf8");
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(err || "child failed with " + String(code)));
        else resolve(JSON.parse(out) as { ok: boolean; status: string });
      });
    });

  const results = await Promise.all([runChild(), runChild(), runChild()]);
  assert.equal(
    results.every((r) => r.ok),
    true,
  );
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, ["copied", "preserved", "preserved"]);
  assert.equal(readFileSync(join(target, "shared.env"), "utf8"), "PAYLOAD_ONE\n");
  assert.equal(hasTempFiles(target), false);
});

void test("mergeDirectoryAnchored merges missing entries, skips excludes, preserves existing and symlinks", (t) => {
  const { primary, target } = makeFixture(t);
  const srcDir = join(primary, ".worktree");
  const dstDir = join(target, ".worktree");
  mkdirSync(join(srcDir, "records"), { recursive: true, mode: 0o755 });
  mkdirSync(join(srcDir, "sub"), { recursive: true, mode: 0o755 });
  mkdirSync(join(srcDir, "blocked-dir"), { recursive: true, mode: 0o755 });
  writeFileSync(join(srcDir, "keep.txt"), "SRC_KEEP\n", { mode: 0o644 });
  writeFileSync(join(srcDir, "new.txt"), "SRC_NEW\n", { mode: 0o644 });
  writeFileSync(join(srcDir, "foo.secret"), "NO_COPY\n", { mode: 0o644 });
  writeFileSync(join(srcDir, "records", "rec.json"), '{"r":1}\n', { mode: 0o644 });
  writeFileSync(join(srcDir, "sub", "item.txt"), "SUB_ITEM\n", { mode: 0o644 });
  writeFileSync(join(srcDir, "blocked-dir", "never.txt"), "NEVER\n", { mode: 0o644 });
  symlinkSync("new.txt", join(srcDir, "link-ok"));
  symlinkSync("records/rec.json", join(srcDir, "link-excluded"));
  symlinkSync("missing-inside", join(srcDir, "link-dangling"));

  mkdirSync(dstDir, { mode: 0o700 });
  writeFileSync(join(dstDir, "keep.txt"), "DST_KEEP\n", { mode: 0o600 });
  symlinkSync("keep.txt", join(dstDir, "blocked-dir"));

  const step = makeMergeStep();
  const res = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary),
    step,
    excludes: step.exclude ?? [],
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, "merged");
  assert.equal(res.counts.copied, 2);
  assert.equal(res.counts.preserved, 1);
  assert.equal(res.counts.skippedExcluded, 3);
  assert.equal(res.counts.skippedTarget, 1);
  assert.equal(res.counts.createdDirs, 1);
  assert.equal(res.counts.symlinksCreated, 2);

  assert.equal(readFileSync(join(dstDir, "keep.txt"), "utf8"), "DST_KEEP\n");
  assert.equal(readFileSync(join(dstDir, "new.txt"), "utf8"), "SRC_NEW\n");
  assert.equal(modeBits(join(dstDir, "new.txt")), 0o600);
  assert.equal(modeBits(join(dstDir, "sub")), 0o700);
  assert.equal(modeBits(join(dstDir, "sub", "item.txt")), 0o600);
  assert.equal(readlinkSync(join(dstDir, "link-ok")), "new.txt");
  assert.equal(readlinkSync(join(dstDir, "link-dangling")), "missing-inside");
  assert.equal(lstatSync(join(dstDir, "blocked-dir")).isSymbolicLink(), true);
  assert.deepEqual(readdirSync(dstDir).sort(), [
    "blocked-dir",
    "keep.txt",
    "link-dangling",
    "link-ok",
    "new.txt",
    "sub",
  ]);
  assert.equal(hasTempFiles(target), false);
});

void test("mergeDirectoryAnchored supports restrictive fileMode 0400 and dirMode 0500", (t) => {
  const { primary, target } = makeFixture(t);
  const srcDir = join(primary, "ro-state");
  mkdirSync(join(srcDir, "nested"), { recursive: true, mode: 0o700 });
  writeFileSync(join(srcDir, "top.txt"), "TOP\n", { mode: 0o644 });
  writeFileSync(join(srcDir, "nested", "leaf.txt"), "LEAF\n", { mode: 0o644 });

  const step = makeMergeStep({
    sourceDir: "ro-state",
    targetDir: "ro-state",
    fileMode: 0o400,
    dirMode: 0o500,
    exclude: [],
  });
  const res = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary, "ro-state"),
    step,
    excludes: [],
  });

  try {
    assert.equal(res.ok, true);
    assert.equal(res.status, "merged");
    assert.equal(res.counts.copied, 2);
    assert.equal(res.counts.createdDirs, 2);
    assert.equal(modeBits(join(target, "ro-state")), 0o500);
    assert.equal(modeBits(join(target, "ro-state", "nested")), 0o500);
    assert.equal(modeBits(join(target, "ro-state", "top.txt")), 0o400);
    assert.equal(modeBits(join(target, "ro-state", "nested", "leaf.txt")), 0o400);
  } finally {
    try {
      chmodSync(join(target, "ro-state"), 0o700);
      chmodSync(join(target, "ro-state", "nested"), 0o700);
    } catch {
      // Ignore cleanup chmod error.
    }
  }
});

void test("mergeDirectoryAnchored skips symlinked or non-directory targetDir cleanly", (t) => {
  const { root, primary, target } = makeFixture(t);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  mkdirSync(join(primary, ".worktree"), { mode: 0o700 });
  writeFileSync(join(primary, ".worktree", "item.txt"), "ITEM\n");

  symlinkSync(outside, join(target, ".worktree"));
  const step = makeMergeStep({ exclude: [] });
  const symRes = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary),
    step,
    excludes: [],
  });
  assert.equal(symRes.ok, true);
  assert.equal(symRes.status, "skipped-target");
  assert.equal(symRes.counts.skippedTarget, 1);
  assert.deepEqual(readdirSync(outside), []);

  rmSync(join(target, ".worktree"));
  writeFileSync(join(target, ".worktree"), "NOT_A_DIR\n");
  const fileRes = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary),
    step,
    excludes: [],
  });
  assert.equal(fileRes.ok, true);
  assert.equal(fileRes.status, "skipped-target");
  assert.equal(fileRes.counts.skippedTarget, 1);
  assert.equal(readFileSync(join(target, ".worktree"), "utf8"), "NOT_A_DIR\n");
});

void test("mergeDirectoryAnchored rejects escaping symlink, hop cap, depth cap, FIFO, and .git", (t) => {
  const { root, primary, target } = makeFixture(t);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  writeFileSync(join(outside, "x.txt"), "X\n");

  // 1. Escaping symlink
  const escSrc = join(primary, "esc");
  mkdirSync(escSrc, { mode: 0o700 });
  symlinkSync("../../outside/x.txt", join(escSrc, "bad-link"));
  const escRes = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary, "esc"),
    step: makeMergeStep({ sourceDir: "esc", targetDir: "esc", exclude: [] }),
    excludes: [],
  });
  assert.equal(escRes.ok, false);
  assert.equal(escRes.reason, "setup-symlink-escape");

  // 2. Symlink hop cap (> 40)
  const hopSrc = join(primary, "hops");
  mkdirSync(hopSrc, { mode: 0o700 });
  writeFileSync(join(hopSrc, "end.txt"), "END\n");
  for (let i = 0; i <= maxSymlinkHops; i++) {
    const dest = i === 0 ? "end.txt" : "l-" + String(i - 1);
    symlinkSync(dest, join(hopSrc, "l-" + String(i)));
  }
  const hopRes = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary, "hops"),
    step: makeMergeStep({ sourceDir: "hops", targetDir: "hops", exclude: [] }),
    excludes: [],
  });
  assert.equal(hopRes.ok, false);
  assert.equal(hopRes.reason, "setup-symlink-escape");

  // 3. Depth cap (> 64)
  const deepSrc = join(primary, "deep");
  let cur = deepSrc;
  mkdirSync(cur, { mode: 0o700 });
  for (let i = 0; i <= maxMergeDepth + 1; i++) {
    cur = join(cur, "d");
    mkdirSync(cur, { mode: 0o700 });
  }
  writeFileSync(join(cur, "leaf.txt"), "LEAF\n");
  const deepRes = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary, "deep"),
    step: makeMergeStep({ sourceDir: "deep", targetDir: "deep", exclude: [] }),
    excludes: [],
  });
  assert.equal(deepRes.ok, false);
  assert.equal(deepRes.reason, "setup-copy-failed");
  assert.match(deepRes.detail, /depth/iu);

  // 4. FIFO in source dir
  const fifoSrc = join(primary, "fifo-dir");
  mkdirSync(fifoSrc, { mode: 0o700 });
  createFifo(join(fifoSrc, "pipe"));
  const fifoRes = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary, "fifo-dir"),
    step: makeMergeStep({ sourceDir: "fifo-dir", targetDir: "fifo-dir", exclude: [] }),
    excludes: [],
  });
  assert.equal(fifoRes.ok, false);
  assert.equal(fifoRes.reason, "setup-copy-failed");

  // 5. .git entry inside source dir
  const gitSrc = join(primary, "git-dir");
  mkdirSync(join(gitSrc, ".git"), { recursive: true, mode: 0o700 });
  const gitRes = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary, "git-dir"),
    step: makeMergeStep({ sourceDir: "git-dir", targetDir: "git-dir", exclude: [] }),
    excludes: [],
  });
  assert.equal(gitRes.ok, false);
  assert.equal(gitRes.reason, "setup-exclusion-violation");
  assert.equal(hasTempFiles(target), false);
});

void test("mergeDirectoryAnchored enforces excludes against configured sourceDir when symlinked and targetDir differs (B1)", (t) => {
  const { primary, target } = makeFixture(t);
  mkdirSync(join(primary, "b"), { mode: 0o700 });
  writeFileSync(join(primary, "b", "secret.txt"), "TOP_SECRET\n", { mode: 0o600 });
  writeFileSync(join(primary, "b", "ok.txt"), "ALLOWED\n", { mode: 0o600 });
  symlinkSync("secret.txt", join(primary, "b", "link-to-secret"));
  symlinkSync("b", join(primary, "a"));

  const step = makeMergeStep({
    sourceDir: "a",
    targetDir: "c",
    exclude: ["a/secret.txt"],
  });
  const res = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: {
      stepId: "merge-step",
      kind: "merge",
      relPath: "a",
      canonicalPath: join(primary, "b"),
      isSymlink: true,
    },
    step,
    excludes: step.exclude ?? [],
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, "merged");
  assert.equal(res.counts.skippedExcluded, 2);
  assert.equal(res.counts.copied, 1);
  assert.equal(res.counts.symlinksCreated, 0);
  assert.equal(readFileSync(join(target, "c", "ok.txt"), "utf8"), "ALLOWED\n");
  assert.deepEqual(readdirSync(join(target, "c")), ["ok.txt"]);
});

void test("copyFileAnchored verifies opened source fd identity and blocks parent-dir symlink swap (B2)", (t) => {
  const { root, primary, target } = makeFixture(t);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  const outsideFile = join(outside, "f.env");
  writeFileSync(outsideFile, "OUTSIDE_LEAK\n");

  mkdirSync(join(primary, "secrets"), { mode: 0o700 });
  const secretFile = join(primary, "secrets", "k.env");
  writeFileSync(secretFile, "SECRET_LEAK\n");
  writeFileSync(join(primary, "ok.env"), "OK\n");

  // 1. Injected readFdPath returns an outside file for srcFd
  const resOutside = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeCopySource(primary, "ok.env"),
    existing: "preserve",
    excludes: [],
    platform: "linux",
    readFdPath: (fd) => {
      const real = readlinkSync("/proc/self/fd/" + String(fd));
      return real === join(primary, "ok.env") ? outsideFile : real;
    },
  });
  assert.equal(resOutside.ok, false);
  assert.equal(resOutside.reason, "setup-symlink-escape");
  assert.equal(resOutside.detail.includes("OUTSIDE_LEAK"), false);
  assert.deepEqual(readdirSync(target), []);

  // 2. Injected readFdPath returns an excluded path inside primary for srcFd
  const resExcluded = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeCopySource(primary, "ok.env"),
    existing: "preserve",
    excludes: ["secrets"],
    platform: "linux",
    readFdPath: (fd) => {
      const real = readlinkSync("/proc/self/fd/" + String(fd));
      return real === join(primary, "ok.env") ? secretFile : real;
    },
  });
  assert.equal(resExcluded.ok, false);
  assert.equal(resExcluded.reason, "setup-exclusion-violation");
  assert.equal(resExcluded.detail.includes("SECRET_LEAK"), false);
  assert.deepEqual(readdirSync(target), []);

  // 3. Parent directory became a symlink pointing outside primary
  symlinkSync(outside, join(primary, "link"));
  const resParentOutside = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeCopySource(primary, "link/f.env"),
    existing: "preserve",
    excludes: [],
  });
  assert.equal(resParentOutside.ok, false);
  assert.equal(resParentOutside.reason, "setup-symlink-escape");
  assert.equal(resParentOutside.detail.includes("OUTSIDE_LEAK"), false);
  assert.deepEqual(readdirSync(target), []);

  // 4. Parent directory became a symlink pointing to excluded dir inside primary
  symlinkSync("secrets", join(primary, "alias"));
  const resParentExcluded = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeCopySource(primary, "alias/k.env"),
    existing: "preserve",
    excludes: ["secrets"],
  });
  assert.equal(resParentExcluded.ok, false);
  assert.equal(resParentExcluded.reason, "setup-exclusion-violation");
  assert.equal(resParentExcluded.detail.includes("SECRET_LEAK"), false);
  assert.deepEqual(readdirSync(target), []);
});

void test("mergeDirectoryAnchored verifies opened source dir fd equals expected canonical path (B2)", (t) => {
  const { primary, target } = makeFixture(t);
  mkdirSync(join(primary, "src"), { mode: 0o700 });
  mkdirSync(join(primary, "secrets"), { mode: 0o700 });
  writeFileSync(join(primary, "src", "ok.txt"), "OK\n");
  writeFileSync(join(primary, "secrets", "k.txt"), "SECRET_LEAK\n");

  // 1. readFdPath returns a different dir inside primary (not equal to normSource)
  const mismatch = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary, "src"),
    step: makeMergeStep({ sourceDir: "src", targetDir: "dst", exclude: [] }),
    excludes: [],
    platform: "linux",
    readFdPath: (fd) => {
      const real = readlinkSync("/proc/self/fd/" + String(fd));
      return real === join(primary, "src") ? join(primary, "secrets") : real;
    },
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, "setup-symlink-escape");
  assert.deepEqual(readdirSync(join(target, "dst")), []);

  // 2. Parent directory of merge source became symlink to excluded dir
  mkdirSync(join(primary, "secrets", "sub"), { recursive: true, mode: 0o700 });
  writeFileSync(join(primary, "secrets", "sub", "k.txt"), "SECRET_LEAK\n");
  symlinkSync("secrets", join(primary, "alias"));
  const swapped = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary, "alias/sub"),
    step: makeMergeStep({ sourceDir: "alias/sub", targetDir: "dst2", exclude: ["secrets"] }),
    excludes: ["secrets"],
  });
  assert.equal(swapped.ok, false);
  assert.equal(swapped.reason, "setup-exclusion-violation");
  assert.deepEqual(readdirSync(join(target, "dst2")), []);
});

void test("mergeDirectoryAnchored rejects relative symlink escaping targetDir and absolute symlink into primary (F1)", (t) => {
  const { primary, target } = makeFixture(t);
  mkdirSync(join(primary, "a", "b"), { recursive: true, mode: 0o700 });
  writeFileSync(join(primary, "top.txt"), "TOP\n");
  symlinkSync("../../top.txt", join(primary, "a", "b", "up-link"));

  const relEsc = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary, "a/b"),
    step: makeMergeStep({ sourceDir: "a/b", targetDir: "c", exclude: [] }),
    excludes: [],
  });
  assert.equal(relEsc.ok, false);
  assert.equal(relEsc.reason, "setup-symlink-escape");
  assert.deepEqual(readdirSync(join(target, "c")), []);

  // Absolute symlink pointing inside primary must not be copied verbatim.
  mkdirSync(join(primary, "abs"), { mode: 0o700 });
  symlinkSync(join(primary, "top.txt"), join(primary, "abs", "abs-link"));
  const absRes = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary, "abs"),
    step: makeMergeStep({ sourceDir: "abs", targetDir: "abs", exclude: [] }),
    excludes: [],
  });
  assert.equal(absRes.ok, false);
  assert.equal(absRes.reason, "setup-symlink-escape");
  assert.deepEqual(readdirSync(join(target, "abs")), []);
});

void test("mergeDirectoryAnchored keeps newly created ancestor dirs at 0700 when dirMode is 0500 (F3)", (t) => {
  const { primary, target } = makeFixture(t);
  mkdirSync(join(primary, "src", "nested"), { recursive: true, mode: 0o700 });
  writeFileSync(join(primary, "src", "nested", "leaf.txt"), "LEAF\n");
  writeFileSync(join(primary, "sibling.txt"), "SIBLING\n");

  const step = makeMergeStep({
    sourceDir: "src",
    targetDir: "x/y",
    dirMode: 0o500,
    fileMode: 0o400,
    exclude: [],
  });
  const res = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary, "src"),
    step,
    excludes: [],
  });

  try {
    assert.equal(res.ok, true);
    assert.equal(res.status, "merged");
    assert.equal(modeBits(join(target, "x")), 0o700);
    assert.equal(modeBits(join(target, "x", "y")), 0o500);
    assert.equal(modeBits(join(target, "x", "y", "nested")), 0o500);
    assert.equal(modeBits(join(target, "x", "y", "nested", "leaf.txt")), 0o400);

    // Subsequent step can still write a sibling under x/.
    const sib = copyFileAnchored({
      canonicalPrimary: primary,
      canonicalTarget: target,
      source: {
        stepId: "sib-step",
        kind: "copy",
        relPath: "x/sibling.txt",
        canonicalPath: join(primary, "sibling.txt"),
        isSymlink: false,
      },
      existing: "preserve",
      excludes: [],
    });
    assert.equal(sib.ok, true);
    assert.equal(sib.status, "copied");
    assert.equal(readFileSync(join(target, "x", "sibling.txt"), "utf8"), "SIBLING\n");
  } finally {
    for (const p of [join(target, "x"), join(target, "x", "y"), join(target, "x", "y", "nested")]) {
      try {
        chmodSync(p, 0o700);
      } catch {
        // Ignore cleanup chmod error.
      }
    }
  }
});

void test("copyFileAnchored rejects excluded relPath, escaping child fd path, FIFO hang, and overwrite identity swap (M3/M4b/M9/M17)", (t) => {
  const { root, primary, target } = makeFixture(t);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o700 });

  // M4b: relPath matches exclude even though canonicalRel does not
  mkdirSync(join(primary, "real"), { mode: 0o700 });
  writeFileSync(join(primary, "real", "data.txt"), "DATA\n");
  symlinkSync("real/data.txt", join(primary, "alias.secret"));
  const m4b = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeCopySource(primary, "alias.secret", "real/data.txt", true),
    existing: "preserve",
    excludes: ["*.secret"],
  });
  assert.equal(m4b.ok, false);
  assert.equal(m4b.reason, "setup-exclusion-violation");

  // M9: readVerifiedFdPath strict-inside check on destination child directory
  mkdirSync(join(target, "nested"), { mode: 0o700 });
  const m9 = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: {
      stepId: "m9",
      kind: "copy",
      relPath: "nested/data.txt",
      canonicalPath: join(primary, "real", "data.txt"),
      isSymlink: false,
    },
    existing: "preserve",
    excludes: [],
    platform: "linux",
    readFdPath: (fd) => {
      const real = readlinkSync("/proc/self/fd/" + String(fd));
      return real === join(target, "nested") ? outside : real;
    },
  });
  assert.equal(m9.ok, false);
  assert.equal(m9.reason, "setup-symlink-escape");
  assert.deepEqual(readdirSync(join(target, "nested")), []);

  // M17: FIFO source fails quickly without blocking (O_NONBLOCK)
  const fifoPath = join(primary, "pipe.env");
  createFifo(fifoPath);
  const moduleUrl = new URL("./setup-fs.ts", import.meta.url).href;
  const fifoScript = `
    import { copyFileAnchored } from ${JSON.stringify(moduleUrl)};
    const res = copyFileAnchored({
      canonicalPrimary: ${JSON.stringify(primary)},
      canonicalTarget: ${JSON.stringify(target)},
      source: {
        stepId: "m17",
        kind: "copy",
        relPath: "pipe.env",
        canonicalPath: ${JSON.stringify(fifoPath)},
        isSymlink: false,
      },
      existing: "preserve",
      excludes: [],
    });
    console.log(JSON.stringify(res));
  `;
  const fifoOut = execFileSync(process.execPath, ["--input-type=module", "-e", fifoScript], {
    timeout: 2000,
    encoding: "utf8",
  });
  const m17 = JSON.parse(fifoOut) as { ok: boolean; reason: string; detail: string };
  assert.equal(m17.ok, false);
  assert.equal(m17.reason, "setup-copy-failed");
  assert.match(m17.detail, /not a regular file/iu);

  // M3: overwrite refuses replacement when destination file dev/ino changes before rename
  mkdirSync(join(target, "sub"), { mode: 0o700 });
  const dstReg = join(target, "sub", "reg.env");
  writeFileSync(dstReg, "ORIGINAL\n", { mode: 0o600 });
  let subCalls = 0;
  const m3 = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: {
      stepId: "m3",
      kind: "copy",
      relPath: "sub/reg.env",
      canonicalPath: join(primary, "real", "data.txt"),
      isSymlink: false,
    },
    existing: "overwrite",
    excludes: [],
    platform: "linux",
    readFdPath: (fd) => {
      const real = readlinkSync("/proc/self/fd/" + String(fd));
      if (real === join(target, "sub")) {
        subCalls++;
        if (subCalls === 3) {
          const replacement = join(target, "sub", "replacement.tmp");
          writeFileSync(replacement, "CONCURRENT_NEW\n", { mode: 0o600 });
          renameSync(replacement, dstReg);
        }
      }
      return real;
    },
  });
  assert.equal(subCalls, 3);
  assert.equal(m3.ok, false);
  assert.equal(m3.reason, "setup-copy-failed");
  assert.match(m3.detail, /changed during overwrite/iu);
  assert.equal(readFileSync(dstReg, "utf8"), "CONCURRENT_NEW\n");
});

void test("mergeDirectoryAnchored enforces exact recursion depth cap of 64 levels (O4)", (t) => {
  const { primary, target } = makeFixture(t);

  // 63 nested subdirs = 64 levels total (depths 0..63): allowed.
  const okRoot = join(primary, "depth-ok");
  let curOk = okRoot;
  mkdirSync(curOk, { mode: 0o700 });
  for (let i = 0; i < maxMergeDepth - 1; i++) {
    curOk = join(curOk, "d");
    mkdirSync(curOk, { mode: 0o700 });
  }
  writeFileSync(join(curOk, "leaf.txt"), "OK_LEAF\n");
  const okRes = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary, "depth-ok"),
    step: makeMergeStep({ sourceDir: "depth-ok", targetDir: "depth-ok", exclude: [] }),
    excludes: [],
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, "merged");
  assert.equal(okRes.counts.copied, 1);

  // 64 nested subdirs = 65 levels total (depth 64): rejected.
  const badRoot = join(primary, "depth-bad");
  let curBad = badRoot;
  mkdirSync(curBad, { mode: 0o700 });
  for (let i = 0; i < maxMergeDepth; i++) {
    curBad = join(curBad, "d");
    mkdirSync(curBad, { mode: 0o700 });
  }
  writeFileSync(join(curBad, "leaf.txt"), "TOO_DEEP\n");
  const badRes = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary, "depth-bad"),
    step: makeMergeStep({ sourceDir: "depth-bad", targetDir: "depth-bad", exclude: [] }),
    excludes: [],
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.reason, "setup-copy-failed");
  assert.match(badRes.detail, /depth/iu);
});

void test("rev668-r2: rejects merge symlink with .. after segment and leaf-dir escape on 3rd overwrite check", (t) => {
  const { root, primary, target } = makeFixture(t);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  writeFileSync(join(outside, "y"), "OUTSIDE_TARGET\n");

  // B1: primary a/x/sub -> .. and a/x/l -> sub/../y with sourceDir "a/x" and targetDir "x".
  mkdirSync(join(primary, "a", "x"), { recursive: true, mode: 0o700 });
  symlinkSync("..", join(primary, "a", "x", "sub"));
  symlinkSync("sub/../y", join(primary, "a", "x", "l"));
  const resSym = mergeDirectoryAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: makeMergeSource(primary, "a/x"),
    step: makeMergeStep({ sourceDir: "a/x", targetDir: "x", exclude: [] }),
    excludes: [],
  });
  assert.equal(resSym.ok, false);
  assert.equal(resSym.reason, "setup-symlink-escape");

  // Follow-up: overwrite leaf-dir fd escaping ONLY on the 3rd readFdPath check before lstatSync.
  mkdirSync(join(primary, "real"), { recursive: true, mode: 0o700 });
  writeFileSync(join(primary, "real", "data.txt"), "NEW_DATA\n");
  mkdirSync(join(target, "ovsub"), { mode: 0o700 });
  const dstReg = join(target, "ovsub", "reg.env");
  writeFileSync(dstReg, "KEEP_ORIGINAL\n", { mode: 0o600 });
  let ovCalls = 0;
  const resOv = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: {
      stepId: "ov-3rd-check",
      kind: "copy",
      relPath: "ovsub/reg.env",
      canonicalPath: join(primary, "real", "data.txt"),
      isSymlink: false,
    },
    existing: "overwrite",
    excludes: [],
    platform: "linux",
    readFdPath: (fd) => {
      const real = readlinkSync("/proc/self/fd/" + String(fd));
      if (real === join(target, "ovsub")) {
        ovCalls++;
        if (ovCalls === 3) return outside;
      }
      return real;
    },
  });
  assert.equal(ovCalls, 3);
  assert.equal(resOv.ok, false);
  assert.equal(resOv.reason, "setup-symlink-escape");
  assert.equal(readFileSync(dstReg, "utf8"), "KEEP_ORIGINAL\n");
});

void test("#669 malformed or empty mountinfo returns structured error without throwing or leaking fd", (t) => {
  const { primary, target } = makeFixture(t);
  writeFileSync(join(primary, "a.env"), "VAL=1\n", { mode: 0o600 });

  for (const badMountinfo of ["", "not-a-valid-mountinfo-line\n", "1 0 0:1 / /proc rw\n"]) {
    const fdsBefore = readdirSync("/proc/self/fd").length;
    const res = copyFileAnchored({
      canonicalPrimary: primary,
      canonicalTarget: target,
      source: makeCopySource(primary, "a.env"),
      existing: "preserve",
      excludes: [],
      platform: "linux",
      readMountinfo: () => badMountinfo,
    });
    const fdsAfter = readdirSync("/proc/self/fd").length;
    assert.equal(res.ok, false);
    assert.equal(res.reason, "setup-copy-failed");
    assert.equal(fdsAfter, fdsBefore, "expected no leaked fd for malformed mountinfo");
  }
});

void test("#669 copyFileAnchored tracks newly created parent dir fd before fsyncing parent", (t) => {
  const { primary, target } = makeFixture(t);
  writeFileSync(join(primary, "secret.env"), "SECRET=1\n", { mode: 0o600 });
  const srcPath = join(primary, "secret.env");
  const fdsBefore = readdirSync("/proc/self/fd").length;
  const res = copyFileAnchored({
    canonicalPrimary: primary,
    canonicalTarget: target,
    source: {
      stepId: "nested-copy",
      kind: "copy",
      relPath: "deep/nested/secret.env",
      canonicalPath: srcPath,
      isSymlink: false,
    },
    existing: "preserve",
    excludes: [],
  });
  const fdsAfter = readdirSync("/proc/self/fd").length;
  assert.deepEqual(res, { ok: true, status: "copied", path: "deep/nested/secret.env" });
  assert.equal(fdsAfter, fdsBefore);

  // Confirm source ordering guarantees openedDirs.push happens before bestEffortFsyncDir(prevFd).
  const sourceText = readFileSync(join(import.meta.dirname, "setup-fs.ts"), "utf8");
  const pushIdx = sourceText.indexOf("openedDirs.push({ fd: step.fd, created: step.created });");
  const fsyncIdx = sourceText.indexOf("bestEffortFsyncDir(prevFd);");
  assert.ok(pushIdx > 0 && fsyncIdx > pushIdx, "openedDirs.push must precede bestEffortFsyncDir");
});
