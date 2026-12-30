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
type CanonicalCache = Map<string, string | typeof deniedRoot | undefined | null>;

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
    if (target === deniedRoot) return lexical([next, ...parts].join("/"));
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
export function canonicalPath(path: string): string {
  const raw = Buffer.from(path).toString("latin1");
  return canonical(proc, new Map(), "", raw) ?? lexical(raw) ?? raw;
}
function parseStarttime(raw: string): string | undefined {
  const end = raw.lastIndexOf(") ");
  if (end < 0) return undefined;
  const value = raw
    .slice(end + 2)
    .trim()
    .split(/\s+/u)[19];
  return value !== undefined && /^\d+$/u.test(value) ? value : undefined;
}
function starttime(fs: Proc, dir: string): string | undefined {
  try {
    return parseStarttime(fs.read(dir + "/stat"));
  } catch {
    return undefined;
  }
}
interface Reader {
  dir: string;
  root: string;
}
interface Task extends Reader {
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
interface ScanOptions {
  visibility?: LinuxProcessVisibility;
  containerInspectionComplete?: boolean;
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
  let complete = fullView(fs, pids, info) && own.some((m) => m.point === "/");
  // A chrooted inspector sees only part of its namespace.
  try {
    if (!same(fs.stat("/proc/1/root"), fs.stat("/"))) complete = false;
  } catch {
    // Without privileges PID 1 is an unreadable process and keeps the checkout.
  }
  // A chrooted reader sees only part of its namespace. Prefer a live task at /.
  const readers = new Map<string, Reader>();
  const self = fs.link("/proc/self/ns/mnt");
  readers.set(self, { dir: "/proc/self", root: "/" });
  const tasks: Task[] = [];
  const denied = new Map<string, Permission>();
  const paths = new Set<string>();
  let unverified = false;
  const mismatchedDevices = new Set<bigint>();
  const namespaces = new Map<string, Table>([[self, own]]);
  const tables: Table[] = [own];
  // Where to follow links for each table. A chrooted reader's table uses text only.
  const prefixes: (string | undefined)[] = [""];
  let changed = false;
  const snapshots = new Map<string, string>([["/proc/self/mountinfo", info]]);
  const scoped = options.visibility === "same-uid-visible";
  const unreadable = new Map<string, Map<string, string>>();
  const processStarts = new Map<string, string>();
  const proofSnapshots = new Map<
    string,
    { dir: string; raw: string; start: string; denied: boolean }
  >();
  let otherUidSkipped = 0;
  function checkStart(dir: string, expected: string): boolean {
    try {
      const current = parseStarttime(fs.read(dir + "/stat"));
      if (current === undefined) complete = false;
      else if (current !== expected) changed = true;
    } catch (error) {
      if (gone(error)) return false;
      complete = false;
    }
    return true;
  }
  function failure(
    dir: string,
    error: unknown,
    expectedNs: string | undefined,
    expectedStart: string,
  ) {
    if (gone(error)) return;
    if (
      (error as NodeJS.ErrnoException).code !== "EACCES" &&
      (error as NodeJS.ErrnoException).code !== "EPERM"
    ) {
      complete = false;
      return;
    }
    try {
      if (scoped) {
        const base = dir.split("/task/")[0] ?? dir;
        const dirs = unreadable.get(base) ?? new Map<string, string>();
        dirs.set(dir, expectedStart);
        unreadable.set(base, dirs);
        if (
          checkStart(dir, expectedStart) &&
          expectedNs !== undefined &&
          fs.link(dir + "/ns/mnt") !== expectedNs
        )
          changed = true;
        return;
      }
      if (!denied.has(dir)) denied.set(dir, permission(fs, dir));
      if (
        (expectedNs !== undefined && fs.link(dir + "/ns/mnt") !== expectedNs) ||
        starttime(fs, dir) !== expectedStart
      )
        complete = false;
    } catch (error) {
      if (!scoped || !gone(error)) complete = false;
    }
  }
  for (const pid of pids) {
    const number = Number(pid);
    if (!/^\d+$/u.test(pid) || number === process.pid || number === inspector) continue;
    const base = "/proc/" + pid;
    if (scoped) {
      try {
        const start = parseStarttime(fs.read(base + "/stat"));
        const status = fs.read(base + "/status");
        const uids = /^Uid:[ \t]*(\d+(?:[ \t]+\d+)*)[ \t]*$/mu.exec(status)?.[1]?.split(/[ \t]+/u);
        const selfUid = process.getuid?.();
        if (uids === undefined || selfUid === undefined || start === undefined) {
          complete = false;
          continue;
        }
        if (!uids.includes(String(selfUid))) {
          otherUidSkipped++;
          checkStart(base, start);
          continue;
        }
        processStarts.set(base, start);
      } catch (error) {
        if (!gone(error)) complete = false;
        continue;
      }
    }
    let tids: string[];
    try {
      tids = fs.list(base + "/task");
    } catch (error) {
      const start = processStarts.get(base);
      if (start !== undefined) failure(base, error, undefined, start);
      else if (!gone(error)) complete = false;
      continue;
    }
    let live = false;
    let leader: { ns: string; cwd: Identity; root: Identity } | undefined;
    for (const tid of [pid, ...tids.filter((t) => t !== pid)]) {
      if (tid === pid && !tids.includes(pid)) continue;
      const dir = base + "/task/" + tid;
      let start: string | undefined;
      try {
        start = parseStarttime(fs.read(dir + "/stat"));
      } catch (error) {
        if (gone(error)) {
          if (!scoped) changed = true;
          continue;
        }
        complete = false;
        break;
      }
      if (start === undefined) {
        complete = false;
        break;
      }
      let ns: string;
      try {
        ns = fs.link(dir + "/ns/mnt");
      } catch (error) {
        if (scoped) {
          failure(dir, error, undefined, start);
          continue;
        }
        if (!gone(error)) {
          complete = false;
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
        const previous = readers.get(ns);
        if (!previous || (previous.root !== "/" && root === "/")) readers.set(ns, { dir, root });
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
        if (!scoped && readers.get(ns)?.root !== "/" && !gone(error)) complete = false;
        failure(dir, error, ns, start);
        // Threads share the leader's credentials. The process is already recorded as unreadable.
        if (!scoped && tid === pid && (code(error) === "EACCES" || code(error) === "EPERM")) break;
      }
    }
  }
  for (const [ns, reader] of Array.from(readers)) {
    if (ns === self) continue;
    // A chrooted reader omits mounts outside its root and never gives full coverage.
    if (reader.root !== "/") complete = false;
    const path = reader.dir + "/mountinfo";
    try {
      const raw = fs.read(path);
      const table = parseMounts(raw, reader.root);
      tables.push(table);
      namespaces.set(ns, table);
      prefixes.push(reader.root === "/" ? reader.dir + "/root" : undefined);
      snapshots.set(path, raw);
    } catch {
      complete = false;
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
    link: string,
    first?: string,
    known?: Identity,
  ) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const path = attempt === 0 && first !== undefined ? first : fs.link(link);
        if (nonPath(path)) return;
        add(path);
        if (path.endsWith(deleted)) return;
        let ref: Identity;
        try {
          ref = attempt === 0 && known !== undefined ? known : fs.stat(link);
        } catch (error) {
          if (gone(error)) {
            if (attempt === 1) complete = false;
            continue;
          }
          throw error;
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
        if (!gone(error)) failure(dir, error, ns, start);
        return;
      }
    }
  }
  for (const { dir, root, cwd, ns, start, files, links } of tasks) {
    inspect(dir, ns, start, dir + "/root", root, links?.root);
    inspect(dir, ns, start, dir + "/cwd", cwd, links?.cwd);
    if (!files) continue;
    inspect(dir, ns, start, dir + "/exe");
    try {
      for (const fd of fs.list(dir + "/fd")) inspect(dir, ns, start, dir + "/fd/" + fd);
    } catch (error) {
      failure(dir, error, ns, start);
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
      failure(dir, error, ns, start);
    }
  }
  for (const { dir, ns, start } of tasks) {
    if (scoped) {
      if (checkStart(dir, start)) {
        try {
          if (fs.link(dir + "/ns/mnt") !== ns) changed = true;
        } catch (error) {
          if (!gone(error)) complete = false;
        }
      }
      continue;
    }
    try {
      const currentStart = starttime(fs, dir);
      if (currentStart === undefined) {
        try {
          fs.link(dir + "/ns/mnt");
          changed = true;
        } catch (error) {
          if (!gone(error)) complete = false;
        }
      } else if (currentStart !== start || fs.link(dir + "/ns/mnt") !== ns) {
        changed = true;
      }
    } catch (error) {
      if (!gone(error)) complete = false;
      else changed = true;
    }
  }
  const cache: CanonicalCache = new Map();
  const proofTablesByRaw = new Map<string, { table: Table; id: number }>();
  const proofMatchers = new Map<string, ReturnType<typeof mountMatcher>>();
  function exception(base: string, dirs: Map<string, string>) {
    const liveDirs = Array.from(dirs).filter(([dir, start]) => checkStart(dir, start));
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
      for (const [dir, start] of liveDirs) {
        const file = dir + "/mountinfo";
        let raw: string;
        try {
          raw = snapshots.get(file) ?? fs.read(file);
        } catch (error) {
          if (gone(error) && !checkStart(dir, start)) continue;
          throw error;
        }
        // Threads can change namespace or root independently. Recheck every
        // source even when the first snapshots have identical bytes.
        const snapshot = { dir, raw, start, denied: false };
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
      if (gone(error) && liveDirs.every(([dir, start]) => !checkStart(dir, start)))
        return { exited: true };
      return {};
    }
  }
  const exceptions = Array.from(unreadable).map(([base, dirs]) => exception(base, dirs));
  for (const [file, raw] of Array.from(snapshots)) {
    if (proofSnapshots.has(file)) continue;
    try {
      if (fs.read(file) !== raw) changed = true;
    } catch {
      changed = true;
    }
  }
  for (const [base, start] of Array.from(processStarts)) {
    checkStart(base, start);
  }
  for (const [file, { dir, raw, start, denied }] of Array.from(proofSnapshots)) {
    try {
      if (fs.read(file) !== raw) changed = true;
      if (denied && !rootIsDenied(fs, dir) && checkStart(dir, start)) changed = true;
    } catch (error) {
      if (snapshots.has(file)) changed = true;
      if (!gone(error) || checkStart(dir, start)) complete = false;
    }
  }
  for (const dirs of unreadable.values()) {
    for (const [dir, expected] of Array.from(dirs)) checkStart(dir, expected);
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
  return {
    paths: [...paths],
    complete: complete && !changed && denied.size === 0 && unreadable.size === 0,
    changed,
    match,
    partial: !complete || changed,
  };
}
export function linuxPaths(fs: Proc = proc, inspector?: number, options: ScanOptions = {}): View {
  try {
    const view = scan(fs, inspector, options);
    const chosen = view.changed ? scan(fs, inspector, options) : view;
    return {
      paths: chosen.paths,
      complete: chosen.complete,
      partial: chosen.partial,
      match: chosen.match,
    };
  } catch {
    return { paths: [], complete: false };
  }
}
