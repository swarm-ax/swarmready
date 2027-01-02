import { closeSync, openSync, readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { dirname } from "node:path";

import { scanTool } from "./git.ts";
import { readExportTable } from "./mount-exports.ts";
import {
  lexical,
  parseMounts,
  mountMatcher,
  withLinuxProcessEvidence,
  type LinuxProcessEvidence,
  type Match,
  type Table,
} from "./mounts.ts";
import type { LinuxProcessVisibility, View } from "./observation.ts";

interface Identity {
  dev: bigint;
  ino: bigint;
}
interface Proc {
  read: (path: string) => string;
  list: (path: string) => string[];
  link: (path: string) => string;
  stat: (path: string) => Identity;
  readTable?: typeof readExportTable;
  directory?: (path: string) => boolean;
  privatePath?: (target: string) => boolean;
  // The kernel's ID for the mount that holds path, from fdinfo.
  mount?: (path: string) => string;
  // A symlink's text, or undefined for any other existing file.
  symlink?: (path: string) => string | undefined;
}
function privatePath(target: string) {
  const owner = statSync(target).uid;
  for (let path = target; path !== "/"; path = dirname(path)) {
    const s = statSync(path);
    if (s.uid !== owner || (s.mode & 0o011) !== 0) continue;
    const acl = scanTool("getfacl", ["-cp", "--", path], 2000);
    if (/^user::[rwx-]{3}\ngroup::[rwx-]{3}\nother::[rwx-]{3}\n+$/u.test(acl.output)) return true;
  }
  return false;
}
// Keep procfs names byte-for-byte for matching. Native stat requires a string.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function native(path: string) {
  return /[\u0080-\u00ff]/u.test(path) ? utf8.decode(Buffer.from(path, "latin1")) : path;
}
// O_PATH opens without read permission and without calling into FUSE.
const pathOnly = 0o10000000;
export function mountOf(path: string): string {
  const fd = openSync(native(path), pathOnly);
  try {
    const id = /^mnt_id:\s*(\d+)$/mu.exec(readFileSync("/proc/self/fdinfo/" + fd, "latin1"))?.[1];
    if (id === undefined) throw new Error("Missing mount ID");
    return id;
  } finally {
    closeSync(fd);
  }
}
const proc: Proc = {
  read: (path) => readFileSync(path, "latin1"),
  list: (path) => readdirSync(path),
  link: (path) => readlinkSync(path, { encoding: "buffer" }).toString("latin1"),
  stat: (path) => {
    const s = statSync(native(path), { bigint: true });
    return { dev: s.dev, ino: s.ino };
  },
  privatePath,
  readTable: readExportTable,
  directory: (path) => statSync(native(path)).isDirectory(),
  mount: mountOf,
  symlink: (path) => {
    try {
      return readlinkSync(native(path), { encoding: "buffer" }).toString("latin1");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EINVAL") return undefined;
      throw error;
    }
  },
};
function fullView(fs: Proc, pids: string[], info: string): boolean {
  try {
    const self = String(process.pid);
    if (!pids.includes(self) || !pids.includes("1")) return false;
    const status = fs
      .read("/proc/self/status")
      .split("\n")
      .find((line) => line.startsWith("NSpid:"));
    if (status?.slice(6).trim() !== self) return false;
    // A private procfs can report only the innermost PID. Check Linux's reserved
    // PROC_PID_INIT_INO as well, even when a container has its own PID 1.
    if (fs.link("/proc/self/ns/pid") !== "pid:[4026531836]") return false;
    const mounts = info.split("\n").filter((line) => line.split(" ")[4] === "/proc");
    return (
      mounts.length === 1 &&
      mounts.every(
        (line) =>
          line.includes(" - proc ") &&
          !line
            .split(/[ ,]/u)
            .some(
              (option) =>
                option === "subset=pid" ||
                (option.startsWith("hidepid=") &&
                  option !== "hidepid=off" &&
                  option !== "hidepid=0"),
            ),
      )
    );
  } catch {
    return false;
  }
}
const deleted = " (deleted)";
function nonPath(name: string) {
  return (
    !name.startsWith("/") ||
    /^\/(?:memfd:|dmabuf:|(?:SYSV[0-9a-fA-F]{8}|dev\/zero|drm mm object|anon_hugepage|\[aio\]|secretmem) \(deleted\)$)/u.test(
      name,
    )
  );
}
function code(error: unknown) {
  return (error as NodeJS.ErrnoException).code ?? "";
}
function gone(error: unknown) {
  return ["ENOENT", "ESRCH", "EINVAL"].includes(code(error));
}
function same(a: Identity, b: Identity) {
  return a.dev === b.dev && a.ino === b.ino;
}
const deniedRoot = Symbol("denied procfs root");
type RootPrefix = string | typeof deniedRoot | undefined;
type CanonicalCache = Map<string, string | symbol | undefined | null>;

function rootIsDenied(fs: Proc, dir: string): boolean {
  try {
    fs.symlink?.(dir + "/root/.");
    return false;
  } catch (error) {
    return code(error) === "EACCES" || code(error) === "EPERM";
  }
}

// Follow links one component at a time below a namespace root. Opening a path
// through /proc/PID/root resolves an absolute link against the inspector's root.
function canonical(
  fs: Proc,
  cache: CanonicalCache,
  prefix: RootPrefix,
  path: string,
  cacheDenial = false,
): string | null {
  const read = fs.symlink;
  if (read === undefined || prefix === undefined) return lexical(path);
  const parts = path.split("/");
  let done = "",
    links = 0;
  while (parts.length) {
    const part = parts.shift() ?? "";
    if (part === "" || part === ".") continue;
    if (part === "..") {
      done = done.slice(0, done.lastIndexOf("/"));
      continue;
    }
    const next = done + "/" + part;
    if (prefix === deniedRoot) return lexical([next, ...parts].join("/"));
    const key = prefix + next;
    let target = cache.get(key);
    if (!cache.has(key))
      try {
        target = read(key);
        cache.set(key, target);
      } catch (error) {
        // Without search permission, compare the text as written.
        if (code(error) === "EACCES" || code(error) === "EPERM") {
          if (cacheDenial) cache.set(key, deniedRoot);
          return lexical([next, ...parts].join("/"));
        }
        if (code(error) === "ENOENT") {
          // The mount may retain the original object even if the name returns.
          try {
            read(key);
          } catch {
            /* Either result leaves the first lookup uncertain. */
          }
        }
        cache.set(key, null);
        return null;
      }
    if (target === deniedRoot || typeof target === "symbol")
      return lexical([next, ...parts].join("/"));
    if (target === null) return null;
    if (target === undefined) {
      done = next;
      continue;
    }
    if (++links > 40) return null;
    if (target.startsWith("/")) done = "";
    parts.unshift(...target.split("/"));
  }
  return done || "/";
}
export function canonicalPath(path: string, cache?: CanonicalCache): string {
  const raw = Buffer.from(path).toString("latin1");
  return canonical(proc, cache ?? new Map(), "", raw) ?? lexical(raw) ?? raw;
}
const pfExiting = 0x4;
interface TaskStat {
  state: string;
  flags: number;
  threads: number;
  start: string;
}
type TaskLiveness = "live" | "exiting" | "exited" | "reused" | "surviving-threads" | "unreadable";

function parseTaskStat(raw: string): TaskStat | undefined {
  const end = raw.lastIndexOf(") ");
  if (end < 0) return undefined;
  const fields = raw
    .slice(end + 2)
    .trim()
    .split(/\s+/u);
  const state = fields[0];
  const flagsRaw = fields[6];
  const threadsRaw = fields[17];
  const start = fields[19];
  if (
    state === undefined ||
    state.length !== 1 ||
    flagsRaw === undefined ||
    !/^\d+$/u.test(flagsRaw) ||
    threadsRaw === undefined ||
    !/^\d+$/u.test(threadsRaw) ||
    start === undefined ||
    !/^\d+$/u.test(start)
  )
    return undefined;
  return { state, flags: Number(flagsRaw), threads: Number(threadsRaw), start };
}

function isDeadState(state: string): boolean {
  return state === "Z" || state === "X" || state === "x";
}

function classifyTask(
  fs: Proc,
  dir: string,
  expectedStart: string,
  requireWholeProcessDead: boolean,
  allowPfExiting = false,
): TaskLiveness {
  let raw: string;
  try {
    raw = fs.read(dir + "/stat");
  } catch (error) {
    if (!gone(error)) return "unreadable";
    if (!requireWholeProcessDead) return "exited";
    const base = dir.split("/task/")[0] ?? dir;
    if (dir === base) return "exited";
    let tids: string[];
    try {
      tids = fs.list(base + "/task");
    } catch (taskError) {
      return gone(taskError) ? "exited" : "unreadable";
    }
    if (tids.length === 0) return "exited";
    const pid = base.slice("/proc/".length);
    if (tids.length === 1 && tids[0] === pid) {
      let leaderRaw: string;
      try {
        leaderRaw = fs.read(base + "/stat");
      } catch (leaderError) {
        return gone(leaderError) ? "exited" : "unreadable";
      }
      const leaderStat = parseTaskStat(leaderRaw);
      if (leaderStat === undefined) return "unreadable";
      if (isDeadState(leaderStat.state) && leaderStat.threads === 1) return "exited";
    }
    return "surviving-threads";
  }
  const stat = parseTaskStat(raw);
  if (stat === undefined) return "unreadable";
  if (stat.start !== expectedStart) return "reused";
  if (isDeadState(stat.state) || (allowPfExiting && (stat.flags & pfExiting) !== 0))
    return !requireWholeProcessDead || stat.threads === 1 ? "exited" : "surviving-threads";
  if ((stat.flags & pfExiting) !== 0) return "exiting";
  return "live";
}
interface Reader {
  dir: string;
  root: string;
  start: bigint;
}
interface Task {
  dir: string;
  root: string;
  ns: string;
  start: string;
  files: boolean;
  cwd: string;
  links?: { cwd: Identity; root: Identity };
}
interface Permission {
  other: boolean;
  name: string;
  userService: boolean;
}
interface UnreadableTask {
  start: string;
  files: boolean;
}
interface ProofSnapshot {
  dir: string;
  raw: string;
  start: string;
  files: boolean;
  denied: boolean;
}
interface ScanOptions {
  visibility?: LinuxProcessVisibility;
  containerInspectionComplete?: boolean;
  retryBudgetMs?: number;
}

const defaults = ["ssh-agent", "gpg-agent", "sshd-session", "systemd", "(sd-pam)"];
function permission(fs: Proc, dir: string): Permission {
  const status = fs.read(dir + "/status");
  const uid = /^Uid:\s*(\d+)/mu.exec(status)?.[1];
  const name = /^Name:\s*([^\n]+)/mu.exec(status)?.[1];
  if (uid === undefined || name === undefined) throw new Error("Unknown process owner");
  return {
    other: uid !== String(process.getuid?.()),
    name,
    userService:
      name === "systemd" &&
      fs
        .read(dir + "/cmdline")
        .split("\0")
        .includes("--user"),
  };
}
function scan(fs: Proc, inspector: number | undefined, options: ScanOptions) {
  const pids = fs.list("/proc");
  const info = fs.read("/proc/self/mountinfo");
  const own = parseMounts(info);
  const scanState: { incompleteReason?: string; changedReason?: string } = {};
  function markIncomplete(tag: string) {
    scanState.incompleteReason ??= tag;
  }
  function markChanged(tag: string) {
    scanState.changedReason ??= tag;
  }
  if (!fullView(fs, pids, info) || !own.some((m) => m.point === "/"))
    markIncomplete("procfs-incomplete");
  // A chrooted inspector sees only part of its namespace.
  try {
    if (!same(fs.stat("/proc/1/root"), fs.stat("/"))) markIncomplete("inspector-chrooted");
  } catch {
    // Without privileges PID 1 is an unreadable process and keeps the checkout.
  }
  // A chrooted reader sees only part of its namespace. Prefer a live task at /.
  const readers = new Map<string, Reader>();
  const self = fs.link("/proc/self/ns/mnt");
  readers.set(self, { dir: "/proc/self", root: "/", start: 0n });
  const tasks: Task[] = [];
  const denied = new Map<string, Permission>();
  const paths = new Set<string>();
  let unverified = false;
  const mismatchedDevices = new Set<bigint>();
  const namespaces = new Map<string, Table>([[self, own]]);
  const tables: Table[] = [own];
  // Where to follow links for each table. A chrooted reader's table uses text only.
  const prefixes: (string | undefined)[] = [""];
  const snapshots = new Map<string, string>([["/proc/self/mountinfo", info]]);
  const scoped = options.visibility === "same-uid-visible";
  const unreadable = new Map<string, Map<string, UnreadableTask>>();
  const processStarts = new Map<string, string>();
  const proofSnapshots = new Map<string, ProofSnapshot>();
  let otherUidSkipped = 0;
  function checkStart(dir: string, expected: string, requireWholeProcessDead = false): boolean {
    const status = classifyTask(fs, dir, expected, requireWholeProcessDead);
    if (status === "exited") return false;
    if (status === "reused") markChanged("task-pid-reused");
    else if (status === "surviving-threads") markChanged("task-files-surviving-threads");
    else if (status === "unreadable") markIncomplete("task-stat-unreadable");
    return true;
  }
  function dropUnreadable(dir: string) {
    const base = dir.split("/task/")[0] ?? dir;
    const dirs = unreadable.get(base);
    dirs?.delete(dir);
    if (dirs !== undefined && dirs.size === 0) unreadable.delete(base);
  }
  function failure(
    dir: string,
    error: unknown,
    expectedNs: string | undefined,
    expectedStart: string,
    files: boolean,
  ): boolean {
    if (gone(error)) return false;
    const errCode = code(error);
    if (errCode !== "EACCES" && errCode !== "EPERM") {
      markIncomplete("proc-read-error");
      return false;
    }
    const status = classifyTask(fs, dir, expectedStart, files);
    if (status === "exited") return false;
    if (status === "surviving-threads") {
      markChanged("task-files-surviving-threads");
      return false;
    }
    if (status === "reused") {
      if (scoped) markChanged("denied-task-pid-reused");
      else markIncomplete("denied-task-pid-reused");
      return false;
    }
    if (status === "unreadable") {
      markIncomplete("denied-task-stat-unreadable");
      return false;
    }
    let nsGone = false;
    try {
      if (expectedNs !== undefined) {
        let currentNs: string;
        try {
          currentNs = fs.link(dir + "/ns/mnt");
        } catch (nsErr) {
          if (gone(nsErr)) nsGone = true;
          throw nsErr;
        }
        if (currentNs !== expectedNs) {
          if (scoped) {
            const base = dir.split("/task/")[0] ?? dir;
            const dirs = unreadable.get(base) ?? new Map<string, UnreadableTask>();
            const prev = dirs.get(dir);
            dirs.set(dir, { start: expectedStart, files: files || prev?.files === true });
            unreadable.set(base, dirs);
            markChanged("denied-task-ns-changed");
            return true;
          }
          if (!denied.has(dir)) denied.set(dir, permission(fs, dir));
          markIncomplete("denied-task-ns-changed");
          return false;
        }
      }
      if (status === "exiting") {
        markChanged("task-exiting");
        return false;
      }
      if (scoped) {
        const base = dir.split("/task/")[0] ?? dir;
        const dirs = unreadable.get(base) ?? new Map<string, UnreadableTask>();
        const prev = dirs.get(dir);
        dirs.set(dir, { start: expectedStart, files: files || prev?.files === true });
        unreadable.set(base, dirs);
        return true;
      }
      if (!denied.has(dir)) denied.set(dir, permission(fs, dir));
      const recheck = classifyTask(fs, dir, expectedStart, files);
      if (recheck === "exited") {
        denied.delete(dir);
        return false;
      }
      if (recheck === "exiting") {
        denied.delete(dir);
        markChanged("task-exiting");
        return false;
      }
      if (recheck === "surviving-threads") {
        denied.delete(dir);
        markChanged("task-files-surviving-threads");
        return false;
      }
      if (recheck === "reused") {
        markIncomplete("denied-task-pid-reused");
        return false;
      }
      if (recheck === "unreadable") {
        markIncomplete("denied-task-stat-unreadable");
        return false;
      }
      return true;
    } catch (err) {
      if (gone(err)) {
        const after = classifyTask(fs, dir, expectedStart, files, nsGone);
        if (after === "exited") {
          if (scoped) dropUnreadable(dir);
          else denied.delete(dir);
          return false;
        }
        if (after === "surviving-threads") {
          if (scoped) dropUnreadable(dir);
          else denied.delete(dir);
          markChanged("task-files-surviving-threads");
          return false;
        }
        if (after === "reused") {
          if (scoped) markChanged("denied-task-pid-reused");
          else markIncomplete("denied-task-pid-reused");
          return false;
        }
        markIncomplete("denied-task-ns-gone");
        return false;
      }
      markIncomplete("denied-task-verify-failed");
      return false;
    }
  }
  for (const pid of pids) {
    const number = Number(pid);
    if (!/^\d+$/u.test(pid) || number === process.pid || number === inspector) continue;
    const base = "/proc/" + pid;
    if (scoped) {
      try {
        const baseStat = parseTaskStat(fs.read(base + "/stat"));
        const status = fs.read(base + "/status");
        const uids = /^Uid:[ \t]*(\d+(?:[ \t]+\d+)*)[ \t]*$/mu.exec(status)?.[1]?.split(/[ \t]+/u);
        const selfUid = process.getuid?.();
        if (uids === undefined || selfUid === undefined || baseStat === undefined) {
          markIncomplete("process-stat-unreadable");
          continue;
        }
        if (!uids.includes(String(selfUid))) {
          otherUidSkipped++;
          checkStart(base, baseStat.start);
          continue;
        }
        processStarts.set(base, baseStat.start);
      } catch (error) {
        if (!gone(error)) markIncomplete("process-stat-unreadable");
        continue;
      }
    }
    let tids: string[];
    try {
      tids = fs.list(base + "/task");
    } catch (error) {
      const start = processStarts.get(base);
      if (start !== undefined) failure(base, error, undefined, start, true);
      else if (!gone(error)) markIncomplete("task-list-unreadable");
      continue;
    }
    let live = false;
    let leader: { ns: string; cwd: Identity; root: Identity } | undefined;
    for (const tid of [pid, ...tids.filter((t) => t !== pid)]) {
      if (tid === pid && !tids.includes(pid)) continue;
      const dir = base + "/task/" + tid;
      let taskStat: TaskStat | undefined;
      try {
        taskStat = parseTaskStat(fs.read(dir + "/stat"));
      } catch (error) {
        if (gone(error)) continue;
        markIncomplete("task-stat-unreadable");
        break;
      }
      if (taskStat === undefined) {
        markIncomplete("task-stat-invalid");
        break;
      }
      if (isDeadState(taskStat.state)) continue;
      const start = taskStat.start;
      let ns: string;
      try {
        ns = fs.link(dir + "/ns/mnt");
      } catch (error) {
        if (scoped) {
          // Keep live=false so the first readable sibling worker still gets files=true.
          failure(dir, error, undefined, start, tid === pid || !live);
          continue;
        }
        if (!gone(error)) {
          markIncomplete("task-ns-unreadable");
          break;
        }
        continue;
      }
      try {
        // Threads usually share the leader's fs_struct. Skip one only when both
        // links name the leader's objects; the same text can name a detached directory.
        if (
          leader !== undefined &&
          ns === leader.ns &&
          same(fs.stat(dir + "/cwd"), leader.cwd) &&
          same(fs.stat(dir + "/root"), leader.root)
        )
          continue;
        const root = fs.link(dir + "/root");
        const cwd = fs.link(dir + "/cwd");
        const task: Task = { dir, cwd, root, ns, start, files: tid === pid || !live };
        tasks.push(task);
        const startTick = BigInt(start);
        const previous = readers.get(ns);
        if (
          !previous ||
          (previous.root !== "/" && root === "/") ||
          (previous.root === root && startTick < previous.start)
        )
          readers.set(ns, { dir, root, start: startTick });
        if (scoped) live = true;
        if (tid !== pid) continue;
        live = true;
        try {
          task.links = { cwd: fs.stat(dir + "/cwd"), root: fs.stat(dir + "/root") };
          leader = { ns, ...task.links };
        } catch {
          // Inspection retries the links and records the failure.
        }
      } catch (error) {
        const liveDenied = failure(dir, error, ns, start, tid === pid || !live);
        if (liveDenied) {
          if (!scoped && readers.get(ns)?.root !== "/")
            markIncomplete("foreign-ns-root-unreadable");
          // Threads share the leader's credentials. The process is already recorded as unreadable.
          if (!scoped && tid === pid) break;
        }
      }
    }
  }
  for (const [ns, reader] of Array.from(readers)) {
    if (ns === self) continue;
    // A chrooted reader omits mounts outside its root and never gives full coverage.
    if (reader.root !== "/") markIncomplete("foreign-ns-chrooted");
    const path = reader.dir + "/mountinfo";
    try {
      const raw = fs.read(path);
      const table = parseMounts(raw, reader.root);
      tables.push(table);
      namespaces.set(ns, table);
      prefixes.push(reader.root === "/" ? reader.dir + "/root" : undefined);
      snapshots.set(path, raw);
    } catch (error) {
      if (gone(error)) markChanged("foreign-ns-reader-exited");
      else markIncomplete("foreign-mountinfo-unreadable");
    }
  }
  function add(name: string) {
    if (nonPath(name)) return;
    paths.add(name);
    if (name.endsWith(deleted)) paths.add(name.slice(0, -deleted.length));
  }
  // Inherited descriptors can still use the inspector's coordinates after pivot_root.
  // Detached mounts can have plausible names in neither root. Compare magic links
  // and retry once before marking that device uncertain.
  const resolved = new Map<string, Identity>();
  function inspect(
    dir: string,
    ns: string,
    start: string,
    files: boolean,
    link: string,
    first?: string,
    known?: Identity,
  ) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        let path = attempt === 0 && first !== undefined ? first : fs.link(link);
        if (nonPath(path)) return;
        add(path);
        if (path.endsWith(deleted)) return;
        let ref: Identity;
        try {
          ref = attempt === 0 && known !== undefined ? known : fs.stat(link);
        } catch (error) {
          if (gone(error)) {
            if (attempt === 0) continue;
            if (link.includes("/fd/") && code(error) !== "EINVAL") {
              let nextPath: string;
              try {
                nextPath = fs.link(link);
              } catch (linkError) {
                const linkCode = code(linkError);
                if (linkCode === "ENOENT" || linkCode === "ESRCH") return;
                if (linkCode === "EINVAL") {
                  markIncomplete("inspect-fd-stat-gone");
                  return;
                }
                failure(dir, linkError, ns, start, files);
                return;
              }
              if (nonPath(nextPath)) return;
              add(nextPath);
              if (nextPath.endsWith(deleted)) return;
              path = nextPath;
              try {
                ref = fs.stat(link);
              } catch (statError) {
                const statCode = code(statError);
                if (statCode === "ENOENT" || statCode === "ESRCH") {
                  try {
                    fs.link(link);
                    markIncomplete("inspect-fd-stat-gone");
                  } catch (probeError) {
                    const probeCode = code(probeError);
                    if (probeCode === "ENOENT" || probeCode === "ESRCH") return;
                    if (probeCode === "EINVAL") {
                      markIncomplete("inspect-fd-stat-gone");
                      return;
                    }
                    failure(dir, probeError, ns, start, files);
                  }
                  return;
                }
                if (statCode === "EINVAL") {
                  markIncomplete("inspect-fd-stat-gone");
                  return;
                }
                failure(dir, statError, ns, start, files);
                return;
              }
            } else {
              const status = classifyTask(fs, dir, start, files);
              if (status === "exited") return;
              if (status === "reused") {
                markChanged("task-pid-reused");
                return;
              }
              if (status === "surviving-threads") {
                markChanged("task-files-surviving-threads");
                return;
              }
              markIncomplete("inspect-link-stat-gone");
              return;
            }
          } else {
            throw error;
          }
        }
        let resolvedName = false;
        for (const candidate of [path, dir + "/root" + path]) {
          try {
            const found =
              (attempt === 0 ? resolved.get(candidate) : undefined) ?? fs.stat(candidate);
            resolvedName = true;
            if (candidate === path) resolved.set(path, found);
            if (found.dev === ref.dev && found.ino === ref.ino) return;
          } catch {
            continue;
          }
        }
        if (attempt === 1) {
          // Sources without mount IDs can still separate a resolved identity
          // mismatch by device. A missing path always requires mount proof.
          if (resolvedName && fs.mount === undefined) {
            mismatchedDevices.add(ref.dev);
            return;
          }
          // A vanished pseudo-file is harmless only on the task's attached mount.
          // Decode Linux dev_t from the magic link, never the missing pathname.
          const major = ((ref.dev >> 8n) & 0xfffn) | ((ref.dev >> 32n) & 0xfffff000n);
          const minor = (ref.dev & 0xffn) | ((ref.dev >> 12n) & 0xffffff00n);
          try {
            const id = fs.mount?.(link);
            const mount = namespaces
              .get(ns)
              ?.find((m) => m.id === id && m.device === major + ":" + minor);
            if (!mount || !["proc", "sysfs", "cgroup2", "devpts", "mqueue"].includes(mount.type))
              unverified = true;
          } catch {
            unverified = true;
          }
        }
      } catch (error) {
        if (!gone(error)) failure(dir, error, ns, start, files);
        return;
      }
    }
  }
  for (const { dir, root, cwd, ns, start, files, links } of tasks) {
    inspect(dir, ns, start, files, dir + "/root", root, links?.root);
    inspect(dir, ns, start, files, dir + "/cwd", cwd, links?.cwd);
    if (!files) continue;
    inspect(dir, ns, start, true, dir + "/exe");
    try {
      for (const fd of fs.list(dir + "/fd")) inspect(dir, ns, start, true, dir + "/fd/" + fd);
    } catch (error) {
      failure(dir, error, ns, start, true);
    }
    try {
      for (const line of fs.read(dir + "/maps").split("\n")) {
        const at = line.indexOf(" /");
        if (at < 0) continue;
        const path = line.slice(at + 1);
        add(path);
        if (path.includes("\\012")) add(path.replaceAll("\\012", "\n"));
      }
    } catch (error) {
      failure(dir, error, ns, start, true);
    }
  }
  for (const { dir, ns, start, files } of tasks) {
    const status = classifyTask(fs, dir, start, files);
    if (status === "exited") continue;
    if (status === "reused") {
      markChanged("task-pid-reused");
      continue;
    }
    if (status === "surviving-threads") {
      markChanged("task-files-surviving-threads");
      continue;
    }
    if (status === "unreadable") {
      markIncomplete("task-recheck-stat-unreadable");
      continue;
    }
    try {
      if (fs.link(dir + "/ns/mnt") !== ns) markChanged("task-ns-changed");
    } catch (error) {
      if (!gone(error)) {
        markIncomplete("task-ns-recheck-unreadable");
      } else {
        const after = classifyTask(fs, dir, start, files, true);
        if (after === "exited") continue;
        if (after === "reused") markChanged("task-pid-reused");
        else if (after === "surviving-threads") markChanged("task-files-surviving-threads");
        else markIncomplete("task-ns-gone-while-live");
      }
    }
  }
  const cache: CanonicalCache = new Map();
  const proofTablesByRaw = new Map<string, { table: Table; id: number }>();
  const proofMatchers = new Map<string, ReturnType<typeof mountMatcher>>();
  function exception(base: string, dirs: Map<string, UnreadableTask>) {
    const liveDirs = Array.from(dirs).filter(([dir, entry]) =>
      checkStart(dir, entry.start, entry.files),
    );
    if (liveDirs.length === 0) return { exited: true };
    try {
      const status = fs.read(base + "/status");
      const pids = /^NSpid:[ \t]+(\d+(?:[ \t]+\d+)*)[ \t]*$/mu.exec(status)?.[1]?.split(/[ \t]+/u);
      if (pids?.[0] !== base.slice("/proc/".length)) return {};
      if (pids.length === 1) return { host: permission(fs, base) };
      if (options.containerInspectionComplete !== true) return {};
      const proofTables = [own];
      const roots: RootPrefix[] = [""];
      const key: [number, string | undefined][] = [];
      const seen = new Set<string>();
      for (const [dir, entry] of liveDirs) {
        const file = dir + "/mountinfo";
        let raw: string;
        try {
          raw = snapshots.get(file) ?? fs.read(file);
        } catch (error) {
          if (gone(error) && !checkStart(dir, entry.start, entry.files)) continue;
          throw error;
        }
        // Threads can change namespace or root independently. Recheck every
        // source even when the first snapshots have identical bytes.
        const snapshot: ProofSnapshot = {
          dir,
          raw,
          start: entry.start,
          files: entry.files,
          denied: false,
        };
        proofSnapshots.set(file, snapshot);
        if (seen.has(raw)) continue;
        seen.add(raw);
        let proof = proofTablesByRaw.get(raw);
        if (proof === undefined) {
          const table = parseMounts(raw);
          if (!table.some((mount) => mount.point === "/")) throw new Error("Missing mount root");
          proof = { table, id: proofTablesByRaw.size };
          proofTablesByRaw.set(raw, proof);
        }
        // Probe traversal through the magic link itself. Denial on this prefix
        // also blocks each lookup below it, so reuse canonical's lexical fallback.
        snapshot.denied = fs.symlink !== undefined && rootIsDenied(fs, dir);
        const root = snapshot.denied || fs.symlink === undefined ? undefined : dir + "/root";
        roots.push(snapshot.denied ? deniedRoot : root);
        proofTables.push(proof.table);
        key.push([proof.id, root]);
      }
      if (proofTables.length === 1) return { exited: true };
      // Keep all tables in a process's proof together: stacked mounts can
      // connect devices across tables. Readable roots require their own resolver.
      const signature = JSON.stringify(key);
      let mounts = proofMatchers.get(signature);
      if (mounts === undefined) {
        mounts = mountMatcher(
          proofTables,
          new Set(["/"]),
          (path, index) => canonical(fs, cache, roots[index], path, true),
          {
            foreignExposureOnly: true,
            directory: (path, index) => (index === 0 ? (fs.directory?.(path) ?? true) : null),
          },
        );
        proofMatchers.set(signature, mounts);
      }
      return { mounts };
    } catch (error) {
      if (
        gone(error) &&
        liveDirs.every(([dir, entry]) => !checkStart(dir, entry.start, entry.files))
      )
        return { exited: true };
      return {};
    }
  }
  const exceptions = Array.from(unreadable).map(([base, dirs]) => exception(base, dirs));
  for (const [file, raw] of Array.from(snapshots)) {
    if (proofSnapshots.has(file)) continue;
    try {
      if (fs.read(file) !== raw) markChanged("mountinfo-snapshot-changed");
    } catch {
      markChanged("mountinfo-snapshot-changed");
    }
  }
  for (const [base, start] of Array.from(processStarts)) {
    checkStart(base, start);
  }
  for (const [file, { dir, raw, start, files, denied }] of Array.from(proofSnapshots)) {
    try {
      if (fs.read(file) !== raw) markChanged("proof-mountinfo-changed");
      if (denied && !rootIsDenied(fs, dir) && checkStart(dir, start, files))
        markChanged("proof-root-changed");
    } catch (error) {
      if (snapshots.has(file)) markChanged("mountinfo-snapshot-changed");
      if (!gone(error)) {
        markIncomplete("proof-mountinfo-unreadable");
      } else {
        const status = classifyTask(fs, dir, start, files);
        if (status === "surviving-threads") markChanged("task-files-surviving-threads");
        else if (status === "reused") {
          markChanged("task-pid-reused");
          markIncomplete("proof-mountinfo-unreadable");
        } else if (status !== "exited") {
          markIncomplete("proof-mountinfo-unreadable");
        }
      }
    }
  }
  for (const dirs of unreadable.values()) {
    for (const [dir, entry] of Array.from(dirs)) checkStart(dir, entry.start, entry.files);
  }
  const ancestors = new Set<string>();
  for (const path of paths) {
    for (let p = path; !ancestors.has(p); p = dirname(p)) {
      ancestors.add(p);
      if (p === "/") break;
    }
  }
  const matchMounts = mountMatcher(
    tables,
    ancestors,
    (path, table) => canonical(fs, cache, prefixes[table], path, scoped),
    {
      ...(fs.readTable ? { readTable: fs.readTable } : {}),
      directory(path, index) {
        const prefix = prefixes[index];
        if (prefix === undefined) return null;
        try {
          return fs.directory?.(prefix + path) ?? true;
        } catch (error) {
          if (code(error) === "ENOENT") {
            try {
              fs.directory?.(prefix + path);
            } catch {
              /* The source vanished. */
            }
          }
          return null;
        }
      },
    },
  );

  function match(target: string, allow = defaults, admin?: string): Match {
    const path = Buffer.from(target).toString("latin1");
    let id: string | undefined;
    try {
      id = fs.mount?.(path);
    } catch {
      return { active: false, exposed: true, uncertain: target };
    }
    const adminPath = admin === undefined ? undefined : Buffer.from(admin).toString("latin1");
    const verdict = matchMounts(path, id, adminPath);
    if (scoped) {
      const evidence: LinuxProcessEvidence = {
        visibility: "same-uid-visible",
        sameUid: processStarts.size,
        sameUidAllowlisted: 0,
        sameUidContainerVerified: 0,
        sameUidDenied: 0,
        otherUidSkipped,
        foreignNamespaces: namespaces.size - 1,
      };
      const verified = new Map<ReturnType<typeof mountMatcher>, boolean>();
      for (const { host, mounts, exited } of exceptions) {
        if (exited === true) continue;
        if (
          host &&
          !host.other &&
          allow.includes(host.name) &&
          (host.name !== "systemd" || host.userService)
        )
          evidence.sameUidAllowlisted++;
        else {
          if (mounts !== undefined && !verified.has(mounts)) {
            const result = mounts(path, id, adminPath);
            verified.set(
              mounts,
              !result.exposed &&
                !result.active &&
                result.uncertain === undefined &&
                result.nested === undefined,
            );
          }
          if (mounts !== undefined && verified.get(mounts) === true)
            evidence.sameUidContainerVerified++;
          else evidence.sameUidDenied++;
        }
      }
      if (evidence.sameUidDenied > 0) verdict.uncertain ??= "unreadable same-UID process";
      if (unverified || (mismatchedDevices.size > 0 && mismatchedDevices.has(fs.stat(path).dev)))
        verdict.uncertain ??= target;
      return withLinuxProcessEvidence(verdict, evidence);
    }
    if (verdict.active || verdict.uncertain !== undefined) return verdict;
    if (unverified || (mismatchedDevices.size > 0 && mismatchedDevices.has(fs.stat(path).dev)))
      verdict.uncertain = target;
    let privacy: boolean | undefined;
    for (const { other, name, userService } of denied.values()) {
      if (other) {
        privacy ??= !verdict.exposed && fs.privatePath?.(target) === true;
        if (privacy) continue;
      } else if (allow.includes(name) && (name !== "systemd" || userService)) continue;
      verdict.uncertain = name;
      break;
    }
    return verdict;
  }
  const scanComplete = scanState.incompleteReason === undefined;
  const changed = scanState.changedReason !== undefined;
  return {
    paths: [...paths],
    complete: scanComplete && !changed && denied.size === 0 && unreadable.size === 0,
    scanComplete,
    changed,
    incompleteReason: scanState.incompleteReason,
    changedReason: scanState.changedReason,
    match,
    partial: !scanComplete || changed,
  };
}
const maxScanAttempts = 3;
const defaultRetryBudgetMs = 1200;

export function linuxPaths(fs: Proc = proc, inspector?: number, options: ScanOptions = {}): View {
  const startedAt = performance.now();
  const retryBudgetMs =
    options.retryBudgetMs !== undefined && Number.isFinite(options.retryBudgetMs)
      ? Math.max(0, options.retryBudgetMs)
      : defaultRetryBudgetMs;
  try {
    let attempts = 1;
    let chosen = scan(fs, inspector, options);
    let budgetCapped = false;
    while (chosen.changed && chosen.scanComplete && attempts < maxScanAttempts) {
      if (performance.now() - startedAt >= retryBudgetMs) {
        budgetCapped = true;
        break;
      }
      attempts++;
      chosen = scan(fs, inspector, options);
    }
    let partialReason: string | undefined;
    if (chosen.partial) {
      if (!chosen.scanComplete) {
        partialReason = "incomplete:" + (chosen.incompleteReason ?? "unknown");
      } else {
        partialReason =
          "changed:" +
          (chosen.changedReason ?? "unknown") +
          " (attempts=" +
          String(attempts) +
          "/" +
          String(maxScanAttempts) +
          (budgetCapped ? ", budget-capped" : "") +
          ")";
      }
    }
    return {
      paths: chosen.paths,
      complete: chosen.complete,
      partial: chosen.partial,
      ...(partialReason === undefined ? {} : { partialReason }),
      match: chosen.match,
    };
  } catch {
    return {
      paths: [],
      complete: false,
      partial: true,
      partialReason: "incomplete:scan-exception",
    };
  }
}
