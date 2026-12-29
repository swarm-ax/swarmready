import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  writeSync,
  type BigIntStats,
} from "node:fs";

import type { PeerGitEntry } from "./git.ts";

// Fixed CommonJS text that the supervised child runs with `node -e`. Only argv
// carries data: the absolute Git executable, the common directory, then each
// registered path, as lowercase hex of the original bytes. It reads metadata
// and gitfiles, and starts one process per found checkout: Git's own answer
// for the admin directory, from an environment with LC_ALL=C and no global or
// system configuration, without optional locks.
//
// Output protocol SR1. Each line ends in LF:
//   SR1 BEGIN i                 before entry i is touched
//   SR1 FOUND i T A D I         physical checkout T and admin A (hex), admin dev and ino;
//                               Git in T resolves the same admin
//   SR1 ABSENT i ROOT C -       lstat of the registered path failed with C
//   SR1 ABSENT i DOT C T        lstat of <path>/.git failed with C, and no
//                               .git or HEAD is in or above T or <path>
//   SR1 TIMEOUT i T             Git exceeded the batch deadline. Ends the batch.
//   SR1 UNKNOWN i H             anything else; H is T or "-". Ends the batch.
//   SR1 END n                   n answers were written
// C is ENOENT or ENOTCONN. classify() is the only place that decides absence.
export const worker = String.raw`"use strict";
function gitLauncher(program) {
  const { spawnSync } = require("node:child_process");
  return (args, options) => spawnSync(program, args, options);
}
const fs = require("node:fs");
const big = { bigint: true };
const limit = 1048576n;
// Git answers within this budget, or the batch is unknown, before the
// supervisor's two-second deadline ends this process.
const deadline = process.hrtime.bigint() + 1500000000n;

function check(ok) {
  if (!ok) throw new Error("uncertain identity");
}
function bytes(value) {
  check(typeof value === "string" && /^(?:[0-9a-f]{2})+$/.test(value));
  return Buffer.from(value, "hex");
}
// A reported path must keep its exact bytes: valid UTF-8 without NUL.
function text(raw) {
  const value = raw.toString("utf8");
  check(raw.length > 0 && !raw.includes(0) && Buffer.from(value, "utf8").equals(raw));
  return value;
}
function hex(value) {
  return Buffer.from(value, "utf8").toString("hex");
}
function same(a, b) {
  check(a.dev === b.dev && a.ino === b.ino);
}
function unchanged(a, b) {
  same(a, b);
  check(a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs);
}
// Open only a regular file, without waiting on a FIFO swapped in after stat.
function read(path, before) {
  check(before.isFile() && before.size > 0n && before.size <= limit);
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd, big);
    check(opened.isFile());
    unchanged(before, opened);
    const data = Buffer.alloc(Number(opened.size));
    for (let length = 0; length < data.length; ) {
      const count = fs.readSync(fd, data, length, data.length - length, null);
      check(count > 0);
      length += count;
    }
    check(fs.readSync(fd, Buffer.alloc(1), 0, 1, null) === 0);
    unchanged(opened, fs.fstatSync(fd, big));
    return data;
  } finally {
    fs.closeSync(fd);
  }
}
// Git trims final CR and LF from the whole file, then reads a C string.
function gitdir(data) {
  let end = data.length;
  while (end > 0 && (data[end - 1] === 10 || data[end - 1] === 13)) end--;
  const nul = data.indexOf(0);
  if (nul !== -1 && nul < end) end = nul;
  const prefix = Buffer.from("gitdir: ");
  check(end > prefix.length && data.subarray(0, prefix.length).equals(prefix));
  return text(data.subarray(prefix.length, end));
}
// Git looks above a checkout without .git for a .git entry, or for a
// directory with HEAD. Absence stands only when no such entry exists in the
// checkout or above it, on its physical or its registered path.
function missing(path) {
  try {
    fs.lstatSync(path, big);
  } catch (error) {
    return typeof error === "object" && error !== null && error.code === "ENOENT";
  }
  return false;
}
function unclaimed(paths) {
  for (const start of paths) {
    check(missing(start + "/HEAD"));
    for (let dir = start; dir !== "/"; ) {
      dir = dir.slice(0, dir.lastIndexOf("/")) || "/";
      const base = dir === "/" ? "" : dir;
      check(missing(base + "/.git") && missing(base + "/HEAD"));
    }
  }
}
// Git may reject the entry the pointer names, a .git directory with a broken
// HEAD or without commondir for example, and search above the checkout. Only
// the directory Git itself resolves, physical path and identity, counts.
function resolve(runGit, target) {
  const left = (deadline - process.hrtime.bigint()) / 1000000n;
  if (left <= 0n) return undefined;
  const result = runGit(["--no-optional-locks", "rev-parse", "--absolute-git-dir"], {
    cwd: target,
    env: { LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    timeout: Number(left),
    killSignal: "SIGKILL",
    maxBuffer: 65536,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error?.code === "ETIMEDOUT") return undefined;
  check(result.error === undefined && result.status === 0 && result.signal === null);
  check(result.stderr.length === 0);
  const output = result.stdout;
  check(output.length > 1 && output[output.length - 1] === 10);
  const reported = output.subarray(0, output.length - 1);
  check(text(reported)[0] === "/");
  return {
    path: text(fs.realpathSync.native(reported, { encoding: "buffer" })),
    stat: fs.statSync(reported, big),
  };
}
function classify(value, common, runGit) {
  let target;
  // The only proof of absence: lstat of the full registered path, or of that
  // path with /.git appended, fails with ENOENT or ENOTCONN. Every other
  // failure anywhere in classify is unknown.
  function lookup(path, site) {
    try {
      return { stat: fs.lstatSync(path, big) };
    } catch (error) {
      const code = typeof error === "object" && error !== null ? error.code : undefined;
      if (code !== "ENOENT" && code !== "ENOTCONN") throw error;
      return { answer: ["ABSENT", site, code, site === "DOT" ? hex(target) : "-"] };
    }
  }
  try {
    const raw = bytes(value);
    // Invalid bytes are unknown before any filesystem access, present or not.
    const registered = text(raw);
    check(registered[0] === "/");
    const root = lookup(raw, "ROOT");
    if (root.answer) return root.answer;
    const checkout = root.stat.isSymbolicLink() ? fs.statSync(raw, big) : root.stat;
    check(checkout.isDirectory());
    const physical = text(fs.realpathSync.native(raw, { encoding: "buffer" }));
    check(physical[0] === "/");
    same(checkout, fs.statSync(physical, big));
    target = physical;
    const dot = Buffer.concat([raw, Buffer.from("/.git")]);
    const pointer = lookup(dot, "DOT");
    same(checkout, fs.statSync(raw, big));
    if (pointer.answer) {
      unclaimed([target, registered]);
      return pointer.answer;
    }
    const kind = pointer.stat.isSymbolicLink() ? fs.statSync(dot, big) : pointer.stat;
    let source = dot;
    if (!kind.isDirectory()) {
      // Git resolves a relative gitdir from the physical checkout.
      const path = gitdir(read(dot, kind));
      source = path[0] === "/" ? path : target + "/" + path;
    }
    const resolved = fs.statSync(source, big);
    check(resolved.isDirectory());
    const admin = text(fs.realpathSync.native(source, { encoding: "buffer" }));
    same(resolved, fs.statSync(admin, big));
    const name = admin.slice(common.length + "/worktrees/".length);
    check(
      admin === common ||
        (admin.startsWith(common + "/worktrees/") && name !== "" && !name.includes("/")),
    );
    // An empty or foreign directory is not an admin. Never follow a special HEAD.
    const head = admin + "/HEAD";
    read(head, fs.lstatSync(head, big));
    const used = resolve(runGit, target);
    if (used === undefined) return ["TIMEOUT", hex(target)];
    check(used.path === admin);
    same(resolved, used.stat);
    if (kind.isDirectory()) same(kind, fs.statSync(dot, big));
    else unchanged(kind, fs.statSync(dot, big));
    same(resolved, fs.statSync(source, big));
    same(checkout, fs.statSync(raw, big));
    return ["FOUND", hex(target), hex(admin), String(resolved.dev), String(resolved.ino)];
  } catch {
    return ["UNKNOWN", target === undefined ? "-" : hex(target)];
  }
}
function emit(...fields) {
  const line = Buffer.from(["SR1", ...fields].join(" ") + "\n", "latin1");
  for (let offset = 0; offset < line.length; ) {
    const count = fs.writeSync(1, line, offset, line.length - offset);
    check(count > 0);
    offset += count;
  }
}
const [git, root, ...paths] = process.argv.slice(1);
const program = text(bytes(git));
check(program[0] === "/");
const runGit = gitLauncher(program);
const common = text(bytes(root));
check(common[0] === "/");
let count = 0;
for (const value of paths) {
  emit("BEGIN", count);
  const answer = classify(value, common, runGit);
  emit(answer[0], count, ...answer.slice(1));
  count++;
  if (answer[0] === "UNKNOWN" || answer[0] === "TIMEOUT") break;
}
emit("END", count);
`;

export const identityFlag = "--worktree-identity-batch";
export const peerGitFlag = "--worktree-peer-git-snapshot";
export const workerFileLimit = 1024 * 1024;
const big = { bigint: true } as const;

function checkIdentity(ok: boolean): void {
  if (!ok) throw new Error("Uncertain Git identity");
}

function pathText(raw: Buffer): string {
  const value = raw.toString("utf8");
  checkIdentity(raw.length > 0 && !raw.includes(0) && Buffer.from(value).equals(raw));
  return value;
}

function absolutePath(raw: Buffer): string {
  const text = pathText(raw);
  checkIdentity(text.startsWith("/"));
  return text;
}

function decodePath(hex: string): string {
  checkIdentity(/^(?:[0-9a-f]{2})+$/u.test(hex));
  return absolutePath(Buffer.from(hex, "hex"));
}

function pathHex(path: string): string {
  return Buffer.from(path).toString("hex");
}

function errno(error: unknown): string | undefined {
  return typeof error === "object" && error !== null
    ? (error as NodeJS.ErrnoException).code
    : undefined;
}

function sameInode(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function unchanged(a: BigIntStats, b: BigIntStats): boolean {
  return sameInode(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// Open only a regular file and avoid blocking on a FIFO swapped in after stat.
function readWorkerFile(path: string, before: BigIntStats, flags: number): Buffer {
  checkIdentity(before.isFile() && before.size <= BigInt(workerFileLimit));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | flags);
  try {
    const opened = fstatSync(fd, big);
    checkIdentity(opened.isFile() && unchanged(before, opened));
    const data = Buffer.alloc(Number(opened.size));
    for (let offset = 0; offset < data.length;) {
      const count = readSync(fd, data, offset, data.length - offset, null);
      checkIdentity(count > 0);
      offset += count;
    }
    checkIdentity(readSync(fd, Buffer.alloc(1), 0, 1, null) === 0);
    checkIdentity(unchanged(opened, fstatSync(fd, big)));
    return data;
  } finally {
    closeSync(fd);
  }
}

function gitfilePath(data: Buffer): string {
  let end = data.length;
  while (end > 0 && (data[end - 1] === 10 || data[end - 1] === 13)) end--;
  const nul = data.indexOf(0);
  if (nul !== -1 && nul < end) end = nul;
  const prefix = Buffer.from("gitdir: ");
  checkIdentity(end > prefix.length && data.subarray(0, prefix.length).equals(prefix));
  return pathText(data.subarray(prefix.length, end));
}

function absence(path: string): BigIntStats | "ENOENT" | "ENOTCONN" {
  try {
    return lstatSync(path, big);
  } catch (error) {
    const code = errno(error);
    if (code === "ENOENT" || code === "ENOTCONN") return code;
    throw error;
  }
}

function unclaimed(start: string): void {
  checkIdentity(absence(start + "/HEAD") === "ENOENT");
  for (let dir = start; dir !== "/";) {
    dir = dir.slice(0, dir.lastIndexOf("/")) || "/";
    const base = dir === "/" ? "" : dir;
    checkIdentity(absence(base + "/.git") === "ENOENT" && absence(base + "/HEAD") === "ENOENT");
  }
}

interface IdentityQueries {
  stat(path: string): BigIntStats;
  realpath(path: string): Buffer;
  gitAdmin(program: string, cwd: string, timeoutMs: number): Buffer | undefined;
}

// Keep the Node classifier's order of observations. Only the initial lstat of
// the registered path or its .git can prove absence.
function classifyNative(
  hex: string,
  common: string,
  program: string,
  deadline: number,
  queries: IdentityQueries,
): string[] {
  let target: string | undefined;
  try {
    // scriptc file APIs require paths that round-trip through UTF-8.
    const registered = decodePath(hex);
    const root = absence(registered);
    if (typeof root === "string") return ["ABSENT", "ROOT", root, "-"];
    const checkout = root.isSymbolicLink() ? queries.stat(registered) : root;
    checkIdentity(checkout.isDirectory());
    const physical = absolutePath(queries.realpath(registered));
    checkIdentity(sameInode(checkout, queries.stat(physical)));
    target = physical;
    const dot = registered + "/.git";
    const pointer = absence(dot);
    checkIdentity(sameInode(checkout, queries.stat(registered)));
    if (typeof pointer === "string") {
      unclaimed(physical);
      unclaimed(registered);
      return ["ABSENT", "DOT", pointer, pathHex(physical)];
    }
    const kind = pointer.isSymbolicLink() ? queries.stat(dot) : pointer;
    let source = dot;
    if (!kind.isDirectory()) {
      const path = gitfilePath(readWorkerFile(dot, kind, 0));
      source = path.startsWith("/") ? path : physical + "/" + path;
    }
    const resolved = queries.stat(source);
    checkIdentity(resolved.isDirectory());
    const admin = absolutePath(queries.realpath(source));
    checkIdentity(sameInode(resolved, queries.stat(admin)));
    const prefix = common + "/worktrees/";
    const name = admin.slice(prefix.length);
    checkIdentity(
      admin === common || (admin.startsWith(prefix) && name !== "" && !name.includes("/")),
    );
    const head = admin + "/HEAD";
    const headStat = lstatSync(head, big);
    checkIdentity(headStat.size > 0n);
    readWorkerFile(head, headStat, 0);
    const left = Math.floor(deadline - performance.now());
    const output = left > 0 ? queries.gitAdmin(program, physical, left) : undefined;
    if (output === undefined) return ["TIMEOUT", pathHex(physical)];
    const reported = absolutePath(output);
    checkIdentity(absolutePath(queries.realpath(reported)) === admin);
    checkIdentity(sameInode(resolved, queries.stat(reported)));
    const current = queries.stat(dot);
    checkIdentity(kind.isDirectory() ? sameInode(kind, current) : unchanged(kind, current));
    checkIdentity(sameInode(resolved, queries.stat(source)));
    checkIdentity(sameInode(checkout, queries.stat(registered)));
    return ["FOUND", pathHex(physical), pathHex(admin), String(resolved.dev), String(resolved.ino)];
  } catch {
    return ["UNKNOWN", target === undefined ? "-" : pathHex(target)];
  }
}

function writeRecord(text: string): void {
  const data = Buffer.from(text);
  for (let offset = 0; offset < data.length;) {
    const count = writeSync(1, data, offset, data.length - offset);
    checkIdentity(count > 0);
    offset += count;
  }
}

// Called only inside the re-entered worker. Its parent bounds the entire batch.
export function writeIdentityBatch(
  [git = "", root = "", ...paths]: string[],
  queries: IdentityQueries,
): void {
  const deadline = performance.now() + 1500;
  const program = decodePath(git);
  const common = decodePath(root);
  let count = 0;
  for (const path of paths) {
    writeRecord("SR1 BEGIN " + count + "\n");
    const [kind, ...fields] = classifyNative(path, common, program, deadline, queries);
    writeRecord(["SR1", kind, String(count), ...fields].join(" ") + "\n");
    count++;
    if (kind === "UNKNOWN" || kind === "TIMEOUT") break;
  }
  writeRecord("SR1 END " + count + "\n");
}

function snapshotPeer(hex: string): PeerGitEntry {
  let path: string;
  try {
    path = decodePath(hex);
  } catch {
    return { status: "error", code: "EINVAL" };
  }
  const git = path === "/" ? "/.git" : path + "/.git";
  let stat: BigIntStats;
  try {
    stat = lstatSync(git, big);
  } catch (error) {
    const code = errno(error);
    return code === "ENOENT" ? { status: "missing" } : { status: "error", code: code ?? "UNKNOWN" };
  }
  const dev = String(stat.dev);
  const ino = String(stat.ino);
  const mode = Number(stat.mode);
  if (!stat.isFile()) {
    const status = stat.isDirectory() ? "dir" : stat.isSymbolicLink() ? "symlink" : "other";
    return { status, dev, ino, mode };
  }
  if (stat.size > BigInt(workerFileLimit)) return { status: "error", code: "EFBIG" };
  try {
    const data = readWorkerFile(git, stat, constants.O_NOFOLLOW);
    return { status: "file", dev, ino, mode, size: data.length, contentHex: data.toString("hex") };
  } catch (error) {
    return { status: "error", code: errno(error) ?? "EAGAIN" };
  }
}

export function writePeerGitSnapshot(paths: string[]): void {
  writeRecord("[");
  let separator = "";
  for (const path of paths) {
    // Keep one record in memory. The parent caps the complete response.
    writeRecord(separator + JSON.stringify(snapshotPeer(path)));
    separator = ",";
  }
  writeRecord("]");
}
