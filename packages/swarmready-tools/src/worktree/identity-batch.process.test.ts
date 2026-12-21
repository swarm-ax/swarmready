import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import vm from "node:vm";

import { shellQuote } from "../shared/output.ts";
import {
  childProcess,
  testGitPath,
  withTestGit,
  execFileSync,
  type SpawnSyncOptions,
  type SpawnSyncReturns,
} from "../test/worktree-process.ts";
import { nodeProgram, requireProgram } from "./git-program.ts";
import {
  discoverGit,
  inspectGit,
  inspectRemote,
  pinnedGitEnvironment,
  superviseNode,
} from "./git.ts";
import {
  classifyAll,
  lookupIdentities,
  parseBatch,
  resolveIdentities,
  type Answer,
  type Transport,
} from "./identity-batch.ts";
import { worker } from "./identity-worker.ts";
import { inventory } from "./inventory.ts";
import type { Registration } from "./registrations.ts";

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const hex = (path: string | Buffer) => Buffer.from(path).toString("hex");
const program = (await testGitPath()) ?? assert.fail("Git is required");

// Checkout a reaches checkout b's admin through a .git symlink to b's gitfile.
function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "identity-batch-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] })
      .toString()
      .trim();
  git("init", "-b", "main");
  git("-c", "user.name=T", "-c", "user.email=t@localhost", "commit", "--allow-empty", "-m", "I");
  const a = join(root, "a");
  const b = join(root, "b");
  git("worktree", "add", "--detach", a);
  git("worktree", "add", "--detach", b);
  fs.rmSync(join(a, ".git"));
  fs.symlinkSync(join(b, ".git"), join(a, ".git"));
  const common = join(repo, ".git");
  return { root, repo, a, b, common, admin: join(common, "worktrees", "b"), git };
}

type Fault = Error | string | undefined;
type Change = (call: number, result: unknown, site: { name: string; subject: string }) => unknown;
// A bind mount shows directory to at path from. Path resolution keeps from.
interface Bind {
  from: string;
  to: string;
}
function rebase(value: unknown, from: string, to: string): unknown {
  const text = Buffer.isBuffer(value) ? value.toString() : value;
  if (typeof text !== "string" || (text !== from && !text.startsWith(from + "/"))) return value;
  const moved = to + text.slice(from.length);
  return Buffer.isBuffer(value) ? Buffer.from(moved) : moved;
}
// Run the exact worker text, after the Git executable argument, with a
// filesystem and a Git launcher that can fail any one call or change what it
// returns. A Git call's subject is its working directory.
function evaluate(
  args: string[],
  fault?: (call: number) => Fault,
  change?: Change,
  bind?: Bind,
  clock: () => bigint = () => process.hrtime.bigint(),
  launch: (...args: never[]) => unknown = childProcess.spawnSync,
) {
  const output: string[] = [];
  const calls: { name: string; subject: string; args: unknown[] }[] = [];
  const descriptors = new Map<number, string>();
  const call =
    (name: string, real: (...args: never[]) => unknown) =>
    (...args: unknown[]) => {
      const first = args[0];
      const subject =
        name === "spawnSync"
          ? String((args[2] as { cwd?: unknown } | undefined)?.cwd)
          : typeof first === "number"
            ? (descriptors.get(first) ?? "")
            : String(first);
      calls.push({ name, subject, args });
      const error = fault?.(calls.length - 1);
      if (error !== undefined) throw error;
      const mounted =
        bind === undefined ? args : [rebase(first, bind.from, bind.to), ...args.slice(1)];
      let result = (real as (...args: unknown[]) => unknown)(...mounted);
      if (bind !== undefined && name === "realpath") result = rebase(result, bind.to, bind.from);
      if (name === "openSync") descriptors.set(result as number, subject);
      return change === undefined ? result : change(calls.length - 1, result, { name, subject });
    };
  const fake = {
    constants: fs.constants,
    lstatSync: call("lstatSync", fs.lstatSync),
    statSync: call("statSync", fs.statSync),
    realpathSync: { native: call("realpath", fs.realpathSync.native) },
    openSync: call("openSync", fs.openSync),
    fstatSync: call("fstatSync", fs.fstatSync),
    readSync: call("readSync", fs.readSync),
    closeSync: call("closeSync", fs.closeSync),
    writeSync(fd: number, data: Buffer, offset: number, length: number) {
      assert.equal(fd, 1);
      output.push(data.toString("latin1", offset, offset + length));
      return length;
    },
  };
  const launcher = { spawnSync: call("spawnSync", launch) };
  vm.runInNewContext(worker, {
    Buffer,
    process: { argv: ["node", hex(program), ...args], hrtime: { bigint: clock } },
    require: (id: string) => {
      if (id === "node:child_process") return launcher;
      assert.equal(id, "node:fs");
      return fake;
    },
  });
  return { output: output.join(""), calls };
}

const errors = [
  "ENOENT",
  "ENOTCONN",
  "EACCES",
  "EPERM",
  "EIO",
  "ESTALE",
  "ELOOP",
  "ENAMETOOLONG",
  "ENOTDIR",
  "EINTR",
  "ENOMEM",
  undefined,
  "thrown text",
] as const;
function failure(code: (typeof errors)[number]): Fault {
  if (code === "thrown text") return code;
  return Object.assign(new Error(code ?? "no code"), code === undefined ? {} : { code });
}

void test("WL-unreadable-git-identity classifier proves absence only from the two lookups", (t) => {
  const { a, admin, common } = fixture(t);
  const args = [hex(common), hex(a)];
  const healthy = evaluate(args);
  const target = hex(a);
  assert.equal(
    healthy.output,
    "SR1 BEGIN 0\nSR1 FOUND 0 " +
      target +
      " " +
      hex(admin) +
      " " +
      fs.statSync(admin, { bigint: true }).dev +
      " " +
      fs.statSync(admin, { bigint: true }).ino +
      "\nSR1 END 1\n",
  );
  const lookups = healthy.calls.flatMap((entry, index) =>
    entry.name === "lstatSync" ? [index] : [],
  );
  const root = lookups[0];
  const dot = lookups[1];
  assert.deepEqual(
    [root, dot].map((index) => healthy.calls[index ?? -1]?.subject),
    [a, a + "/.git"],
  );
  // The physical path is known once its stat matches the registered path.
  const known = healthy.calls.findIndex(
    (entry) => entry.name === "statSync" && entry.subject === a,
  );
  assert.ok(known > 0 && dot !== undefined && known < dot);
  assert.ok(healthy.calls.length > 20);
  for (const [index, site] of healthy.calls.entries())
    for (const code of errors) {
      const { output } = evaluate(args, (call) => (call === index ? failure(code) : undefined));
      const absent = code === "ENOENT" || code === "ENOTCONN";
      const expected: string =
        index === root && absent
          ? "ABSENT 0 ROOT " + code + " -"
          : index === dot && absent
            ? "ABSENT 0 DOT " + code + " " + target
            : "UNKNOWN 0 " + (index > known ? target : "-");
      assert.equal(
        output,
        "SR1 BEGIN 0\nSR1 " + expected + "\nSR1 END 1\n",
        site.name + " " + site.subject + " " + String(code),
      );
    }
});

void test("WL-unreadable-git-identity classifier proves a missing .git only when nothing above claims it", (t) => {
  const { a, common } = fixture(t);
  const args = [hex(common), hex(a)];
  const target = hex(a);
  const dot = evaluate(args).calls.findIndex(
    (entry) => entry.name === "lstatSync" && entry.subject === a + "/.git",
  );
  const lost = (call: number) => (call === dot ? failure("ENOENT") : undefined);
  const absent = evaluate(args, lost);
  assert.equal(absent.output, "SR1 BEGIN 0\nSR1 ABSENT 0 DOT ENOENT " + target + "\nSR1 END 1\n");
  // Git looks for HEAD in the checkout, then for .git or HEAD in every directory above it.
  const above: string[] = [];
  for (let dir = a; dir !== "/";) {
    dir = dirname(dir);
    above.push(join(dir, ".git"), join(dir, "HEAD"));
  }
  const walk = dot + 2;
  assert.deepEqual(
    absent.calls.slice(walk).map((entry) => entry.name + " " + entry.subject),
    [a + "/HEAD", ...above, a + "/HEAD", ...above].map((path) => "lstatSync " + path),
  );
  // Only ENOENT shows that an entry Git would use is missing.
  for (let index = walk; index < absent.calls.length; index++)
    for (const code of errors) {
      const { output } = evaluate(args, (call) => (call === index ? failure(code) : lost(call)));
      const expected = code === "ENOENT" ? "ABSENT 0 DOT ENOENT " : "UNKNOWN 0 ";
      assert.equal(
        output,
        "SR1 BEGIN 0\nSR1 " + expected + target + "\nSR1 END 1\n",
        (absent.calls[index]?.subject ?? "") + " " + String(code),
      );
    }
});

void test("WL-unreadable-git-identity classifier stops at the first unknown entry", (t) => {
  const { a, b, common } = fixture(t);
  const missing = join(fs.realpathSync(tmpdir()), "missing-" + process.pid);
  const { output, calls } = evaluate([hex(common), hex(missing), hex(a), hex(b)], (call) =>
    call === 3 ? failure("EACCES") : undefined,
  );
  assert.equal(
    output,
    "SR1 BEGIN 0\nSR1 ABSENT 0 ROOT ENOENT -\nSR1 BEGIN 1\nSR1 UNKNOWN 1 -\nSR1 END 2\n",
  );
  assert.ok(!calls.some((entry) => entry.subject.startsWith(b)));
  // A write failure ends the worker without an END line.
  assert.throws(() =>
    vm.runInNewContext(worker, {
      Buffer,
      process: { argv: ["node", hex(program), hex(common), hex(a)], hrtime: process.hrtime },
      require: (id: string) =>
        id === "node:child_process"
          ? childProcess
          : {
              ...fs,
              writeSync() {
                throw Object.assign(new Error("EPIPE"), { code: "EPIPE" });
              },
            },
    }),
  );
  assert.equal(
    evaluate([hex(common), hex("w/a")]).output,
    "SR1 BEGIN 0\nSR1 UNKNOWN 0 -\nSR1 END 1\n",
  );
  assert.throws(() => evaluate(["2F", hex(a)]));
  assert.throws(() => evaluate([hex("relative"), hex(a)]));
  // The Git executable must be an absolute path too.
  assert.throws(() =>
    vm.runInNewContext(worker, {
      Buffer,
      process: { argv: ["node", hex("git"), hex(common), hex(a)], hrtime: process.hrtime },
      require: (id: string) => (id === "node:child_process" ? childProcess : fs),
    }),
  );
});

// A stat result with one field changed, as if the file changed between calls.
function changed(stat: unknown, field: "mtimeNs" | "ino" | "size", by = 1n) {
  const value = stat as fs.BigIntStats;
  return Object.assign(Object.create(Object.getPrototypeOf(value) as object) as object, value, {
    [field]: value[field] + by,
  });
}

// Change the nth call (from 1) of one function on one path. Counting by site
// keeps the case aligned when a mutant removes an unrelated call.
function nth(name: string, subject: string, picks: number[], edit: (result: unknown) => unknown) {
  let seen = 0;
  return (_call: number, result: unknown, site: { name: string; subject: string }) => {
    if (site.name !== name || site.subject !== subject) return result;
    seen++;
    return picks.includes(seen) ? edit(result) : result;
  };
}

void test("WL-unreadable-git-identity classifier rejects a pointer that changes while read", (t) => {
  const { a, common } = fixture(t);
  const args = [hex(common), hex(a)];
  const healthy = evaluate(args);
  assert.match(healthy.output, /^SR1 BEGIN 0\nSR1 FOUND 0 /u);
  const unknown = "SR1 BEGIN 0\nSR1 UNKNOWN 0 " + hex(a) + "\nSR1 END 1\n";
  const dot = a + "/.git";
  // Every open is non-blocking, so a FIFO swapped in after stat cannot hold the child.
  const opens = healthy.calls.filter((entry) => entry.name === "openSync");
  assert.equal(opens.length, 2);
  for (const open of opens)
    assert.notEqual(Number(open.args[1]) & fs.constants.O_NONBLOCK, 0, open.subject);
  // Three stats of the registered checkout: physical path, after .git, at the end.
  assert.equal(
    healthy.calls.filter((entry) => entry.name === "statSync" && entry.subject === a).length,
    3,
  );
  const cases: [string, Change][] = [
    // Replaced after its stat: the open file differs from the stat'ed one.
    ["replaced before open", nth("fstatSync", dot, [1, 2], (stat) => changed(stat, "mtimeNs"))],
    ["changed while read", nth("fstatSync", dot, [2], (stat) => changed(stat, "mtimeNs"))],
    ["short read", nth("readSync", dot, [1], (count) => (count as number) - 1)],
    ["grew while read", nth("readSync", dot, [2], () => 1)],
    // Every stat agrees on a size one byte short of the content.
    [
      "size under-reported",
      (_call, result, site) =>
        site.subject === dot && (site.name === "statSync" || site.name === "fstatSync")
          ? changed(result, "size", -1n)
          : result,
    ],
    ["checkout replaced at the end", nth("statSync", a, [3], (stat) => changed(stat, "ino"))],
  ];
  for (const [label, change] of cases)
    assert.equal(evaluate(args, undefined, change).output, unknown, label);
  // A checkout replaced before its .git lookup proves nothing about absence.
  const lookup = healthy.calls.findIndex(
    (entry) => entry.name === "lstatSync" && entry.subject === dot,
  );
  const missing = (call: number) => (call === lookup ? failure("ENOENT") : undefined);
  assert.equal(
    evaluate(args, missing).output,
    "SR1 BEGIN 0\nSR1 ABSENT 0 DOT ENOENT " + hex(a) + "\nSR1 END 1\n",
  );
  assert.equal(
    evaluate(
      args,
      missing,
      nth("statSync", a, [2], (stat) => changed(stat, "ino")),
    ).output,
    unknown,
  );
});

void test("WL-unreadable-git-identity classifier confirms the admin with Git", (t) => {
  const { root, b, common } = fixture(t);
  const admin = join(common, "worktrees", "b");
  const args = [hex(common), hex(b)];
  const healthy = evaluate(args);
  assert.match(healthy.output, /^SR1 BEGIN 0\nSR1 FOUND 0 /u);
  // One Git call in the physical checkout, from a minimal environment.
  const runs = healthy.calls.filter((entry) => entry.name === "spawnSync");
  assert.equal(runs.length, 1);
  const [file, argv, options] = (runs[0]?.args ?? []) as [string, string[], SpawnSyncOptions];
  assert.equal(file, program);
  // Copies leave the worker's realm, so the comparison sees values only.
  assert.deepEqual([...argv], ["--no-optional-locks", "rev-parse", "--absolute-git-dir"]);
  assert.equal(options.cwd, b);
  assert.deepEqual(
    { ...options.env },
    {
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  );
  assert.equal(options.killSignal, "SIGKILL");
  assert.ok(typeof options.timeout === "number" && options.timeout > 0 && options.timeout <= 1500);
  const unknown = "SR1 BEGIN 0\nSR1 UNKNOWN 0 " + hex(b) + "\nSR1 END 1\n";
  type Result = SpawnSyncReturns<Buffer>;
  const answer =
    (edit: (result: Result) => Partial<Result>): Change =>
    (_call, result, site) =>
      site.name === "spawnSync" ? { ...(result as Result), ...edit(result as Result) } : result;
  const cases: [string, (result: Result) => Partial<Result>][] = [
    ["another admin", () => ({ stdout: Buffer.from(common + "\n") })],
    ["a refused checkout", () => ({ status: 128 })],
    ["a warning", () => ({ stderr: Buffer.from("warning: dubious\n") })],
    ["a signal", () => ({ signal: "SIGKILL" })],
    ["a timeout", () => ({ error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) })],
    ["no final newline", (result) => ({ stdout: result.stdout.subarray(0, -1) })],
    ["another final byte", () => ({ stdout: Buffer.from(admin + "x") })],
    // Relative to this process, the path names the admin.
    ["a relative path", () => ({ stdout: Buffer.from(relative(process.cwd(), admin) + "\n") })],
    ["two lines", (result) => ({ stdout: Buffer.concat([result.stdout, result.stdout]) })],
  ];
  for (const [label, edit] of cases)
    assert.equal(evaluate(args, undefined, answer(edit)).output, unknown, label);
  // Another spelling of the same admin passes; another identity at its path does not.
  fs.symlinkSync(admin, join(root, "spelled"));
  const spelled = answer(() => ({ stdout: Buffer.from(join(root, "spelled") + "\n") }));
  assert.equal(evaluate(args, undefined, spelled).output, healthy.output);
  const both =
    (a: Change, b: Change): Change =>
    (call, result, site) =>
      b(call, a(call, result, site), site);
  const elsewhere = nth("statSync", join(root, "spelled"), [1], (stat) => changed(stat, "ino"));
  assert.equal(evaluate(args, undefined, both(spelled, elsewhere)).output, unknown);
  // Another path with the admin's identity, as a mount alias would show it.
  const alias = both(
    answer(() => ({ stdout: Buffer.from(common + "\n") })),
    nth("statSync", common, [1], () => fs.statSync(admin, { bigint: true })),
  );
  assert.equal(evaluate(args, undefined, alias).output, unknown);
  // A pointer replaced while Git runs fails the final checks.
  const dot = join(b, ".git");
  const swap = (_call: number, result: unknown, site: { name: string }) => {
    if (site.name === "spawnSync") {
      fs.renameSync(dot, dot + ".old");
      fs.copyFileSync(dot + ".old", dot);
    }
    return result;
  };
  assert.equal(evaluate(args, undefined, swap).output, unknown);
  fs.rmSync(dot);
  fs.renameSync(dot + ".old", dot);
  // Git runs in the physical checkout, whatever spelling registered it.
  fs.symlinkSync(b, join(root, "link"));
  const linked = evaluate([hex(common), hex(join(root, "link"))]);
  assert.match(linked.output, /^SR1 BEGIN 0\nSR1 FOUND 0 /u);
  assert.deepEqual(
    linked.calls.filter((entry) => entry.name === "spawnSync").map((entry) => entry.subject),
    [b],
  );
  // A spent budget starts no Git.
  let now = process.hrtime.bigint();
  const late = evaluate(args, undefined, undefined, undefined, () => (now += 2000000000n));
  assert.equal(late.output, unknown);
  assert.ok(!late.calls.some((entry) => entry.name === "spawnSync"));
});

void test("WL-unreadable-git-identity classifier answers for each pointer shape", async (t) => {
  const { root, repo, a, b, admin, common, git } = fixture(t);
  const run = async (path: string | Buffer) => {
    const result = await withTestGit((git) =>
      lookupIdentities([hex(common), hex(path)], git ?? null),
    );
    assert.equal(result.status, 0, result.stderr.toString());
    const parsed = parseBatch(result, 1);
    assert.ok(parsed.ok);
    return parsed.rows[0];
  };
  const pointer = join(a, ".git");
  const set = (content: string | Buffer) => {
    fs.rmSync(pointer, { recursive: true, force: true });
    fs.writeFileSync(pointer, content);
  };
  const found = async (path: string, target: string, admin: string) => {
    const row = await run(path);
    assert.equal(row?.kind, "found", path);
    assert.equal(row.target, target);
    assert.equal(row.admin, admin);
  };
  const unknown = async (label: string) =>
    assert.deepEqual(await run(a), { kind: "unknown", target: a }, label);
  await found(a, a, admin);
  await found(repo, repo, common);
  set("gitdir: ../b/../repo/.git/worktrees/b\n");
  await found(a, a, admin);
  set(
    Buffer.concat([
      Buffer.from("gitdir: " + admin),
      Buffer.alloc((1 << 20) - admin.length - 8, 13),
    ]),
  );
  await found(a, a, admin);
  set(
    Buffer.concat([
      Buffer.from("gitdir: " + admin),
      Buffer.alloc((1 << 20) - admin.length - 7, 10),
    ]),
  );
  await unknown("pointer over 1 MiB");
  set("");
  await unknown("empty pointer");
  set("gitdir: \0" + admin + "\n");
  await unknown("empty path before NUL");
  set("gitdir:" + admin + "\n");
  await unknown("prefix without space");
  set("GITDIR: " + admin + "\n");
  await unknown("uppercase prefix");
  set("gitdir: " + admin + "\n\0");
  await unknown("newline kept before NUL");
  set(Buffer.concat([Buffer.from("gitdir: " + root + "/"), Buffer.from([255])]));
  fs.symlinkSync(admin, Buffer.concat([Buffer.from(root + "/"), Buffer.from([255])]));
  // A lossy decoding would name another admin directory.
  fs.symlinkSync(join(common, "worktrees", "a"), root + "/\ufffd");
  await unknown("non-UTF-8 pointer value");
  set("gitdir: " + join(root, "elsewhere") + "\n");
  await unknown("dangling pointer");
  fs.mkdirSync(join(root, "elsewhere"));
  fs.writeFileSync(join(root, "elsewhere", "HEAD"), "ref: refs/heads/main\n");
  await unknown("admin outside the common directory");
  set("gitdir: " + join(common, "worktrees") + "\n");
  await unknown("worktrees directory itself");
  fs.mkdirSync(join(admin, "nested"));
  fs.writeFileSync(join(admin, "nested", "HEAD"), "ref: refs/heads/main\n");
  set("gitdir: " + join(admin, "nested") + "\n");
  await unknown("admin below a worktree admin");
  fs.rmSync(pointer);
  fs.mkdirSync(pointer);
  await unknown("empty directory pointer");
  fs.rmSync(pointer, { recursive: true });
  execFileSync("mkfifo", [pointer]);
  await unknown("FIFO pointer");
  fs.rmSync(pointer);
  fs.symlinkSync("/dev/null", pointer);
  await unknown("device pointer");
  fs.rmSync(pointer);
  fs.symlinkSync(join(root, "nowhere"), pointer);
  await unknown("dangling pointer link");
  fs.rmSync(pointer);
  fs.symlinkSync(join(b, ".git"), pointer);
  const head = join(admin, "HEAD");
  const saved = fs.readFileSync(head);
  fs.rmSync(head);
  execFileSync("mkfifo", [head]);
  await unknown("FIFO HEAD");
  fs.rmSync(head);
  fs.writeFileSync(join(root, "HEAD"), saved);
  fs.symlinkSync(join(root, "HEAD"), head);
  await unknown("HEAD symlink");
  fs.rmSync(head);
  fs.writeFileSync(head, "");
  await unknown("empty HEAD");
  fs.rmSync(head);
  fs.writeFileSync(head, saved);
  await found(a, a, admin);
  // A dangling registered path is present: its failed stat proves nothing.
  const link = join(root, "link");
  fs.symlinkSync(join(root, "nowhere"), link);
  assert.deepEqual(await run(link), { kind: "unknown", target: undefined });
  fs.writeFileSync(join(root, "file"), "");
  assert.deepEqual(await run(join(root, "file")), { kind: "unknown", target: undefined });
  assert.deepEqual(await run(join(root, "nowhere")), {
    kind: "absent",
    site: "ROOT",
    cause: "ENOENT",
    target: undefined,
  });
  fs.rmSync(join(b, ".git"));
  // Git looks for a repository above a checkout without .git: a HEAD, a .git
  // entry or a .git link, even a dangling one, makes absence unknown.
  const nothing = { kind: "unknown", target: b };
  assert.deepEqual(await run(b), nothing, "HEAD left above the checkout");
  fs.rmSync(join(root, "HEAD"));
  const absent = { kind: "absent", site: "DOT", cause: "ENOENT", target: b };
  assert.deepEqual(await run(b), absent);
  fs.writeFileSync(join(b, "HEAD"), saved);
  assert.deepEqual(await run(b), nothing, "HEAD in the checkout");
  fs.rmSync(join(b, "HEAD"));
  fs.writeFileSync(join(root, ".git"), "gitdir: " + admin + "\n");
  assert.deepEqual(await run(b), nothing, "pointer copy above the checkout");
  fs.rmSync(join(root, ".git"));
  fs.symlinkSync(join(root, "nowhere"), join(root, ".git"));
  assert.deepEqual(await run(b), nothing, "dangling .git link above the checkout");
  fs.rmSync(join(root, ".git"));
  // An ancestor of the registered spelling counts too.
  fs.mkdirSync(join(root, "alias"));
  fs.symlinkSync(b, join(root, "alias", "b"));
  fs.writeFileSync(join(root, "alias", ".git"), "gitdir: " + admin + "\n");
  assert.deepEqual(
    await run(join(root, "alias", "b")),
    nothing,
    "pointer above the registered path",
  );
  assert.deepEqual(await run(b), absent);
  assert.ok(git("worktree", "list").includes(b));
});

void test("WL-unreadable-git-identity rejects forbidden entries before asking Git", async (t) => {
  type Fixture = ReturnType<typeof fixture> & { own: string; pointer: string; head: string };
  const cases: [name: string, prepare: (fixture: Fixture) => string | undefined][] = [
    [
      "oversized HEAD",
      ({ head }) => {
        fs.appendFileSync(head, Buffer.alloc(1 << 20, 10));
        return undefined;
      },
    ],
    [
      "uppercase gitfile prefix",
      ({ pointer, own }) => {
        fs.writeFileSync(pointer, "GITDIR: " + own + "\n");
        return undefined;
      },
    ],
    [
      "empty HEAD",
      ({ head }) => {
        fs.writeFileSync(head, "");
        return undefined;
      },
    ],
    [
      "external bare admin",
      ({ root, pointer, git }) => {
        const external = join(root, "external.git");
        git("init", "--bare", external);
        fs.writeFileSync(pointer, "gitdir: " + external + "\n");
        return external;
      },
    ],
    [
      "bare repo below a worktree admin",
      ({ own, pointer, git }) => {
        const nested = join(own, "nested.git");
        git("init", "--bare", nested);
        fs.writeFileSync(pointer, "gitdir: " + nested + "\n");
        return nested;
      },
    ],
    [
      "HEAD symlink",
      ({ own, head }) => {
        const ref = join(own, "refs/heads/main");
        fs.mkdirSync(dirname(ref), { recursive: true });
        fs.writeFileSync(ref, "1".repeat(40) + "\n");
        fs.rmSync(head);
        fs.symlinkSync("refs/heads/main", head);
        return undefined;
      },
    ],
  ];
  for (const [name, prepare] of cases) {
    await t.test(name, async (t) => {
      const paths = fixture(t);
      const { repo, common, a, b, admin } = paths;
      const own = join(common, "worktrees/a");
      const pointer = join(a, ".git");
      fs.rmSync(pointer);
      fs.writeFileSync(pointer, "gitdir: " + own + "\n");
      const named = prepare({ ...paths, own, pointer, head: join(own, "HEAD") }) ?? own;
      // Offer an agreeing Git answer even for the forbidden entry. Only the
      // worker's own checks can keep it from confirming this directory.
      const launch = (_file: string, _args: string[], options: { cwd: string }) => ({
        status: 0,
        signal: null,
        stdout: Buffer.from((options.cwd === a ? named : admin) + "\n"),
        stderr: Buffer.alloc(0),
      });
      const { output, calls } = evaluate(
        [hex(common), hex(b), hex(a)],
        undefined,
        undefined,
        undefined,
        undefined,
        launch,
      );
      assert.deepEqual(
        calls.filter(({ name }) => name === "spawnSync").map(({ subject }) => subject),
        [b],
      );
      const result = transport(output);
      const parsed = parseBatch(result, 2);
      assert.ok(parsed.ok);
      assert.equal(parsed.rows[0]?.kind, "found");
      assert.deepEqual(parsed.rows[1], { kind: "unknown", target: a });
      const { identities } = await resolveIdentities(
        [registration(b), registration(a)],
        common,
        "git -C " + shellQuote(repo),
        () => result,
      );
      for (const identity of identities) {
        assert.equal(identity.candidate, undefined);
        assert.equal(identity.next, "git -C " + shellQuote(a) + " rev-parse --absolute-git-dir");
      }
    });
  }
});

void test("WL-non-utf8-registration resolves a relative gitfile from a UTF-8 checkout", async (t) => {
  const { root, b, common, admin } = fixture(t);
  const target = join(root, "café");
  fs.renameSync(b, target);
  fs.writeFileSync(join(target, ".git"), "gitdir: ../repo/.git/worktrees/b\n");
  const result = parseBatch(
    await withTestGit((git) => lookupIdentities([hex(common), hex(target)], git ?? null)),
    1,
  );
  assert.ok(result.ok);
  const row = result.rows[0];
  assert.equal(row?.kind, "found");
  assert.equal(row.target, target);
  assert.equal(row.admin, admin);
});

void test("WL-unreadable-git-identity preserves the newline in a pointer before NUL", async (t) => {
  const { root, a, common, admin } = fixture(t);
  const alias = join(root, "admin\n");
  fs.symlinkSync(admin, alias);
  const dot = join(a, ".git");
  fs.rmSync(dot);
  fs.writeFileSync(dot, "gitdir: " + alias + "\0");
  const result = parseBatch(
    await withTestGit((git) => lookupIdentities([hex(common), hex(a)], git ?? null)),
    1,
  );
  assert.ok(result.ok);
  const row = result.rows[0];
  assert.equal(row?.kind, "found");
  assert.equal(row.admin, admin);
});

void test("WL-unreadable-git-identity classifier keeps a checkout below a bind of another checkout", (t) => {
  const { root, b, common } = fixture(t);
  // child stands for a registration with no .git below a mount point. Bound
  // over by b, its parent shows b's pointer, while path resolution still
  // names the mount point.
  const child = join(root, "harness", "child");
  fs.mkdirSync(child, { recursive: true });
  fs.mkdirSync(join(b, "child"));
  const args = [hex(common), hex(child)];
  const bind = { from: join(root, "harness"), to: b };
  assert.equal(
    evaluate(args).output,
    "SR1 BEGIN 0\nSR1 ABSENT 0 DOT ENOENT " + hex(child) + "\nSR1 END 1\n",
  );
  const { output, calls } = evaluate(args, undefined, undefined, bind);
  assert.equal(output, "SR1 BEGIN 0\nSR1 UNKNOWN 0 " + hex(child) + "\nSR1 END 1\n");
  assert.ok(calls.some((entry) => entry.subject === join(root, "harness", ".git")));
});

void test("WL-non-utf8-registration classifier reads no path with invalid bytes", () => {
  for (const raw of [
    Buffer.concat([Buffer.from("/missing-"), Buffer.from([255])]),
    Buffer.from("/with\0nul"),
  ]) {
    const { output, calls } = evaluate([hex("/common"), hex(raw)]);
    assert.equal(output, "SR1 BEGIN 0\nSR1 UNKNOWN 0 -\nSR1 END 1\n");
    assert.deepEqual(calls, []);
  }
});

function transport(stdout: string, overrides: Partial<Transport> = {}): Transport {
  return {
    status: 0,
    signal: null,
    error: undefined,
    stdout: Buffer.from(stdout, "latin1"),
    stderr: Buffer.alloc(0),
    ...overrides,
  };
}
const T = hex("/w/a");
const A = hex("/r/.git/worktrees/b");
const good = [
  "SR1 BEGIN 0",
  "SR1 FOUND 0 " + T + " " + A + " 2049 12",
  "SR1 BEGIN 1",
  "SR1 ABSENT 1 ROOT ENOENT -",
  "SR1 BEGIN 2",
  "SR1 ABSENT 2 DOT ENOTCONN " + T,
  "SR1 END 3",
  "",
].join("\n");

void test("WL-unreadable-git-identity admits only a complete SR1 batch", () => {
  assert.deepEqual(parseBatch(transport(good), 3), {
    ok: true,
    rows: [
      { kind: "found", target: "/w/a", admin: "/r/.git/worktrees/b", dev: "2049", ino: "12" },
      { kind: "absent", site: "ROOT", cause: "ENOENT", target: undefined },
      { kind: "absent", site: "DOT", cause: "ENOTCONN", target: "/w/a" },
    ],
  });
  const early = "SR1 BEGIN 0\nSR1 UNKNOWN 0 -\nSR1 END 1\n";
  assert.deepEqual(parseBatch(transport(early), 3), {
    ok: true,
    rows: [{ kind: "unknown", target: undefined }],
  });
  const timeout = Object.assign(new Error("spawnSync /bin/sh ETIMEDOUT"), { code: "ETIMEDOUT" });
  const rejected: [string, Transport, number | undefined][] = [
    ["empty output", transport(""), undefined],
    ["status 3", transport(good, { status: 3 }), undefined],
    ["status 0 without output", transport(""), undefined],
    ["signal", transport(good, { status: null, signal: "SIGTERM" }), undefined],
    ["signal with status 0", transport(good, { signal: "SIGKILL" }), undefined],
    ["timeout after a complete frame", transport(good, { error: timeout }), undefined],
    ["stderr", transport(good, { stderr: Buffer.from("warning\n") }), undefined],
    ["missing END", transport(good.replace("SR1 END 3\n", "")), undefined],
    ["END count", transport(good.replace("END 3", "END 2")), undefined],
    ["no final LF", transport(good.slice(0, -1)), undefined],
    ["bytes after the final LF", transport(good + "SR1"), undefined],
    ["trailing line", transport(good + "SR1 END 3\n"), undefined],
    ["CRLF", transport(good.replaceAll("\n", "\r\n")), undefined],
    [
      "short batch",
      transport(good.replace(/SR1 BEGIN 2\n.*\n/u, "").replace("END 3", "END 2")),
      undefined,
    ],
    ["prefix after ABSENT", transport(good.slice(0, good.indexOf("SR1 BEGIN 2"))), undefined],
    ["open entry", transport(good.slice(0, good.indexOf("SR1 ABSENT 2"))), 2],
    ["two answers", transport(good.replace("SR1 BEGIN 1\n", "")), undefined],
    ["answer without BEGIN", transport("SR1 ABSENT 0 ROOT ENOENT -\nSR1 END 1\n"), undefined],
    ["wrong answer ordinal", transport(good.replace("ABSENT 1", "ABSENT 2")), 1],
    ["wrong FOUND ordinal", transport(good.replace("FOUND 0", "FOUND 1")), 0],
    ["wrong DOT ordinal", transport(good.replace("ABSENT 2 DOT", "ABSENT 1 DOT")), 2],
    ["wrong UNKNOWN ordinal", transport(early.replace("UNKNOWN 0", "UNKNOWN 1")), 0],
    ["wrong BEGIN ordinal", transport(good.replace("BEGIN 1", "BEGIN 2")), undefined],
    [
      "leading zero",
      transport(good.replace("BEGIN 1\nSR1 ABSENT 1", "BEGIN 01\nSR1 ABSENT 01")),
      undefined,
    ],
    ["entry after UNKNOWN", transport("SR1 BEGIN 0\nSR1 UNKNOWN 0 -\nSR1 BEGIN 1\n"), undefined],
    ["uppercase hex", transport(good.replace(T + " " + A, T.toUpperCase() + " " + A)), 0],
    ["odd hex", transport(good.replace(T + " ", T + "a ")), 0],
    ["relative path", transport(good.replace(T + " " + A, hex("w/a") + " " + A)), 0],
    ["NUL path", transport(good.replace(T + " " + A, hex("/w\0a") + " " + A)), 0],
    ["non-UTF-8 path", transport(good.replace(T + " " + A, "2fff " + A)), 0],
    ["signed inode", transport(good.replace(" 12\n", " -12\n")), 0],
    ["padded device", transport(good.replace(" 2049 ", " 02049 ")), 0],
    ["extra field", transport(good.replace(" 12\n", " 12 x\n")), 0],
    ["ROOT with a target", transport(good.replace("ROOT ENOENT -", "ROOT ENOENT " + T)), 1],
    ["DOT without a target", transport(good.replace("DOT ENOTCONN " + T, "DOT ENOTCONN -")), 2],
    ["other errno", transport(good.replace("ROOT ENOENT", "ROOT EACCES")), 1],
    ["unknown target", transport(early.replace("UNKNOWN 0 -", "UNKNOWN 0 x")), 0],
    ["early END", transport(good.slice(0, good.indexOf("SR1 BEGIN 2")) + "SR1 END 2\n"), undefined],
    ["other version", transport(good.replace("SR1 BEGIN 0", "SR2 BEGIN 0")), undefined],
  ];
  for (const [label, result, open] of rejected)
    assert.deepEqual(parseBatch(result, 3), { ok: false, open }, label);
  // No entry beyond the batch, even an unknown one.
  const extra =
    good.slice(0, good.indexOf("SR1 BEGIN 1")) + "SR1 BEGIN 1\nSR1 UNKNOWN 1 -\nSR1 END 2\n";
  assert.deepEqual(parseBatch(transport(extra), 1), { ok: false, open: undefined });
  // A complete frame over 16 MiB is rejected like a truncated one.
  const wide = hex("/" + "w".repeat(30000));
  const big = frame(Array.from({ length: 150 }, () => "FOUND # " + wide + " " + wide + " 1 1"));
  assert.ok(big.length > 16 * 1024 * 1024);
  assert.deepEqual(parseBatch(transport(big), 150), { ok: false, open: undefined });
});

function lookups(answers: (data: string[]) => string, seen: string[][] = []) {
  return (data: string[]) => {
    seen.push(data);
    return transport(answers(data));
  };
}
const frame = (lines: string[]) =>
  lines.flatMap((line, i) => ["SR1 BEGIN " + i, "SR1 " + line.replace("#", String(i))]).join("\n") +
  "\nSR1 END " +
  lines.length +
  "\n";

void test("WL-unreadable-git-identity batches by rows and argv bytes without truncation", async () => {
  const seen: string[][] = [];
  const paths = Array.from({ length: 130 }, (_, i) => "/w/" + i);
  const absent = lookups((data) => frame(data.slice(1).map(() => "ABSENT # ROOT ENOENT -")), seen);
  const result = await classifyAll(paths, "/r/.git", absent);
  assert.equal(result.failed, false);
  assert.equal(result.rows.length, 130);
  assert.deepEqual(
    seen.map((data) => data.length - 1),
    [64, 64, 2],
  );
  assert.deepEqual(seen[2]?.slice(1), [hex("/w/128"), hex("/w/129")]);
  for (const data of seen) assert.equal(data[0], hex("/r/.git"));
  // 64 KiB of hex data per batch, including the common directory.
  seen.length = 0;
  const long = Array.from({ length: 6 }, (_, i) => "/" + String(i).repeat(9000));
  assert.equal((await classifyAll(long, "/r/.git", absent)).failed, false);
  assert.deepEqual(
    seen.map((data) => data.length - 1),
    [3, 3],
  );
  for (const data of seen)
    assert.ok(data.reduce((sum, value) => sum + value.length + 1, 0) <= 65536);
  // A path that cannot fit alone is unknown at its own position.
  seen.length = 0;
  const huge = await classifyAll(["/w/0", "/" + "x".repeat(33000), "/w/2"], "/r/.git", absent);
  assert.deepEqual([huge.failed, huge.at, huge.rows.length, seen.length], [true, 1, 1, 1]);
  // Raw path bytes reach the worker unchanged.
  seen.length = 0;
  await classifyAll([Buffer.from([0x2f, 0xff, 0x0a]).toString("latin1")], "/r/.git", absent);
  assert.equal(seen[0]?.[1], "2fff0a");
});

void test("WL-unreadable-git-identity stops every batch after a failure", async () => {
  const paths = Array.from({ length: 70 }, (_, i) => "/w/" + i);
  const seen: string[][] = [];
  const unknown = await classifyAll(
    paths,
    "/r/.git",
    lookups(
      () => "SR1 BEGIN 0\nSR1 ABSENT 0 ROOT ENOENT -\nSR1 BEGIN 1\nSR1 UNKNOWN 1 -\nSR1 END 2\n",
      seen,
    ),
  );
  assert.deepEqual([unknown.failed, unknown.at, seen.length], [true, 1, 1]);
  seen.length = 0;
  let batch = 0;
  const second = await classifyAll(paths, "/r/.git", (data) => {
    seen.push(data);
    batch++;
    if (batch === 1) return transport(frame(data.slice(1).map(() => "ABSENT # ROOT ENOENT -")));
    return transport("SR1 BEGIN 0\nSR1 ABSENT 0 ROOT ENOENT -\nSR1 BEGIN 1\n", {
      status: null,
      signal: "SIGTERM",
    });
  });
  assert.deepEqual([second.failed, second.at, second.rows.length, seen.length], [true, 65, 64, 2]);
  const thrown = await classifyAll(paths, "/r/.git", () => {
    throw new Error("E2BIG");
  });
  assert.deepEqual([thrown.failed, thrown.at, thrown.rows.length], [true, undefined, 0]);
});

function registration(path: string, valid = true): Registration {
  return {
    id: path,
    path: valid ? path : "bytes:" + hex(path),
    raw: path,
    branch: null,
    head: "",
    primary: false,
    pathValid: valid,
    valid,
    locked: false,
    prunable: false,
  };
}
const answered = (rows: Answer[]) => () =>
  transport(
    frame(
      rows.map((row) =>
        row.kind === "found"
          ? "FOUND # " + hex(row.target) + " " + hex(row.admin) + " " + row.dev + " " + row.ino
          : row.kind === "absent"
            ? "ABSENT # " +
              row.site +
              " " +
              row.cause +
              " " +
              (row.target === undefined ? "-" : hex(row.target))
            : "UNKNOWN # " + (row.target === undefined ? "-" : hex(row.target)),
      ),
    ),
  );
const admin = (name: string, ino: string, dev = "7") => ({
  admin: "/r/.git/worktrees/" + name,
  dev,
  ino,
});

void test("WL-unreadable-git-identity blocks every member of a collision and nobody else", async () => {
  const entries = ["/w/a", "/w/b", "/w/c", "/w/d", "/w/e", "/w/f"].map((path) =>
    registration(path),
  );
  const rows: Answer[] = [
    { kind: "found", target: "/w/a", ...admin("b", "2") },
    { kind: "found", target: "/w/b", ...admin("b", "2") },
    // A mount alias names one admin directory by another path.
    { kind: "found", target: "/w/c", ...admin("c", "3"), admin: "/m/worktrees/c" },
    { kind: "found", target: "/w/d", ...admin("d", "3") },
    { kind: "absent", site: "DOT", cause: "ENOENT", target: "/w/e" },
    { kind: "found", target: "/w/f", ...admin("f", "6") },
  ];
  const { targets, shared, identities } = await resolveIdentities(
    entries,
    "/r/.git",
    "git -C /r",
    answered(rows),
  );
  assert.deepEqual(targets, ["/w/a", "/w/b", "/w/c", "/w/d", "/w/e", "/w/f"]);
  assert.deepEqual(shared, [false, false, false, false, false, false]);
  assert.deepEqual(
    identities.map((identity) => identity.candidate?.target),
    [undefined, undefined, undefined, undefined, undefined, "/w/f"],
  );
  assert.deepEqual(identities[5]?.candidate, { target: "/w/f", ...admin("f", "6") });
  for (const [index, identity] of identities.entries())
    assert.equal(identity.next, "git -C /w/" + "abcdef"[index] + " rev-parse --absolute-git-dir");
  // Two registrations with one physical checkout share it.
  const same = await resolveIdentities(
    entries.slice(0, 2),
    "/r/.git",
    "git -C /r",
    answered([
      { kind: "found", target: "/w/a", ...admin("a", "1") },
      { kind: "absent", site: "DOT", cause: "ENOENT", target: "/w/a" },
    ]),
  );
  assert.deepEqual(same.shared, [true, true]);
  assert.equal(same.identities[0]?.candidate, undefined);
  // One admin path seen with two identities was replaced between reads.
  const replaced = await resolveIdentities(
    entries.slice(0, 3),
    "/r/.git",
    "git -C /r",
    answered([
      { kind: "found", target: "/w/a", ...admin("a", "1") },
      { kind: "found", target: "/w/b", ...admin("a", "9") },
      { kind: "found", target: "/w/c", ...admin("c", "3") },
    ]),
  );
  assert.deepEqual(
    replaced.identities.map((identity) => identity.candidate?.target),
    [undefined, undefined, "/w/c"],
  );
});

void test("WL-unreadable-git-identity names the failed lookup for every registration", async () => {
  const entries = [registration("/w/a"), registration("/w/b\xff", false), registration("/w/c")];
  const unknownAt = (index: number) =>
    resolveIdentities(entries, "/r/.git", "git -C /r", (data) =>
      transport(
        frame(
          data
            .slice(1, index + 2)
            .map((_, i) =>
              i === index
                ? "UNKNOWN # -"
                : "FOUND # " + hex("/w/a") + " " + hex("/r/.git/worktrees/a") + " 1 1",
            ),
        ),
      ),
    );
  for (const identity of (await unknownAt(0)).identities) {
    assert.equal(identity.candidate, undefined);
    assert.equal(identity.next, "git -C /w/a rev-parse --absolute-git-dir");
  }
  for (const identity of (await unknownAt(1)).identities)
    assert.equal(identity.next, "git -C /r worktree list --porcelain -z | od -An -tx1");
  const lost = await resolveIdentities(entries, "/r/.git", "git -C /r", () => transport(""));
  for (const identity of lost.identities) {
    assert.equal(identity.candidate, undefined);
    assert.equal(identity.next, "git -C /r worktree list --porcelain");
  }
  assert.deepEqual(lost.targets, [undefined, undefined, undefined]);
});

void test("WL-unreadable-git-identity keeps every registration without a Node runtime", async (t) => {
  const argv0 = process.argv[0];
  t.after(() => {
    process.argv[0] = argv0 ?? process.execPath;
    delete (process.versions as { bun?: string }).bun;
  });
  // The shared runtime predicate rejects the native build and Bun, whatever
  // the executable is named. Select Git first: the selection itself runs
  // under the real runtime, and only the identity lookup sees the simulation.
  await withTestGit(async (git) => {
    for (const simulate of [
      () => (process.argv[0] = "scriptc"),
      () => {
        process.argv[0] = argv0 ?? process.execPath;
        Object.defineProperty(process.versions, "bun", { value: "1.4.3", configurable: true });
      },
    ]) {
      simulate();
      const result = await lookupIdentities([hex("/r/.git"), hex("/w/a")], git ?? null);
      assert.match(String(result.error), /No Node runtime/u);
      assert.deepEqual(parseBatch(result, 1), { ok: false, open: undefined });
    }
  });
});

void test("WL-unreadable-git-identity keeps every registration without Git on PATH", async (t) => {
  const path = process.env.PATH;
  t.after(() => {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  });
  // A relative-only PATH never confirms a cwd-dependent Git executable.
  const bin = fs.mkdtempSync(join(tmpdir(), "identity-path-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const marker = join(bin, "ran");
  fs.writeFileSync(join(bin, "git"), "#!/bin/sh\n: > " + shellQuote(marker) + "\n", {
    mode: 0o755,
  });
  process.env.PATH = relative(process.cwd(), bin) + ":" + join(bin, "missing");
  assert.equal(await testGitPath(), undefined);
  const result = await withTestGit((git) =>
    lookupIdentities([hex("/r/.git"), hex("/w/a")], git ?? null),
  );
  assert.match(String(result.error), /Unconfirmed Git executable/u);
  assert.deepEqual(parseBatch(result, 1), { ok: false, open: undefined });
  assert.equal(fs.existsSync(marker), false);
});

void test("WL-unreadable-git-identity skips relative ./node_modules/.bin before absolute Git", async (t) => {
  const savedPath = process.env.PATH;
  const savedCwd = process.cwd();
  t.after(() => {
    process.chdir(savedCwd);
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  });
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "identity-node-bin-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const nodeBin = join(root, "node_modules", ".bin");
  const absBin = join(root, "abs-bin");
  fs.mkdirSync(nodeBin, { recursive: true });
  fs.mkdirSync(absBin, { recursive: true });
  const trapMarker = join(root, "trap-ran");
  fs.writeFileSync(join(nodeBin, "git"), "#!/bin/sh\n: > " + shellQuote(trapMarker) + "\n", {
    mode: 0o755,
  });
  const pathLog = join(root, "child-paths");
  const realGit = join(absBin, "git");
  fs.writeFileSync(
    realGit,
    "#!/bin/sh\nprintf '%s\\n' \"${PATH-}\" >> " +
      shellQuote(pathLog) +
      "\nexec " +
      shellQuote(program) +
      ' "$@"\n',
    { mode: 0o755 },
  );
  process.chdir(root);
  // Relative-only ./node_modules/.bin and empty PATH fail closed without executing the trap.
  for (const unsafePath of ["./node_modules/.bin", ""]) {
    process.env.PATH = unsafePath;
    assert.equal(await testGitPath(), undefined);
    await assert.rejects(
      discoverGit(undefined, root, root, "registrations"),
      /no absolute PATH entries/u,
    );
    assert.equal(fs.existsSync(trapMarker), false);
    assert.equal(fs.existsSync(pathLog), false);
  }
  // Relative ./node_modules/.bin before an absolute directory skips the relative entry
  // during both lookup and subsequent Git subprocess execution.
  process.env.PATH = "./node_modules/.bin:" + absBin;
  assert.equal(await testGitPath(), realGit);
  assert.equal(pinnedGitEnvironment().PATH, absBin);
  await withTestGit(async (git) => {
    const selected = requireProgram(git);
    await inspectGit(selected, root, ["--version"]);
    await inspectRemote(selected, root, ["--version"], 2000);
  });
  await assert.rejects(discoverGit(undefined, root, root, "registrations"));
  assert.equal(fs.existsSync(trapMarker), false);
  const childPaths = fs.readFileSync(pathLog, "utf8").trimEnd().split("\n");
  assert.equal(childPaths.length, 3);
  assert.ok(childPaths.every((entry) => entry === absBin));
});

void test("WL-unreadable-git-identity bounds a child that ignores SIGTERM", async (t) => {
  // The child would answer after four seconds, then never exit. The default
  // deadline is two seconds, and only the supervisor's SIGKILL ends it.
  const source =
    'require("node:fs").writeFileSync(process.argv[1], process.pid + "\\n"); process.on("SIGTERM", () => {}); process.stdout.on("error", () => {}); setTimeout(() => process.stdout.write("late\\n"), 4000); setInterval(() => {}, 1e6);';
  const dir = fs.mkdtempSync(join(tmpdir(), "sr1-timeout-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, "pid");
  await assert.rejects(superviseNode(requireProgram(nodeProgram()), source, [marker]), /deadline/u);
  const pid = Number(fs.readFileSync(marker, "utf8"));
  assert.ok(pid > 1);
  // Never leave the child behind, even when an assertion below fails.
  t.after(() => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  });
  // The supervisor killed its own child. Wait for the kernel to reap it.
  // capability: the state check reads Linux procfs.
  if (process.platform !== "linux") return;
  let state = "";
  // The supervisor sent SIGKILL before it exited; allow one second for reaping.
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      state = fs.readFileSync("/proc/" + pid + "/stat", "utf8").split(") ")[1]?.[0] ?? "";
    } catch {
      state = "gone";
    }
    if (state === "gone" || state === "Z" || state === "X") break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  assert.ok(state === "gone" || state === "Z" || state === "X", "child " + pid + " state " + state);
});

void test("WL-unreadable-git-identity rejects a complete SR1 from a failed child", async () => {
  const output = "SR1 BEGIN 0\nSR1 ABSENT 0 ROOT ENOENT -\nSR1 END 1\n";
  await assert.rejects(
    superviseNode(
      requireProgram(nodeProgram()),
      "process.stdout.write(" + JSON.stringify(output) + "); process.exitCode=17;",
      [],
    ),
    /failed/u,
  );
});

void test("WL-unreadable-git-identity child starts with an empty environment", (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), "identity-env-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hook = join(root, "hook.cjs");
  fs.writeFileSync(hook, 'process.stdout.write("preloaded\\n");');
  const source =
    'process.stdout.write(JSON.stringify([process.env, process.execArgv.length, process.argv.slice(1), process.cwd()]) + "\\n");';
  const script = [
    "const { superviseNode } = await import(process.argv[1]);",
    'const { nodeProgram, requireProgram } = await import(new URL("git-program.ts", "file://" + process.argv[1]).href);',
    "const result = await superviseNode(requireProgram(nodeProgram()), " +
      JSON.stringify(source) +
      ', ["2f61", "-e"]);',
    "process.stdout.write(result);",
  ].join("\n");
  const output = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", script, join(import.meta.dirname, "git.ts")],
    {
      env: {
        ...process.env,
        NODE_OPTIONS: "--require=" + hook,
        NODE_V8_COVERAGE: join(root, "coverage"),
        NODE_PATH: root,
        GIT_DIR: root,
        LC_CTYPE: "C.UTF-8",
        HOME: root,
      },
      encoding: "utf8",
    },
  );
  // The parent loads the hook. The child sees only LC_ALL and its own data.
  assert.equal(
    output,
    "preloaded\n" + JSON.stringify([{ LC_ALL: "C" }, 2, ["2f61", "-e"], "/"]) + "\n",
  );
});

void test("WL-unreadable-git-identity matches the tool's Git or keeps every registration for each PATH shape", async (t) => {
  const { root, repo, a, b, common, admin } = fixture(t);
  // Give the peer its own admin so a collision cannot account for a keep.
  fs.rmSync(join(a, ".git"));
  fs.writeFileSync(join(a, ".git"), "gitdir: " + join(common, "worktrees", "a") + "\n");
  const log = join(root, "executed");
  const dirs = join(root, "path");
  const pathEntry = (suffix: string) => dirs + "/" + suffix;
  const gitIn = (dir: string) => dir + "/git";
  const record =
    '#!/bin/sh\ncase "$0" in /*) file=$0 ;; *) file=$PWD/$0 ;; esac\nprintf \'%s\\n\' "$file" >>' +
    shellQuote(log) +
    "\nexec " +
    shellQuote(program) +
    ' "$@"\n';
  const blocked = pathEntry("blocked");
  for (const dir of [
    pathEntry("."),
    pathEntry("one"),
    pathEntry("two"),
    pathEntry("deep"),
    pathEntry("noexec"),
    blocked,
    b,
    join(b, "bin"),
    join(b, "~"),
    repo,
    join(repo, "bin"),
    join(repo, "~"),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(gitIn(dir), record, { mode: dir === pathEntry("noexec") ? 0o644 : 0o755 });
  }
  fs.mkdirSync(pathEntry("deep/sub"));
  fs.symlinkSync(pathEntry("deep/sub"), pathEntry("link"));
  fs.symlinkSync(pathEntry("one"), pathEntry("alias"));
  fs.writeFileSync(pathEntry("file"), "");
  fs.mkdirSync(pathEntry("directory/git"), { recursive: true });
  fs.mkdirSync(pathEntry("git-link"));
  fs.symlinkSync(gitIn(pathEntry("one")), gitIn(pathEntry("git-link")));

  const one = pathEntry("one");
  const two = pathEntry("two");
  const deep = pathEntry("deep");
  const missing = pathEntry("missing");
  fs.chmodSync(blocked, 0);
  try {
    const rows: [label: string, entries: string[], selected?: string][] = [
      ["empty PATH", [""]],
      ["leading colon", ["", two], two],
      ["trailing colon after a miss", [missing, ""]],
      ["trailing colon after Git", [two, ""], two],
      ["double colon before Git", [missing, "", two], two],
      ["double colon after Git", [two, "", one], two],
      ["dot entry", [".", two], two],
      ["relative bin", ["bin", two], two],
      ["tilde entry", ["~", two], two],
      ["relative miss before Git", ["absent", two], two],
      ["relative entry after Git", [two, "bin"], two],
      ["non-directory entry", [pathEntry("file"), two], two],
      ["unreadable directory", [blocked, two], process.getuid?.() === 0 ? blocked : two],
      ["non-executable git", [pathEntry("noexec"), two], two],
      ["directory named git", [pathEntry("directory"), two], two],
      ["symlinked git", [pathEntry("git-link"), two], one],
      ["dot-dot after a missing directory", [pathEntry("missing/../one"), two], two],
      ["dot-dot after a file", [pathEntry("file/../one"), two], two],
      ["dot-dot after a directory", [pathEntry("one/../two")], two],
      ["symlinked directory", [pathEntry("alias"), two], one],
      ["duplicate entries", [two, two, one], two],
      ["symlinked directory before dot-dot", [pathEntry("link/.."), two], deep],
      [
        "dot-dot through a symlink, duplicated",
        [pathEntry("link/../sub/.."), pathEntry("link/../sub/.."), two],
        deep,
      ],
      [
        "traversals, symlinks and duplicates",
        [
          pathEntry("missing/.."),
          pathEntry("file/.."),
          pathEntry("link/.."),
          pathEntry("link/.."),
          pathEntry("alias"),
          two,
        ],
        deep,
      ],
    ];
    const id = (file: string) => {
      const { dev, ino } = fs.statSync(file, { bigint: true });
      return [dev, ino];
    };
    for (const [label, entries, selected] of rows) {
      await t.test(label, async () => {
        const saved = process.env.PATH;
        try {
          process.env.PATH = entries.join(":");
          fs.rmSync(log, { force: true });
          if (selected === undefined) {
            const batch = parseBatch(
              await withTestGit((git) => lookupIdentities([hex(common), hex(b)], git ?? null)),
              1,
            );
            assert.deepEqual(batch, { ok: false, open: undefined });
            assert.equal(fs.existsSync(log), false);
            await assert.rejects(
              inventory({
                repo: b,
                cwd: repo,
                defaultBranch: "main",
                refs: [],
                patterns: [],
              }),
              { code: "WORKTREE_DISCOVERY" },
            );
            assert.equal(fs.existsSync(log), false);
            return;
          }
          const { dir, found } = await withTestGit(async (git) => ({
            dir: await inspectGit(requireProgram(git), b, ["rev-parse", "--absolute-git-dir"]),
            found: await lookupIdentities([hex(common), hex(b)], git ?? null),
          }));
          assert.equal(dir.toString(), admin + "\n");
          const batch = parseBatch(found, 1);
          assert.ok(batch.ok && batch.rows[0]?.kind === "found");
          const runs = fs.readFileSync(log, "utf8").trimEnd().split("\n").map(id);
          assert.deepEqual(runs, [id(gitIn(selected)), id(gitIn(selected))]);
        } finally {
          if (saved === undefined) delete process.env.PATH;
          else process.env.PATH = saved;
        }
      });
    }
  } finally {
    fs.chmodSync(blocked, 0o755);
  }
});
