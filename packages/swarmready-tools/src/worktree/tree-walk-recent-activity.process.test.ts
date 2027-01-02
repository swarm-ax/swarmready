import assert from "node:assert/strict";
import fs, {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { execFileSync, inspectGit } from "../test/worktree-process.ts";
import type { Context, Options } from "./gate.ts";
import { gate as treeWalk, recentActivityNext } from "./gates/tree-walk.ts";
import { inventory } from "./inventory.ts";

const hour = 3600000;

function ageRecursive(dir: string, past: Date): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) ageRecursive(full, past);
    else utimesSync(full, past, past);
  }
  utimesSync(dir, past, past);
}

function fixture(t: TestContext, committerDate?: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "recent-activity-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const tree = join(root, "topic");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  if (committerDate !== undefined) env.GIT_COMMITTER_DATE = committerDate;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git(root, "init", "-b", "main", repo);
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@localhost");
  writeFileSync(join(repo, "file"), "base\n");
  writeFileSync(join(repo, ".gitignore"), "ignored/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "base");
  git(repo, "worktree", "add", "--detach", tree);
  const admin = realpathSync(git(tree, "rev-parse", "--absolute-git-dir"));
  const index = join(admin, "index");
  const file = join(tree, "file");
  const ignored = join(tree, "ignored");
  mkdirSync(ignored);

  const ageAll = (hoursAgo = 48) => {
    const past = new Date(Date.now() - hoursAgo * hour);
    ageRecursive(tree, past);
    ageRecursive(admin, past);
    return past;
  };

  const inspect = async (options: Partial<Options> = {}) => {
    const row = (
      await inventory(
        {
          repo,
          cwd: repo,
          refs: [],
          patterns: [],
          defaultBranch: "main",
          minIdleHours: 24,
          ignored: { disposable: ["ignored/*"] },
          ownership: "none",
          processes: () => [],
          ...options,
        },
        inspectGit,
      )
    ).find((entry) => entry.path === tree);
    assert.ok(row !== undefined);
    assert.equal(row.verdict, "keep");
    return row;
  };

  const directContext: Context = {
    admin,
    treeConfig: undefined,
    ownership: {
      mode: "none",
      next: "",
      check: () => "clear",
      inspect: () => ({ state: "clear", next: "" }),
    },
    processes: () => Promise.resolve({ paths: [], complete: true, partial: false }),
    entry: {
      id: "topic",
      path: tree,
      raw: tree,
      pathValid: true,
      branch: null,
      valid: true,
      head: git(tree, "rev-parse", "HEAD"),
      primary: false,
      locked: false,
      prunable: false,
    },
    options: {
      repo,
      cwd: repo,
      refs: [],
      patterns: [],
      defaultBranch: "main",
      minIdleHours: 24,
      ownership: "none",
    },
    common: join(repo, ".git"),
    git: inspectGit,
    program: undefined,
    target: tree,
    sharedTarget: false,
    candidate: undefined,
    identityNext: "git worktree list --porcelain",
    registeredPaths: [repo, tree],
    gitRepo: "git -C " + repo,
    retry: "swarmready worktree inventory --repo-dir " + repo + " --json",
  };
  const checkTree = (options: Partial<Options> = {}) =>
    treeWalk.check(
      { ...directContext, options: { ...directContext.options, ...options } },
      { candidates: [] },
    );

  return { root, repo, tree, admin, index, file, ignored, git, ageAll, inspect, checkTree };
}

void test("WL-recent-activity real git add with aged checkout mtimes keeps recent-activity and reports admin/index", async (t) => {
  const { tree, admin, index, file, git, ageAll, inspect, checkTree } = fixture(t);
  const past = ageAll(48);

  // Stale stat cache with identical content: --no-optional-locks status leaves index intact.
  const stale = new Date(past.getTime() - hour);
  utimesSync(file, stale, stale);
  const before = {
    ino: lstatSync(index, { bigint: true }).ino,
    mtimeNs: lstatSync(index, { bigint: true }).mtimeNs,
    bytes: readFileSync(index),
  };
  git(tree, "--no-optional-locks", "status");
  assert.equal(lstatSync(index, { bigint: true }).ino, before.ino);
  assert.equal(lstatSync(index, { bigint: true }).mtimeNs, before.mtimeNs);
  assert.deepEqual(readFileSync(index), before.bytes);
  assert.equal((await inspect()).reason, "unpublished-commit");

  // Real git add with aged checkout mtimes replaces admin/index even when status stays clean.
  git(tree, "add", "file");
  assert.equal(git(tree, "--no-optional-locks", "status", "--porcelain"), "");
  assert.notEqual(lstatSync(index, { bigint: true }).ino, before.ino);
  assert.ok(lstatSync(file).mtimeMs <= past.getTime());

  const afterAdd = await inspect();
  assert.equal(afterAdd.reason, "recent-activity");
  assert.match(afterAdd.next, /^swarmready worktree inventory --repo-dir /u);
  assert.ok(afterAdd.next.includes("# recent: "), afterAdd.next);
  assert.ok(afterAdd.next.includes(index), afterAdd.next);
  assert.ok(afterAdd.next.includes("(admin/index)"), afterAdd.next);
  assert.ok(afterAdd.next.includes("git --no-optional-locks status"), afterAdd.next);
  assert.doesNotMatch(afterAdd.next, /[\r\n\u2028\u2029]/u);

  // Isolating admin/index mtime by re-aging the admin directory still returns recent-activity.
  utimesSync(admin, past, past);
  const isolated = await inspect();
  assert.equal(isolated.reason, "recent-activity");
  assert.ok(isolated.next.includes(index), isolated.next);
  assert.ok(isolated.next.includes("(admin/index)"), isolated.next);
  assert.ok(isolated.next.includes("git --no-optional-locks status"), isolated.next);

  // Real staging of a modified file with aged checkout mtimes and isolated admin/index mtime:
  // full inventory blocks at tracked-edits, and Gate 64 independently returns recent-activity.
  writeFileSync(file, "staged-change\n");
  utimesSync(file, past, past);
  git(tree, "add", "file");
  utimesSync(tree, past, past);
  utimesSync(admin, past, past);
  assert.equal((await inspect()).reason, "tracked-edits");

  const direct = await checkTree();
  assert.ok(direct !== undefined);
  assert.equal(direct.reason, "recent-activity");
  assert.ok(direct.next.includes(index), direct.next);
  assert.ok(direct.next.includes("(admin/index)"), direct.next);
  assert.ok(direct.next.includes("git --no-optional-locks status"), direct.next);

  // Staging then unstaging and restoring with aged checkout mtimes still leaves recent admin/index.
  git(tree, "restore", "--staged", "file");
  writeFileSync(file, "base\n");
  utimesSync(file, past, past);
  utimesSync(tree, past, past);
  utimesSync(admin, past, past);
  assert.equal(git(tree, "--no-optional-locks", "status", "--porcelain"), "");
  const afterUnstage = await inspect();
  assert.equal(afterUnstage.reason, "recent-activity");
  assert.ok(afterUnstage.next.includes(index), afterUnstage.next);
  assert.ok(afterUnstage.next.includes("(admin/index)"), afterUnstage.next);
});

void test("WL-recent-activity ordinary git status refreshes admin/index while --no-optional-locks preserves it", async (t) => {
  const { tree, index, file, git, ageAll, inspect } = fixture(t);
  const past = ageAll(48);
  const stale = new Date(past.getTime() - hour);
  utimesSync(file, stale, stale);

  const beforeIno = lstatSync(index, { bigint: true }).ino;
  git(tree, "--no-optional-locks", "status");
  assert.equal(lstatSync(index, { bigint: true }).ino, beforeIno);
  assert.equal((await inspect()).reason, "unpublished-commit");

  git(tree, "status");
  assert.notEqual(lstatSync(index, { bigint: true }).ino, beforeIno);
  const row = await inspect();
  assert.equal(row.reason, "recent-activity");
  assert.ok(row.next.includes(index), row.next);
  assert.ok(row.next.includes("(admin/index)"), row.next);
  assert.ok(row.next.includes("git --no-optional-locks status"), row.next);
});

void test("WL-recent-activity path-specific diagnostics distinguish non-index paths, quote special names, and protect privacy", async (t) => {
  const { tree, admin, ignored, ageAll, inspect } = fixture(t);

  // Brand-new checkout (target and admin both recent) reports checkout root without blaming admin/index.
  const fresh = await inspect();
  assert.equal(fresh.reason, "recent-activity");
  assert.ok(fresh.next.includes("# recent: "), fresh.next);
  assert.ok(fresh.next.includes(tree), fresh.next);
  assert.equal(fresh.next.includes("(admin/index)"), false, fresh.next);
  assert.equal(fresh.next.includes("--no-optional-locks"), false, fresh.next);

  // Ignored file updated in place reports that file without admin/index guidance.
  const cache = join(ignored, "cache");
  writeFileSync(cache, "old");
  const past = ageAll(48);
  const recent = new Date();
  utimesSync(cache, recent, recent);
  const cacheRow = await inspect();
  assert.equal(cacheRow.reason, "recent-activity");
  assert.ok(cacheRow.next.includes("# recent: " + cache), cacheRow.next);
  assert.equal(cacheRow.next.includes("(admin/index)"), false, cacheRow.next);
  assert.equal(cacheRow.next.includes("--no-optional-locks"), false, cacheRow.next);

  // A checkout file literally named admin/index is not Git's admin/index.
  const fakeAdminDir = join(ignored, "admin");
  mkdirSync(fakeAdminDir);
  const fakeAdminIndex = join(fakeAdminDir, "index");
  writeFileSync(fakeAdminIndex, "web route");
  ageAll(48);
  utimesSync(fakeAdminIndex, recent, recent);
  const fakeRow = await inspect();
  assert.equal(fakeRow.reason, "recent-activity");
  assert.ok(fakeRow.next.includes(fakeAdminIndex), fakeRow.next);
  assert.equal(fakeRow.next.includes("(admin/index)"), false, fakeRow.next);
  assert.equal(fakeRow.next.includes("--no-optional-locks"), false, fakeRow.next);

  // Non-index admin metadata updated in place reports that admin path without admin/index guidance.
  const headLog = join(admin, "logs", "HEAD");
  ageAll(48);
  utimesSync(headLog, recent, recent);
  const logRow = await inspect();
  assert.equal(logRow.reason, "recent-activity");
  assert.ok(logRow.next.includes("# recent: " + headLog), logRow.next);
  assert.equal(logRow.next.includes("(admin/index)"), false, logRow.next);
  assert.equal(logRow.next.includes("--no-optional-locks"), false, logRow.next);

  // Admin directory bumped while admin/index remains aged reports admin without blaming admin/index.
  ageAll(48);
  utimesSync(admin, recent, recent);
  const adminOnlyRow = await inspect();
  assert.equal(adminOnlyRow.reason, "recent-activity");
  assert.ok(adminOnlyRow.next.includes("# recent: " + admin), adminOnlyRow.next);
  assert.equal(adminOnlyRow.next.includes("(admin/index)"), false, adminOnlyRow.next);
  assert.equal(adminOnlyRow.next.includes("--no-optional-locks"), false, adminOnlyRow.next);

  // Admin and admin/index bumped alongside admin/HEAD reports admin/HEAD without blaming admin/index.
  const headFile = join(admin, "HEAD");
  ageAll(48);
  utimesSync(join(admin, "index"), recent, recent);
  utimesSync(headFile, recent, recent);
  utimesSync(admin, recent, recent);
  const headRow = await inspect();
  assert.equal(headRow.reason, "recent-activity");
  assert.ok(headRow.next.includes("# recent: " + headFile), headRow.next);
  assert.equal(headRow.next.includes("(admin/index)"), false, headRow.next);
  assert.equal(headRow.next.includes("--no-optional-locks"), false, headRow.next);

  // Special characters: spaces/quotes are shell-quoted; newlines and VT escapes stay single-line ANSI-C.
  const spaced = join(ignored, "my 'recent' cache");
  writeFileSync(spaced, "x");
  ageAll(48);
  utimesSync(spaced, recent, recent);
  const spacedRow = await inspect();
  assert.equal(spacedRow.reason, "recent-activity");
  assert.ok(spacedRow.next.includes("# recent: '"), spacedRow.next);
  assert.doesNotMatch(spacedRow.next, /[\r\n\u2028\u2029]/u);

  const tricky = join(ignored, "line1\n\u001b[31mred\u001b[0m");
  writeFileSync(tricky, "x");
  ageAll(48);
  utimesSync(tricky, recent, recent);
  const trickyRow = await inspect();
  assert.equal(trickyRow.reason, "recent-activity");
  assert.ok(trickyRow.next.includes("# recent: $'"), trickyRow.next);
  assert.ok(trickyRow.next.includes("\\n\\033[31mred\\033[0m"), trickyRow.next);
  assert.doesNotMatch(trickyRow.next, /[\p{Cc}\u2028\u2029]/u);

  // Restore clean aged state so any final assumption holds.
  utimesSync(tricky, past, past);
});

void test("WL-recent-activity-reflog permits a real expiry rewrite with idle entries", async (t) => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const cutoff = now - 24 * hour;
  const { tree, admin, git, ageAll, checkTree } = fixture(t, new Date(cutoff).toISOString());
  const logs = join(admin, "logs");
  const head = join(logs, "HEAD");
  const past = ageAll();
  const before = readFileSync(head, "utf8");
  git(
    tree,
    "reflog",
    "expire",
    "--expire=never",
    "--expire-unreachable=never",
    "--rewrite",
    "HEAD",
  );
  assert.ok(lstatSync(head).mtimeMs > cutoff);
  assert.equal(readFileSync(head, "utf8").trimEnd(), before.trimEnd());
  assert.equal(await checkTree({ now: () => now }), undefined);

  const recent = new Date(now);
  utimesSync(logs, recent, recent);
  utimesSync(admin, recent, recent);
  assert.equal(await checkTree({ now: () => now }), undefined);

  const otherLog = join(logs, "other");
  writeFileSync(otherLog, "other reflog");
  utimesSync(otherLog, past, past);
  for (const path of [
    tree,
    join(tree, "file"),
    join(admin, "HEAD"),
    join(admin, "index"),
    join(admin, "refs"),
    otherLog,
  ]) {
    utimesSync(path, recent, recent);
    const result = await checkTree({ now: () => now });
    assert.equal(result?.reason, "recent-activity", path);
    assert.ok(result.next.includes(path), result.next);
    utimesSync(path, past, past);
  }

  // An older last entry cannot hide a newer entry elsewhere in the log.
  const newer = before
    .toString()
    .replace(" " + cutoff / 1000 + " ", " " + (cutoff / 1000 + 1) + " ");
  assert.notEqual(newer, before);
  writeFileSync(head, newer + before);
  assert.equal((await checkTree({ now: () => now }))?.reason, "recent-activity");
});

void test("WL-recent-activity-reflog keeps a newer admin directory with an untouched HEAD log", async (t) => {
  const now = Date.now();
  const { admin, ageAll, checkTree } = fixture(t, new Date(now - 48 * hour).toISOString());
  const logs = join(admin, "logs");
  const head = join(logs, "HEAD");
  const past = ageAll();
  const recent = new Date(now);
  const headMtime = lstatSync(head, { bigint: true }).mtimeNs;
  for (const path of [admin, logs]) {
    utimesSync(path, recent, recent);
    assert.equal(lstatSync(head, { bigint: true }).mtimeNs, headMtime);
    const result = await checkTree({ now: () => now });
    assert.equal(result?.reason, "recent-activity");
    assert.ok(
      result.next.endsWith(recentActivityNext("", path, join(admin, "index"))),
      result.next,
    );
    utimesSync(path, past, past);
  }
});

void test("WL-recent-activity-reflog keeps unreadable or invalid rewritten logs", async (t) => {
  const now = Date.now();
  const { admin, ageAll, checkTree } = fixture(t, new Date(now - 48 * hour).toISOString());
  const logs = join(admin, "logs");
  const head = join(logs, "HEAD");
  ageAll();
  const old = readFileSync(head, "utf8");
  const check = async () => {
    const result = await checkTree({ now: () => now });
    assert.equal(result?.reason, "recent-activity");
    assert.ok(result.next.includes(head), result.next);
  };

  for (const contents of [
    "",
    old + "malformed entry\n",
    old.trimEnd(),
    old.replace(/ [0-9]+ (?=[+-][0-9]{4}[\t\n])/u, " -1 "),
    old.replace(/ [0-9]+ (?=[+-][0-9]{4}[\t\n])/u, " " + "9".repeat(310) + " "),
  ]) {
    writeFileSync(head, contents);
    await check();
  }
  truncateSync(head, 16 * 1024 * 1024 + 1);
  await check();
  writeFileSync(head, old);
  chmodSync(head, 0);
  await check();

  const other = join(admin, "other");
  writeFileSync(other, old);
  ageAll();
  rmSync(head);
  symlinkSync(other, head);
  await check();
  rmSync(head);
  mkdirSync(head);
  await check();

  rmSync(head, { recursive: true });
  rmSync(logs, { recursive: true });
  const alternate = join(admin, "alternate");
  mkdirSync(alternate);
  writeFileSync(join(alternate, "HEAD"), old);
  ageAll();
  symlinkSync(alternate, logs);
  const result = await checkTree({ now: () => now });
  assert.equal(result?.reason, "recent-activity");
  assert.ok(result.next.includes(logs), result.next);
});

for (const cause of ["replacement", "deadline"] as const) {
  void test(
    "WL-recent-activity-reflog fails closed on " + cause + " during the bounded read",
    async (t) => {
      const { admin, ageAll, checkTree } = fixture(
        t,
        new Date(Date.now() - 48 * hour).toISOString(),
      );
      const head = join(admin, "logs", "HEAD");
      const old = readFileSync(head);
      ageAll();
      writeFileSync(head, old);
      const inode = lstatSync(head, { bigint: true }).ino;
      const read = fs.readSync;
      let readReflog = false;
      let monotonic = 0;
      t.mock.method(fs, "readSync", (...args: Parameters<typeof read>) => {
        const count = read(...args);
        if (!readReflog && fs.fstatSync(args[0], { bigint: true }).ino === inode) {
          readReflog = true;
          if (cause === "replacement") {
            rmSync(head);
            writeFileSync(head, old);
          } else {
            monotonic = 1000;
          }
        }
        return count;
      });
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });

      const result = await checkTree({ monotonic: () => monotonic, walkBudgetMs: 1000 });
      assert.ok(readReflog);
      assert.equal(
        result?.reason,
        cause === "replacement" ? "recent-activity" : "inspection-incomplete",
      );
    },
  );
}

void test("WL-recent-activity recentActivityNext redacts userinfo, escapes line separators, and stays shell-safe", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "recent-next-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const retry = "swarmready worktree inventory --repo-dir /repo --json";
  const adminIndex = "/repo/.git/worktrees/wt/index";

  const withUserinfo = recentActivityNext(
    retry,
    "/wt/https://alice:secret@localhost/a",
    adminIndex,
  );
  assert.equal(withUserinfo, retry + " # recent: <redacted>");
  assert.equal(withUserinfo.includes("secret"), false);

  const withVtUserinfo = recentActivityNext(
    retry,
    "/wt/https:\u001b[0m//alice:secret@localhost/a",
    adminIndex,
  );
  assert.equal(withVtUserinfo, retry + " # recent: <redacted>");
  assert.equal(withVtUserinfo.includes("secret"), false);

  const adminWithUserinfo = "/repo/https://token@localhost/index";
  const adminRedacted = recentActivityNext(retry, adminWithUserinfo, adminWithUserinfo);
  assert.equal(
    adminRedacted,
    retry +
      " # recent: <redacted> (admin/index); use git --no-optional-locks status to keep the index unchanged",
  );
  assert.equal(adminRedacted.includes("token"), false);

  const lineSep = recentActivityNext(retry, "/wt/a\u2028b\u2029c\rd\te", adminIndex);
  assert.doesNotMatch(lineSep, /[\r\n\u2028\u2029]/u);
  assert.ok(lineSep.includes("# recent: $'"), lineSep);

  // Executing a shell command with the emitted comment cannot break out into a second command.
  const sentinel = join(root, "ran");
  const injected = recentActivityNext("true", "/wt/x\ntouch " + sentinel + "; #", adminIndex);
  execFileSync("sh", ["-c", injected], { encoding: "utf8" });
  assert.throws(() => lstatSync(sentinel));
});

void test("WL-recent-activity symlinked recent admin/index does not short-circuit denied readdir", async (t) => {
  const { root, admin, index, ageAll, checkTree } = fixture(t);
  ageAll(48);
  const realIndex = join(root, "real-index");
  writeFileSync(realIndex, readFileSync(index));
  rmSync(index);
  symlinkSync(realIndex, index);
  assert.equal(lstatSync(index).isSymbolicLink(), true);

  const realReaddir = fs.readdirSync;
  let deniedAdminRead = false;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof realReaddir>) => {
    if (args[0] === admin) {
      deniedAdminRead = true;
      const err = new Error("EACCES: permission denied, scandir '" + admin + "'") as Error & {
        code: string;
      };
      err.code = "EACCES";
      throw err;
    }
    return realReaddir(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const result = await checkTree();
  assert.equal(deniedAdminRead, true, "tree-walk must fall through and call readdirSync(admin)");
  assert.equal(result?.reason, "inspection-incomplete");
});

void test("WL-recent-activity foreign 0400 recent admin/index does not short-circuit denied readdir", async (t) => {
  const { admin, index, ageAll, checkTree } = fixture(t);
  ageAll(48);
  const euid = process.geteuid?.() ?? 1000;
  const foreignUid = euid + 1;
  const nowMs = Date.now();

  const realReaddir = fs.readdirSync;
  let deniedAdminRead = false;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof realReaddir>) => {
    if (args[0] === admin) {
      deniedAdminRead = true;
      const err = new Error("EACCES: permission denied, scandir '" + admin + "'") as Error & {
        code: string;
      };
      err.code = "EACCES";
      throw err;
    }
    return realReaddir(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const result = await checkTree({
    treeLstat: (p) => {
      const st = lstatSync(p);
      if (p === index) {
        return { isDir: false, uid: foreignUid, mode: 0o100400, mtimeMs: nowMs };
      }
      return { isDir: st.isDirectory(), uid: st.uid, mode: st.mode, mtimeMs: st.mtimeMs };
    },
  });
  assert.equal(deniedAdminRead, true, "tree-walk must fall through for foreign 0400 admin/index");
  assert.equal(result?.reason, "inspection-incomplete");
});

void test("WL-recent-activity failing second lstat(admin) falls through instead of returning recent(admin/index)", async (t) => {
  const { admin, index, ageAll, checkTree } = fixture(t);
  ageAll(48);
  const euid = process.geteuid?.() ?? 1000;
  const nowMs = Date.now();

  // 1. Second lstat(admin) throws ENOENT/EACCES -> must fall through to full walk.
  let adminLstatCalls = 0;
  const thrownResult = await checkTree({
    treeLstat: (p) => {
      const st = lstatSync(p);
      if (p === index) {
        return { isDir: false, uid: euid, mode: 0o100644, mtimeMs: nowMs };
      }
      if (p === admin) {
        adminLstatCalls += 1;
        if (adminLstatCalls >= 2) {
          const err = new Error("EACCES: permission denied, lstat '" + admin + "'") as Error & {
            code: string;
          };
          err.code = "EACCES";
          throw err;
        }
      }
      return { isDir: st.isDirectory(), uid: st.uid, mode: st.mode, mtimeMs: st.mtimeMs };
    },
  });
  assert.ok(adminLstatCalls >= 3);
  assert.equal(
    thrownResult?.reason,
    "inspection-incomplete",
    "throwing second lstat(admin) must not return recent(admin/index)",
  );

  // 2. Second lstat(admin) returns non-readable dir (mode 0o040000) -> must fall through.
  adminLstatCalls = 0;
  const unreadableResult = await checkTree({
    treeLstat: (p) => {
      const st = lstatSync(p);
      if (p === index) {
        return { isDir: false, uid: euid, mode: 0o100644, mtimeMs: nowMs };
      }
      if (p === admin) {
        adminLstatCalls += 1;
        if (adminLstatCalls >= 2) {
          return { isDir: true, uid: euid, mode: 0o040000, mtimeMs: st.mtimeMs };
        }
      }
      return { isDir: st.isDirectory(), uid: st.uid, mode: st.mode, mtimeMs: st.mtimeMs };
    },
  });
  assert.ok(adminLstatCalls >= 3);
  assert.equal(
    unreadableResult?.reason,
    "inspection-incomplete",
    "unreadable second lstat(admin) must not return recent(admin/index)",
  );
});
