import { createHash } from "node:crypto";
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
import { join } from "node:path";

import type { PeerGitEntry } from "./git.ts";
import { closeOnExec } from "./lock-dir.ts";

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
//   SR1 PEER i ...              optional peer .git snapshot when "peer-git" mode is active
//   SR1 FP i H                  optional 64-hex SHA-256 admin metadata fingerprint bound to
//                               verification (captured before and confirmed unchanged after)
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
const adminReadFlags =
  fs.constants.O_RDONLY |
  fs.constants.O_NOFOLLOW |
  fs.constants.O_NONBLOCK |
  (fs.constants.O_CLOEXEC || 0);
let cachedCreateHash;
function newSha256() {
  if (cachedCreateHash === undefined) cachedCreateHash = require("node:crypto").createHash;
  return cachedCreateHash("sha256");
}
// Git answers within this per-call budget, and the whole batch stays within
// its monotonic budget before the supervisor's deadline ends this process.
let callBudgetNs = 1500000000n;
const startTimeNs = process.hrtime.bigint();
let batchDeadlineNs = startTimeNs + 1500000000n;
const myUid = typeof process.getuid === "function" ? BigInt(process.getuid()) : undefined;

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
function sameRegularStat(a, b) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}
function subPath(dir, name) {
  return dir === "/" ? "/" + name : dir + "/" + name;
}
function hashRegularAdminFile(hash, label, filePath, allowEmpty) {
  if (process.hrtime.bigint() >= batchDeadlineNs) return false;
  let fd;
  try {
    fd = fs.openSync(filePath, adminReadFlags);
  } catch {
    return false;
  }
  try {
    const opened = fs.fstatSync(fd, big);
    if (!opened.isFile() || (!allowEmpty && opened.size === 0n) || opened.size > limit)
      return false;
    const expectedSize = Number(opened.size);
    const data = Buffer.alloc(expectedSize);
    for (let offset = 0; offset < expectedSize; ) {
      if (process.hrtime.bigint() >= batchDeadlineNs) return false;
      const count = fs.readSync(fd, data, offset, expectedSize - offset, null);
      if (count <= 0) return false;
      offset += count;
    }
    if (fs.readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0) return false;
    if (!sameRegularStat(opened, fs.fstatSync(fd, big))) return false;
    hash.update(
      label +
        "\0file\0" +
        String(opened.dev) +
        ":" +
        String(opened.ino) +
        ":" +
        String(opened.size) +
        ":" +
        String(opened.mtimeNs) +
        ":" +
        String(opened.ctimeNs) +
        "\0",
    );
    hash.update(data);
    hash.update("\0");
    return true;
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
}
function hashOptionalAdminFile(hash, label, filePath) {
  try {
    const st = fs.lstatSync(filePath, big);
    if (!st.isFile()) return false;
  } catch (error) {
    if (typeof error === "object" && error !== null && error.code === "ENOENT") {
      hash.update(label + "\0absent\0");
      return true;
    }
    return false;
  }
  return hashRegularAdminFile(hash, label, filePath, true);
}
function hashOptionalAdminDir(hash, label, dirPath) {
  try {
    const st = fs.lstatSync(dirPath, big);
    if (!st.isDirectory()) return false;
    hash.update(label + "\0dir\0" + String(st.dev) + ":" + String(st.ino) + "\0");
    return true;
  } catch (error) {
    if (typeof error === "object" && error !== null && error.code === "ENOENT") {
      hash.update(label + "\0absent\0");
      return true;
    }
    return false;
  }
}
function captureAdminFingerprint(admin, common) {
  if (process.hrtime.bigint() >= batchDeadlineNs) return undefined;
  let adminSt;
  try {
    adminSt = fs.lstatSync(admin, big);
  } catch {
    return undefined;
  }
  if (!adminSt.isDirectory()) return undefined;
  let hash;
  try {
    hash = newSha256();
  } catch {
    return undefined;
  }
  hash.update("admin\0" + String(adminSt.dev) + ":" + String(adminSt.ino) + "\0");
  if (admin === common) {
    try {
      const objSt = fs.lstatSync(subPath(common, "objects"), big);
      if (!objSt.isDirectory()) return undefined;
      hash.update("objects\0" + String(objSt.dev) + ":" + String(objSt.ino) + "\0");
    } catch {
      return undefined;
    }
    if (!hashOptionalAdminDir(hash, "refs", subPath(common, "refs"))) return undefined;
    if (!hashOptionalAdminDir(hash, "reftable", subPath(common, "reftable"))) return undefined;
    if (!hashRegularAdminFile(hash, "HEAD", subPath(common, "HEAD"), false)) return undefined;
    if (!hashRegularAdminFile(hash, "config", subPath(common, "config"), true)) return undefined;
    if (!hashOptionalAdminFile(hash, "config.worktree", subPath(common, "config.worktree")))
      return undefined;
    return hash.digest("hex");
  }
  if (!hashRegularAdminFile(hash, "HEAD", subPath(admin, "HEAD"), false)) return undefined;
  if (!hashRegularAdminFile(hash, "commondir", subPath(admin, "commondir"), false))
    return undefined;
  if (!hashRegularAdminFile(hash, "gitdir", subPath(admin, "gitdir"), false)) return undefined;
  if (!hashOptionalAdminFile(hash, "config.worktree", subPath(admin, "config.worktree")))
    return undefined;
  if (!hashOptionalAdminDir(hash, "reftable", subPath(admin, "reftable"))) return undefined;
  return hash.digest("hex");
}
function ownedAndDir(st) {
  return st.isDirectory() && (st.mode & 0o500n) === 0o500n && (myUid === undefined || st.uid === myUid);
}
function ownedFile(st) {
  return st.isFile() && (myUid === undefined || st.uid === myUid);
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
// Strict single-line UTF-8 text without NUL, CR, or interior LF.
function strictSingleLine(data) {
  if (data.includes(0) || data.includes(13)) return undefined;
  const raw = data.toString("utf8");
  if (!Buffer.from(raw, "utf8").equals(data)) return undefined;
  const line = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  if (line.length === 0 || line.includes("\n")) return undefined;
  return line;
}
function validHeadRef(data, oidLen) {
  const line = strictSingleLine(data);
  if (line === undefined) return false;
  if (line.length === oidLen && /^[0-9a-f]+$/.test(line)) return true;
  if (!line.startsWith("ref: ")) return false;
  const ref = line.slice(5);
  if (!/^refs\/[A-Za-z0-9._/@+-]+$/.test(ref)) return false;
  if (
    ref.includes("..") ||
    ref.includes("//") ||
    ref.includes("/.") ||
    ref.includes(".lock/") ||
    ref.includes("@{") ||
    ref.endsWith("/") ||
    ref.endsWith(".") ||
    ref.endsWith(".lock")
  )
    return false;
  return true;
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
function inspectCommonHealth(common) {
  try {
    const commonStat = fs.lstatSync(common, big);
    if (!ownedAndDir(commonStat)) return { ok: false, stat: undefined, oidLen: 40 };
    const objectsStat = fs.lstatSync(common + "/objects", big);
    if (!ownedAndDir(objectsStat)) return { ok: false, stat: undefined, oidLen: 40 };
    if (!missing(common + "/reftable")) return { ok: false, stat: undefined, oidLen: 40 };
    const refsStat = fs.lstatSync(common + "/refs", big);
    if (!ownedAndDir(refsStat)) return { ok: false, stat: undefined, oidLen: 40 };
    const configPath = common + "/config";
    const configStat = fs.lstatSync(configPath, big);
    if (!ownedFile(configStat)) return { ok: false, stat: undefined, oidLen: 40 };
    const configData = read(configPath, configStat);
    if (configData.includes(0)) return { ok: false, stat: undefined, oidLen: 40 };
    const configText = configData.toString("utf8");
    if (!Buffer.from(configText, "utf8").equals(configData))
      return { ok: false, stat: undefined, oidLen: 40 };
    let section = "";
    let oidLen = 40;
    for (const rawLine of configText.split("\n")) {
      const line = rawLine.replace(/\r$/, "").trimStart();
      if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
      if (line.startsWith("[")) {
        const match = /^\[([A-Za-z0-9-]+)(?:\s+"([^"\\]*)")?\]\s*(?:[#;].*)?$/.exec(line);
        if (match === null) return { ok: false, stat: undefined, oidLen: 40 };
        section = match[1].toLowerCase();
        if (section === "include" || section === "includeif")
          return { ok: false, stat: undefined, oidLen: 40 };
        continue;
      }
      if (section !== "core" && section !== "extensions") continue;
      const eq = line.indexOf("=");
      if (eq <= 0) return { ok: false, stat: undefined, oidLen: 40 };
      const key = line.slice(0, eq).trim().toLowerCase();
      let val = line.slice(eq + 1);
      if (val.includes('"') || val.includes("\\")) return { ok: false, stat: undefined, oidLen: 40 };
      const comment = val.search(/[#;]/);
      if (comment >= 0) val = val.slice(0, comment);
      val = val.trim();
      if (section === "core") {
        if (key === "repositoryformatversion") {
          if (val !== "0" && val !== "1") return { ok: false, stat: undefined, oidLen: 40 };
        } else if (key === "worktree") {
          return { ok: false, stat: undefined, oidLen: 40 };
        }
      } else if (section === "extensions") {
        if (key === "objectformat") {
          const lower = val.toLowerCase();
          if (lower === "sha1") oidLen = 40;
          else if (lower === "sha256") oidLen = 64;
          else return { ok: false, stat: undefined, oidLen: 40 };
        } else if (key === "worktreeconfig" || key === "relativeworktrees") {
          const lower = val.toLowerCase();
          if (lower !== "true" && lower !== "false")
            return { ok: false, stat: undefined, oidLen: 40 };
        } else {
          return { ok: false, stat: undefined, oidLen: 40 };
        }
      }
    }
    return { ok: true, stat: commonStat, oidLen };
  } catch {
    return { ok: false, stat: undefined, oidLen: 40 };
  }
}
// Git may reject the entry the pointer names, a .git directory with a broken
// HEAD or without commondir for example, and search above the checkout. Only
// the directory Git itself resolves, physical path and identity, counts.
function resolve(runGit, target) {
  const leftNs = batchDeadlineNs - process.hrtime.bigint();
  if (leftNs <= 0n) return undefined;
  const callNs = leftNs < callBudgetNs ? leftNs : callBudgetNs;
  const left = callNs / 1000000n;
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
function peerFieldsFromStat(st, dotData) {
  if (st.isFile() && dotData !== undefined) {
    return [
      "file",
      String(st.dev),
      String(st.ino),
      String(Number(st.mode)),
      String(dotData.length),
      dotData.length === 0 ? "-" : dotData.toString("hex"),
    ];
  }
  const status = st.isDirectory() ? "dir" : st.isSymbolicLink() ? "symlink" : "other";
  return [status, String(st.dev), String(st.ino), String(Number(st.mode))];
}
function classify(arg, common, runGit, state) {
  let fastPeer = false;
  let value = arg;
  if (typeof arg === "string" && arg.startsWith("p:")) {
    fastPeer = true;
    value = arg.slice(2);
  }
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
      return {
        answer: ["ABSENT", site, code, site === "DOT" ? hex(target) : "-"],
        peer: code === "ENOENT" ? ["missing"] : ["error", code],
      };
    }
  }
  function canFastVerifyPeer(
    registered,
    physical,
    rootStat,
    checkout,
    pointerStat,
    dotData,
    source,
    resolved,
    admin,
    headStat,
    headData,
  ) {
    try {
      if (state.commonHealth === undefined) state.commonHealth = inspectCommonHealth(common);
      const commonInfo = state.commonHealth;
      if (!commonInfo.ok || commonInfo.stat === undefined) return false;
      if (admin === common) return false;
      if (rootStat.isSymbolicLink() || registered !== physical) return false;
      if (!ownedAndDir(checkout)) return false;
      if (pointerStat.isSymbolicLink() || !ownedFile(pointerStat) || dotData === undefined)
        return false;
      const dotLine = strictSingleLine(dotData);
      if (dotLine === undefined || !dotLine.startsWith("gitdir: ") || dotLine.length <= 8)
        return false;
      const sourceLstat = fs.lstatSync(source, big);
      if (!ownedAndDir(sourceLstat) || sourceLstat.dev !== resolved.dev || sourceLstat.ino !== resolved.ino)
        return false;
      const adminKey = String(resolved.dev) + ":" + String(resolved.ino);
      if (
        state.seenTargets.has(physical) ||
        state.seenAdminPaths.has(admin) ||
        state.seenAdminIds.has(adminKey)
      )
        return false;
      if (!missing(admin + "/config.worktree") || !missing(admin + "/reftable")) return false;
      if (!ownedFile(headStat) || !validHeadRef(headData, commonInfo.oidLen)) return false;
      const commondirPath = admin + "/commondir";
      const commondirStat = fs.lstatSync(commondirPath, big);
      if (!ownedFile(commondirStat)) return false;
      const commondirLine = strictSingleLine(read(commondirPath, commondirStat));
      if (commondirLine === undefined) return false;
      const commondirTarget =
        commondirLine[0] === "/" ? commondirLine : admin + "/" + commondirLine;
      const commondirReal = text(fs.realpathSync.native(commondirTarget, { encoding: "buffer" }));
      if (commondirReal !== common) return false;
      const commondirRealStat = fs.statSync(commondirTarget, big);
      if (
        commondirRealStat.dev !== commonInfo.stat.dev ||
        commondirRealStat.ino !== commonInfo.stat.ino
      )
        return false;
      const gitdirPath = admin + "/gitdir";
      const gitdirStat = fs.lstatSync(gitdirPath, big);
      if (!ownedFile(gitdirStat)) return false;
      const gitdirLine = strictSingleLine(read(gitdirPath, gitdirStat));
      if (gitdirLine === undefined) return false;
      const backTarget = gitdirLine[0] === "/" ? gitdirLine : admin + "/" + gitdirLine;
      const backLstat = fs.lstatSync(backTarget, big);
      if (
        !backLstat.isFile() ||
        backLstat.dev !== pointerStat.dev ||
        backLstat.ino !== pointerStat.ino
      )
        return false;
      const expectedBack = physical === "/" ? "/.git" : physical + "/.git";
      if (backTarget !== expectedBack) {
        const backReal = text(fs.realpathSync.native(backTarget, { encoding: "buffer" }));
        if (backReal !== expectedBack) return false;
      }
      return true;
    } catch {
      return false;
    }
  }
  try {
    const raw = bytes(value);
    // Invalid bytes are unknown before any filesystem access, present or not.
    const registered = text(raw);
    check(registered[0] === "/");
    const root = lookup(raw, "ROOT");
    if (root.answer) return { answer: root.answer, peer: root.peer };
    const checkout = root.stat.isSymbolicLink() ? fs.statSync(raw, big) : root.stat;
    check(checkout.isDirectory());
    const physical = text(fs.realpathSync.native(raw, { encoding: "buffer" }));
    check(physical[0] === "/");
    same(checkout, fs.statSync(physical, big));
    target = physical;
    const dot =
      raw.length === 1 && raw[0] === 0x2f
        ? Buffer.from("/.git")
        : Buffer.concat([raw, Buffer.from("/.git")]);
    const pointer = lookup(dot, "DOT");
    same(checkout, fs.statSync(raw, big));
    if (pointer.answer) {
      unclaimed([target, registered]);
      return { answer: pointer.answer, peer: pointer.peer };
    }
    const kind = pointer.stat.isSymbolicLink() ? fs.statSync(dot, big) : pointer.stat;
    let source = dot;
    let dotData;
    if (!kind.isDirectory()) {
      // Git resolves a relative gitdir from the physical checkout.
      dotData = read(dot, kind);
      const path = gitdir(dotData);
      source = path[0] === "/" ? path : target + "/" + path;
    }
    const resolved = fs.statSync(source, big);
    check(resolved.isDirectory());
    const admin = text(fs.realpathSync.native(source, { encoding: "buffer" }));
    same(resolved, fs.statSync(admin, big));
    const name = admin.slice(common.length + "/worktrees/".length);
    check(
      admin === common ||
        (admin.startsWith(common + "/worktrees/") &&
          name !== "" &&
          name !== "." &&
          name !== ".." &&
          !name.includes("/")),
    );
    // Capture admin metadata fingerprint before verification and confirm unchanged
    // after so Step 6.3 never trusts a fingerprint recorded after post-verify drift.
    const fpBefore = state.capturePeerGit ? captureAdminFingerprint(admin, common) : undefined;
    // An empty or foreign directory is not an admin. Never follow a special HEAD.
    const head = admin + "/HEAD";
    const headStat = fs.lstatSync(head, big);
    const headData = read(head, headStat);
    const fastVerified =
      fastPeer &&
      canFastVerifyPeer(
        registered,
        physical,
        root.stat,
        checkout,
        pointer.stat,
        pointer.stat.isSymbolicLink() ? undefined : dotData,
        source,
        resolved,
        admin,
        headStat,
        headData,
      );
    if (!fastVerified) {
      const used = resolve(runGit, target);
      if (used === undefined)
        return { answer: ["TIMEOUT", hex(target)], peer: undefined, fp: undefined };
      check(used.path === admin);
      same(resolved, used.stat);
    }
    if (kind.isDirectory()) same(kind, fs.statSync(dot, big));
    else unchanged(kind, fs.statSync(dot, big));
    same(resolved, fs.statSync(source, big));
    same(checkout, fs.statSync(raw, big));
    const fpAfter =
      state.capturePeerGit && fpBefore !== undefined
        ? captureAdminFingerprint(admin, common)
        : undefined;
    const fp = fpBefore !== undefined && fpAfter === fpBefore ? fpBefore : undefined;
    state.seenTargets.add(physical);
    state.seenAdminPaths.add(admin);
    state.seenAdminIds.add(String(resolved.dev) + ":" + String(resolved.ino));
    return {
      answer: ["FOUND", hex(target), hex(admin), String(resolved.dev), String(resolved.ino)],
      peer: state.capturePeerGit
        ? peerFieldsFromStat(pointer.stat, pointer.stat.isSymbolicLink() ? undefined : dotData)
        : undefined,
      fp,
    };
  } catch {
    return {
      answer: ["UNKNOWN", target === undefined ? "-" : hex(target)],
      peer: undefined,
      fp: undefined,
    };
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
const [git, root, ...rest] = process.argv.slice(1);
const program = text(bytes(git));
check(program[0] === "/");
const runGit = gitLauncher(program);
const common = text(bytes(root));
check(common[0] === "/");
let capturePeerGit = false;
let argIndex = 0;
while (argIndex < rest.length) {
  const token = rest[argIndex];
  if (token === "peer-git") {
    capturePeerGit = true;
    argIndex++;
  } else if (typeof token === "string" && /^budget:[1-9][0-9]*$/.test(token)) {
    const budgetMs = BigInt(token.slice(7));
    check(budgetMs >= 1n && budgetMs <= 600000n);
    batchDeadlineNs = startTimeNs + budgetMs * 1000000n;
    argIndex++;
  } else if (typeof token === "string" && /^call:[1-9][0-9]*$/.test(token)) {
    const callMs = BigInt(token.slice(5));
    check(callMs >= 1n && callMs <= 60000n);
    callBudgetNs = callMs * 1000000n;
    argIndex++;
  } else {
    break;
  }
}
const paths = rest.slice(argIndex);
const state = {
  capturePeerGit,
  commonHealth: undefined,
  seenTargets: new Set(),
  seenAdminPaths: new Set(),
  seenAdminIds: new Set(),
};
let count = 0;
for (const value of paths) {
  emit("BEGIN", count);
  const { answer, peer, fp } = classify(value, common, runGit, state);
  emit(answer[0], count, ...answer.slice(1));
  if (capturePeerGit && peer !== undefined) emit("PEER", count, ...peer);
  if (capturePeerGit && fp !== undefined) emit("FP", count, fp);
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

interface CommonHealthState {
  readonly ok: boolean;
  readonly stat: BigIntStats | undefined;
  readonly oidLen: number;
}

interface NativeBatchState {
  readonly capturePeerGit: boolean;
  readonly myUid: bigint | undefined;
  commonHealth: CommonHealthState | undefined;
  readonly seenTargets: Set<string>;
  readonly seenAdminPaths: Set<string>;
  readonly seenAdminIds: Set<string>;
}

interface NativeClassifyResult {
  readonly answer: string[];
  readonly peer: string[] | undefined;
  readonly fp: string | undefined;
}

const adminFileReadFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec;

function sameRegularAdminStat(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function hashRegularAdminFileNative(
  hash: ReturnType<typeof createHash>,
  label: string,
  filePath: string,
  allowEmpty: boolean,
  monotonic?: () => number,
  deadlineMs?: number,
): boolean {
  if (monotonic !== undefined && deadlineMs !== undefined && monotonic() >= deadlineMs)
    return false;
  let fd: number;
  try {
    fd = openSync(filePath, adminFileReadFlags);
  } catch {
    return false;
  }
  try {
    const opened = fstatSync(fd, big);
    if (
      !opened.isFile() ||
      (!allowEmpty && opened.size === 0n) ||
      opened.size > BigInt(workerFileLimit)
    )
      return false;
    const expectedSize = Number(opened.size);
    const data = Buffer.alloc(expectedSize);
    for (let offset = 0; offset < expectedSize;) {
      if (monotonic !== undefined && deadlineMs !== undefined && monotonic() >= deadlineMs)
        return false;
      const count = readSync(fd, data, offset, expectedSize - offset, null);
      if (count <= 0) return false;
      offset += count;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0) return false;
    if (!sameRegularAdminStat(opened, fstatSync(fd, big))) return false;
    hash.update(
      label +
        "\0file\0" +
        String(opened.dev) +
        ":" +
        String(opened.ino) +
        ":" +
        String(opened.size) +
        ":" +
        String(opened.mtimeNs) +
        ":" +
        String(opened.ctimeNs) +
        "\0",
    );
    hash.update(data);
    hash.update("\0");
    return true;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

function hashOptionalAdminFileNative(
  hash: ReturnType<typeof createHash>,
  label: string,
  filePath: string,
  monotonic?: () => number,
  deadlineMs?: number,
): boolean {
  try {
    const st = lstatSync(filePath, big);
    if (!st.isFile()) return false;
  } catch (error) {
    if (errno(error) === "ENOENT") {
      hash.update(label + "\0absent\0");
      return true;
    }
    return false;
  }
  return hashRegularAdminFileNative(hash, label, filePath, true, monotonic, deadlineMs);
}

function hashOptionalAdminDirNative(
  hash: ReturnType<typeof createHash>,
  label: string,
  dirPath: string,
): boolean {
  try {
    const st = lstatSync(dirPath, big);
    if (!st.isDirectory()) return false;
    hash.update(label + "\0dir\0" + String(st.dev) + ":" + String(st.ino) + "\0");
    return true;
  } catch (error) {
    if (errno(error) === "ENOENT") {
      hash.update(label + "\0absent\0");
      return true;
    }
    return false;
  }
}

// Capture a bounded, symlink-refusing SHA-256 fingerprint of a verified peer
// admin directory's identity metadata (HEAD, commondir, gitdir, config.worktree,
// reftable; plus objects/refs/config/config.worktree for primary) so Step 6.3
// can confirm unchanged non-standard peers in memory without re-spawning git
// rev-parse while still escalating any mutation.
export function capturePeerAdminFingerprint(
  admin: string,
  common: string,
  monotonic?: () => number,
  deadlineMs?: number,
): string | undefined {
  if (monotonic !== undefined && deadlineMs !== undefined && monotonic() >= deadlineMs)
    return undefined;
  let adminSt: BigIntStats;
  try {
    adminSt = lstatSync(admin, big);
  } catch {
    return undefined;
  }
  if (!adminSt.isDirectory()) return undefined;
  const hash = createHash("sha256");
  hash.update("admin\0" + String(adminSt.dev) + ":" + String(adminSt.ino) + "\0");
  if (admin === common) {
    try {
      const objSt = lstatSync(join(common, "objects"), big);
      if (!objSt.isDirectory()) return undefined;
      hash.update("objects\0" + String(objSt.dev) + ":" + String(objSt.ino) + "\0");
    } catch {
      return undefined;
    }
    if (!hashOptionalAdminDirNative(hash, "refs", join(common, "refs"))) return undefined;
    if (!hashOptionalAdminDirNative(hash, "reftable", join(common, "reftable"))) return undefined;
    if (
      !hashRegularAdminFileNative(hash, "HEAD", join(common, "HEAD"), false, monotonic, deadlineMs)
    )
      return undefined;
    if (
      !hashRegularAdminFileNative(
        hash,
        "config",
        join(common, "config"),
        true,
        monotonic,
        deadlineMs,
      )
    )
      return undefined;
    if (
      !hashOptionalAdminFileNative(
        hash,
        "config.worktree",
        join(common, "config.worktree"),
        monotonic,
        deadlineMs,
      )
    )
      return undefined;
    return hash.digest("hex");
  }
  if (!hashRegularAdminFileNative(hash, "HEAD", join(admin, "HEAD"), false, monotonic, deadlineMs))
    return undefined;
  if (
    !hashRegularAdminFileNative(
      hash,
      "commondir",
      join(admin, "commondir"),
      false,
      monotonic,
      deadlineMs,
    )
  )
    return undefined;
  if (
    !hashRegularAdminFileNative(hash, "gitdir", join(admin, "gitdir"), false, monotonic, deadlineMs)
  )
    return undefined;
  if (
    !hashOptionalAdminFileNative(
      hash,
      "config.worktree",
      join(admin, "config.worktree"),
      monotonic,
      deadlineMs,
    )
  )
    return undefined;
  if (!hashOptionalAdminDirNative(hash, "reftable", join(admin, "reftable"))) return undefined;
  return hash.digest("hex");
}

function ownedNativeDir(st: BigIntStats, myUid: bigint | undefined): boolean {
  return (
    st.isDirectory() && (st.mode & 0o500n) === 0o500n && (myUid === undefined || st.uid === myUid)
  );
}

function ownedNativeFile(st: BigIntStats, myUid: bigint | undefined): boolean {
  return st.isFile() && (myUid === undefined || st.uid === myUid);
}

function strictSingleLineNative(data: Buffer): string | undefined {
  if (data.includes(0) || data.includes(13)) return undefined;
  const raw = data.toString("utf8");
  if (!Buffer.from(raw, "utf8").equals(data)) return undefined;
  const line = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  if (line.length === 0 || line.includes("\n")) return undefined;
  return line;
}

function validHeadRefNative(data: Buffer, oidLen: number): boolean {
  const line = strictSingleLineNative(data);
  if (line === undefined) return false;
  if (line.length === oidLen && /^[0-9a-f]+$/u.test(line)) return true;
  if (!line.startsWith("ref: ")) return false;
  const ref = line.slice(5);
  if (!/^refs\/[A-Za-z0-9._/@+-]+$/u.test(ref)) return false;
  if (
    ref.includes("..") ||
    ref.includes("//") ||
    ref.includes("/.") ||
    ref.includes(".lock/") ||
    ref.includes("@{") ||
    ref.endsWith("/") ||
    ref.endsWith(".") ||
    ref.endsWith(".lock")
  )
    return false;
  return true;
}

function missingNative(path: string): boolean {
  try {
    lstatSync(path, big);
  } catch (error) {
    return errno(error) === "ENOENT";
  }
  return false;
}

function inspectCommonHealthNative(common: string, myUid: bigint | undefined): CommonHealthState {
  const bad: CommonHealthState = { ok: false, stat: undefined, oidLen: 40 };
  try {
    const commonStat = lstatSync(common, big);
    if (!ownedNativeDir(commonStat, myUid)) return bad;
    const objectsStat = lstatSync(common + "/objects", big);
    if (!ownedNativeDir(objectsStat, myUid)) return bad;
    if (!missingNative(common + "/reftable")) return bad;
    const refsStat = lstatSync(common + "/refs", big);
    if (!ownedNativeDir(refsStat, myUid)) return bad;
    const configPath = common + "/config";
    const configStat = lstatSync(configPath, big);
    if (!ownedNativeFile(configStat, myUid)) return bad;
    const configData = readWorkerFile(configPath, configStat, 0);
    if (configData.includes(0)) return bad;
    const configText = configData.toString("utf8");
    if (!Buffer.from(configText, "utf8").equals(configData)) return bad;
    let section = "";
    let oidLen = 40;
    for (const rawLine of configText.split("\n")) {
      const line = rawLine.replace(/\r$/u, "").trimStart();
      if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
      if (line.startsWith("[")) {
        const match = /^\[([A-Za-z0-9-]+)(?:\s+"([^"\\]*)")?\]\s*(?:[#;].*)?$/u.exec(line);
        if (match === null) return bad;
        section = (match[1] ?? "").toLowerCase();
        if (section === "include" || section === "includeif") return bad;
        continue;
      }
      if (section !== "core" && section !== "extensions") continue;
      const eq = line.indexOf("=");
      if (eq <= 0) return bad;
      const key = line.slice(0, eq).trim().toLowerCase();
      let val = line.slice(eq + 1);
      if (val.includes('"') || val.includes("\\")) return bad;
      const comment = val.search(/[#;]/u);
      if (comment >= 0) val = val.slice(0, comment);
      val = val.trim();
      if (section === "core") {
        if (key === "repositoryformatversion") {
          if (val !== "0" && val !== "1") return bad;
        } else if (key === "worktree") {
          return bad;
        }
      } else {
        if (key === "objectformat") {
          const lower = val.toLowerCase();
          if (lower === "sha1") oidLen = 40;
          else if (lower === "sha256") oidLen = 64;
          else return bad;
        } else if (key === "worktreeconfig" || key === "relativeworktrees") {
          const lower = val.toLowerCase();
          if (lower !== "true" && lower !== "false") return bad;
        } else {
          return bad;
        }
      }
    }
    return { ok: true, stat: commonStat, oidLen };
  } catch {
    return bad;
  }
}

function peerFieldsFromNativeStat(st: BigIntStats, dotData: Buffer | undefined): string[] {
  if (st.isFile() && dotData !== undefined) {
    return [
      "file",
      String(st.dev),
      String(st.ino),
      String(Number(st.mode)),
      String(dotData.length),
      dotData.length === 0 ? "-" : dotData.toString("hex"),
    ];
  }
  const status = st.isDirectory() ? "dir" : st.isSymbolicLink() ? "symlink" : "other";
  return [status, String(st.dev), String(st.ino), String(Number(st.mode))];
}

function canFastVerifyNativePeer(
  common: string,
  registered: string,
  physical: string,
  rootStat: BigIntStats,
  checkout: BigIntStats,
  pointerStat: BigIntStats,
  dotData: Buffer | undefined,
  source: string,
  resolved: BigIntStats,
  admin: string,
  headStat: BigIntStats,
  headData: Buffer,
  queries: IdentityQueries,
  state: NativeBatchState,
): boolean {
  try {
    state.commonHealth ??= inspectCommonHealthNative(common, state.myUid);
    const commonInfo = state.commonHealth;
    if (!commonInfo.ok || commonInfo.stat === undefined) return false;
    if (admin === common) return false;
    if (rootStat.isSymbolicLink() || registered !== physical) return false;
    if (!ownedNativeDir(checkout, state.myUid)) return false;
    if (pointerStat.isSymbolicLink() || !ownedNativeFile(pointerStat, state.myUid)) return false;
    if (dotData === undefined) return false;
    const dotLine = strictSingleLineNative(dotData);
    if (dotLine === undefined || !dotLine.startsWith("gitdir: ") || dotLine.length <= 8)
      return false;
    const sourceLstat = lstatSync(source, big);
    if (!ownedNativeDir(sourceLstat, state.myUid) || !sameInode(sourceLstat, resolved))
      return false;
    const adminKey = String(resolved.dev) + ":" + String(resolved.ino);
    if (
      state.seenTargets.has(physical) ||
      state.seenAdminPaths.has(admin) ||
      state.seenAdminIds.has(adminKey)
    )
      return false;
    if (!missingNative(admin + "/config.worktree") || !missingNative(admin + "/reftable"))
      return false;
    if (!ownedNativeFile(headStat, state.myUid) || !validHeadRefNative(headData, commonInfo.oidLen))
      return false;
    const commondirPath = admin + "/commondir";
    const commondirStat = lstatSync(commondirPath, big);
    if (!ownedNativeFile(commondirStat, state.myUid)) return false;
    const commondirLine = strictSingleLineNative(readWorkerFile(commondirPath, commondirStat, 0));
    if (commondirLine === undefined) return false;
    const commondirTarget = commondirLine.startsWith("/")
      ? commondirLine
      : admin + "/" + commondirLine;
    if (absolutePath(queries.realpath(commondirTarget)) !== common) return false;
    if (!sameInode(queries.stat(commondirTarget), commonInfo.stat)) return false;
    const gitdirPath = admin + "/gitdir";
    const gitdirStat = lstatSync(gitdirPath, big);
    if (!ownedNativeFile(gitdirStat, state.myUid)) return false;
    const gitdirLine = strictSingleLineNative(readWorkerFile(gitdirPath, gitdirStat, 0));
    if (gitdirLine === undefined) return false;
    const backTarget = gitdirLine.startsWith("/") ? gitdirLine : admin + "/" + gitdirLine;
    const backLstat = lstatSync(backTarget, big);
    if (!backLstat.isFile() || !sameInode(backLstat, pointerStat)) return false;
    const expectedBack = physical === "/" ? "/.git" : physical + "/.git";
    if (backTarget !== expectedBack && absolutePath(queries.realpath(backTarget)) !== expectedBack)
      return false;
    return true;
  } catch {
    return false;
  }
}

// Keep the Node classifier's order of observations. Only the initial lstat of
// the registered path or its .git can prove absence.
function classifyNative(
  arg: string,
  common: string,
  program: string,
  deadline: number,
  callBudgetMs: number,
  queries: IdentityQueries,
  state: NativeBatchState,
): NativeClassifyResult {
  const fastPeer = arg.startsWith("p:");
  const hex = fastPeer ? arg.slice(2) : arg;
  let target: string | undefined;
  try {
    // scriptc file APIs require paths that round-trip through UTF-8.
    const registered = decodePath(hex);
    const root = absence(registered);
    if (typeof root === "string") {
      return {
        answer: ["ABSENT", "ROOT", root, "-"],
        peer: root === "ENOENT" ? ["missing"] : ["error", root],
        fp: undefined,
      };
    }
    const checkout = root.isSymbolicLink() ? queries.stat(registered) : root;
    checkIdentity(checkout.isDirectory());
    const physical = absolutePath(queries.realpath(registered));
    checkIdentity(sameInode(checkout, queries.stat(physical)));
    target = physical;
    const dot = registered === "/" ? "/.git" : registered + "/.git";
    const pointer = absence(dot);
    checkIdentity(sameInode(checkout, queries.stat(registered)));
    if (typeof pointer === "string") {
      unclaimed(physical);
      unclaimed(registered);
      return {
        answer: ["ABSENT", "DOT", pointer, pathHex(physical)],
        peer: pointer === "ENOENT" ? ["missing"] : ["error", pointer],
        fp: undefined,
      };
    }
    const kind = pointer.isSymbolicLink() ? queries.stat(dot) : pointer;
    let source = dot;
    let dotData: Buffer | undefined;
    if (!kind.isDirectory()) {
      dotData = readWorkerFile(dot, kind, 0);
      const path = gitfilePath(dotData);
      source = path.startsWith("/") ? path : physical + "/" + path;
    }
    const resolved = queries.stat(source);
    checkIdentity(resolved.isDirectory());
    const admin = absolutePath(queries.realpath(source));
    checkIdentity(sameInode(resolved, queries.stat(admin)));
    const prefix = common + "/worktrees/";
    const name = admin.slice(prefix.length);
    checkIdentity(
      admin === common ||
        (admin.startsWith(prefix) &&
          name !== "" &&
          name !== "." &&
          name !== ".." &&
          !name.includes("/")),
    );
    const nowMs = () => performance.now();
    const fpBefore = state.capturePeerGit
      ? capturePeerAdminFingerprint(admin, common, nowMs, deadline)
      : undefined;
    const head = admin + "/HEAD";
    const headStat = lstatSync(head, big);
    checkIdentity(headStat.size > 0n);
    const headData = readWorkerFile(head, headStat, 0);
    const fastVerified =
      fastPeer &&
      canFastVerifyNativePeer(
        common,
        registered,
        physical,
        root,
        checkout,
        pointer,
        pointer.isSymbolicLink() ? undefined : dotData,
        source,
        resolved,
        admin,
        headStat,
        headData,
        queries,
        state,
      );
    if (!fastVerified) {
      const remaining = Math.floor(deadline - performance.now());
      const left = Math.min(callBudgetMs, remaining);
      const output = left > 0 ? queries.gitAdmin(program, physical, left) : undefined;
      if (output === undefined)
        return { answer: ["TIMEOUT", pathHex(physical)], peer: undefined, fp: undefined };
      const reported = absolutePath(output);
      checkIdentity(absolutePath(queries.realpath(reported)) === admin);
      checkIdentity(sameInode(resolved, queries.stat(reported)));
    }
    const current = queries.stat(dot);
    checkIdentity(kind.isDirectory() ? sameInode(kind, current) : unchanged(kind, current));
    checkIdentity(sameInode(resolved, queries.stat(source)));
    checkIdentity(sameInode(checkout, queries.stat(registered)));
    const fpAfter =
      state.capturePeerGit && fpBefore !== undefined
        ? capturePeerAdminFingerprint(admin, common, nowMs, deadline)
        : undefined;
    const fp = fpBefore !== undefined && fpAfter === fpBefore ? fpBefore : undefined;
    state.seenTargets.add(physical);
    state.seenAdminPaths.add(admin);
    state.seenAdminIds.add(String(resolved.dev) + ":" + String(resolved.ino));
    return {
      answer: [
        "FOUND",
        pathHex(physical),
        pathHex(admin),
        String(resolved.dev),
        String(resolved.ino),
      ],
      peer: state.capturePeerGit
        ? peerFieldsFromNativeStat(pointer, pointer.isSymbolicLink() ? undefined : dotData)
        : undefined,
      fp,
    };
  } catch {
    return {
      answer: ["UNKNOWN", target === undefined ? "-" : pathHex(target)],
      peer: undefined,
      fp: undefined,
    };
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
  [git = "", root = "", ...rest]: string[],
  queries: IdentityQueries,
): void {
  const startMs = performance.now();
  const program = decodePath(git);
  const common = decodePath(root);
  let capturePeerGit = false;
  let budgetMs = 1500;
  let callBudgetMs = 1500;
  let argIndex = 0;
  while (argIndex < rest.length) {
    const token = rest[argIndex];
    if (token === "peer-git") {
      capturePeerGit = true;
      argIndex++;
    } else if (token !== undefined && /^budget:[1-9][0-9]*$/u.test(token)) {
      const parsedBudget = Number(token.slice(7));
      checkIdentity(
        Number.isSafeInteger(parsedBudget) && parsedBudget >= 1 && parsedBudget <= 600_000,
      );
      budgetMs = parsedBudget;
      argIndex++;
    } else if (token !== undefined && /^call:[1-9][0-9]*$/u.test(token)) {
      const parsedCall = Number(token.slice(5));
      checkIdentity(Number.isSafeInteger(parsedCall) && parsedCall >= 1 && parsedCall <= 60_000);
      callBudgetMs = parsedCall;
      argIndex++;
    } else {
      break;
    }
  }
  const deadline = startMs + budgetMs;
  const paths = rest.slice(argIndex);
  const rawUid = process.getuid?.();
  const state: NativeBatchState = {
    capturePeerGit,
    myUid: rawUid === undefined ? undefined : BigInt(rawUid),
    commonHealth: undefined,
    seenTargets: new Set<string>(),
    seenAdminPaths: new Set<string>(),
    seenAdminIds: new Set<string>(),
  };
  let count = 0;
  for (const path of paths) {
    writeRecord("SR1 BEGIN " + count + "\n");
    const { answer, peer, fp } = classifyNative(
      path,
      common,
      program,
      deadline,
      callBudgetMs,
      queries,
      state,
    );
    const [kind = "UNKNOWN", ...fields] = answer;
    writeRecord(["SR1", kind, String(count), ...fields].join(" ") + "\n");
    if (capturePeerGit && peer !== undefined)
      writeRecord(["SR1", "PEER", String(count), ...peer].join(" ") + "\n");
    if (capturePeerGit && fp !== undefined)
      writeRecord(["SR1", "FP", String(count), fp].join(" ") + "\n");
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
