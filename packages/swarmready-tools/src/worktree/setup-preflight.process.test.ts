import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  execFileSync,
  persistentFixtureRoot,
  restoreGitTemplate,
} from "../test/worktree-process.ts";
import { loadSetupConfig, parseSetupConfig, type ProjectWorktreeConfig } from "./setup-config.ts";
import { canonicalizePath, preflightSetup, type SetupPreflightOptions } from "./setup-preflight.ts";

function makeTempDir(
  t: { after: (fn: () => void) => void },
  prefix: string,
  base = tmpdir(),
): string {
  const dir = realpathSync(mkdtempSync(join(base, prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function preflightFixture(options: SetupPreflightOptions) {
  return preflightSetup({ ...options, allowTmpTarget: true });
}

function makeConfig(overrides: Partial<Record<string, unknown>> = {}): ProjectWorktreeConfig {
  const raw = {
    version: 1,
    projectId: "preflight-test",
    exclude: [".worktree/records"],
    steps: [
      {
        kind: "copy",
        id: "copy-env",
        from: "primary",
        paths: [".env.local", "config/app.env"],
        existing: "preserve",
        missing: "fail",
      },
      {
        kind: "merge",
        id: "merge-state",
        from: "primary",
        sourceDir: ".worktree",
        targetDir: ".worktree",
        missing: "skip",
        fileMode: 0o600,
        dirMode: 0o700,
        symlinks: "preserve",
        exclude: [".worktree/records"],
      },
    ],
    commands: {
      setup: "swarmready worktree setup --config /etc/wt.json",
      allocateRetry: "swarmready worktree resource --config /etc/wt.json",
      inspectResource: "swarmready worktree resource --inspect --config /etc/wt.json",
      applyProfileAfterStop: "swarmready worktree resource --apply --config /etc/wt.json",
      releaseRetry: "swarmready worktree retire --config /etc/wt.json",
    },
    ...overrides,
  };
  const parsed = parseSetupConfig(raw);
  assert.equal(parsed.ok, true);
  return parsed.config;
}

function snapshotTree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    const entries = readdirSync(dir).sort();
    for (const entry of entries) {
      const full = join(dir, entry);
      const r = rel === "" ? entry : rel + "/" + entry;
      const st = lstatSync(full, { bigint: true });
      if (st.isSymbolicLink()) {
        out.push(`L ${r} -> ${readlinkSync(full)}`);
      } else if (st.isDirectory()) {
        out.push(`D ${r}`);
        walk(full, r);
      } else if (st.isFile()) {
        out.push(`F ${r} ${st.size} ${st.mtimeNs} ${readFileSync(full, "hex")}`);
      } else {
        out.push(`O ${r} ${st.mode}`);
      }
    }
  };
  walk(root, "");
  return out;
}

function git(args: string[], cwd?: string): void {
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "fixture@localhost",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "fixture@localhost",
    },
  });
}

const repoTemplate = {
  initArgs: [],
  commit: { message: "init", files: { "README.md": "hello\n" } },
};

function createRepoWithWorktree(dir: string): { primary: string; target: string } {
  const primary = join(dir, "primary");
  const target = join(dir, "wt-1");
  restoreGitTemplate(primary, repoTemplate);
  git(["worktree", "add", "-q", "-b", "wt-1", target], primary);
  mkdirSync(join(primary, "config"), { recursive: true });
  writeFileSync(join(primary, ".env.local"), "SECRET_ENV=primary-val\n");
  writeFileSync(join(primary, "config/app.env"), "APP=1\n");
  mkdirSync(join(primary, ".worktree/records"), { recursive: true });
  writeFileSync(join(primary, ".worktree/records/lease.json"), '{"owner":"primary"}\n');
  return { primary, target };
}

void test("WL-setup-source resolves explicit source and verified common-dir fallback without writes", async (t) => {
  const dir = makeTempDir(t, "preflight-src-");
  const { primary, target } = createRepoWithWorktree(dir);
  const config = makeConfig();

  const beforePrimary = snapshotTree(primary);
  const beforeTarget = snapshotTree(target);

  const explicit = await preflightFixture({ config, source: primary, target });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.sourceMode, "explicit");
  assert.equal(explicit.canonicalPrimary, primary);
  assert.equal(explicit.canonicalTarget, target);
  assert.deepEqual(explicit.prunedExcludes, [".worktree/records"]);
  assert.equal(explicit.requiredSources.length, 3);

  const fallback = await preflightFixture({ config, target });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.sourceMode, "common-dir");
  assert.equal(fallback.canonicalPrimary, primary);
  assert.equal(fallback.canonicalTarget, target);

  assert.deepEqual(snapshotTree(primary), beforePrimary);
  assert.deepEqual(snapshotTree(target), beforeTarget);
});

void test("WL-setup-source rejects bare common repo and --separate-git-dir before copying", async (t) => {
  const dir = makeTempDir(t, "preflight-bad-src-");
  const config = makeConfig({ steps: [] });

  // Bare repo + linked worktree
  const bare = join(dir, "bare.git");
  const bareWt = join(dir, "bare-wt");
  git(["init", "-q", "--bare", bare]);
  const emptyTree = execFileSync("git", [
    "--git-dir=" + bare,
    "hash-object",
    "-t",
    "tree",
    "/dev/null",
  ])
    .toString("utf8")
    .trim();
  const commit = execFileSync(
    "git",
    ["--git-dir=" + bare, "commit-tree", "-m", "init", emptyTree],
    {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "fixture@localhost",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "fixture@localhost",
      },
    },
  )
    .toString("utf8")
    .trim();
  git(["--git-dir=" + bare, "update-ref", "refs/heads/main", commit]);
  git(["--git-dir=" + bare, "worktree", "add", "-q", bareWt, "main"]);

  const beforeBareWt = snapshotTree(bareWt);
  const rBare = await preflightFixture({ config, target: bareWt });
  assert.equal(rBare.ok, false);
  assert.equal(rBare.reason, "setup-source-invalid");
  assert.match(rBare.detail, /is bare;/u);
  assert.match(rBare.next, /--source <primary-checkout>/u);
  assert.deepEqual(snapshotTree(bareWt), beforeBareWt);

  // Separate git dir outside primary tree
  const sepWork = join(dir, "sep-work");
  const sepGit = join(dir, "sep-git");
  const sepWt = join(dir, "sep-wt");
  git(["init", "-q", sepWork, "--separate-git-dir", sepGit]);
  writeFileSync(join(sepWork, "a.txt"), "1\n");
  git(["add", "a.txt"], sepWork);
  git(["commit", "-qm", "init"], sepWork);
  git(["worktree", "add", "-q", "-b", "wt", sepWt], sepWork);

  const beforeSepWt = snapshotTree(sepWt);
  const rSep = await preflightFixture({ config, target: sepWt });
  assert.equal(rSep.ok, false);
  assert.equal(rSep.reason, "setup-source-invalid");
  assert.match(rSep.detail, /separate-git-dir|not the primary checkout/iu);
  assert.match(rSep.next, /--source <primary-checkout>/u);
  assert.deepEqual(snapshotTree(sepWt), beforeSepWt);

  // Separate git dir literally named ".git" outside primary tree
  const sepHolder = join(dir, "holder");
  mkdirSync(sepHolder);
  const sepDotGit = join(sepHolder, ".git");
  const sepWork2 = join(dir, "sep-work-2");
  const sepWt2 = join(dir, "sep-wt-2");
  git(["init", "-q", sepWork2, "--separate-git-dir", sepDotGit]);
  writeFileSync(join(sepWork2, "b.txt"), "2\n");
  git(["add", "b.txt"], sepWork2);
  git(["commit", "-qm", "init"], sepWork2);
  git(["worktree", "add", "-q", "-b", "wt2", sepWt2], sepWork2);

  const rSep2 = await preflightFixture({ config, target: sepWt2 });
  assert.equal(rSep2.ok, false);
  assert.equal(rSep2.reason, "setup-source-invalid");
  assert.match(rSep2.next, /--source <primary-checkout>/u);

  // B2: Separate git dir literally named ".git" whose holder also contains sibling repo work/
  const holderNonEmpty = join(dir, "holder-nonempty");
  mkdirSync(holderNonEmpty);
  const sepDotGit3 = join(holderNonEmpty, ".git");
  const sepWork3 = join(holderNonEmpty, "work");
  const sepWt3 = join(dir, "sep-wt-3");
  git(["init", "-q", sepWork3, "--separate-git-dir", sepDotGit3]);
  writeFileSync(join(sepWork3, "tracked.txt"), "hello\n");
  git(["add", "tracked.txt"], sepWork3);
  git(["commit", "-qm", "init"], sepWork3);
  git(["worktree", "add", "-q", "-b", "wt3", sepWt3], sepWork3);

  const rSep3 = await preflightFixture({ config, target: sepWt3 });
  assert.equal(rSep3.ok, false);
  assert.equal(rSep3.reason, "setup-source-invalid");
  assert.match(rSep3.detail, /separate-git-dir/iu);
  assert.match(rSep3.next, /--source <primary-checkout>/u);

  // F4 (R11): Reject when derived primary/.git dev/ino does not match common-dir fd
  const realRepo = join(dir, "real-repo");
  const fakeRepo = join(dir, "fake-repo");
  const r11Wt = join(dir, "r11-wt");
  git(["init", "-q", realRepo]);
  writeFileSync(join(realRepo, "a.txt"), "1\n");
  git(["add", "a.txt"], realRepo);
  git(["commit", "-qm", "init"], realRepo);
  git(["worktree", "add", "-q", "-b", "r11", r11Wt], realRepo);
  mkdirSync(join(fakeRepo, ".git"), { recursive: true });
  const rDotGitMismatch = await preflightFixture({
    config,
    target: r11Wt,
    git: (_cwd, args) => {
      if (args.includes("--git-common-dir")) return Buffer.from(join(realRepo, ".git") + "\n");
      return Buffer.from("worktree " + fakeRepo + "\0\0worktree " + r11Wt + "\0\0");
    },
    readFdPath: (fd) => {
      const actual = readlinkSync("/proc/self/fd/" + String(fd));
      if (actual === join(realRepo, ".git")) return join(fakeRepo, ".git");
      return actual;
    },
  });
  assert.equal(rDotGitMismatch.ok, false);
  assert.equal(rDotGitMismatch.reason, "setup-source-invalid");
  assert.match(rDotGitMismatch.detail, /\.git directory does not match/iu);
});

void test("WL-setup-primary refuses target equal to primary including via symlink", async (t) => {
  const dir = makeTempDir(t, "preflight-primary-");
  const { primary } = createRepoWithWorktree(dir);
  const config = makeConfig();
  const alias = join(dir, "primary-link");
  symlinkSync(primary, alias);

  const beforePrimary = snapshotTree(primary);

  const direct = await preflightFixture({ config, source: primary, target: primary });
  assert.equal(direct.ok, false);
  assert.equal(direct.reason, "setup-target-is-primary");

  const viaSymlink = await preflightFixture({ config, source: primary, target: alias });
  assert.equal(viaSymlink.ok, false);
  assert.equal(viaSymlink.reason, "setup-target-is-primary");

  const omittedSource = await preflightFixture({ config, target: primary });
  assert.equal(omittedSource.ok, false);
  assert.equal(omittedSource.reason, "setup-target-is-primary");

  assert.deepEqual(snapshotTree(primary), beforePrimary);
});

void test("B1 rejects primary subdirs, linked-wt subdirs, and primary ancestors while allowing linked worktrees under primary", async (t) => {
  const dir = makeTempDir(t, "preflight-b1-");
  const { primary, target } = createRepoWithWorktree(dir);
  const config = makeConfig({ steps: [] });

  // Subdirectory inside primary checkout
  const primarySub = join(primary, "packages", "sub");
  mkdirSync(primarySub, { recursive: true });
  const rSubFallback = await preflightFixture({ config, target: primarySub });
  assert.equal(rSubFallback.ok, false);
  assert.equal(rSubFallback.reason, "setup-target-is-primary");

  const rSubExplicit = await preflightFixture({ config, source: primary, target: primarySub });
  assert.equal(rSubExplicit.ok, false);
  assert.equal(rSubExplicit.reason, "setup-target-is-primary");

  // Subdirectory inside linked worktree
  const wtSub = join(target, "nested");
  mkdirSync(wtSub, { recursive: true });
  const rWtSub = await preflightFixture({ config, target: wtSub });
  assert.equal(rWtSub.ok, false);
  assert.equal(rWtSub.reason, "setup-target-invalid");
  assert.match(rWtSub.detail, new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "u"));

  // Ancestor of primary checkout
  const rAncestorExplicit = await preflightFixture({ config, source: primary, target: dir });
  assert.equal(rAncestorExplicit.ok, false);
  assert.equal(rAncestorExplicit.reason, "setup-target-invalid");
  assert.match(rAncestorExplicit.detail, /ancestor/iu);

  // Legitimate linked worktree inside <primary>/.worktrees/wt-1
  const nestedWt = join(primary, ".worktrees", "wt-1");
  mkdirSync(join(primary, ".worktrees"), { recursive: true });
  git(["worktree", "add", "-q", "-b", "nested-wt", nestedWt], primary);
  const rNestedFallback = await preflightFixture({ config, target: nestedWt });
  assert.equal(rNestedFallback.ok, true);
  assert.equal(rNestedFallback.canonicalTarget, nestedWt);

  const rNestedExplicit = await preflightFixture({ config, source: primary, target: nestedWt });
  assert.equal(rNestedExplicit.ok, true);
  assert.equal(rNestedExplicit.canonicalTarget, nestedWt);
});

void test("WL-setup-required-files fails before any write on missing source or escaping symlink", async (t) => {
  const dir = makeTempDir(t, "preflight-req-");
  const { primary, target } = createRepoWithWorktree(dir);
  const outside = join(dir, "outside-secret.txt");
  writeFileSync(outside, "OUTSIDE_SECRET_CONTENT");

  // Missing last required source
  rmSync(join(primary, "config/app.env"));
  const beforeTarget = snapshotTree(target);
  const rMissing = await preflightFixture({ config: makeConfig(), source: primary, target });
  assert.equal(rMissing.ok, false);
  assert.equal(rMissing.reason, "setup-source-missing");
  assert.equal(rMissing.stepId, "copy-env");
  assert.equal(rMissing.path, "config/app.env");
  assert.ok(!rMissing.detail.includes("SECRET_ENV"));
  assert.deepEqual(snapshotTree(target), beforeTarget);

  // missing: "skip" records skipped source
  const skipConfig = makeConfig({
    steps: [
      {
        kind: "copy",
        id: "copy-opt",
        from: "primary",
        paths: [".env.local", "config/app.env"],
        existing: "preserve",
        missing: "skip",
      },
    ],
  });
  const rSkip = await preflightFixture({ config: skipConfig, source: primary, target });
  assert.equal(rSkip.ok, true);
  assert.deepEqual(rSkip.skippedSources, [
    { stepId: "copy-opt", kind: "copy", relPath: "config/app.env" },
  ]);
  assert.equal(rSkip.requiredSources.length, 1);

  // Verified symlink inside primary succeeds
  symlinkSync(join(primary, ".env.local"), join(primary, "config/app.env"));
  const rInTreeLink = await preflightFixture({ config: makeConfig(), source: primary, target });
  assert.equal(rInTreeLink.ok, true);
  const entry = rInTreeLink.requiredSources.find((s) => s.relPath === "config/app.env");
  assert.equal(entry?.isSymlink, true);

  // Source symlink escaping primary fails even with existing destination and missing: "skip"
  rmSync(join(primary, "config/app.env"));
  symlinkSync(outside, join(primary, "config/app.env"));
  writeFileSync(join(target, "config-existing"), "keep");
  const rEscape = await preflightFixture({ config: skipConfig, source: primary, target });
  assert.equal(rEscape.ok, false);
  assert.equal(rEscape.reason, "setup-symlink-escape");
  assert.ok(!rEscape.detail.includes("OUTSIDE_SECRET_CONTENT"));

  // Dangling symlink escaping primary fails even with missing: "skip"
  rmSync(join(primary, "config/app.env"));
  symlinkSync(join(dir, "nonexistent-outside.txt"), join(primary, "config/app.env"));
  const rDanglingEscape = await preflightFixture({ config: skipConfig, source: primary, target });
  assert.equal(rDanglingEscape.ok, false);
  assert.equal(rDanglingEscape.reason, "setup-symlink-escape");

  // FIFO source fails cleanly without hanging
  rmSync(join(primary, "config/app.env"));
  execFileSync("mkfifo", [join(primary, "config/app.env")]);
  const rFifo = await preflightFixture({ config: makeConfig(), source: primary, target });
  assert.equal(rFifo.ok, false);
  assert.equal(rFifo.reason, "setup-source-invalid");

  // Directory used as copy source fails cleanly
  rmSync(join(primary, "config/app.env"));
  mkdirSync(join(primary, "config/app.env"));
  const rDir = await preflightFixture({ config: makeConfig(), source: primary, target });
  assert.equal(rDir.ok, false);
  assert.equal(rDir.reason, "setup-source-invalid");
});

void test("WL-setup-exclusions blocks source symlink resolving to excluded record file", async (t) => {
  const dir = makeTempDir(t, "preflight-excl-");
  const { primary, target } = createRepoWithWorktree(dir);
  const config = makeConfig({
    steps: [
      {
        kind: "copy",
        id: "copy-alias",
        from: "primary",
        paths: ["sneaky-alias.json"],
        existing: "overwrite",
        missing: "fail",
      },
    ],
  });
  symlinkSync(join(primary, ".worktree/records/lease.json"), join(primary, "sneaky-alias.json"));

  const beforeTarget = snapshotTree(target);
  const res = await preflightFixture({ config, source: primary, target });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "setup-exclusion-violation");
  assert.match(res.detail, /\.worktree\/records\/lease\.json/u);
  assert.deepEqual(snapshotTree(target), beforeTarget);

  // F4 (R16): merge.sourceDir symlink resolving to excluded directory
  symlinkSync(join(primary, ".worktree/records"), join(primary, "merge-excl-alias"));
  const mergeConfig = makeConfig({
    steps: [
      {
        kind: "merge",
        id: "merge-alias",
        from: "primary",
        sourceDir: "merge-excl-alias",
        targetDir: "out",
        missing: "fail",
        fileMode: 0o600,
        dirMode: 0o700,
        symlinks: "preserve",
      },
    ],
  });
  const rMergeExcl = await preflightFixture({ config: mergeConfig, source: primary, target });
  assert.equal(rMergeExcl.ok, false);
  assert.equal(rMergeExcl.reason, "setup-exclusion-violation");
  assert.match(rMergeExcl.detail, /\.worktree\/records/u);
  assert.deepEqual(snapshotTree(target), beforeTarget);
});

void test("rejects /tmp and tmpfs worktree targets unless explicitly allowed", async (t) => {
  const dir = makeTempDir(t, "preflight-tmp-", persistentFixtureRoot());
  const { primary, target } = createRepoWithWorktree(dir);
  const config = makeConfig({ steps: [] });

  const rTmpPath = await preflightSetup({
    config,
    source: primary,
    target: "/tmp/nonexistent-wt-check",
  });
  assert.equal(rTmpPath.ok, false);
  assert.equal(rTmpPath.reason, "setup-target-tmp");

  // Symlink outside /tmp pointing into /tmp
  const tmpLink = join(dir, "to-tmp");
  symlinkSync("/tmp", tmpLink);
  const rTmpLink = await preflightSetup({
    config,
    source: primary,
    target: tmpLink,
  });
  assert.equal(rTmpLink.ok, false);
  assert.equal(rTmpLink.reason, "setup-target-tmp");

  // Non-/tmp target on tmpfs mount via injected fdinfo/mountinfo
  const rTmpfs = await preflightSetup({
    config,
    source: primary,
    target,
    platform: "linux",
    readFdinfo: () => "pos:\t0\nflags:\t02100000\nmnt_id:\t42\n",
    readMountinfo: () => "42 1 0:30 / /run rw,nosuid,nodev - tmpfs tmpfs rw\n",
  });
  assert.equal(rTmpfs.ok, false);
  assert.equal(rTmpfs.reason, "setup-target-tmp");
  assert.match(rTmpfs.detail, /tmpfs/u);

  // Non-tmpfs mount succeeds
  const rExt4 = await preflightSetup({
    config,
    source: primary,
    target,
    platform: "linux",
    readFdinfo: () => "pos:\t0\nflags:\t02100000\nmnt_id:\t99\n",
    readMountinfo: () => "99 1 8:1 / /home rw,relatime - ext4 /dev/sda1 rw\n",
  });
  assert.equal(rExt4.ok, true);

  // B3: fail closed when fdinfo throws or mnt_id is absent in mountinfo on Linux
  const rFdinfoThrow = await preflightSetup({
    config,
    source: primary,
    target,
    platform: "linux",
    readFdinfo: () => {
      throw new Error("EACCES");
    },
  });
  assert.equal(rFdinfoThrow.ok, false);
  assert.equal(rFdinfoThrow.reason, "setup-target-invalid");
  assert.match(rFdinfoThrow.detail, /fdinfo/iu);

  const rMissingMntId = await preflightSetup({
    config,
    source: primary,
    target,
    platform: "linux",
    readFdinfo: () => "pos:\t0\nmnt_id:\t999999\n",
    readMountinfo: () => "1 1 8:1 / / rw - ext4 /dev/sda1 rw\n",
  });
  assert.equal(rMissingMntId.ok, false);
  assert.equal(rMissingMntId.reason, "setup-target-invalid");
  assert.match(rMissingMntId.detail, /999999/u);
});

void test("F3 forwards readFdPath and platform into merge sourceDir verification", async (t) => {
  const dir = makeTempDir(t, "preflight-f3-");
  const { primary, target } = createRepoWithWorktree(dir);
  mkdirSync(join(primary, ".state"), { recursive: true });
  const config = makeConfig({
    steps: [
      {
        kind: "merge",
        id: "m",
        from: "primary",
        sourceDir: ".state",
        targetDir: ".state",
        missing: "fail",
        fileMode: 0o600,
        dirMode: 0o700,
        symlinks: "preserve",
      },
    ],
  });
  let calls = 0;
  const res = await preflightFixture({
    config,
    source: primary,
    target,
    platform: "linux",
    readFdinfo: () => "mnt_id:\t99\n",
    readMountinfo: () => "99 1 8:1 / /home rw - ext4 /dev/sda1 rw\n",
    readFdPath: (fd) => {
      calls++;
      return readlinkSync("/proc/self/fd/" + String(fd));
    },
  });
  assert.equal(res.ok, true);
  assert.equal(calls, 3);
});

void test("loadSetupConfig rejects FIFO config file without hanging", (t) => {
  const dir = makeTempDir(t, "setup-cfg-fifo-");
  const fifoPath = join(dir, "cfg.fifo");
  execFileSync("mkfifo", [fifoPath]);
  const rFifo = loadSetupConfig(fifoPath);
  assert.equal(rFifo.ok, false);
  assert.match(rFifo.detail, /regular file/iu);
});

void test("B1 verifies real Git v4 index larger than 64 KiB read buffer", async (t) => {
  const dir = makeTempDir(t, "preflight-v4-big-");
  const primary = join(dir, "primary");
  const target = join(dir, "wt-1");
  mkdirSync(join(primary, "a"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", primary]);
  execFileSync("git", ["-C", primary, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", primary, "config", "user.email", "fixture@localhost"]);
  execFileSync("git", ["-C", primary, "update-index", "--index-version", "4"]);
  const pad = "x".repeat(180);
  for (let i = 0; i < 300; i++) {
    writeFileSync(join(primary, "a", String(i).padStart(4, "0") + "-" + pad + ".txt"), "v\n");
  }
  writeFileSync(join(primary, "z-last.txt"), "ok\n");
  execFileSync("git", ["-C", primary, "add", "."]);
  execFileSync("git", ["-C", primary, "commit", "-q", "-m", "v4 big index"]);
  // Remove early directory so parser crosses the 64 KiB boundary before finding z-last.txt.
  rmSync(join(primary, "a"), { recursive: true, force: true });
  execFileSync("git", ["-C", primary, "worktree", "add", "-q", "-b", "wt-1", target, "HEAD"]);

  const res = await preflightFixture({ config: makeConfig({ steps: [] }), target });
  assert.equal(res.ok, true, res.ok ? "" : res.detail);
  assert.equal(res.canonicalPrimary, primary);
});

void test("B2 handles Git split-index on normal and --separate-git-dir repos", async (t) => {
  const dir = makeTempDir(t, "preflight-split-");
  const config = makeConfig({ steps: [] });

  // Normal split-index repo (clean and modified) must pass.
  const primary = join(dir, "primary");
  const wt = join(dir, "wt-normal");
  mkdirSync(primary, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", primary]);
  execFileSync("git", ["-C", primary, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", primary, "config", "user.email", "fixture@localhost"]);
  writeFileSync(join(primary, "a.txt"), "a\n");
  writeFileSync(join(primary, "b.txt"), "b\n");
  execFileSync("git", ["-C", primary, "add", "."]);
  execFileSync("git", ["-C", primary, "commit", "-q", "-m", "init"]);
  execFileSync("git", ["-C", primary, "update-index", "--split-index"]);
  execFileSync("git", ["-C", primary, "worktree", "add", "-q", "-b", "wt-normal", wt, "HEAD"]);

  const rClean = await preflightFixture({ config, target: wt });
  assert.equal(rClean.ok, true, rClean.ok ? "" : rClean.detail);
  assert.equal(rClean.canonicalPrimary, primary);

  writeFileSync(join(primary, "a.txt"), "modified\n");
  execFileSync("git", ["-C", primary, "add", "a.txt"]);
  const rMod = await preflightFixture({ config, target: wt });
  assert.equal(rMod.ok, true, rMod.ok ? "" : rMod.detail);

  // --separate-git-dir holder/.git with core.splitIndex=true (entryCount=0 in index) must fail.
  const holder = join(dir, "holder");
  const work = join(holder, "work");
  const wtSep = join(dir, "wt-sep");
  mkdirSync(holder, { recursive: true });
  execFileSync("git", [
    "init",
    "-q",
    "-b",
    "main",
    "--separate-git-dir",
    join(holder, ".git"),
    work,
  ]);
  execFileSync("git", ["-C", work, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", work, "config", "user.email", "fixture@localhost"]);
  execFileSync("git", ["-C", work, "config", "core.splitIndex", "true"]);
  writeFileSync(join(work, "a.txt"), "a\n");
  writeFileSync(join(work, "b.txt"), "b\n");
  execFileSync("git", ["-C", work, "add", "."]);
  execFileSync("git", ["-C", work, "commit", "-q", "-m", "init"]);
  execFileSync("git", ["-C", work, "checkout", "-q", "HEAD"]);
  execFileSync("git", ["-C", work, "worktree", "add", "-q", "-b", "wt-sep", wtSep, "HEAD"]);

  const rSep = await preflightFixture({ config, target: wtSep });
  assert.equal(rSep.ok, false);
  assert.equal(rSep.reason, "setup-source-invalid");
  assert.match(rSep.detail, /separate-git-dir/iu);
});

void test("F1 rejects v4 index path amplification and dir-vs-file collision", async (t) => {
  const dir = makeTempDir(t, "preflight-f1-");
  const config = makeConfig({ steps: [] });

  // Tracked regular file named "work" must not match directory holder/work/.
  const holder = join(dir, "holder");
  const work = join(holder, "work");
  const wt = join(dir, "wt-col");
  mkdirSync(holder, { recursive: true });
  execFileSync("git", [
    "init",
    "-q",
    "-b",
    "main",
    "--separate-git-dir",
    join(holder, ".git"),
    work,
  ]);
  execFileSync("git", ["-C", work, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", work, "config", "user.email", "fixture@localhost"]);
  writeFileSync(join(work, "work"), "regular-file\n");
  execFileSync("git", ["-C", work, "add", "work"]);
  execFileSync("git", ["-C", work, "commit", "-q", "-m", "file named work"]);
  execFileSync("git", ["-C", work, "worktree", "add", "-q", "-b", "wt-col", wt, "HEAD"]);

  const rCol = await preflightFixture({ config, target: wt });
  assert.equal(rCol.ok, false);
  assert.equal(rCol.reason, "setup-source-invalid");

  // Crafted v4 index whose entry exceeds maxIndexPathBytes must fail closed without OOM.
  const primary2 = join(dir, "primary2");
  const wt2 = join(dir, "wt2");
  mkdirSync(primary2, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", primary2]);
  execFileSync("git", ["-C", primary2, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", primary2, "config", "user.email", "fixture@localhost"]);
  writeFileSync(join(primary2, "ok.txt"), "ok\n");
  execFileSync("git", ["-C", primary2, "add", "ok.txt"]);
  execFileSync("git", ["-C", primary2, "commit", "-q", "-m", "init"]);
  execFileSync("git", ["-C", primary2, "worktree", "add", "-q", "-b", "wt2", wt2, "HEAD"]);

  const hdr = Buffer.alloc(12);
  hdr.write("DIRC", 0, "ascii");
  hdr.writeUInt32BE(4, 4);
  hdr.writeUInt32BE(1, 8);
  const fixed = Buffer.alloc(40 + 20 + 2);
  fixed.writeUInt32BE(0o100644, 24);
  const hugePath = Buffer.concat([
    Buffer.alloc(1, 0),
    Buffer.alloc(70000, 0x61),
    Buffer.alloc(1, 0),
  ]);
  writeFileSync(
    join(primary2, ".git", "index"),
    Buffer.concat([hdr, fixed, hugePath, Buffer.alloc(20)]),
  );

  const rHuge = await preflightFixture({ config, target: wt2 });
  assert.equal(rHuge.ok, false);
  assert.equal(rHuge.reason, "setup-source-invalid");
  assert.match(rHuge.detail, /Cannot verify Git index entries/iu);
});

void test("F2 kills delta mutants D1, D2, D6, and D7", async (t) => {
  const dir = makeTempDir(t, "preflight-f2-", persistentFixtureRoot());
  const { primary, target } = createRepoWithWorktree(dir);
  const config = makeConfig({ steps: [] });

  // D1: forged .git inside primary pointing at <common>/worktrees/fake without back-pointer.
  const fakeAdmin = join(primary, ".git", "worktrees", "fake-d1");
  mkdirSync(fakeAdmin, { recursive: true });
  const forgedD1 = join(primary, ".worktrees", "fake-d1");
  mkdirSync(forgedD1, { recursive: true });
  writeFileSync(join(forgedD1, ".git"), "gitdir: " + fakeAdmin + "\n");
  const rD1 = await preflightFixture({ config, source: primary, target: forgedD1 });
  assert.equal(rD1.ok, false);
  assert.equal(rD1.reason, "setup-target-is-primary");

  // D2: submodule-style .git inside primary pointing at <common>/modules/sub WITH back-pointer.
  const fakeMod = join(primary, ".git", "modules", "sub-d2");
  mkdirSync(fakeMod, { recursive: true });
  const forgedD2 = join(primary, ".worktrees", "sub-d2");
  mkdirSync(forgedD2, { recursive: true });
  writeFileSync(join(forgedD2, ".git"), "gitdir: " + fakeMod + "\n");
  writeFileSync(join(fakeMod, "gitdir"), join(forgedD2, ".git") + "\n");
  const rD2 = await preflightFixture({ config, source: primary, target: forgedD2 });
  assert.equal(rD2.ok, false);
  assert.equal(rD2.reason, "setup-target-is-primary");

  // D7: mountinfo line with extra space-separated tokens after "-".
  const rD7Ok = await preflightSetup({
    config,
    source: primary,
    target,
    platform: "linux",
    readFdinfo: () => "mnt_id:\t99\n",
    readMountinfo: () => "99 1 8:1 / /home rw - ext4 /dev/sda1 rw extra\n",
  });
  assert.equal(rD7Ok.ok, true);
  const rD7Tmp = await preflightSetup({
    config,
    source: primary,
    target,
    platform: "linux",
    readFdinfo: () => "mnt_id:\t42\n",
    readMountinfo: () => "42 1 0:30 / /run rw - tmpfs tmpfs rw extra\n",
  });
  assert.equal(rD7Tmp.ok, false);
  assert.equal(rD7Tmp.reason, "setup-target-tmp");

  // D6: truncated/corrupt .git/index fails closed in common-dir mode.
  writeFileSync(join(primary, ".git", "index"), Buffer.from("CORRUPT"));
  const rD6 = await preflightFixture({ config, target });
  assert.equal(rD6.ok, false);
  assert.equal(rD6.reason, "setup-source-invalid");
  assert.match(rD6.detail, /Cannot verify Git index entries/iu);
});

void test("final-review: blocks <symlink>/.. lexical collapse escapes in source and target", async (t) => {
  const dir = makeTempDir(t, "preflight-sym-dotdot-", persistentFixtureRoot());
  const { primary, target } = createRepoWithWorktree(dir);
  const outsideSub = join(dir, "outside", "sub");
  mkdirSync(outsideSub, { recursive: true });
  writeFileSync(join(dir, "outside", "secret.env"), "SECRET=outside\n");
  writeFileSync(join(primary, "secret.env"), "SAFE=primary\n");
  symlinkSync(outsideSub, join(primary, "esc"));
  symlinkSync("esc/../secret.env", join(primary, "sneaky"));

  const copyConfig = makeConfig({
    steps: [
      {
        kind: "copy",
        id: "copy-sneaky",
        from: "primary",
        paths: ["sneaky"],
        existing: "overwrite",
        missing: "fail",
      },
    ],
  });
  const rSrc = await preflightFixture({ config: copyConfig, source: primary, target });
  assert.equal(rSrc.ok, false);
  assert.equal(rSrc.reason, "setup-symlink-escape");

  // Also test absolute symlink heading through primary/esc/../secret.env.
  symlinkSync(primary + "/esc/../secret.env", join(primary, "sneaky-abs"));
  const copyAbsConfig = makeConfig({
    steps: [
      {
        kind: "copy",
        id: "copy-sneaky-abs",
        from: "primary",
        paths: ["sneaky-abs"],
        existing: "overwrite",
        missing: "fail",
      },
    ],
  });
  const rSrcAbs = await preflightFixture({ config: copyAbsConfig, source: primary, target });
  assert.equal(rSrcAbs.ok, false);
  assert.equal(rSrcAbs.reason, "setup-symlink-escape");

  // Also test target canonicalization: <dir>/to-tmp-sub -> /tmp/.../inner, target = to-tmp-sub/../wt.
  const tmpRoot = mkdtempSync("/tmp/sr-preflight-sub-");
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
  const tmpInner = join(tmpRoot, "inner");
  const tmpWt = join(tmpRoot, "wt");
  mkdirSync(tmpInner, { recursive: true });
  mkdirSync(tmpWt, { recursive: true });
  symlinkSync(tmpInner, join(dir, "to-tmp-sub"));
  const rTmp = await preflightSetup({
    config: makeConfig({ steps: [] }),
    source: primary,
    target: dir + "/to-tmp-sub/../wt",
  });
  assert.equal(rTmp.ok, false);
  assert.equal(rTmp.reason, "setup-target-tmp");

  // Same via symlink target string "to-tmp-sub/../wt".
  symlinkSync("to-tmp-sub/../wt", join(dir, "sneaky-target"));
  const rTmpLink = await preflightSetup({
    config: makeConfig({ steps: [] }),
    source: primary,
    target: join(dir, "sneaky-target"),
  });
  assert.equal(rTmpLink.ok, false);
  assert.equal(rTmpLink.reason, "setup-target-tmp");
});

void test("final-review: fails closed on --separate-git-dir holder/.git with empty index", async (t) => {
  const dir = makeTempDir(t, "preflight-empty-idx-");
  const holder = join(dir, "holder");
  const work = join(dir, "work");
  const wt = join(dir, "wt-empty");
  mkdirSync(holder, { recursive: true });
  execFileSync("git", [
    "init",
    "-q",
    "-b",
    "main",
    "--separate-git-dir",
    join(holder, ".git"),
    work,
  ]);
  execFileSync("git", ["-C", work, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", work, "config", "user.email", "fixture@localhost"]);
  execFileSync("git", ["-C", work, "commit", "-q", "--allow-empty", "-m", "empty"]);
  execFileSync("git", ["-C", work, "worktree", "add", "-q", "-b", "wt-empty", wt, "HEAD"]);

  const res = await preflightFixture({ config: makeConfig({ steps: [] }), target: wt });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "setup-source-invalid");
  assert.match(res.detail, /separate-git-dir/iu);
});

void test("w7-1b follow-up: isOwnLinkedWorktree verifies admin dir belongs to primary commonDir", async (t) => {
  const dir = makeTempDir(t, "preflight-admin-owner-");
  const { primary } = createRepoWithWorktree(dir);
  const config = makeConfig({ steps: [] });

  // Unrelated repo with a forged worktrees/<name> admin dir and back-pointer.
  const other = join(dir, "other");
  git(["init", "-q", other]);
  writeFileSync(join(other, "other.txt"), "other\n");
  git(["add", "other.txt"], other);
  git(["commit", "-qm", "other init"], other);

  const forgedTarget = join(primary, ".worktrees", "forged-other");
  const forgedAdmin = join(other, ".git", "worktrees", "forged-other");
  mkdirSync(forgedTarget, { recursive: true });
  mkdirSync(forgedAdmin, { recursive: true });
  writeFileSync(join(forgedTarget, ".git"), "gitdir: " + forgedAdmin + "\n");
  writeFileSync(join(forgedAdmin, "gitdir"), join(forgedTarget, ".git") + "\n");

  const rForged = await preflightFixture({ config, source: primary, target: forgedTarget });
  assert.equal(rForged.ok, false);
  assert.equal(rForged.reason, "setup-target-is-primary");

  // Primary itself as a linked worktree: own sibling worktree inside primary succeeds,
  // while unrelated-repo forgery inside primary is still rejected.
  const wtPrimary = join(dir, "wt-primary");
  git(["worktree", "add", "-q", "-b", "wt-primary", wtPrimary], primary);
  const nestedSibling = join(wtPrimary, ".worktrees", "nested-sibling");
  mkdirSync(join(wtPrimary, ".worktrees"), { recursive: true });
  git(["worktree", "add", "-q", "-b", "nested-sibling", nestedSibling], wtPrimary);
  const rSibling = await preflightFixture({ config, source: wtPrimary, target: nestedSibling });
  assert.equal(rSibling.ok, true);
  assert.equal(rSibling.canonicalTarget, nestedSibling);

  const forgedInWt = join(wtPrimary, ".worktrees", "forged-in-wt");
  const forgedWtAdmin = join(other, ".git", "worktrees", "forged-in-wt");
  mkdirSync(forgedInWt, { recursive: true });
  mkdirSync(forgedWtAdmin, { recursive: true });
  writeFileSync(join(forgedInWt, ".git"), "gitdir: " + forgedWtAdmin + "\n");
  writeFileSync(join(forgedWtAdmin, "gitdir"), join(forgedInWt, ".git") + "\n");
  const rForgedInWt = await preflightFixture({ config, source: wtPrimary, target: forgedInWt });
  assert.equal(rForgedInWt.ok, false);
  assert.equal(rForgedInWt.reason, "setup-target-is-primary");

  // Symlinked primary/.git: own nested worktree succeeds, unrelated forgery fails.
  const symRepo = join(dir, "sym-repo");
  const realGitDir = join(dir, "sym-real-git");
  git(["init", "-q", symRepo]);
  writeFileSync(join(symRepo, "a.txt"), "a\n");
  git(["add", "a.txt"], symRepo);
  git(["commit", "-qm", "sym init"], symRepo);
  renameSync(join(symRepo, ".git"), realGitDir);
  symlinkSync(realGitDir, join(symRepo, ".git"));
  const symNestedWt = join(symRepo, ".worktrees", "sym-wt");
  mkdirSync(join(symRepo, ".worktrees"), { recursive: true });
  git(["worktree", "add", "-q", "-b", "sym-wt", symNestedWt], symRepo);
  const rSymOk = await preflightFixture({ config, source: symRepo, target: symNestedWt });
  assert.equal(rSymOk.ok, true);
  assert.equal(rSymOk.canonicalTarget, symNestedWt);

  const forgedInSym = join(symRepo, ".worktrees", "forged-in-sym");
  const forgedSymAdmin = join(other, ".git", "worktrees", "forged-in-sym");
  mkdirSync(forgedInSym, { recursive: true });
  mkdirSync(forgedSymAdmin, { recursive: true });
  writeFileSync(join(forgedInSym, ".git"), "gitdir: " + forgedSymAdmin + "\n");
  writeFileSync(join(forgedSymAdmin, "gitdir"), join(forgedInSym, ".git") + "\n");
  const rSymForged = await preflightFixture({ config, source: symRepo, target: forgedInSym });
  assert.equal(rSymForged.ok, false);
  assert.equal(rSymForged.reason, "setup-target-is-primary");
});

void test("w7-1b follow-up: prunedExcludes includes nested glob excludes under merge steps", async (t) => {
  const dir = makeTempDir(t, "preflight-pruned-globs-");
  const { primary, target } = createRepoWithWorktree(dir);
  mkdirSync(join(primary, ".state", "records"), { recursive: true });
  writeFileSync(join(primary, ".state", "keep.json"), "{}\n");
  const config = makeConfig({
    exclude: [".worktree/records", "other/*.tmp"],
    steps: [
      {
        kind: "merge",
        id: "merge-state",
        from: "primary",
        sourceDir: ".state",
        targetDir: ".state",
        missing: "fail",
        fileMode: 0o600,
        dirMode: 0o700,
        symlinks: "preserve",
        exclude: [".state/*.lease", ".state/records", ".state/sub/*.lock"],
      },
    ],
  });

  const res = await preflightFixture({ config, source: primary, target });
  assert.equal(res.ok, true);
  assert.deepEqual(res.prunedExcludes, [".state/*.lease", ".state/records", ".state/sub/*.lock"]);
});

void test("rev667-r1: rejects oversized forged worktree path, sibling back-pointer mismatch, and fd escape", async (t) => {
  const dir = makeTempDir(t, "preflight-rev667-r1-");
  const { primary, target } = createRepoWithWorktree(dir);
  const config = makeConfig({ steps: [] });

  // B1: forged 200 KB registration path in gitdir must fail fast (ENAMETOOLONG), not stall O(n^2).
  const rCap = canonicalizePath("/" + "a/".repeat(100_000) + "x");
  assert.equal(rCap.ok, false);
  assert.equal(rCap.code, "ENAMETOOLONG");
  const longAdmin = join(primary, ".git", "worktrees", "long-reg");
  mkdirSync(longAdmin, { recursive: true });
  writeFileSync(join(longAdmin, "gitdir"), "/" + "a/".repeat(100_000) + ".git\n");
  const rLong = await preflightFixture({ config, target });
  assert.equal(rLong.ok, true);
  assert.equal(rLong.canonicalTarget, target);
  rmSync(longAdmin, { recursive: true, force: true });

  // F1: primary subdir pointing at a REAL sibling worktree's admin dir (back-pointer mismatch).
  const siblingAdmin = join(primary, ".git", "worktrees", "wt-1");
  const forgedSibling = join(primary, ".worktrees", "fake-sibling");
  mkdirSync(forgedSibling, { recursive: true });
  writeFileSync(join(forgedSibling, ".git"), "gitdir: " + siblingAdmin + "\n");
  const rF1 = await preflightFixture({ config, source: primary, target: forgedSibling });
  assert.equal(rF1.ok, false);
  assert.equal(rF1.reason, "setup-target-is-primary");

  // F2: opened merge sourceDir fd canonical path escaping primary checkout must fail closed.
  mkdirSync(join(primary, ".state"), { recursive: true });
  const mergeConfig = makeConfig({
    steps: [
      {
        kind: "merge",
        id: "m-esc",
        from: "primary",
        sourceDir: ".state",
        targetDir: ".state",
        missing: "fail",
        fileMode: 0o600,
        dirMode: 0o700,
        symlinks: "preserve",
      },
    ],
  });
  let fdCalls = 0;
  const rF2 = await preflightFixture({
    config: mergeConfig,
    source: primary,
    target,
    platform: "linux",
    readFdinfo: () => "mnt_id:\t99\n",
    readMountinfo: () => "99 1 8:1 / /home rw - ext4 /dev/sda1 rw\n",
    readFdPath: (fd) => {
      fdCalls++;
      return fdCalls === 3 ? "/etc" : readlinkSync("/proc/self/fd/" + String(fd));
    },
  });
  assert.equal(rF2.ok, false);
  assert.equal(rF2.reason, "setup-symlink-escape");
  assert.match(rF2.detail, /escaped primary checkout/iu);
});
