import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

import { closeOnExec } from "./lock-dir.ts";
import { parseMounts, resolveMountForPath } from "./mounts.ts";
import {
  matchesExclude,
  sanitizeDiagnostic,
  validateSafeRelativePath,
  type ExistingPolicy,
  type MergeStep,
} from "./setup-config.ts";
import type { VerifiedSource } from "./setup-preflight.ts";

// O_CLOEXEC on Linux; guarded by process.platform because Node's fs.constants omits it.
const linuxCloseOnExec = process.platform === "linux" ? closeOnExec : 0;
const dirOpenFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | linuxCloseOnExec;
const srcFileOpenFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | linuxCloseOnExec;
const tempFileOpenFlags =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_NOFOLLOW |
  linuxCloseOnExec;

const copyBufferBytes = 65536;
const controlChars = /[\p{Cc}]/u;
const ignorableDirFsyncCodes = new Set(["EINVAL", "EBADF", "EROFS"]);

export const maxMergeDepth = 64;
export const maxSymlinkHops = 40;

export interface ProcFsSeams {
  readonly platform?: NodeJS.Platform;
  readonly readFdPath?: (fd: number) => string;
  readonly readFdinfo?: (fd: number) => string;
  readonly readMountinfo?: () => string;
}

export interface CopyFileAnchoredOptions extends ProcFsSeams {
  readonly canonicalPrimary: string;
  readonly canonicalTarget: string;
  readonly source: VerifiedSource;
  readonly existing: ExistingPolicy;
  readonly excludes: readonly string[];
}

export type CopyFileAnchoredResult =
  | {
      readonly ok: true;
      readonly status: "copied" | "preserved";
      readonly path: string;
    }
  | {
      readonly ok: false;
      readonly reason: "setup-copy-failed" | "setup-exclusion-violation" | "setup-symlink-escape";
      readonly detail: string;
      readonly path: string;
    };

export interface MergeDirectoryAnchoredOptions extends ProcFsSeams {
  readonly canonicalPrimary: string;
  readonly canonicalTarget: string;
  readonly source: VerifiedSource;
  readonly step: MergeStep;
  readonly excludes: readonly string[];
}

export interface MergeDirectoryCounts {
  readonly copied: number;
  readonly preserved: number;
  readonly skippedExcluded: number;
  readonly skippedTarget: number;
  readonly createdDirs: number;
  readonly symlinksCreated: number;
}

export type MergeDirectoryAnchoredResult =
  | {
      readonly ok: true;
      readonly status: "merged" | "skipped-target";
      readonly counts: MergeDirectoryCounts;
    }
  | {
      readonly ok: false;
      readonly reason: "setup-copy-failed" | "setup-exclusion-violation" | "setup-symlink-escape";
      readonly detail: string;
      readonly path?: string;
      readonly counts: MergeDirectoryCounts;
    };

interface MutableMergeCounts {
  copied: number;
  preserved: number;
  skippedExcluded: number;
  skippedTarget: number;
  createdDirs: number;
  symlinksCreated: number;
}

function snapshotCounts(counts: MutableMergeCounts): MergeDirectoryCounts {
  return {
    copied: counts.copied,
    preserved: counts.preserved,
    skippedExcluded: counts.skippedExcluded,
    skippedTarget: counts.skippedTarget,
    createdDirs: counts.createdDirs,
    symlinksCreated: counts.symlinksCreated,
  };
}

function normalizeDirPath(p: string): string {
  const resolved = resolve(p);
  return resolved.length > 1 && resolved.endsWith("/") ? resolved.slice(0, -1) : resolved;
}

function isValidAbsPath(p: string): boolean {
  return p !== "" && isAbsolute(p) && !p.includes("\0") && !controlChars.test(p);
}

function insideRoot(candidate: string, root: string): boolean {
  const normRoot = normalizeDirPath(root);
  return normRoot === "/"
    ? candidate.startsWith("/") && candidate !== "/"
    : candidate.startsWith(normRoot + "/");
}

function relativeInsideRoot(root: string, candidate: string): string {
  const normRoot = normalizeDirPath(root);
  return normRoot === "/" ? candidate.slice(1) : candidate.slice(normRoot.length + 1);
}

function anchoredPath(dirFd: number, name: string): string {
  return "/proc/self/fd/" + String(dirFd) + "/" + name;
}

function safeClose(fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    closeSync(fd);
  } catch {
    // Ignore close errors during cleanup.
  }
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Ignore temp unlink errors during cleanup.
  }
}

function bestEffortFsyncDir(dirFd: number): void {
  try {
    fsyncSync(dirFd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === undefined || !ignorableDirFsyncCodes.has(code)) {
      throw error;
    }
  }
}

function errCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? "unknown";
}

function verifyProcFs(
  seams: ProcFsSeams,
  rootFd?: number,
): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  const platform = seams.platform ?? process.platform;
  if (platform !== "linux" && seams.readMountinfo === undefined && seams.readFdinfo === undefined) {
    if (seams.readFdPath === undefined) {
      return { ok: false, detail: "fd-anchored setup filesystem operations require Linux procfs" };
    }
    return { ok: true };
  }
  let mountinfo: string;
  try {
    mountinfo = (seams.readMountinfo ?? (() => readFileSync("/proc/self/mountinfo", "latin1")))();
  } catch (error) {
    return {
      ok: false,
      detail: "cannot read /proc/self/mountinfo (" + errCode(error) + ")",
    };
  }
  let table: ReturnType<typeof parseMounts>;
  try {
    table = parseMounts(mountinfo);
  } catch (error) {
    return {
      ok: false,
      detail:
        "malformed /proc/self/mountinfo (" +
        (error instanceof Error ? error.message : errCode(error)) +
        ")",
    };
  }
  const procMount = resolveMountForPath(table, "/proc/self/fd");
  if (procMount === undefined || procMount.type !== "proc") {
    return { ok: false, detail: "/proc/self/fd is not backed by procfs" };
  }
  // Verify rootFd's mnt_id against mountinfo when using real kernel mountinfo or an injected readFdinfo seam.
  if (
    rootFd !== undefined &&
    (seams.readFdinfo !== undefined || seams.readMountinfo === undefined)
  ) {
    let fdinfo: string;
    try {
      fdinfo = (
        seams.readFdinfo ?? ((id) => readFileSync("/proc/self/fdinfo/" + String(id), "latin1"))
      )(rootFd);
    } catch (error) {
      return {
        ok: false,
        detail: "cannot read /proc/self/fdinfo (" + errCode(error) + ")",
      };
    }
    const mntId = /^mnt_id:\s+(\d+)$/mu.exec(fdinfo)?.[1];
    if (mntId === undefined) {
      return { ok: false, detail: "missing mnt_id in /proc/self/fdinfo" };
    }
    if (!table.some((entry) => entry.id === mntId)) {
      return {
        ok: false,
        detail: "target mount id " + mntId + " not found in /proc/self/mountinfo",
      };
    }
  }
  return { ok: true };
}

function readVerifiedFdPath(
  fd: number,
  expectedRoot: string,
  mustBeStrictlyInside: boolean,
  seams: ProcFsSeams,
):
  | { readonly ok: true; readonly canonical: string }
  | { readonly ok: false; readonly detail: string } {
  let resolved: string;
  try {
    resolved = (seams.readFdPath ?? ((id) => readlinkSync("/proc/self/fd/" + String(id))))(fd);
  } catch (error) {
    return {
      ok: false,
      detail: "cannot resolve /proc/self/fd path (" + errCode(error) + ")",
    };
  }
  if (!isValidAbsPath(resolved) || resolved.endsWith(" (deleted)")) {
    return { ok: false, detail: "opened directory is deleted or unresolvable" };
  }
  const norm = normalizeDirPath(resolved);
  const normRoot = normalizeDirPath(expectedRoot);
  if (mustBeStrictlyInside) {
    if (!insideRoot(norm, normRoot)) {
      return { ok: false, detail: "opened path escaped allowed root" };
    }
  } else if (norm !== normRoot) {
    return { ok: false, detail: "opened path does not match canonical path" };
  }
  return { ok: true, canonical: norm };
}

function verifyOpenedSourceFdPath(
  fd: number,
  normPrimary: string,
  expectedCanonical: string,
  excludes: readonly string[],
  seams: ProcFsSeams,
  label: "file" | "directory",
):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "setup-copy-failed" | "setup-exclusion-violation" | "setup-symlink-escape";
      readonly detail: string;
    } {
  let resolved: string;
  try {
    resolved = (seams.readFdPath ?? ((id) => readlinkSync("/proc/self/fd/" + String(id))))(fd);
  } catch (error) {
    return {
      ok: false,
      reason: "setup-copy-failed",
      detail: "cannot resolve opened source " + label + " path (" + errCode(error) + ")",
    };
  }
  if (!isValidAbsPath(resolved) || resolved.endsWith(" (deleted)")) {
    return {
      ok: false,
      reason: "setup-symlink-escape",
      detail: "opened source " + label + " is deleted or unresolvable",
    };
  }
  const norm = normalizeDirPath(resolved);
  if (!insideRoot(norm, normPrimary)) {
    return {
      ok: false,
      reason: "setup-symlink-escape",
      detail: "opened source " + label + " escaped primary checkout",
    };
  }
  if (matchesExclude(relativeInsideRoot(normPrimary, norm), excludes)) {
    return {
      ok: false,
      reason: "setup-exclusion-violation",
      detail: "opened source " + label + " matches an exclusion pattern",
    };
  }
  if (norm !== normalizeDirPath(expectedCanonical)) {
    return {
      ok: false,
      reason: "setup-symlink-escape",
      detail: "opened source " + label + " does not match canonical path",
    };
  }
  return { ok: true };
}

function openVerifiedRootDir(
  dir: string,
  seams: ProcFsSeams,
):
  | { readonly ok: true; readonly fd: number; readonly canonical: string }
  | { readonly ok: false; readonly detail: string } {
  if (!isValidAbsPath(dir)) {
    return { ok: false, detail: "root directory must be an absolute path without control chars" };
  }
  const normDir = normalizeDirPath(dir);
  const preProc = verifyProcFs(seams);
  if (!preProc.ok) return preProc;
  let fd: number;
  try {
    fd = openSync(normDir, dirOpenFlags);
  } catch (error) {
    return { ok: false, detail: "cannot open root directory (" + errCode(error) + ")" };
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    const listed = lstatSync(normDir, { bigint: true });
    if (
      !opened.isDirectory() ||
      !listed.isDirectory() ||
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino
    ) {
      safeClose(fd);
      return { ok: false, detail: "root directory identity check failed" };
    }
    const postProc = verifyProcFs(seams, fd);
    if (!postProc.ok) {
      safeClose(fd);
      return postProc;
    }
    const pathCheck = readVerifiedFdPath(fd, normDir, false, seams);
    if (!pathCheck.ok) {
      safeClose(fd);
      return pathCheck;
    }
    return { ok: true, fd, canonical: pathCheck.canonical };
  } catch (error) {
    safeClose(fd);
    return { ok: false, detail: "cannot verify root directory (" + errCode(error) + ")" };
  }
}

function writeAllSync(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const written = writeSync(fd, data, offset, data.length - offset);
    if (written <= 0) {
      throw new Error("short write returned 0 bytes");
    }
    offset += written;
  }
}

// Note: we deliberately do NOT mutate process-global process.umask(), which is unsafe
// across concurrent async operations. Instead, temp files are created with O_EXCL and 0o600
// and explicitly hardened with fchmodSync(fd, fileMode) before publication.
function writeTempCopyAnchored(
  srcFd: number,
  dstDirFd: number,
  fileMode: 0o600 | 0o400,
):
  | { readonly ok: true; readonly tempPath: string }
  | { readonly ok: false; readonly detail: string } {
  const tempName = ".tmp-setup-" + String(process.pid) + "-" + randomUUID();
  const tempPath = anchoredPath(dstDirFd, tempName);
  let tempFd: number | undefined;
  let created = false;
  try {
    tempFd = openSync(tempPath, tempFileOpenFlags, 0o600);
    created = true;
    fchmodSync(tempFd, 0o600);
    const buffer = Buffer.alloc(copyBufferBytes);
    let position = 0;
    for (;;) {
      const read = readSync(srcFd, buffer, 0, buffer.length, position);
      if (read === 0) break;
      position += read;
      writeAllSync(tempFd, read === buffer.length ? buffer : buffer.subarray(0, read));
    }
    fchmodSync(tempFd, fileMode);
    fsyncSync(tempFd);
    closeSync(tempFd);
    tempFd = undefined;
    return { ok: true, tempPath };
  } catch (error) {
    safeClose(tempFd);
    if (created) safeUnlink(tempPath);
    return { ok: false, detail: "failed writing temp copy (" + errCode(error) + ")" };
  }
}

function lstatOptional(
  path: string,
):
  | { readonly exists: false }
  | { readonly exists: true; readonly stat: BigIntStats }
  | { readonly error: string } {
  try {
    return { exists: true, stat: lstatSync(path, { bigint: true }) };
  } catch (error) {
    const code = errCode(error);
    if (code === "ENOENT") return { exists: false };
    return { error: code };
  }
}

// Walk one destination directory segment anchored via /proc/self/fd/<parentFd>/<seg>.
// Newly created directories start at 0o700 so callers can populate children even when
// the final requested mode is 0o500; callers apply fchmodSync(fd, finalMode) after populating.
function openOrCreateChildDirAnchored(
  parentFd: number,
  seg: string,
  canonicalTarget: string,
  seams: ProcFsSeams,
):
  | { readonly ok: true; readonly fd: number; readonly created: boolean }
  | {
      readonly ok: false;
      readonly reason: "setup-symlink-escape" | "setup-copy-failed";
      readonly detail: string;
    } {
  const segPath = anchoredPath(parentFd, seg);
  let created = false;
  let fd: number | undefined;
  try {
    fd = openSync(segPath, dirOpenFlags);
  } catch (error) {
    const code = errCode(error);
    if (code === "ELOOP") {
      return {
        ok: false,
        reason: "setup-symlink-escape",
        detail: "destination parent segment is a symlink",
      };
    }
    if (code === "ENOTDIR") {
      const st = lstatOptional(segPath);
      if ("exists" in st && st.exists && st.stat.isSymbolicLink()) {
        return {
          ok: false,
          reason: "setup-symlink-escape",
          detail: "destination parent segment is a symlink",
        };
      }
      return {
        ok: false,
        reason: "setup-copy-failed",
        detail: "destination parent segment is not a directory",
      };
    }
    if (code !== "ENOENT") {
      return {
        ok: false,
        reason: "setup-copy-failed",
        detail: "cannot open destination directory segment (" + code + ")",
      };
    }
    try {
      mkdirSync(segPath, { mode: 0o700 });
      created = true;
    } catch (mkdirError) {
      const mkdirCode = errCode(mkdirError);
      if (mkdirCode !== "EEXIST") {
        return {
          ok: false,
          reason: "setup-copy-failed",
          detail: "cannot create destination directory segment (" + mkdirCode + ")",
        };
      }
    }
    try {
      fd = openSync(segPath, dirOpenFlags);
    } catch (reopenError) {
      const reopenCode = errCode(reopenError);
      if (reopenCode === "ELOOP") {
        return {
          ok: false,
          reason: "setup-symlink-escape",
          detail: "destination parent segment became a symlink",
        };
      }
      return {
        ok: false,
        reason: "setup-copy-failed",
        detail: "cannot open created destination directory segment (" + reopenCode + ")",
      };
    }
  }
  const pathCheck = readVerifiedFdPath(fd, canonicalTarget, true, seams);
  if (!pathCheck.ok) {
    safeClose(fd);
    return {
      ok: false,
      reason: "setup-symlink-escape",
      detail: pathCheck.detail,
    };
  }
  if (created) {
    try {
      fchmodSync(fd, 0o700);
    } catch (error) {
      safeClose(fd);
      return {
        ok: false,
        reason: "setup-copy-failed",
        detail: "cannot set mode on created destination directory (" + errCode(error) + ")",
      };
    }
  }
  return { ok: true, fd, created };
}

function finalizeCreatedDir(fd: number, mode: 0o700 | 0o500): void {
  fchmodSync(fd, mode);
  bestEffortFsyncDir(fd);
}

// Copy a single verified regular file from the primary checkout into canonicalTarget
// anchored on a verified dirfd walked via /proc/self/fd/<dirfd>/<seg>.
export function copyFileAnchored(options: CopyFileAnchoredOptions): CopyFileAnchoredResult {
  const { source, existing, excludes } = options;
  const relPath = source.relPath;
  const fail = (
    reason: "setup-copy-failed" | "setup-exclusion-violation" | "setup-symlink-escape",
    detail: string,
  ): CopyFileAnchoredResult => ({
    ok: false,
    reason,
    detail: sanitizeDiagnostic(detail),
    path: sanitizeDiagnostic(relPath),
  });

  if (!validateSafeRelativePath(relPath)) {
    return fail("setup-copy-failed", "invalid source relative path");
  }
  if (!isValidAbsPath(options.canonicalPrimary) || !isValidAbsPath(options.canonicalTarget)) {
    return fail("setup-copy-failed", "primary and target roots must be valid absolute paths");
  }
  if (!isValidAbsPath(source.canonicalPath)) {
    return fail("setup-copy-failed", "source canonical path is invalid");
  }

  const normPrimary = normalizeDirPath(options.canonicalPrimary);
  const normTarget = normalizeDirPath(options.canonicalTarget);
  const normSource = normalizeDirPath(source.canonicalPath);

  if (!insideRoot(normSource, normPrimary)) {
    return fail("setup-symlink-escape", "source canonical path is outside primary checkout");
  }
  const canonicalRel = relativeInsideRoot(normPrimary, normSource);
  if (matchesExclude(relPath, excludes) || matchesExclude(canonicalRel, excludes)) {
    return fail("setup-exclusion-violation", "source path matches an exclusion pattern");
  }

  const targetRoot = openVerifiedRootDir(normTarget, options);
  if (!targetRoot.ok) {
    return fail("setup-copy-failed", targetRoot.detail);
  }
  let srcFd: number | undefined;
  let leafDirFd: number | undefined;
  let tempPath: string | undefined;
  let tempNeedsUnlink = false;

  try {
    try {
      srcFd = openSync(normSource, srcFileOpenFlags);
    } catch (error) {
      const code = errCode(error);
      if (code === "ELOOP") {
        return fail("setup-symlink-escape", "source file became a symlink");
      }
      return fail("setup-copy-failed", "cannot open source file (" + code + ")");
    }
    const srcStat = fstatSync(srcFd, { bigint: true });
    if (!srcStat.isFile()) {
      return fail("setup-copy-failed", "source path is not a regular file");
    }
    const srcPathCheck = verifyOpenedSourceFdPath(
      srcFd,
      normPrimary,
      normSource,
      excludes,
      options,
      "file",
    );
    if (!srcPathCheck.ok) {
      return fail(srcPathCheck.reason, srcPathCheck.detail);
    }

    const segments = relPath.split("/");
    const parentSegments = segments.slice(0, -1);
    const fileName = segments[segments.length - 1] as string;
    let curFd = targetRoot.fd;
    let ownsCurFd = false;
    const openedDirs: { readonly fd: number; readonly created: boolean }[] = [];

    try {
      for (const seg of parentSegments) {
        const step = openOrCreateChildDirAnchored(curFd, seg, targetRoot.canonical, options);
        if (!step.ok) {
          return fail(step.reason, step.detail);
        }
        const prevFd = curFd;
        curFd = step.fd;
        ownsCurFd = true;
        openedDirs.push({ fd: step.fd, created: step.created });
        if (step.created) {
          bestEffortFsyncDir(prevFd);
        }
      }
      if (ownsCurFd) {
        leafDirFd = curFd;
      }

      const activeDirFd = leafDirFd ?? targetRoot.fd;
      const destPath = anchoredPath(activeDirFd, fileName);

      // Re-verify active parent directory stays within target before touching destination entry.
      if (leafDirFd !== undefined) {
        const check = readVerifiedFdPath(leafDirFd, targetRoot.canonical, true, options);
        if (!check.ok) {
          return fail("setup-symlink-escape", check.detail);
        }
      }

      const existingStat = lstatOptional(destPath);
      if ("error" in existingStat) {
        return fail(
          "setup-copy-failed",
          "cannot inspect destination entry (" + existingStat.error + ")",
        );
      }

      if (existing === "preserve") {
        if (existingStat.exists) {
          return { ok: true, status: "preserved", path: relPath };
        }
        const temp = writeTempCopyAnchored(srcFd, activeDirFd, 0o600);
        if (!temp.ok) {
          return fail("setup-copy-failed", temp.detail);
        }
        tempPath = temp.tempPath;
        tempNeedsUnlink = true;
        try {
          linkSync(tempPath, destPath);
        } catch (error) {
          if (errCode(error) === "EEXIST") {
            return { ok: true, status: "preserved", path: relPath };
          }
          return fail("setup-copy-failed", "cannot publish copied file (" + errCode(error) + ")");
        }
        bestEffortFsyncDir(activeDirFd);
        return { ok: true, status: "copied", path: relPath };
      }

      // existing === "overwrite"
      let beforeId: { readonly dev: bigint; readonly ino: bigint } | undefined;
      if (existingStat.exists) {
        if (!existingStat.stat.isFile()) {
          return fail("setup-copy-failed", "refusing to overwrite non-regular destination entry");
        }
        beforeId = { dev: existingStat.stat.dev, ino: existingStat.stat.ino };
      }

      const temp = writeTempCopyAnchored(srcFd, activeDirFd, 0o600);
      if (!temp.ok) {
        return fail("setup-copy-failed", temp.detail);
      }
      tempPath = temp.tempPath;
      tempNeedsUnlink = true;

      if (beforeId === undefined) {
        try {
          linkSync(tempPath, destPath);
        } catch (error) {
          const code = errCode(error);
          if (code === "EEXIST") {
            return fail(
              "setup-copy-failed",
              "destination entry appeared concurrently; refusing overwrite",
            );
          }
          return fail("setup-copy-failed", "cannot publish copied file (" + code + ")");
        }
        bestEffortFsyncDir(activeDirFd);
        return { ok: true, status: "copied", path: relPath };
      }

      // Re-verify active parent directory stays within target before touching destination entry.
      if (leafDirFd !== undefined) {
        const preRenameCheck = readVerifiedFdPath(leafDirFd, targetRoot.canonical, true, options);
        if (!preRenameCheck.ok) {
          return fail("setup-symlink-escape", preRenameCheck.detail);
        }
      }
      // Pure Node lacks renameat2(RENAME_NOREPLACE) or an atomic regular-file-only swap syscall,
      // so we re-verify the destination with lstatSync immediately before renameSync to narrow
      // the TOCTOU window if the entry was replaced by a symlink, FIFO, or different file.
      const recheck = lstatOptional(destPath);
      if ("error" in recheck) {
        return fail(
          "setup-copy-failed",
          "cannot recheck destination entry (" + recheck.error + ")",
        );
      }
      if (
        !recheck.exists ||
        !recheck.stat.isFile() ||
        recheck.stat.dev !== beforeId.dev ||
        recheck.stat.ino !== beforeId.ino
      ) {
        return fail(
          "setup-copy-failed",
          "destination entry changed during overwrite; refusing replacement",
        );
      }
      try {
        renameSync(tempPath, destPath);
        tempNeedsUnlink = false;
      } catch (error) {
        return fail(
          "setup-copy-failed",
          "cannot replace destination file (" + errCode(error) + ")",
        );
      }
      bestEffortFsyncDir(activeDirFd);
      return { ok: true, status: "copied", path: relPath };
    } finally {
      if (tempNeedsUnlink && tempPath !== undefined) {
        safeUnlink(tempPath);
        tempNeedsUnlink = false;
      }
      for (let i = openedDirs.length - 1; i >= 0; i--) {
        const entry = openedDirs[i] as { readonly fd: number; readonly created: boolean };
        if (entry.created) {
          try {
            bestEffortFsyncDir(entry.fd);
          } catch {
            // Ignore fsync errors during cleanup.
          }
        }
        safeClose(entry.fd);
      }
      leafDirFd = undefined;
    }
  } catch (error) {
    return fail("setup-copy-failed", "unexpected copy failure (" + errCode(error) + ")");
  } finally {
    if (tempNeedsUnlink && tempPath !== undefined) {
      safeUnlink(tempPath);
    }
    safeClose(srcFd);
    safeClose(leafDirFd);
    safeClose(targetRoot.fd);
  }
}

type SymlinkTargetCheck =
  | { readonly status: "ok" }
  | { readonly status: "excluded" }
  | { readonly status: "escape"; readonly detail: string };

function pushSegmentsReversed(stack: string[], pathText: string): void {
  const parts = pathText.split("/");
  for (let i = parts.length - 1; i >= 0; i--) {
    const seg = parts[i] as string;
    if (seg !== "" && seg !== ".") stack.push(seg);
  }
}

export interface MergeSrcAlias {
  readonly canonicalSrcRel: string;
  readonly configuredSrcDir: string;
  readonly sourceRelPath: string;
}

export function isExcludedMergePath(
  relPath: string,
  srcAlias: MergeSrcAlias,
  excludes: readonly string[],
): boolean {
  if (matchesExclude(relPath, excludes)) return true;
  if (relPath === srcAlias.canonicalSrcRel) {
    return (
      matchesExclude(srcAlias.configuredSrcDir, excludes) ||
      matchesExclude(srcAlias.sourceRelPath, excludes)
    );
  }
  const prefix = srcAlias.canonicalSrcRel + "/";
  if (relPath.startsWith(prefix)) {
    const suffix = relPath.slice(prefix.length);
    if (matchesExclude(srcAlias.configuredSrcDir + "/" + suffix, excludes)) return true;
    if (
      srcAlias.sourceRelPath !== srcAlias.configuredSrcDir &&
      matchesExclude(srcAlias.sourceRelPath + "/" + suffix, excludes)
    ) {
      return true;
    }
  }
  return false;
}

// Verify a symlink target encountered during merge stays inside canonicalPrimary
// (up to maxSymlinkHops) and does not reference an excluded path inside primary.
export function inspectMergeSymlinkTarget(
  canonicalPrimary: string,
  linkParentRel: string,
  linkTarget: string,
  excludes: readonly string[],
  srcAlias: MergeSrcAlias,
): SymlinkTargetCheck {
  if (linkTarget === "" || linkTarget.includes("\0")) {
    return { status: "escape", detail: "symlink target is empty or contains NUL" };
  }
  const normPrimary = normalizeDirPath(canonicalPrimary);
  let cur = isAbsolute(linkTarget)
    ? "/"
    : linkParentRel === ""
      ? normPrimary
      : normPrimary + "/" + linkParentRel;
  const stack: string[] = [];
  if (isAbsolute(linkTarget)) {
    if (linkTarget !== "/") pushSegmentsReversed(stack, linkTarget.slice(1));
  } else {
    pushSegmentsReversed(stack, linkTarget);
  }
  let hops = 1;
  while (stack.length > 0) {
    const seg = stack.pop() as string;
    if (seg === "..") {
      const parent = dirname(cur);
      cur = parent;
      if (cur !== normPrimary && !insideRoot(cur, normPrimary)) {
        return { status: "escape", detail: "symlink target escapes primary checkout" };
      }
      continue;
    }
    const next = cur === "/" ? "/" + seg : cur + "/" + seg;
    if (next !== normPrimary && !insideRoot(next, normPrimary) && !insideRoot(normPrimary, next)) {
      return { status: "escape", detail: "symlink target escapes primary checkout" };
    }
    if (insideRoot(next, normPrimary)) {
      const nextRel = relativeInsideRoot(normPrimary, next);
      if (isExcludedMergePath(nextRel, srcAlias, excludes)) {
        return { status: "excluded" };
      }
      const st = lstatOptional(next);
      if ("exists" in st && st.exists && st.stat.isSymbolicLink()) {
        hops++;
        if (hops > maxSymlinkHops) {
          return { status: "escape", detail: "symlink hop limit exceeded" };
        }
        let nested: string;
        try {
          nested = readlinkSync(next);
        } catch (error) {
          return {
            status: "escape",
            detail: "cannot read nested symlink (" + errCode(error) + ")",
          };
        }
        if (nested === "" || nested.includes("\0")) {
          return { status: "escape", detail: "nested symlink target is invalid" };
        }
        if (isAbsolute(nested)) {
          cur = "/";
          if (nested !== "/") pushSegmentsReversed(stack, nested.slice(1));
        } else {
          pushSegmentsReversed(stack, nested);
        }
        continue;
      }
    }
    cur = next;
  }
  if (!insideRoot(cur, normPrimary) && cur !== normPrimary) {
    return { status: "escape", detail: "resolved symlink target is outside primary checkout" };
  }
  if (
    insideRoot(cur, normPrimary) &&
    isExcludedMergePath(relativeInsideRoot(normPrimary, cur), srcAlias, excludes)
  ) {
    return { status: "excluded" };
  }
  return { status: "ok" };
}

// Verify a preserved merge symlink will stay inside canonicalTarget when materialized
// under targetDir and will never copy an absolute symlink pointing into primary.
export function validateMergeSymlinkForTarget(
  canonicalTarget: string,
  linkParentDstRel: string,
  linkTarget: string,
  excludes: readonly string[],
): SymlinkTargetCheck {
  if (linkTarget === "" || linkTarget.includes("\0")) {
    return { status: "escape", detail: "symlink target is empty or contains NUL" };
  }
  if (isAbsolute(linkTarget)) {
    return {
      status: "escape",
      detail: "refusing to copy absolute symlink target into target checkout",
    };
  }
  const normTarget = normalizeDirPath(canonicalTarget);
  let cur = linkParentDstRel === "" ? normTarget : normTarget + "/" + linkParentDstRel;
  const stack: string[] = [];
  pushSegmentsReversed(stack, linkTarget);
  let seenNonParent = false;
  while (stack.length > 0) {
    const seg = stack.pop() as string;
    if (seg === "..") {
      if (seenNonParent) {
        return {
          status: "escape",
          detail: "symlink target must not traverse .. after a path segment",
        };
      }
      cur = dirname(cur);
      if (cur !== normTarget && !insideRoot(cur, normTarget)) {
        return { status: "escape", detail: "symlink target escapes target checkout" };
      }
      continue;
    }
    seenNonParent = true;
    const next = cur === "/" ? "/" + seg : cur + "/" + seg;
    if (next !== normTarget && !insideRoot(next, normTarget)) {
      return { status: "escape", detail: "symlink target escapes target checkout" };
    }
    cur = next;
  }
  if (cur !== normTarget && !insideRoot(cur, normTarget)) {
    return { status: "escape", detail: "resolved symlink target is outside target checkout" };
  }
  if (
    insideRoot(cur, normTarget) &&
    matchesExclude(relativeInsideRoot(normTarget, cur), excludes)
  ) {
    return { status: "excluded" };
  }
  return { status: "ok" };
}

interface MergeWalkFailure {
  readonly ok: false;
  readonly reason: "setup-copy-failed" | "setup-exclusion-violation" | "setup-symlink-escape";
  readonly detail: string;
  readonly path?: string;
}

function mergeDirRecursive(
  srcDirFd: number,
  dstDirFd: number,
  canonicalPrimary: string,
  canonicalTarget: string,
  relSrcPrefix: string,
  relDstPrefix: string,
  srcAlias: MergeSrcAlias,
  depth: number,
  options: MergeDirectoryAnchoredOptions,
  counts: MutableMergeCounts,
): { readonly ok: true } | MergeWalkFailure {
  if (depth >= maxMergeDepth) {
    return {
      ok: false,
      reason: "setup-copy-failed",
      detail: "merge recursion depth exceeded limit of " + String(maxMergeDepth),
      path: relSrcPrefix,
    };
  }
  let entries: string[];
  try {
    entries = readdirSync("/proc/self/fd/" + String(srcDirFd)).sort();
  } catch (error) {
    return {
      ok: false,
      reason: "setup-copy-failed",
      detail: "cannot read source directory (" + errCode(error) + ")",
      path: relSrcPrefix,
    };
  }

  for (const name of entries) {
    if (name === "" || name === "." || name === "..") continue;
    if (name === ".git") {
      return {
        ok: false,
        reason: "setup-exclusion-violation",
        detail: "refusing to merge .git entry",
        path: relSrcPrefix === "" ? name : relSrcPrefix + "/" + name,
      };
    }
    const entrySrcRel = relSrcPrefix === "" ? name : relSrcPrefix + "/" + name;
    const entryDstRel = relDstPrefix === "" ? name : relDstPrefix + "/" + name;
    if (
      isExcludedMergePath(entrySrcRel, srcAlias, options.excludes) ||
      matchesExclude(entryDstRel, options.excludes)
    ) {
      counts.skippedExcluded++;
      continue;
    }

    const srcPath = anchoredPath(srcDirFd, name);
    const dstPath = anchoredPath(dstDirFd, name);
    const srcStat = lstatOptional(srcPath);
    if ("error" in srcStat) {
      return {
        ok: false,
        reason: "setup-copy-failed",
        detail: "cannot inspect source entry (" + srcStat.error + ")",
        path: entrySrcRel,
      };
    }
    if (!srcStat.exists) {
      continue;
    }

    if (srcStat.stat.isDirectory()) {
      const dstStat = lstatOptional(dstPath);
      if ("error" in dstStat) {
        return {
          ok: false,
          reason: "setup-copy-failed",
          detail: "cannot inspect destination directory (" + dstStat.error + ")",
          path: entryDstRel,
        };
      }
      if (dstStat.exists && (dstStat.stat.isSymbolicLink() || !dstStat.stat.isDirectory())) {
        counts.skippedTarget++;
        continue;
      }

      const childDst = openOrCreateChildDirAnchored(dstDirFd, name, canonicalTarget, options);
      if (!childDst.ok) {
        if (childDst.reason === "setup-symlink-escape" && dstStat.exists) {
          counts.skippedTarget++;
          continue;
        }
        return { ok: false, reason: childDst.reason, detail: childDst.detail, path: entryDstRel };
      }
      if (childDst.created) {
        counts.createdDirs++;
      }

      let childSrcFd: number | undefined;
      try {
        try {
          childSrcFd = openSync(srcPath, dirOpenFlags);
        } catch (error) {
          const code = errCode(error);
          if (code === "ELOOP") {
            return {
              ok: false,
              reason: "setup-symlink-escape",
              detail: "source directory became a symlink",
              path: entrySrcRel,
            };
          }
          return {
            ok: false,
            reason: "setup-copy-failed",
            detail: "cannot open source directory (" + code + ")",
            path: entrySrcRel,
          };
        }
        const srcPathCheck = verifyOpenedSourceFdPath(
          childSrcFd,
          canonicalPrimary,
          canonicalPrimary + "/" + entrySrcRel,
          options.excludes,
          options,
          "directory",
        );
        if (!srcPathCheck.ok) {
          return {
            ok: false,
            reason: srcPathCheck.reason,
            detail: srcPathCheck.detail,
            path: entrySrcRel,
          };
        }
        const walk = mergeDirRecursive(
          childSrcFd,
          childDst.fd,
          canonicalPrimary,
          canonicalTarget,
          entrySrcRel,
          entryDstRel,
          srcAlias,
          depth + 1,
          options,
          counts,
        );
        if (!walk.ok) return walk;
      } finally {
        safeClose(childSrcFd);
        if (childDst.created) {
          try {
            finalizeCreatedDir(childDst.fd, options.step.dirMode);
          } catch {
            // Preserve partial state cleanly without throwing over caller error.
          }
        }
        safeClose(childDst.fd);
      }
      continue;
    }

    if (srcStat.stat.isSymbolicLink()) {
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(srcPath);
      } catch (error) {
        return {
          ok: false,
          reason: "setup-copy-failed",
          detail: "cannot read source symlink (" + errCode(error) + ")",
          path: entrySrcRel,
        };
      }
      const targetCheck = inspectMergeSymlinkTarget(
        canonicalPrimary,
        relSrcPrefix,
        linkTarget,
        options.excludes,
        srcAlias,
      );
      if (targetCheck.status === "excluded") {
        counts.skippedExcluded++;
        continue;
      }
      if (targetCheck.status === "escape") {
        return {
          ok: false,
          reason: "setup-symlink-escape",
          detail: targetCheck.detail,
          path: entrySrcRel,
        };
      }
      const dstLinkCheck = validateMergeSymlinkForTarget(
        canonicalTarget,
        relDstPrefix,
        linkTarget,
        options.excludes,
      );
      if (dstLinkCheck.status === "excluded") {
        counts.skippedExcluded++;
        continue;
      }
      if (dstLinkCheck.status === "escape") {
        return {
          ok: false,
          reason: "setup-symlink-escape",
          detail: dstLinkCheck.detail,
          path: entrySrcRel,
        };
      }
      const dstStat = lstatOptional(dstPath);
      if ("error" in dstStat) {
        return {
          ok: false,
          reason: "setup-copy-failed",
          detail: "cannot inspect destination entry (" + dstStat.error + ")",
          path: entryDstRel,
        };
      }
      if (dstStat.exists) {
        counts.preserved++;
        continue;
      }
      try {
        symlinkSync(linkTarget, dstPath);
        counts.symlinksCreated++;
        bestEffortFsyncDir(dstDirFd);
      } catch (error) {
        if (errCode(error) === "EEXIST") {
          counts.preserved++;
        } else {
          return {
            ok: false,
            reason: "setup-copy-failed",
            detail: "cannot create destination symlink (" + errCode(error) + ")",
            path: entryDstRel,
          };
        }
      }
      continue;
    }

    if (srcStat.stat.isFile()) {
      const dstStat = lstatOptional(dstPath);
      if ("error" in dstStat) {
        return {
          ok: false,
          reason: "setup-copy-failed",
          detail: "cannot inspect destination entry (" + dstStat.error + ")",
          path: entryDstRel,
        };
      }
      if (dstStat.exists) {
        counts.preserved++;
        continue;
      }
      let srcFileFd: number | undefined;
      let tempPath: string | undefined;
      try {
        try {
          srcFileFd = openSync(srcPath, srcFileOpenFlags);
        } catch (error) {
          const code = errCode(error);
          if (code === "ELOOP") {
            return {
              ok: false,
              reason: "setup-symlink-escape",
              detail: "source file became a symlink",
              path: entrySrcRel,
            };
          }
          return {
            ok: false,
            reason: "setup-copy-failed",
            detail: "cannot open source file (" + code + ")",
            path: entrySrcRel,
          };
        }
        const opened = fstatSync(srcFileFd, { bigint: true });
        if (!opened.isFile()) {
          return {
            ok: false,
            reason: "setup-copy-failed",
            detail: "source entry is not a regular file",
            path: entrySrcRel,
          };
        }
        const srcFileCheck = verifyOpenedSourceFdPath(
          srcFileFd,
          canonicalPrimary,
          canonicalPrimary + "/" + entrySrcRel,
          options.excludes,
          options,
          "file",
        );
        if (!srcFileCheck.ok) {
          return {
            ok: false,
            reason: srcFileCheck.reason,
            detail: srcFileCheck.detail,
            path: entrySrcRel,
          };
        }
        const temp = writeTempCopyAnchored(srcFileFd, dstDirFd, options.step.fileMode);
        if (!temp.ok) {
          return {
            ok: false,
            reason: "setup-copy-failed",
            detail: temp.detail,
            path: entryDstRel,
          };
        }
        tempPath = temp.tempPath;
        try {
          linkSync(tempPath, dstPath);
          counts.copied++;
          bestEffortFsyncDir(dstDirFd);
        } catch (error) {
          if (errCode(error) === "EEXIST") {
            counts.preserved++;
          } else {
            return {
              ok: false,
              reason: "setup-copy-failed",
              detail: "cannot publish merged file (" + errCode(error) + ")",
              path: entryDstRel,
            };
          }
        }
      } finally {
        if (tempPath !== undefined) safeUnlink(tempPath);
        safeClose(srcFileFd);
      }
      continue;
    }

    return {
      ok: false,
      reason: "setup-copy-failed",
      detail: "refusing to copy non-regular source entry",
      path: entrySrcRel,
    };
  }

  return { ok: true };
}

// Merge a verified primary directory into canonicalTarget/step.targetDir anchored
// on verified dirfds. Existing destination entries are never overwritten; excluded
// directories/globs and excluded symlink targets are skipped without copying.
export function mergeDirectoryAnchored(
  options: MergeDirectoryAnchoredOptions,
): MergeDirectoryAnchoredResult {
  const counts: MutableMergeCounts = {
    copied: 0,
    preserved: 0,
    skippedExcluded: 0,
    skippedTarget: 0,
    createdDirs: 0,
    symlinksCreated: 0,
  };
  const fail = (
    reason: "setup-copy-failed" | "setup-exclusion-violation" | "setup-symlink-escape",
    detail: string,
    path?: string,
  ): MergeDirectoryAnchoredResult => ({
    ok: false,
    reason,
    detail: sanitizeDiagnostic(detail),
    ...(path !== undefined ? { path: sanitizeDiagnostic(path) } : {}),
    counts: snapshotCounts(counts),
  });

  if (
    !validateSafeRelativePath(options.step.sourceDir) ||
    !validateSafeRelativePath(options.step.targetDir) ||
    !validateSafeRelativePath(options.source.relPath)
  ) {
    return fail("setup-copy-failed", "invalid merge source or target relative path");
  }
  if (!isValidAbsPath(options.canonicalPrimary) || !isValidAbsPath(options.canonicalTarget)) {
    return fail("setup-copy-failed", "primary and target roots must be valid absolute paths");
  }
  if (!isValidAbsPath(options.source.canonicalPath)) {
    return fail("setup-copy-failed", "source canonical path is invalid");
  }

  const normPrimary = normalizeDirPath(options.canonicalPrimary);
  const normTarget = normalizeDirPath(options.canonicalTarget);
  const normSource = normalizeDirPath(options.source.canonicalPath);

  if (!insideRoot(normSource, normPrimary)) {
    return fail("setup-symlink-escape", "source directory is outside primary checkout");
  }
  const canonicalSrcRel = relativeInsideRoot(normPrimary, normSource);
  if (
    matchesExclude(options.source.relPath, options.excludes) ||
    matchesExclude(options.step.sourceDir, options.excludes) ||
    matchesExclude(options.step.targetDir, options.excludes) ||
    matchesExclude(canonicalSrcRel, options.excludes)
  ) {
    return fail("setup-exclusion-violation", "merge source or target matches an exclusion pattern");
  }

  const targetRoot = openVerifiedRootDir(normTarget, options);
  if (!targetRoot.ok) {
    return fail("setup-copy-failed", targetRoot.detail);
  }
  const primaryRoot = openVerifiedRootDir(normPrimary, options);
  if (!primaryRoot.ok) {
    safeClose(targetRoot.fd);
    return fail("setup-copy-failed", primaryRoot.detail);
  }

  let srcDirFd: number | undefined;
  const openedTargetDirs: {
    readonly fd: number;
    readonly created: boolean;
    readonly isLeaf: boolean;
  }[] = [];

  try {
    const targetSegments = options.step.targetDir.split("/");
    let curDstFd = targetRoot.fd;
    let builtTargetRel = "";
    for (let i = 0; i < targetSegments.length; i++) {
      const seg = targetSegments[i] as string;
      const isLeaf = i === targetSegments.length - 1;
      builtTargetRel = builtTargetRel === "" ? seg : builtTargetRel + "/" + seg;
      const segPath = anchoredPath(curDstFd, seg);
      const st = lstatOptional(segPath);
      if ("error" in st) {
        return fail(
          "setup-copy-failed",
          "cannot inspect merge target (" + st.error + ")",
          builtTargetRel,
        );
      }
      if (st.exists && (st.stat.isSymbolicLink() || !st.stat.isDirectory())) {
        counts.skippedTarget++;
        return {
          ok: true,
          status: "skipped-target",
          counts: snapshotCounts(counts),
        };
      }
      const next = openOrCreateChildDirAnchored(curDstFd, seg, targetRoot.canonical, options);
      if (!next.ok) {
        if (next.reason === "setup-symlink-escape" && st.exists) {
          counts.skippedTarget++;
          return {
            ok: true,
            status: "skipped-target",
            counts: snapshotCounts(counts),
          };
        }
        return fail(next.reason, next.detail, builtTargetRel);
      }
      if (next.created) {
        counts.createdDirs++;
      }
      openedTargetDirs.push({ fd: next.fd, created: next.created, isLeaf });
      curDstFd = next.fd;
    }

    try {
      srcDirFd = openSync(normSource, dirOpenFlags);
    } catch (error) {
      const code = errCode(error);
      if (code === "ELOOP") {
        return fail(
          "setup-symlink-escape",
          "source directory is a symlink",
          options.step.sourceDir,
        );
      }
      return fail(
        "setup-copy-failed",
        "cannot open source directory (" + code + ")",
        options.step.sourceDir,
      );
    }
    const srcCheck = verifyOpenedSourceFdPath(
      srcDirFd,
      primaryRoot.canonical,
      normSource,
      options.excludes,
      options,
      "directory",
    );
    if (!srcCheck.ok) {
      return fail(srcCheck.reason, srcCheck.detail, options.step.sourceDir);
    }

    const srcAlias: MergeSrcAlias = {
      canonicalSrcRel,
      configuredSrcDir: options.step.sourceDir,
      sourceRelPath: options.source.relPath,
    };
    const walk = mergeDirRecursive(
      srcDirFd,
      curDstFd,
      primaryRoot.canonical,
      targetRoot.canonical,
      canonicalSrcRel,
      options.step.targetDir,
      srcAlias,
      0,
      options,
      counts,
    );
    if (!walk.ok) {
      return fail(walk.reason, walk.detail, walk.path);
    }
    return {
      ok: true,
      status: "merged",
      counts: snapshotCounts(counts),
    };
  } catch (error) {
    return fail("setup-copy-failed", "unexpected merge failure (" + errCode(error) + ")");
  } finally {
    safeClose(srcDirFd);
    for (let i = openedTargetDirs.length - 1; i >= 0; i--) {
      const item = openedTargetDirs[i] as {
        readonly fd: number;
        readonly created: boolean;
        readonly isLeaf: boolean;
      };
      if (item.created) {
        try {
          finalizeCreatedDir(item.fd, item.isLeaf ? options.step.dirMode : 0o700);
        } catch {
          // Ignore finalize errors during teardown.
        }
      }
      safeClose(item.fd);
    }
    safeClose(primaryRoot.fd);
    safeClose(targetRoot.fd);
  }
}
