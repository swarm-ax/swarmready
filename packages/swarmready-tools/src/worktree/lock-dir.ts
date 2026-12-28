import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  type BigIntStats,
} from "node:fs";
import { isAbsolute, join } from "node:path";

import { shellQuote } from "../shared/output.ts";

declare function __srDarwinDirectory(
  fd: number,
  name: Buffer,
  excluded: Buffer,
  output: Buffer,
): number;

// Numeric open flags use the target's libc values. fs.constants omits O_CLOEXEC.
export const closeOnExec =
  process.platform === "linux" ? 0o2000000 : process.platform === "darwin" ? 0x1000000 : 0;

// Local POSIX filesystems known to support kernel flock(2) and 0700 ownership.
// Network and FUSE filesystems (NFS, CIFS, FUSE, SSHFS, 9p, etc.) are rejected.
const localFlockFilesystems = new Set([
  "ext2",
  "ext3",
  "ext4",
  "xfs",
  "btrfs",
  "zfs",
  "f2fs",
  "jfs",
  "reiserfs",
  "bcachefs",
  "tmpfs",
  "overlay",
  "overlayfs",
]);

export type DirectoryFailureCode =
  | "missing"
  | "not-directory"
  | "symlink"
  | "owner"
  | "mode"
  | "tmp"
  | "excluded"
  | "filesystem"
  | "readonly"
  | "unreadable";

export type DirectoryCheck =
  | { readonly ok: true; readonly canonical: string; readonly fsType: string }
  | {
      readonly ok: false;
      readonly code: DirectoryFailureCode;
      readonly detail: string;
      readonly next: string;
    };

export interface DirectoryCheckOptions {
  readonly darwinAdmission?: boolean;
  readonly label?: string;
  readonly excluded?: readonly string[];
  readonly euid?: () => number | undefined;
  readonly readMountinfo?: () => string;
  readonly readFdinfo?: (fd: number) => string;
  readonly readFdPath?: (fd: number) => string;
}

export function defaultLockDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const state = env.XDG_STATE_HOME;
  if (state !== undefined && state !== "" && isAbsolute(state))
    return join(state, "swarmready", "worktree-locks");
  const home = env.HOME;
  if (home !== undefined && home !== "" && isAbsolute(home))
    return join(home, ".local", "state", "swarmready", "worktree-locks");
  return undefined;
}

export function defaultJournalDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const state = env.XDG_STATE_HOME;
  if (state !== undefined && state !== "" && isAbsolute(state))
    return join(state, "swarmready", "journal");
  const home = env.HOME;
  if (home !== undefined && home !== "" && isAbsolute(home))
    return join(home, ".local", "state", "swarmready", "journal");
  return undefined;
}

export function defaultWitnessDir(
  lockDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const base = lockDir ?? defaultLockDir(env);
  return base === undefined ? undefined : join(base, "witness");
}

function normalizePath(path: string): string {
  const collapsed = path.replace(/\/+/gu, "/");
  return collapsed.length > 1 && collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
}

export function isTmpPath(path: string): boolean {
  const normalized = normalizePath(path);
  return normalized === "/tmp" || normalized.startsWith("/tmp/");
}

function pathsOverlap(a: string, b: string): boolean {
  const na = normalizePath(a);
  const nb = normalizePath(b);
  if (na === nb) return true;
  if (na === "/" || nb === "/") return true;
  return na.startsWith(nb + "/") || nb.startsWith(na + "/");
}

interface MountEntry {
  readonly type: string;
  readonly mountOptions: string;
  readonly superOptions: string;
}

function findMountEntry(mountinfo: string, mntId: string): MountEntry | undefined {
  for (const line of mountinfo.split("\n")) {
    if (!line) continue;
    const parts = line.split(" ");
    if (parts[0] !== mntId) continue;
    const dash = parts.indexOf("-", 6);
    if (dash < 6 || parts.length !== dash + 4) return undefined;
    const mountOptions = parts[5];
    const type = parts[dash + 1];
    const superOptions = parts[dash + 3];
    if (mountOptions === undefined || type === undefined || superOptions === undefined)
      return undefined;
    return { type, mountOptions, superOptions };
  }
  return undefined;
}

function hasReadOnlyOption(options: string): boolean {
  return options.split(",").includes("ro");
}

export const localStateNext =
  "Set XDG_STATE_HOME to an owned 0700 directory on a local filesystem outside /tmp.";

export function currentUid(): number | undefined {
  return process.geteuid?.() ?? process.getuid?.();
}

// Verify an existing lock or witness directory without following symlinks or
// modifying permissions. Uses O_DIRECTORY|O_NOFOLLOW, fstat === lstat, owner
// and 0700 mode checks, canonical path outside /tmp and excluded trees, and
// mountinfo filesystem checks.
export function verifyLockDirectory(
  dir: string,
  options: DirectoryCheckOptions = {},
): DirectoryCheck {
  const label = options.label ?? "Lock";
  const lowerLabel = label.toLowerCase();
  if (!isAbsolute(dir) || dir.includes("\0"))
    return {
      ok: false,
      code: "unreadable",
      detail: label + " directory must be an absolute path.",
      next: localStateNext,
    };
  if (isTmpPath(dir))
    return {
      ok: false,
      code: "tmp",
      detail: label + " directory " + dir + " must not be under /tmp.",
      next: localStateNext,
    };
  let fd: number;
  try {
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | closeOnExec;
    fd = openSync(dir, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT")
      return {
        ok: false,
        code: "missing",
        detail: label + " directory " + dir + " does not exist.",
        next: "mkdir -p -m 0700 " + shellQuote(dir),
      };
    if (code === "ELOOP")
      return {
        ok: false,
        code: "symlink",
        detail: label + " directory " + dir + " must not be a symlink.",
        next: localStateNext,
      };
    if (code === "ENOTDIR") {
      try {
        if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() === true)
          return {
            ok: false,
            code: "symlink",
            detail: label + " directory " + dir + " must not be a symlink.",
            next: localStateNext,
          };
      } catch (statError) {
        const statCode = (statError as NodeJS.ErrnoException).code;
        if (statCode === "ELOOP")
          return {
            ok: false,
            code: "symlink",
            detail: label + " directory " + dir + " must not be a symlink.",
            next: localStateNext,
          };
        if (statCode !== "ENOTDIR")
          return {
            ok: false,
            code: "unreadable",
            detail: "Cannot stat " + lowerLabel + " directory " + dir + ".",
            next: localStateNext,
          };
      }
      return {
        ok: false,
        code: "not-directory",
        detail: label + " path " + dir + " is not a directory.",
        next: localStateNext,
      };
    }
    return {
      ok: false,
      code: "unreadable",
      detail: "Cannot open " + lowerLabel + " directory " + dir + ".",
      next: localStateNext,
    };
  }
  try {
    let opened: BigIntStats;
    let listed: BigIntStats;
    try {
      opened = fstatSync(fd, { bigint: true });
      listed = lstatSync(dir, { bigint: true });
    } catch {
      return {
        ok: false,
        code: "unreadable",
        detail: "Cannot stat " + lowerLabel + " directory " + dir + ".",
        next: localStateNext,
      };
    }
    if (
      !opened.isDirectory() ||
      !listed.isDirectory() ||
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino
    )
      return {
        ok: false,
        code: "unreadable",
        detail: label + " directory " + dir + " changed during verification.",
        next: localStateNext,
      };
    let uid: number | undefined;
    try {
      uid = (options.euid ?? currentUid)();
    } catch {
      uid = undefined;
    }
    if (uid === undefined || opened.uid !== BigInt(uid))
      return {
        ok: false,
        code: "owner",
        detail: label + " directory " + dir + " is not owned by the current user.",
        next: localStateNext,
      };
    if ((opened.mode & 0o077n) !== 0n || (opened.mode & 0o700n) !== 0o700n)
      return {
        ok: false,
        code: "mode",
        detail: label + " directory " + dir + " must have mode 0700.",
        next: "chmod 0700 " + shellQuote(dir),
      };
    let canonical: string;
    if (
      options.darwinAdmission === true &&
      process.platform === "darwin" &&
      process.argv[0] === "scriptc"
    ) {
      try {
        const bytes = Buffer.alloc(1024);
        const name = Buffer.from(dir + "\0");
        const length = __srDarwinDirectory(fd, name, Buffer.from("\0"), bytes);
        if (length > 0 && length < bytes.length) {
          canonical = new TextDecoder("utf8", { fatal: true }).decode(bytes.subarray(0, length));
          const check = Buffer.alloc(bytes.length);
          if (
            isAbsolute(canonical) &&
            (options.excluded ?? []).every(
              (root) =>
                root !== "" &&
                __srDarwinDirectory(fd, name, Buffer.from(root + "\0"), check) === length &&
                check.equals(bytes),
            )
          )
            return { ok: true, canonical, fsType: "apfs" };
        }
      } catch {
        // Unresolvable descriptors and exclusions cannot authorize locks.
      }
      return {
        ok: false,
        code: "filesystem",
        detail: "Cannot verify the private APFS directory " + dir + ".",
        next: localStateNext,
      };
    }
    try {
      canonical = (options.readFdPath ?? ((id) => readlinkSync("/proc/self/fd/" + id)))(fd);
    } catch {
      return {
        ok: false,
        code: "unreadable",
        detail: "Cannot resolve canonical path for " + lowerLabel + " directory " + dir + ".",
        next: localStateNext,
      };
    }
    if (!isAbsolute(canonical) || canonical.endsWith(" (deleted)"))
      return {
        ok: false,
        code: "unreadable",
        detail: label + " directory " + dir + " is deleted or unresolvable.",
        next: localStateNext,
      };
    if (isTmpPath(canonical))
      return {
        ok: false,
        code: "tmp",
        detail: label + " directory " + canonical + " must not be under /tmp.",
        next: localStateNext,
      };
    for (const excluded of options.excluded ?? []) {
      if (isAbsolute(excluded) && pathsOverlap(canonical, excluded))
        return {
          ok: false,
          code: "excluded",
          detail: label + " directory " + canonical + " must stay outside " + excluded + ".",
          next: localStateNext,
        };
    }
    let mntId: string | undefined;
    try {
      const fdinfo = (
        options.readFdinfo ?? ((id) => readFileSync("/proc/self/fdinfo/" + id, "latin1"))
      )(fd);
      mntId = /^mnt_id:\s+(\d+)$/mu.exec(fdinfo)?.[1];
    } catch {
      mntId = undefined;
    }
    if (mntId === undefined)
      return {
        ok: false,
        code: "unreadable",
        detail: "Cannot determine mount id for " + lowerLabel + " directory " + dir + ".",
        next: localStateNext,
      };
    let mount: MountEntry | undefined;
    try {
      const table = (
        options.readMountinfo ?? (() => readFileSync("/proc/self/mountinfo", "latin1"))
      )();
      mount = findMountEntry(table, mntId);
    } catch {
      mount = undefined;
    }
    if (mount === undefined)
      return {
        ok: false,
        code: "unreadable",
        detail: "Cannot inspect mount table for " + lowerLabel + " directory " + dir + ".",
        next: localStateNext,
      };
    if (!localFlockFilesystems.has(mount.type))
      return {
        ok: false,
        code: "filesystem",
        detail: label + " directory " + dir + " is on unsupported filesystem " + mount.type + ".",
        next: localStateNext,
      };
    if (hasReadOnlyOption(mount.mountOptions) || hasReadOnlyOption(mount.superOptions))
      return {
        ok: false,
        code: "readonly",
        detail: label + " directory " + dir + " is on a read-only mount.",
        next: localStateNext,
      };
    return { ok: true, canonical, fsType: mount.type };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore descriptor close errors during verification cleanup.
    }
  }
}

// Create a missing lock directory with mode 0700 (never under /tmp or an
// excluded tree) and verify it. Never relaxes or changes an existing directory.
export function ensureLockDirectory(
  dir: string,
  options: DirectoryCheckOptions = {},
): DirectoryCheck {
  const label = options.label ?? "Lock";
  const lowerLabel = label.toLowerCase();
  const existing = verifyLockDirectory(dir, options);
  if (existing.ok || existing.code !== "missing") return existing;
  for (const excluded of options.excluded ?? []) {
    if (isAbsolute(excluded) && pathsOverlap(dir, excluded))
      return {
        ok: false,
        code: "excluded",
        detail: label + " directory " + dir + " must stay outside " + excluded + ".",
        next: localStateNext,
      };
  }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return {
      ok: false,
      code: "unreadable",
      detail: "Cannot create " + lowerLabel + " directory " + dir + ".",
      next: localStateNext,
    };
  }
  return verifyLockDirectory(dir, options);
}
