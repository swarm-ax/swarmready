import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { shellQuote } from "../shared/output.ts";
import { discoverGit, type GitInspection } from "./git.ts";
import { closeOnExec, isTmpPath } from "./lock-dir.ts";
import {
  excludeOverlapsPath,
  matchesExclude,
  sanitizeDiagnostic,
  type ProjectWorktreeConfig,
} from "./setup-config.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const linuxCloseOnExec = process.platform === "linux" ? closeOnExec : 0;
const controlChars = /[\p{Cc}]/u;
const maxSymlinkHops = 40;
const maxCanonicalPathBytes = 4096;
const maxIndexBufferBytes = 16 * 1024 * 1024;
const maxIndexPathBytes = 65536;
const tmpFilesystems = new Set(["tmpfs", "ramfs"]);

export type SetupPreflightReason =
  | "setup-source-invalid"
  | "setup-source-missing"
  | "setup-target-invalid"
  | "setup-target-is-primary"
  | "setup-target-tmp"
  | "setup-symlink-escape"
  | "setup-exclusion-violation";

export interface VerifiedSource {
  readonly stepId: string;
  readonly kind: "copy" | "merge";
  readonly relPath: string;
  readonly canonicalPath: string;
  readonly isSymlink: boolean;
}

export interface MissingSource {
  readonly stepId: string;
  readonly kind: "copy" | "merge";
  readonly relPath: string;
}

export interface SetupPreflightSuccess {
  readonly ok: true;
  readonly canonicalPrimary: string;
  readonly canonicalTarget: string;
  readonly sourceMode: "explicit" | "common-dir";
  readonly requiredSources: readonly VerifiedSource[];
  readonly skippedSources: readonly MissingSource[];
  readonly prunedExcludes: readonly string[];
}

export interface SetupPreflightFailure {
  readonly ok: false;
  readonly reason: SetupPreflightReason;
  readonly detail: string;
  readonly next: string;
  readonly stepId?: string;
  readonly path?: string;
  readonly exactPrimary?: true;
}

export type SetupPreflightResult = SetupPreflightSuccess | SetupPreflightFailure;

export interface SetupPreflightOptions {
  readonly config: ProjectWorktreeConfig;
  readonly target: string;
  readonly source?: string;
  readonly cwd?: string;
  readonly git?: GitInspection;
  readonly allowTmpTarget?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly readMountinfo?: () => string;
  readonly readFdinfo?: (fd: number) => string;
  readonly readFdPath?: (fd: number) => string;
  readonly repairCommand?: string;
}

function normalizeDirPath(p: string): string {
  const resolved = resolve(p);
  return resolved.length > 1 && resolved.endsWith("/") ? resolved.slice(0, -1) : resolved;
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

function isValidAbsPath(p: string): boolean {
  return p !== "" && isAbsolute(p) && !p.includes("\0") && !controlChars.test(p);
}

function fail(
  reason: SetupPreflightReason,
  detail: string,
  next: string,
  extra?: { readonly stepId?: string; readonly path?: string; readonly exactPrimary?: true },
): SetupPreflightFailure {
  return {
    ok: false,
    reason,
    detail: sanitizeDiagnostic(detail),
    next: sanitizeDiagnostic(next),
    ...(extra?.stepId !== undefined ? { stepId: extra.stepId } : {}),
    ...(extra?.path !== undefined ? { path: sanitizeDiagnostic(extra.path) } : {}),
    ...(extra?.exactPrimary === true ? { exactPrimary: true as const } : {}),
  };
}

function pushSegmentsReversed(stack: string[], pathText: string): void {
  const parts = pathText.split("/");
  for (let i = parts.length - 1; i >= 0; i--) {
    const seg = parts[i] as string;
    if (seg !== "" && seg !== ".") stack.push(seg);
  }
}

// Canonicalize an existing path without calling realpathSync (disallowed by
// worktree-program lint guard). Walks segments via lstatSync/readlinkSync using
// a reversed stack to avoid O(n^2) shift/unshift on long paths.
export function canonicalizePath(
  input: string,
):
  | { readonly ok: true; readonly canonical: string }
  | { readonly ok: false; readonly code: string; readonly detail: string } {
  if (!isValidAbsPath(input)) {
    return { ok: false, code: "EINVAL", detail: "path must be absolute without control chars" };
  }
  if (Buffer.byteLength(input, "utf8") > maxCanonicalPathBytes) {
    return { ok: false, code: "ENAMETOOLONG", detail: "path exceeds maximum length" };
  }
  let cur = "/";
  const stack: string[] = [];
  if (input !== "/") pushSegmentsReversed(stack, input.slice(1));
  let hops = 0;
  while (stack.length > 0) {
    const seg = stack.pop() as string;
    if (seg === "..") {
      cur = dirname(cur);
      continue;
    }
    const next = cur === "/" ? "/" + seg : cur + "/" + seg;
    if (Buffer.byteLength(next, "utf8") > maxCanonicalPathBytes) {
      return { ok: false, code: "ENAMETOOLONG", detail: "path exceeds maximum length" };
    }
    let st: BigIntStats;
    try {
      st = lstatSync(next, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown";
      return { ok: false, code, detail: "cannot inspect path (" + code + ")" };
    }
    if (st.isSymbolicLink()) {
      hops++;
      if (hops > maxSymlinkHops) {
        return { ok: false, code: "ELOOP", detail: "symlink loop exceeded limit" };
      }
      let target: string;
      try {
        target = readlinkSync(next);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "unknown";
        return { ok: false, code, detail: "cannot read symlink (" + code + ")" };
      }
      if (target === "" || target.includes("\0")) {
        return { ok: false, code: "EINVAL", detail: "invalid symlink target" };
      }
      if (Buffer.byteLength(target, "utf8") > maxCanonicalPathBytes) {
        return { ok: false, code: "ENAMETOOLONG", detail: "symlink target exceeds maximum length" };
      }
      if (isAbsolute(target)) {
        cur = "/";
        if (target !== "/") pushSegmentsReversed(stack, target.slice(1));
      } else {
        pushSegmentsReversed(stack, target);
      }
    } else {
      cur = next;
    }
  }
  return { ok: true, canonical: cur };
}

function findMountType(mountinfo: string, mntId: string): string | undefined {
  for (const line of mountinfo.split("\n")) {
    if (!line) continue;
    const parts = line.split(" ");
    if (parts[0] !== mntId) continue;
    const dash = parts.indexOf("-", 6);
    if (dash < 6 || parts.length < dash + 4) return undefined;
    return parts[dash + 1];
  }
  return undefined;
}

function verifyDirectoryFd(
  dir: string,
  readFdPath?: (fd: number) => string,
  platform: NodeJS.Platform = process.platform,
):
  | {
      readonly ok: true;
      readonly fd: number;
      readonly stat: BigIntStats;
      readonly canonical: string;
    }
  | { readonly ok: false; readonly detail: string } {
  let fd: number;
  try {
    const flags =
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | linuxCloseOnExec;
    fd = openSync(dir, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return { ok: false, detail: "cannot open directory (" + code + ")" };
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    const listed = lstatSync(dir, { bigint: true });
    if (
      !opened.isDirectory() ||
      !listed.isDirectory() ||
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino
    ) {
      closeSync(fd);
      return { ok: false, detail: "directory changed during verification" };
    }
    let canonical = dir;
    if (platform === "linux" || readFdPath !== undefined) {
      try {
        canonical = (readFdPath ?? ((id) => readlinkSync("/proc/self/fd/" + String(id))))(fd);
      } catch {
        closeSync(fd);
        return { ok: false, detail: "cannot resolve canonical directory path" };
      }
      if (!isAbsolute(canonical) || canonical.endsWith(" (deleted)")) {
        closeSync(fd);
        return { ok: false, detail: "directory is deleted or unresolvable" };
      }
    }
    return { ok: true, fd, stat: opened, canonical: normalizeDirPath(canonical) };
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error on failure cleanup.
    }
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return { ok: false, detail: "cannot stat directory (" + code + ")" };
  }
}

interface WorktreeRegistration {
  readonly path: string;
  readonly bare: boolean;
}

function parseWorktreeRegistrations(raw: Buffer): WorktreeRegistration[] | undefined {
  let decoded: string;
  try {
    decoded = utf8.decode(raw);
  } catch {
    return undefined;
  }
  const entries: WorktreeRegistration[] = [];
  let currentPath: string | undefined;
  let bare = false;
  for (const field of decoded.split("\0")) {
    if (field === "") {
      if (currentPath !== undefined) {
        entries.push({ path: currentPath, bare });
        currentPath = undefined;
        bare = false;
      }
      continue;
    }
    if (currentPath === undefined) {
      if (field.startsWith("worktree ")) {
        currentPath = field.slice("worktree ".length);
      }
      continue;
    }
    if (field === "bare") bare = true;
  }
  if (currentPath !== undefined) {
    entries.push({ path: currentPath, bare });
  }
  return entries.length === 0 ? undefined : entries;
}

type TmpMountResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "setup-target-tmp"; readonly fsType: string }
  | { readonly ok: false; readonly reason: "setup-target-invalid"; readonly detail: string };

function checkTmpMount(fd: number, options: SetupPreflightOptions): TmpMountResult {
  const platform = options.platform ?? process.platform;
  if (
    platform !== "linux" &&
    options.readFdinfo === undefined &&
    options.readMountinfo === undefined
  ) {
    return { ok: true };
  }
  let mntId: string | undefined;
  try {
    const fdinfo = (
      options.readFdinfo ?? ((id) => readFileSync("/proc/self/fdinfo/" + String(id), "latin1"))
    )(fd);
    mntId = /^mnt_id:\s+(\d+)$/mu.exec(fdinfo)?.[1];
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return {
      ok: false,
      reason: "setup-target-invalid",
      detail: "cannot read /proc/self/fdinfo to verify target mount (" + code + ")",
    };
  }
  if (mntId === undefined) {
    return {
      ok: false,
      reason: "setup-target-invalid",
      detail: "missing mnt_id in /proc/self/fdinfo; cannot verify target mount",
    };
  }
  let fsType: string | undefined;
  try {
    const table = (
      options.readMountinfo ?? (() => readFileSync("/proc/self/mountinfo", "latin1"))
    )();
    fsType = findMountType(table, mntId);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return {
      ok: false,
      reason: "setup-target-invalid",
      detail: "cannot read /proc/self/mountinfo to verify target mount (" + code + ")",
    };
  }
  if (fsType === undefined || fsType === "") {
    return {
      ok: false,
      reason: "setup-target-invalid",
      detail: "cannot determine filesystem type for mnt_id " + mntId + " in /proc/self/mountinfo",
    };
  }
  if (tmpFilesystems.has(fsType)) return { ok: false, reason: "setup-target-tmp", fsType };
  return { ok: true };
}

type InsideResolveResult =
  | { readonly status: "ok"; readonly canonical: string; readonly isSymlink: boolean }
  | { readonly status: "missing"; readonly detail: string }
  | { readonly status: "escape"; readonly detail: string }
  | { readonly status: "error"; readonly detail: string };

// Resolve a repo-relative path within canonicalPrimary, verifying at every
// symlink hop (including dangling symlinks) that the target stays inside
// canonicalPrimary before touching the destination.
function resolveInsidePrimary(
  canonicalPrimary: string,
  relPath: string,
  expectedKind: "file" | "dir",
  readFdPath?: (fd: number) => string,
  platform: NodeJS.Platform = process.platform,
): InsideResolveResult {
  let cur = canonicalPrimary;
  const queue = relPath.split("/");
  let hops = 0;
  let sawSymlink = false;
  while (queue.length > 0) {
    const seg = queue.shift() as string;
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      const parent = dirname(cur);
      if (parent !== canonicalPrimary && !insideRoot(parent, canonicalPrimary)) {
        return { status: "escape", detail: "source path escapes primary checkout via .." };
      }
      cur = parent;
      continue;
    }
    const next = cur === "/" ? "/" + seg : cur + "/" + seg;
    if (
      !insideRoot(next, canonicalPrimary) &&
      next !== canonicalPrimary &&
      !insideRoot(canonicalPrimary, next)
    ) {
      return { status: "escape", detail: "source path resolves outside primary checkout" };
    }
    let st: BigIntStats;
    try {
      st = lstatSync(next, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown";
      if (code === "ENOENT") return { status: "missing", detail: "source path does not exist" };
      return { status: "error", detail: "cannot inspect source path (" + code + ")" };
    }
    if (st.isSymbolicLink()) {
      sawSymlink = true;
      hops++;
      if (hops > maxSymlinkHops) {
        return { status: "escape", detail: "source symlink loop exceeded limit" };
      }
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(next);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "unknown";
        return { status: "error", detail: "cannot read source symlink (" + code + ")" };
      }
      if (linkTarget === "" || linkTarget.includes("\0")) {
        return { status: "escape", detail: "source symlink target is invalid" };
      }
      if (isAbsolute(linkTarget)) {
        cur = "/";
        queue.unshift(...(linkTarget === "/" ? [] : linkTarget.slice(1).split("/")));
      } else {
        queue.unshift(...linkTarget.split("/"));
      }
    } else {
      cur = next;
    }
  }
  if (!insideRoot(cur, canonicalPrimary)) {
    return { status: "escape", detail: "resolved source path is outside primary checkout" };
  }
  if (expectedKind === "file") {
    let fd: number;
    try {
      fd = openSync(
        cur,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | linuxCloseOnExec,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown";
      if (code === "ENOENT") return { status: "missing", detail: "source file disappeared" };
      if (code === "ELOOP")
        return { status: "escape", detail: "source file became a symlink during preflight" };
      return { status: "error", detail: "cannot open source file (" + code + ")" };
    }
    try {
      const opened = fstatSync(fd, { bigint: true });
      const listed = lstatSync(cur, { bigint: true });
      if (
        !opened.isFile() ||
        !listed.isFile() ||
        opened.dev !== listed.dev ||
        opened.ino !== listed.ino
      ) {
        return { status: "error", detail: "source path is not a regular file" };
      }
      return { status: "ok", canonical: cur, isSymlink: sawSymlink };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown";
      return { status: "error", detail: "cannot stat source file (" + code + ")" };
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
  const dirCheck = verifyDirectoryFd(cur, readFdPath, platform);
  if (!dirCheck.ok)
    return { status: "error", detail: "source directory invalid: " + dirCheck.detail };
  try {
    closeSync(dirCheck.fd);
  } catch {
    // Ignore close errors.
  }
  if (!insideRoot(dirCheck.canonical, canonicalPrimary)) {
    return {
      status: "escape",
      detail: "opened source directory escaped primary checkout",
    };
  }
  return { status: "ok", canonical: dirCheck.canonical, isSymlink: sawSymlink };
}

function readSmallRegularFile(filePath: string, maxBytes: number): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | linuxCloseOnExec,
    );
  } catch {
    return undefined;
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    const listed = lstatSync(filePath, { bigint: true });
    if (
      !opened.isFile() ||
      !listed.isFile() ||
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino ||
      opened.size > BigInt(maxBytes)
    ) {
      return undefined;
    }
    const buf = Buffer.alloc(Number(opened.size) + 1);
    let len = 0;
    for (;;) {
      const n = readSync(fd, buf, len, buf.length - len, null);
      if (n === 0) break;
      len += n;
      if (len > maxBytes) return undefined;
    }
    return buf.subarray(0, len);
  } catch {
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close errors during read cleanup.
    }
  }
}

function resolveRepoGitDirs(
  repoRoot: string,
  readFdPath?: (fd: number) => string,
  platform: NodeJS.Platform = process.platform,
): { readonly gitDir: string; readonly commonDir: string } | undefined {
  const dotGitPath = join(repoRoot, ".git");
  const dotGitCanon = canonicalizePath(dotGitPath);
  if (!dotGitCanon.ok) return undefined;
  let st: BigIntStats;
  try {
    st = lstatSync(dotGitCanon.canonical, { bigint: true });
  } catch {
    return undefined;
  }
  let gitDirPath: string;
  if (st.isDirectory()) {
    gitDirPath = dotGitCanon.canonical;
  } else if (st.isFile()) {
    const rawDotGit = readSmallRegularFile(dotGitCanon.canonical, 4096);
    if (rawDotGit === undefined) return undefined;
    let text: string;
    try {
      text = utf8.decode(rawDotGit);
    } catch {
      return undefined;
    }
    const match = /^gitdir: (.+)\r?\n?$/u.exec(text);
    if (match === null) return undefined;
    const rawTarget = match[1] as string;
    const resolvedTarget = isAbsolute(rawTarget)
      ? rawTarget
      : repoRoot === "/"
        ? "/" + rawTarget
        : repoRoot + "/" + rawTarget;
    if (!isValidAbsPath(resolvedTarget)) return undefined;
    const targetCanon = canonicalizePath(resolvedTarget);
    if (!targetCanon.ok) return undefined;
    gitDirPath = targetCanon.canonical;
  } else {
    return undefined;
  }
  const gitDirCheck = verifyDirectoryFd(gitDirPath, readFdPath, platform);
  if (!gitDirCheck.ok) return undefined;
  const canonicalGitDir = gitDirCheck.canonical;
  try {
    closeSync(gitDirCheck.fd);
  } catch {
    // Ignore close errors.
  }

  const commonDirFile = join(canonicalGitDir, "commondir");
  let commonStat: BigIntStats;
  try {
    commonStat = lstatSync(commonDirFile, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { gitDir: canonicalGitDir, commonDir: canonicalGitDir } : undefined;
  }
  if (!commonStat.isFile()) return undefined;
  const rawCommon = readSmallRegularFile(commonDirFile, 4096);
  if (rawCommon === undefined) return undefined;
  let commonText: string;
  try {
    commonText = utf8.decode(rawCommon).replace(/\r?\n$/u, "");
  } catch {
    return undefined;
  }
  if (commonText === "" || commonText.includes("\0") || controlChars.test(commonText)) {
    return undefined;
  }
  const resolvedCommon = isAbsolute(commonText)
    ? commonText
    : canonicalGitDir === "/"
      ? "/" + commonText
      : canonicalGitDir + "/" + commonText;
  if (!isValidAbsPath(resolvedCommon)) return undefined;
  const commonCanon = canonicalizePath(resolvedCommon);
  if (!commonCanon.ok) return undefined;
  const commonCheck = verifyDirectoryFd(commonCanon.canonical, readFdPath, platform);
  if (!commonCheck.ok) return undefined;
  const canonicalCommon = commonCheck.canonical;
  try {
    closeSync(commonCheck.fd);
  } catch {
    // Ignore close errors.
  }
  return { gitDir: canonicalGitDir, commonDir: canonicalCommon };
}

function isOwnLinkedWorktree(
  canonicalTarget: string,
  canonicalPrimary: string,
  readFdPath?: (fd: number) => string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const primaryDirs = resolveRepoGitDirs(canonicalPrimary, readFdPath, platform);
  if (primaryDirs === undefined) return false;
  const targetDotGit = join(canonicalTarget, ".git");
  const rawDotGit = readSmallRegularFile(targetDotGit, 4096);
  if (rawDotGit === undefined) return false;
  let dotGitText: string;
  try {
    dotGitText = utf8.decode(rawDotGit);
  } catch {
    return false;
  }
  const match = /^gitdir: (.+)\r?\n?$/u.exec(dotGitText);
  if (match === null) return false;
  const rawAdminPath = match[1] as string;
  const resolvedAdmin = isAbsolute(rawAdminPath)
    ? rawAdminPath
    : canonicalTarget + "/" + rawAdminPath;
  if (!isValidAbsPath(resolvedAdmin)) return false;
  const adminCanon = canonicalizePath(resolvedAdmin);
  if (!adminCanon.ok) return false;
  const adminCheck = verifyDirectoryFd(adminCanon.canonical, readFdPath, platform);
  if (!adminCheck.ok) return false;
  const canonicalAdmin = adminCheck.canonical;
  try {
    closeSync(adminCheck.fd);
  } catch {
    // Ignore close errors.
  }
  if (canonicalAdmin === primaryDirs.gitDir || canonicalAdmin === primaryDirs.commonDir) {
    return false;
  }
  const adminParent = dirname(canonicalAdmin);
  if (basename(adminParent) !== "worktrees") return false;
  if (dirname(adminParent) !== primaryDirs.commonDir) return false;
  const backRaw = readSmallRegularFile(join(canonicalAdmin, "gitdir"), 4096);
  if (backRaw === undefined) return false;
  let backText: string;
  try {
    backText = utf8.decode(backRaw).replace(/\r?\n$/u, "");
  } catch {
    return false;
  }
  if (backText === "" || backText.includes("\0") || controlChars.test(backText)) return false;
  const backResolved = isAbsolute(backText) ? backText : canonicalAdmin + "/" + backText;
  const backCanon = canonicalizePath(backResolved);
  return backCanon.ok && backCanon.canonical === targetDotGit;
}

function indexHashLength(commonDir: string): 20 | 32 {
  const rawConfig = readSmallRegularFile(join(commonDir, "config"), 65536);
  if (rawConfig === undefined) return 20;
  const text = rawConfig.toString("latin1");
  let inExtensions = false;
  for (const line of text.split(/\r?\n/u)) {
    const section = /^\s*\[([^\]]+)\]\s*$/u.exec(line);
    if (section !== null) {
      inExtensions = (section[1] as string).trim().toLowerCase() === "extensions";
      continue;
    }
    if (inExtensions && /^\s*objectformat\s*=\s*sha256\s*(?:[#;].*)?$/iu.test(line)) {
      return 32;
    }
  }
  return 20;
}

function isSafeIndexPath(name: Buffer): boolean {
  if (name.length === 0 || name[0] === 0x2f || name.includes(0x00)) return false;
  let start = 0;
  while (start <= name.length) {
    let end = name.indexOf(0x2f, start);
    if (end < 0) end = name.length;
    const segLen = end - start;
    if (segLen === 0) return false;
    if (segLen === 1 && name[start] === 0x2e) return false;
    if (segLen === 2 && name[start] === 0x2e && name[start + 1] === 0x2e) return false;
    if (
      segLen === 4 &&
      name[start] === 0x2e &&
      name[start + 1] === 0x67 &&
      name[start + 2] === 0x69 &&
      name[start + 3] === 0x74
    ) {
      return false;
    }
    if (end === name.length) break;
    start = end + 1;
  }
  return true;
}

function indexEntryExistsInPrimary(
  primaryBuf: Buffer,
  slashBuf: Buffer,
  name: Buffer,
  mode: number,
): boolean {
  if (!isSafeIndexPath(name)) return false;
  const fileType = mode >>> 12;
  if (fileType !== 0o10 && fileType !== 0o12 && fileType !== 0o16) return false;
  try {
    const rawPath = Buffer.concat([primaryBuf, slashBuf, name]);
    const pathText = utf8.decode(rawPath);
    if (!Buffer.from(pathText, "utf8").equals(rawPath)) return false;
    const st = lstatSync(pathText, { bigint: true });
    if (fileType === 0o10) return st.isFile();
    if (fileType === 0o12) return st.isSymbolicLink();
    return st.isDirectory();
  } catch {
    return false;
  }
}

type IndexPresenceStatus = "no-entries" | "has-tracked-file" | "all-missing" | "error";

// Verify read-only (zero writes, zero subprocesses) that at least one tracked
// entry in commonDir/index (or its split-index sharedindex.<oid>) exists in
// canonicalPrimary with a matching file type. Catches a --separate-git-dir named
// ".git" even when its holder directory is non-empty or uses core.splitIndex.
function verifyPrimaryMatchesCommonIndex(
  commonDir: string,
  canonicalPrimary: string,
  indexPath: string = join(commonDir, "index"),
  depth = 0,
): IndexPresenceStatus {
  const hashLen = indexHashLength(commonDir);
  let fd: number;
  try {
    fd = openSync(
      indexPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | linuxCloseOnExec,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "no-entries" : "error";
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) return "error";
    if (st.size === 0n) return "no-entries";
    if (st.size < 12n) return "error";

    const header = Buffer.alloc(12);
    let headerRead = 0;
    while (headerRead < 12) {
      const n = readSync(fd, header, headerRead, 12 - headerRead, null);
      if (n === 0) return "error";
      headerRead += n;
    }
    if (header[0] !== 0x44 || header[1] !== 0x49 || header[2] !== 0x52 || header[3] !== 0x43)
      return "error";
    const version = header.readUInt32BE(4);
    if (version !== 2 && version !== 3 && version !== 4) return "error";
    const entryCount = header.readUInt32BE(8);

    let buf = Buffer.alloc(65536);
    let pos = 0;
    let end = 0;
    let eof = false;
    let bytesRead = 12n;

    const remainingBytes = (): bigint => st.size - bytesRead + BigInt(end - pos);

    const ensure = (needed: number): boolean => {
      if (end - pos >= needed) return true;
      if (eof) return false;
      const available = end - pos;
      if (pos > 0) {
        buf.copy(buf, 0, pos, end);
        pos = 0;
        end = available;
      }
      if (needed > buf.length) {
        if (needed > maxIndexBufferBytes) return false;
        const grown = Buffer.alloc(Math.min(maxIndexBufferBytes, Math.max(needed, buf.length * 2)));
        buf.copy(grown, 0, 0, end);
        buf = grown;
      }
      while (end - pos < needed) {
        const space = buf.length - end;
        if (space === 0) return false;
        const n = readSync(fd, buf, end, space, null);
        if (n === 0) {
          eof = true;
          return end - pos >= needed;
        }
        bytesRead += BigInt(n);
        end += n;
      }
      return true;
    };

    const skipBytes = (count: bigint): boolean => {
      let left = count;
      while (left > 0n) {
        const chunk = left > 65536n ? 65536 : Number(left);
        if (!ensure(chunk)) return false;
        pos += chunk;
        left -= BigInt(chunk);
      }
      return true;
    };

    const readUntilNul = (): Buffer | undefined => {
      let searchFrom = pos;
      for (;;) {
        const nul = buf.indexOf(0x00, searchFrom);
        if (nul >= 0 && nul < end) {
          if (nul - pos > maxIndexPathBytes) return undefined;
          const slice = Buffer.from(buf.subarray(pos, nul));
          pos = nul + 1;
          return slice;
        }
        if (eof) return undefined;
        const currentLen = end - pos;
        if (currentLen > maxIndexPathBytes) return undefined;
        if (!ensure(currentLen + 1)) return undefined;
        searchFrom = pos + currentLen;
      }
    };

    const scanLinkExtension = (): { ok: true; oidHex: string | undefined } | { ok: false } => {
      let linkOidHex: string | undefined;
      const hashLenBig = BigInt(hashLen);
      while (remainingBytes() > hashLenBig) {
        if (remainingBytes() < hashLenBig + 8n) return { ok: false };
        if (!ensure(8)) return { ok: false };
        const sig = buf.toString("ascii", pos, pos + 4);
        const extSize = buf.readUInt32BE(pos + 4);
        pos += 8;
        const extSizeBig = BigInt(extSize);
        if (extSizeBig > remainingBytes() - hashLenBig) return { ok: false };
        if (sig === "link") {
          if (extSize < hashLen) return { ok: false };
          if (!ensure(hashLen)) return { ok: false };
          const oid = Buffer.from(buf.subarray(pos, pos + hashLen));
          pos += hashLen;
          if (oid.some((b) => b !== 0)) {
            if (linkOidHex !== undefined) return { ok: false };
            linkOidHex = oid.toString("hex");
          }
          if (!skipBytes(extSizeBig - hashLenBig)) return { ok: false };
        } else if (!skipBytes(extSizeBig)) {
          return { ok: false };
        }
      }
      if (remainingBytes() !== hashLenBig) return { ok: false };
      return { ok: true, oidHex: linkOidHex };
    };

    const primaryBuf = Buffer.from(canonicalPrimary, "utf8");
    const slashBuf = Buffer.from("/", "utf8");
    const fixedLen = 40 + hashLen + 2;
    let prevName: Buffer = Buffer.alloc(0);

    for (let i = 0; i < entryCount; i++) {
      if (!ensure(fixedLen)) return "error";
      const mode = buf.readUInt32BE(pos + 24);
      const flags = buf.readUInt16BE(pos + 40 + hashLen);
      const extended = (version === 3 || version === 4) && (flags & 0x4000) !== 0;
      const headerBytes = fixedLen + (extended ? 2 : 0);
      if (extended && !ensure(headerBytes)) return "error";
      pos += headerBytes;

      let nameBuf: Buffer;
      if (version === 2 || version === 3) {
        const nameLen = flags & 0x0fff;
        let actualNameLen: number;
        if (nameLen < 0x0fff) {
          if (!ensure(nameLen + 1)) return "error";
          nameBuf = Buffer.from(buf.subarray(pos, pos + nameLen));
          pos += nameLen;
          actualNameLen = nameLen;
        } else {
          const scanned = readUntilNul();
          if (scanned === undefined) return "error";
          nameBuf = scanned;
          actualNameLen = scanned.length;
          pos -= 1; // Include the NUL terminator in padding calculation below.
        }
        const entryBodyLen = headerBytes + actualNameLen;
        const totalEntryLen = ((entryBodyLen >> 3) + 1) << 3;
        if (!skipBytes(BigInt(totalEntryLen - entryBodyLen))) return "error";
      } else {
        if (!ensure(1)) return "error";
        let c = buf[pos++] as number;
        let stripLen = c & 0x7f;
        while ((c & 0x80) !== 0) {
          if (!ensure(1)) return "error";
          c = buf[pos++] as number;
          stripLen = (stripLen + 1) * 128 + (c & 0x7f);
          if (!Number.isSafeInteger(stripLen)) return "error";
        }
        if (stripLen > prevName.length) return "error";
        const suffix = readUntilNul();
        if (suffix === undefined) return "error";
        const prefixLen = prevName.length - stripLen;
        if (prefixLen + suffix.length > maxIndexPathBytes) return "error";
        nameBuf = Buffer.concat([prevName.subarray(0, prefixLen), suffix]);
        prevName = nameBuf;
      }

      if (indexEntryExistsInPrimary(primaryBuf, slashBuf, nameBuf, mode)) {
        return "has-tracked-file";
      }
    }

    const linkExt = scanLinkExtension();
    if (!linkExt.ok) return "error";
    if (linkExt.oidHex !== undefined) {
      if (depth > 0) return "error";
      const shared = verifyPrimaryMatchesCommonIndex(
        commonDir,
        canonicalPrimary,
        join(commonDir, "sharedindex." + linkExt.oidHex),
        depth + 1,
      );
      return shared === "no-entries" ? "error" : shared;
    }
    return entryCount === 0 ? "no-entries" : "all-missing";
  } catch {
    return "error";
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close errors during read cleanup.
    }
  }
}

function sourceRepairCommand(config: ProjectWorktreeConfig, target: string): string {
  return (
    config.commands.setup +
    " --source <primary-checkout> --target " +
    shellQuote(sanitizeDiagnostic(target))
  );
}

export async function preflightSetup(
  options: SetupPreflightOptions,
): Promise<SetupPreflightResult> {
  const { config, target } = options;
  const repair = options.repairCommand ?? config.commands.setup;
  const allowTmp = options.allowTmpTarget === true;

  if (!isValidAbsPath(target)) {
    return fail(
      "setup-target-invalid",
      "Target worktree path must be an absolute path without control characters.",
      repair,
    );
  }

  if (!allowTmp && isTmpPath(target)) {
    return fail(
      "setup-target-tmp",
      "Target worktree path " + target + " must not be under /tmp.",
      "Move the worktree to a local persistent filesystem outside /tmp and re-run " + repair + ".",
      { path: target },
    );
  }

  const targetCanon = canonicalizePath(target);
  if (!targetCanon.ok) {
    return fail(
      "setup-target-invalid",
      "Target worktree path " + target + " cannot be resolved (" + targetCanon.detail + ").",
      repair,
      { path: target },
    );
  }

  if (!allowTmp && isTmpPath(targetCanon.canonical)) {
    return fail(
      "setup-target-tmp",
      "Canonical target worktree path " + targetCanon.canonical + " must not be under /tmp.",
      "Move the worktree to a local persistent filesystem outside /tmp and re-run " + repair + ".",
      { path: targetCanon.canonical },
    );
  }

  const platform = options.platform ?? process.platform;
  const targetDir = verifyDirectoryFd(targetCanon.canonical, options.readFdPath, platform);
  if (!targetDir.ok) {
    return fail(
      "setup-target-invalid",
      "Target worktree path " + target + " is invalid (" + targetDir.detail + ").",
      repair,
      { path: target },
    );
  }
  let canonicalTarget: string;
  try {
    canonicalTarget = targetDir.canonical;
    if (!allowTmp) {
      if (isTmpPath(canonicalTarget)) {
        return fail(
          "setup-target-tmp",
          "Canonical target worktree path " + canonicalTarget + " must not be under /tmp.",
          "Move the worktree to a local persistent filesystem outside /tmp and re-run " +
            repair +
            ".",
          { path: canonicalTarget },
        );
      }
      const mountCheck = checkTmpMount(targetDir.fd, options);
      if (!mountCheck.ok) {
        if (mountCheck.reason === "setup-target-tmp") {
          return fail(
            "setup-target-tmp",
            "Target worktree path " +
              canonicalTarget +
              " is on " +
              mountCheck.fsType +
              " which is forbidden for worktrees.",
            "Move the worktree to a local persistent filesystem outside tmpfs and re-run " +
              repair +
              ".",
            { path: canonicalTarget },
          );
        }
        return fail(
          "setup-target-invalid",
          "Target worktree path " +
            canonicalTarget +
            " mount check failed: " +
            mountCheck.detail +
            ".",
          "Ensure /proc/self/fdinfo and /proc/self/mountinfo are readable on a persistent local filesystem and re-run " +
            repair +
            ".",
          { path: canonicalTarget },
        );
      }
    }
  } finally {
    try {
      closeSync(targetDir.fd);
    } catch {
      // Ignore close errors.
    }
  }

  let canonicalPrimary: string;
  let sourceMode: "explicit" | "common-dir";
  const explicitSource = options.source;
  const cwd = options.cwd ?? process.cwd();
  const explicitSourceNext = sourceRepairCommand(config, canonicalTarget);

  if (explicitSource !== undefined) {
    if (!isValidAbsPath(explicitSource)) {
      return fail(
        "setup-source-invalid",
        "Primary source path must be an absolute path without control characters.",
        explicitSourceNext,
      );
    }
    const sourceCanon = canonicalizePath(explicitSource);
    if (!sourceCanon.ok) {
      return fail(
        "setup-source-invalid",
        "Primary source path " +
          explicitSource +
          " cannot be resolved (" +
          sourceCanon.detail +
          ").",
        explicitSourceNext,
        { path: explicitSource },
      );
    }
    const sourceDir = verifyDirectoryFd(sourceCanon.canonical, options.readFdPath, platform);
    if (!sourceDir.ok) {
      return fail(
        "setup-source-invalid",
        "Primary source path " + explicitSource + " is invalid (" + sourceDir.detail + ").",
        explicitSourceNext,
        { path: explicitSource },
      );
    }
    canonicalPrimary = sourceDir.canonical;
    try {
      closeSync(sourceDir.fd);
    } catch {
      // Ignore close errors.
    }
    sourceMode = "explicit";
  } else {
    let commonDirRaw: Buffer;
    let registrationsRaw: Buffer;
    try {
      commonDirRaw = await discoverGit(undefined, canonicalTarget, cwd, "common-dir", options.git);
      registrationsRaw = await discoverGit(
        undefined,
        canonicalTarget,
        cwd,
        "registrations",
        options.git,
      );
    } catch (error) {
      return fail(
        "setup-source-invalid",
        "Cannot derive primary checkout from Git common directory (" +
          (error instanceof Error ? error.message : String(error)) +
          ").",
        explicitSourceNext,
        { path: canonicalTarget },
      );
    }

    let commonDirStr: string;
    try {
      commonDirStr = utf8.decode(commonDirRaw).replace(/\r?\n$/u, "");
    } catch {
      return fail(
        "setup-source-invalid",
        "Git common directory output contains invalid UTF-8.",
        explicitSourceNext,
        { path: canonicalTarget },
      );
    }
    if (!isValidAbsPath(commonDirStr)) {
      return fail(
        "setup-source-invalid",
        "Git common directory path is not a valid absolute path.",
        explicitSourceNext,
        { path: canonicalTarget },
      );
    }

    const commonCanon = canonicalizePath(commonDirStr);
    if (!commonCanon.ok) {
      return fail(
        "setup-source-invalid",
        "Git common directory cannot be resolved (" + commonCanon.detail + ").",
        explicitSourceNext,
        { path: commonDirStr },
      );
    }
    const commonDirCheck = verifyDirectoryFd(commonCanon.canonical, options.readFdPath, platform);
    if (!commonDirCheck.ok) {
      return fail(
        "setup-source-invalid",
        "Git common directory is invalid (" + commonDirCheck.detail + ").",
        explicitSourceNext,
        { path: commonCanon.canonical },
      );
    }
    const commonStat = commonDirCheck.stat;
    const canonicalCommonDir = commonDirCheck.canonical;
    try {
      closeSync(commonDirCheck.fd);
    } catch {
      // Ignore close errors.
    }

    const registrations = parseWorktreeRegistrations(registrationsRaw);
    if (registrations === undefined) {
      return fail(
        "setup-source-invalid",
        "Cannot determine primary checkout from Git worktree list.",
        explicitSourceNext,
        { path: canonicalCommonDir },
      );
    }
    const first = registrations[0] as WorktreeRegistration;
    if (first.bare) {
      return fail(
        "setup-source-invalid",
        "Common repository " +
          canonicalCommonDir +
          " is bare; pass --source <primary-checkout> explicitly.",
        explicitSourceNext,
        { path: canonicalCommonDir },
      );
    }

    const firstCanon = canonicalizePath(first.path);
    if (!firstCanon.ok) {
      return fail(
        "setup-source-invalid",
        "Registered primary worktree path cannot be resolved (" + firstCanon.detail + ").",
        explicitSourceNext,
        { path: first.path },
      );
    }
    const candidatePrimary = dirname(canonicalCommonDir);
    if (candidatePrimary === canonicalCommonDir || firstCanon.canonical !== candidatePrimary) {
      return fail(
        "setup-source-invalid",
        "Parent of Git common directory " +
          canonicalCommonDir +
          " is not the primary checkout (possible --separate-git-dir); pass --source explicitly.",
        explicitSourceNext,
        { path: canonicalCommonDir },
      );
    }

    const primaryCheck = verifyDirectoryFd(candidatePrimary, options.readFdPath, platform);
    if (!primaryCheck.ok) {
      return fail(
        "setup-source-invalid",
        "Derived primary checkout " +
          candidatePrimary +
          " is invalid (" +
          primaryCheck.detail +
          ").",
        explicitSourceNext,
        { path: candidatePrimary },
      );
    }
    canonicalPrimary = primaryCheck.canonical;
    try {
      closeSync(primaryCheck.fd);
    } catch {
      // Ignore close errors.
    }

    const dotGitCheck = verifyDirectoryFd(
      join(canonicalPrimary, ".git"),
      options.readFdPath,
      platform,
    );
    if (!dotGitCheck.ok) {
      return fail(
        "setup-source-invalid",
        "Derived primary checkout " +
          canonicalPrimary +
          " does not contain a matching .git directory.",
        explicitSourceNext,
        { path: canonicalPrimary },
      );
    }
    const dotGitMatches =
      dotGitCheck.stat.dev === commonStat.dev && dotGitCheck.stat.ino === commonStat.ino;
    try {
      closeSync(dotGitCheck.fd);
    } catch {
      // Ignore close errors.
    }
    if (!dotGitMatches) {
      return fail(
        "setup-source-invalid",
        "Derived primary checkout .git directory does not match Git common directory.",
        explicitSourceNext,
        { path: canonicalPrimary },
      );
    }
    // Git reports the parent of a --separate-git-dir named ".git" as the main
    // worktree even though that holder directory has no tracked checkout files.
    const indexCheck = verifyPrimaryMatchesCommonIndex(canonicalCommonDir, canonicalPrimary);
    if (indexCheck === "all-missing" || indexCheck === "no-entries") {
      return fail(
        "setup-source-invalid",
        "Parent of Git common directory " +
          canonicalCommonDir +
          " has no tracked checkout files (possible --separate-git-dir); pass --source explicitly.",
        explicitSourceNext,
        { path: canonicalCommonDir },
      );
    }
    if (indexCheck === "error") {
      return fail(
        "setup-source-invalid",
        "Cannot verify Git index entries against derived primary checkout " +
          canonicalPrimary +
          "; pass --source explicitly.",
        explicitSourceNext,
        { path: canonicalCommonDir },
      );
    }
    if (canonicalTarget === canonicalPrimary) {
      return fail(
        "setup-target-is-primary",
        "Target worktree " +
          canonicalTarget +
          " is the primary checkout; refusing copy, merge, and resource setup.",
        repair,
        { path: canonicalTarget, exactPrimary: true },
      );
    }
    if (insideRoot(canonicalPrimary, canonicalTarget)) {
      return fail(
        "setup-target-invalid",
        "Target worktree " +
          canonicalTarget +
          " is an ancestor of primary checkout " +
          canonicalPrimary +
          ".",
        repair,
        { path: canonicalTarget },
      );
    }
    const linkedRoots: string[] = [];
    for (let i = 1; i < registrations.length; i++) {
      const entry = registrations[i] as WorktreeRegistration;
      const entryCanon = canonicalizePath(entry.path);
      if (entryCanon.ok && entryCanon.canonical !== canonicalPrimary) {
        linkedRoots.push(entryCanon.canonical);
      }
    }
    if (!linkedRoots.includes(canonicalTarget)) {
      if (insideRoot(canonicalTarget, canonicalPrimary)) {
        return fail(
          "setup-target-is-primary",
          "Target worktree " +
            canonicalTarget +
            " is inside primary checkout " +
            canonicalPrimary +
            " and is not a registered linked worktree root.",
          repair,
          { path: canonicalTarget },
        );
      }
      const enclosingRoot = linkedRoots.find((root) => insideRoot(canonicalTarget, root));
      if (enclosingRoot !== undefined) {
        return fail(
          "setup-target-invalid",
          "Target worktree " +
            canonicalTarget +
            " is nested inside linked worktree root " +
            enclosingRoot +
            "; pass the exact registered worktree root.",
          config.commands.setup + " --target " + shellQuote(sanitizeDiagnostic(enclosingRoot)),
          { path: canonicalTarget },
        );
      }
      return fail(
        "setup-target-invalid",
        "Target worktree " +
          canonicalTarget +
          " is not a registered linked worktree root for " +
          canonicalPrimary +
          ".",
        repair,
        { path: canonicalTarget },
      );
    }
    sourceMode = "common-dir";
  }

  if (canonicalTarget === canonicalPrimary) {
    return fail(
      "setup-target-is-primary",
      "Target worktree " +
        canonicalTarget +
        " is the primary checkout; refusing copy, merge, and resource setup.",
      repair,
      { path: canonicalTarget, exactPrimary: true },
    );
  }
  if (sourceMode === "explicit") {
    if (insideRoot(canonicalPrimary, canonicalTarget)) {
      return fail(
        "setup-target-invalid",
        "Target worktree " +
          canonicalTarget +
          " is an ancestor of primary checkout " +
          canonicalPrimary +
          ".",
        repair,
        { path: canonicalTarget },
      );
    }
    if (
      insideRoot(canonicalTarget, canonicalPrimary) &&
      !isOwnLinkedWorktree(canonicalTarget, canonicalPrimary, options.readFdPath, platform)
    ) {
      return fail(
        "setup-target-is-primary",
        "Target worktree " +
          canonicalTarget +
          " is inside primary checkout " +
          canonicalPrimary +
          " and is not its own linked worktree.",
        repair,
        { path: canonicalTarget },
      );
    }
  }

  const requiredSources: VerifiedSource[] = [];
  const skippedSources: MissingSource[] = [];
  const prunedExcludeSet = new Set<string>();

  for (const step of config.steps) {
    if (step.kind === "command") continue;
    const effectiveExcludes =
      step.exclude === undefined ? config.exclude : [...config.exclude, ...step.exclude];

    if (step.kind === "copy") {
      for (const relPath of step.paths) {
        const overlap = excludeOverlapsPath(relPath, effectiveExcludes, "copy");
        if (overlap !== undefined) {
          return fail(
            "setup-exclusion-violation",
            "Step " +
              step.id +
              " copy path " +
              relPath +
              " overlaps excluded pattern " +
              overlap +
              ".",
            repair,
            { stepId: step.id, path: relPath },
          );
        }
        const resolved = resolveInsidePrimary(
          canonicalPrimary,
          relPath,
          "file",
          options.readFdPath,
          platform,
        );
        if (resolved.status === "escape") {
          return fail(
            "setup-symlink-escape",
            "Step " + step.id + " source " + relPath + " fails boundary check: " + resolved.detail,
            repair,
            { stepId: step.id, path: relPath },
          );
        }
        if (resolved.status === "missing") {
          if (step.missing === "fail") {
            return fail(
              "setup-source-missing",
              "Step " +
                step.id +
                " required source " +
                relPath +
                " is missing in primary checkout.",
              repair,
              { stepId: step.id, path: relPath },
            );
          }
          skippedSources.push({ stepId: step.id, kind: "copy", relPath });
          continue;
        }
        if (resolved.status === "error") {
          return fail(
            "setup-source-invalid",
            "Step " + step.id + " source " + relPath + " is invalid: " + resolved.detail,
            repair,
            { stepId: step.id, path: relPath },
          );
        }
        const relCanonical = relativeInsideRoot(canonicalPrimary, resolved.canonical);
        if (matchesExclude(relCanonical, effectiveExcludes)) {
          return fail(
            "setup-exclusion-violation",
            "Step " +
              step.id +
              " source " +
              relPath +
              " resolves to excluded path " +
              relCanonical +
              ".",
            repair,
            { stepId: step.id, path: relPath },
          );
        }
        requiredSources.push({
          stepId: step.id,
          kind: "copy",
          relPath,
          canonicalPath: resolved.canonical,
          isSymlink: resolved.isSymlink,
        });
      }
      continue;
    }

    // merge step
    const srcOverlap = excludeOverlapsPath(step.sourceDir, effectiveExcludes, "merge");
    if (srcOverlap !== undefined) {
      return fail(
        "setup-exclusion-violation",
        "Step " +
          step.id +
          " merge sourceDir " +
          step.sourceDir +
          " overlaps excluded pattern " +
          srcOverlap +
          ".",
        repair,
        { stepId: step.id, path: step.sourceDir },
      );
    }
    const dstOverlap = excludeOverlapsPath(step.targetDir, effectiveExcludes, "merge");
    if (dstOverlap !== undefined) {
      return fail(
        "setup-exclusion-violation",
        "Step " +
          step.id +
          " merge targetDir " +
          step.targetDir +
          " overlaps excluded pattern " +
          dstOverlap +
          ".",
        repair,
        { stepId: step.id, path: step.targetDir },
      );
    }
    for (const ex of effectiveExcludes) {
      if (
        step.sourceDir === "." ||
        step.targetDir === "." ||
        ex.startsWith(step.sourceDir + "/") ||
        ex.startsWith(step.targetDir + "/")
      ) {
        prunedExcludeSet.add(ex);
      }
    }

    const resolvedDir = resolveInsidePrimary(
      canonicalPrimary,
      step.sourceDir,
      "dir",
      options.readFdPath,
      platform,
    );
    if (resolvedDir.status === "escape") {
      return fail(
        "setup-symlink-escape",
        "Step " +
          step.id +
          " merge sourceDir " +
          step.sourceDir +
          " fails boundary check: " +
          resolvedDir.detail,
        repair,
        { stepId: step.id, path: step.sourceDir },
      );
    }
    if (resolvedDir.status === "missing") {
      if (step.missing === "fail") {
        return fail(
          "setup-source-missing",
          "Step " +
            step.id +
            " required merge sourceDir " +
            step.sourceDir +
            " is missing in primary checkout.",
          repair,
          { stepId: step.id, path: step.sourceDir },
        );
      }
      skippedSources.push({ stepId: step.id, kind: "merge", relPath: step.sourceDir });
      continue;
    }
    if (resolvedDir.status === "error") {
      return fail(
        "setup-source-invalid",
        "Step " +
          step.id +
          " merge sourceDir " +
          step.sourceDir +
          " is invalid: " +
          resolvedDir.detail,
        repair,
        { stepId: step.id, path: step.sourceDir },
      );
    }
    const relCanonicalDir = relativeInsideRoot(canonicalPrimary, resolvedDir.canonical);
    if (matchesExclude(relCanonicalDir, effectiveExcludes)) {
      return fail(
        "setup-exclusion-violation",
        "Step " +
          step.id +
          " merge sourceDir " +
          step.sourceDir +
          " resolves to excluded path " +
          relCanonicalDir +
          ".",
        repair,
        { stepId: step.id, path: step.sourceDir },
      );
    }
    requiredSources.push({
      stepId: step.id,
      kind: "merge",
      relPath: step.sourceDir,
      canonicalPath: resolvedDir.canonical,
      isSymlink: resolvedDir.isSymlink,
    });
  }

  return {
    ok: true,
    canonicalPrimary,
    canonicalTarget,
    sourceMode,
    requiredSources,
    skippedSources,
    prunedExcludes: [...prunedExcludeSet].sort(),
  };
}
