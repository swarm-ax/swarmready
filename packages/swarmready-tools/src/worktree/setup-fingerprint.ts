import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { closeOnExec, currentUid } from "./lock-dir.ts";
import {
  sanitizeDiagnostic,
  validateSafeRelativePath,
  type InstallFingerprintSpec,
} from "./setup-config.ts";

export const fingerprintSchemaVersion = 2 as const;
export const fingerprintMaxRecordBytes = 65536;
export const fingerprintDefaultMaxInputBytes = 16 * 1024 * 1024;
export const fingerprintDefaultMaxToolchainBytes = 65536;

const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const linuxCloseOnExec = process.platform === "linux" ? closeOnExec : 0;
const dirOpenFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | linuxCloseOnExec;
const fileReadFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | linuxCloseOnExec;
const tempWriteFlags =
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_WRONLY |
  constants.O_NOFOLLOW |
  linuxCloseOnExec;

const controlChars = /[\p{Cc}]/u;
const sha256Pattern = /^[0-9a-f]{64}$/u;
const forbiddenObjectKeys = new Set(["__proto__", "constructor", "prototype"]);
const allowedRecordKeys = new Set(["version", "projectId", "stepId", "canonicalTarget", "digest"]);
const ignorableDirFsyncCodes = new Set(["EINVAL", "EBADF", "EROFS"]);
const readChunkBytes = 65536;

export interface FingerprintRecordV2 {
  readonly version: 2;
  readonly projectId: string;
  readonly stepId: string;
  readonly canonicalTarget: string;
  readonly digest: string;
}

export type ToolchainRunner = (
  command: readonly [string, ...string[]],
  cwd: string,
) => Promise<{
  readonly ok: boolean;
  readonly stdout: string | Buffer;
  readonly detail?: string;
}>;

export interface ComputeSetupFingerprintOptions {
  readonly projectId: string;
  readonly stepId: string;
  readonly canonicalTarget: string;
  readonly spec: InstallFingerprintSpec;
  readonly runToolchain: ToolchainRunner;
  readonly maxInputBytes?: number;
  readonly maxToolchainOutputBytes?: number;
  readonly platform?: NodeJS.Platform;
  readonly readFdPath?: (fd: number) => string;
}

export type ComputeFingerprintFailureReason =
  | "invalid-options"
  | "input-invalid"
  | "input-escape"
  | "input-missing"
  | "input-not-regular"
  | "input-too-large"
  | "toolchain-failed"
  | "toolchain-output-too-large";

export type ComputeSetupFingerprintResult =
  | {
      readonly ok: true;
      readonly digest: string;
      readonly allInstalledExist: boolean;
      readonly missingInstalledPaths: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: ComputeFingerprintFailureReason;
      readonly detail: string;
    };

export interface CheckSetupFingerprintOptions extends ComputeSetupFingerprintOptions {
  readonly stateHome?: string;
  readonly expectedUid?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export type CheckSetupFingerprintStaleReason =
  | ComputeFingerprintFailureReason
  | "invalid-uid"
  | "state-home-unavailable"
  | "installed-paths-missing"
  | "fingerprint-missing"
  | "fingerprint-unsafe"
  | "fingerprint-corrupt"
  | "fingerprint-mismatch";

export type CheckSetupFingerprintResult =
  | {
      readonly fresh: true;
      readonly digest: string;
    }
  | {
      readonly fresh: false;
      readonly reason: CheckSetupFingerprintStaleReason;
      readonly detail: string;
      readonly digest?: string;
      readonly missingInstalledPaths?: readonly string[];
    };

export interface WriteStableSetupFingerprintOptions extends CheckSetupFingerprintOptions {
  readonly before: { readonly digest: string };
}

export type WriteStableSetupFingerprintFailureReason =
  | ComputeFingerprintFailureReason
  | "invalid-uid"
  | "state-home-unavailable"
  | "fingerprint-drifted"
  | "installed-paths-missing"
  | "fingerprint-write-failed";

export type WriteStableSetupFingerprintResult =
  | {
      readonly updated: true;
      readonly digest: string;
      readonly path: string;
    }
  | {
      readonly updated: false;
      readonly reason: WriteStableSetupFingerprintFailureReason;
      readonly detail: string;
      readonly beforeDigest?: string;
      readonly afterDigest?: string;
      readonly missingInstalledPaths?: readonly string[];
    };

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

function errCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? "unknown";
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

function resolveStateHome(
  stateHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (stateHome !== undefined && stateHome !== "") {
    return isValidAbsPath(stateHome) ? normalizeDirPath(stateHome) : undefined;
  }
  const xdg = env.XDG_STATE_HOME;
  if (xdg !== undefined && xdg !== "" && isValidAbsPath(xdg)) {
    return normalizeDirPath(xdg);
  }
  const home = env.HOME;
  if (home !== undefined && home !== "" && isValidAbsPath(home)) {
    return join(normalizeDirPath(home), ".local", "state");
  }
  const fallback = homedir();
  return fallback !== "" && isValidAbsPath(fallback)
    ? join(normalizeDirPath(fallback), ".local", "state")
    : undefined;
}

function isValidStepId(stepId: string): boolean {
  return stepId !== "" && !controlChars.test(stepId);
}

export function fingerprintFilePath(
  canonicalTarget: string,
  stepId: string,
  stateHome?: string,
): string {
  if (!isValidStepId(stepId)) {
    throw new Error("Invalid stepId for worktree setup fingerprint.");
  }
  const base = resolveStateHome(stateHome);
  if (base === undefined) {
    throw new Error("Cannot determine XDG state directory for worktree setup fingerprint.");
  }
  const checkoutHash = createHash("sha256")
    .update(normalizeDirPath(canonicalTarget), "utf8")
    .digest("hex");
  const stepHash = createHash("sha256").update(stepId, "utf8").digest("hex");
  return join(
    base,
    "swarmready",
    "worktree-setup-fingerprints",
    checkoutHash + "-" + stepHash + ".json",
  );
}

function resolveExpectedUid(expectedUid?: number): number | undefined {
  if (expectedUid !== undefined) {
    return Number.isSafeInteger(expectedUid) && expectedUid >= 0 ? expectedUid : undefined;
  }
  let raw: number | undefined;
  try {
    raw = currentUid();
  } catch {
    raw = undefined;
  }
  return raw !== undefined && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
}

function validOwnedDir(stat: BigIntStats, uid: bigint): boolean {
  return (
    stat.isDirectory() &&
    stat.uid === uid &&
    (stat.mode & 0o077n) === 0n &&
    (stat.mode & 0o700n) === 0o700n
  );
}

function validOwnedFile(stat: BigIntStats, uid: bigint): boolean {
  return (
    stat.isFile() &&
    stat.nlink === 1n &&
    stat.uid === uid &&
    (stat.mode & 0o7777n) === 0o600n &&
    stat.size >= 0n &&
    stat.size <= BigInt(fingerprintMaxRecordBytes)
  );
}

function openOrCreateOwnedDir(
  dir: string,
  uid: bigint,
  createIfMissing: boolean,
):
  | { readonly ok: true; readonly fd: number }
  | { readonly ok: false; readonly missing: boolean; readonly detail: string } {
  let fd: number | undefined;
  try {
    fd = openSync(dir, dirOpenFlags);
  } catch (error) {
    const code = errCode(error);
    if (code === "ENOENT" && !createIfMissing) {
      return { ok: false, missing: true, detail: "fingerprint directory does not exist" };
    }
    if (code === "ENOENT" && createIfMissing) {
      try {
        mkdirSync(dir, { mode: 0o700 });
      } catch (mkdirError) {
        if (errCode(mkdirError) !== "EEXIST") {
          return {
            ok: false,
            missing: false,
            detail: "cannot create fingerprint directory (" + errCode(mkdirError) + ")",
          };
        }
      }
      try {
        fd = openSync(dir, dirOpenFlags);
      } catch (reopenError) {
        return {
          ok: false,
          missing: false,
          detail: "cannot open fingerprint directory (" + errCode(reopenError) + ")",
        };
      }
      try {
        const createdStat = fstatSync(fd, { bigint: true });
        if (!createdStat.isDirectory() || createdStat.uid !== uid) {
          safeClose(fd);
          return {
            ok: false,
            missing: false,
            detail: "fingerprint directory is not owned by the current user",
          };
        }
        fchmodSync(fd, 0o700);
      } catch (chmodError) {
        safeClose(fd);
        return {
          ok: false,
          missing: false,
          detail: "cannot set mode on fingerprint directory (" + errCode(chmodError) + ")",
        };
      }
    } else {
      return {
        ok: false,
        missing: false,
        detail: "cannot open fingerprint directory (" + code + ")",
      };
    }
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    const listed = lstatSync(dir, { bigint: true });
    if (
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino ||
      !validOwnedDir(opened, uid) ||
      !validOwnedDir(listed, uid)
    ) {
      safeClose(fd);
      return {
        ok: false,
        missing: false,
        detail: "fingerprint directory must be an owned 0700 directory",
      };
    }
    return { ok: true, fd };
  } catch (error) {
    safeClose(fd);
    return {
      ok: false,
      missing: false,
      detail: "cannot verify fingerprint directory (" + errCode(error) + ")",
    };
  }
}

function openFingerprintStorageDir(
  stateHome: string,
  uid: bigint,
  createIfMissing: boolean,
):
  | { readonly ok: true; readonly fd: number; readonly dirPath: string }
  | { readonly ok: false; readonly missing: boolean; readonly detail: string } {
  const swarmDir = join(stateHome, "swarmready");
  const fpDir = join(swarmDir, "worktree-setup-fingerprints");

  if (createIfMissing) {
    try {
      mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    } catch (error) {
      if (errCode(error) !== "EEXIST") {
        return {
          ok: false,
          missing: false,
          detail: "cannot create XDG state home (" + errCode(error) + ")",
        };
      }
    }
  }
  let baseStat: BigIntStats;
  try {
    baseStat = lstatSync(stateHome, { bigint: true });
  } catch (error) {
    const code = errCode(error);
    return {
      ok: false,
      missing: code === "ENOENT",
      detail: "cannot inspect XDG state home (" + code + ")",
    };
  }
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    return {
      ok: false,
      missing: false,
      detail: "XDG state home must be a real directory (not a symlink)",
    };
  }

  const swarm = openOrCreateOwnedDir(swarmDir, uid, createIfMissing);
  if (!swarm.ok) return swarm;
  safeClose(swarm.fd);

  const fp = openOrCreateOwnedDir(fpDir, uid, createIfMissing);
  if (!fp.ok) return fp;
  return { ok: true, fd: fp.fd, dirPath: fpDir };
}

function updateLengthPrefixed(
  hash: ReturnType<typeof createHash>,
  tag: string,
  bytes: Buffer,
): void {
  const tagBuf = Buffer.from(tag, "utf8");
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeUInt32BE(tagBuf.length, 0);
  lenBuf.writeUInt32BE(bytes.length, 4);
  hash.update(lenBuf);
  hash.update(tagBuf);
  hash.update(bytes);
}

function readFdCanonicalPath(
  fd: number,
  options: ComputeSetupFingerprintOptions,
): string | undefined {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux" && options.readFdPath === undefined) {
    return undefined;
  }
  try {
    const resolved = (options.readFdPath ?? ((id) => readlinkSync("/proc/self/fd/" + String(id))))(
      fd,
    );
    if (!isValidAbsPath(resolved) || resolved.endsWith(" (deleted)")) return undefined;
    return normalizeDirPath(resolved);
  } catch {
    return undefined;
  }
}

function hashInputFileAnchored(
  rootFd: number,
  canonicalTarget: string,
  relPath: string,
  maxInputBytes: number,
  options: ComputeSetupFingerprintOptions,
):
  | { readonly ok: true; readonly digestHex: string; readonly size: bigint }
  | {
      readonly ok: false;
      readonly reason: ComputeFingerprintFailureReason;
      readonly detail: string;
    } {
  if (!validateSafeRelativePath(relPath)) {
    return { ok: false, reason: "input-invalid", detail: "invalid fingerprint input path" };
  }
  const useProcFd =
    (options.platform ?? process.platform) === "linux" || options.readFdPath !== undefined;
  const segments = relPath.split("/");
  const parentSegments = segments.slice(0, -1);
  const fileName = segments[segments.length - 1] as string;

  let curFd = rootFd;
  let ownsCurFd = false;
  let curPath = canonicalTarget;
  let srcFd: number | undefined;
  try {
    for (const seg of parentSegments) {
      const nextPath = useProcFd
        ? "/proc/self/fd/" + String(curFd) + "/" + seg
        : join(curPath, seg);
      let nextFd: number;
      try {
        nextFd = openSync(nextPath, dirOpenFlags);
      } catch (error) {
        const code = errCode(error);
        if (code === "ENOENT") {
          return { ok: false, reason: "input-missing", detail: "fingerprint input parent missing" };
        }
        if (code === "ELOOP") {
          return {
            ok: false,
            reason: "input-escape",
            detail: "fingerprint input parent is a symlink",
          };
        }
        if (code === "ENOTDIR") {
          try {
            if (lstatSync(nextPath, { bigint: true }).isSymbolicLink()) {
              return {
                ok: false,
                reason: "input-escape",
                detail: "fingerprint input parent is a symlink",
              };
            }
          } catch {
            // Fall through to input-not-regular when lstat fails.
          }
          return {
            ok: false,
            reason: "input-not-regular",
            detail: "fingerprint input parent is not a directory",
          };
        }
        return {
          ok: false,
          reason: "input-invalid",
          detail: "cannot open fingerprint input parent (" + code + ")",
        };
      }
      if (useProcFd) {
        const resolved = readFdCanonicalPath(nextFd, options);
        if (resolved === undefined || !insideRoot(resolved, canonicalTarget)) {
          safeClose(nextFd);
          return {
            ok: false,
            reason: "input-escape",
            detail: "fingerprint input parent escaped target checkout",
          };
        }
        curPath = resolved;
      } else {
        curPath = join(curPath, seg);
      }
      if (ownsCurFd) safeClose(curFd);
      curFd = nextFd;
      ownsCurFd = true;
    }

    const filePath = useProcFd
      ? "/proc/self/fd/" + String(curFd) + "/" + fileName
      : join(curPath, fileName);
    let listed: BigIntStats;
    try {
      listed = lstatSync(filePath, { bigint: true });
    } catch (error) {
      const code = errCode(error);
      if (code === "ENOENT") {
        return { ok: false, reason: "input-missing", detail: "fingerprint input file missing" };
      }
      return {
        ok: false,
        reason: "input-invalid",
        detail: "cannot inspect fingerprint input (" + code + ")",
      };
    }
    if (listed.isSymbolicLink() || !listed.isFile()) {
      return {
        ok: false,
        reason: "input-not-regular",
        detail: "fingerprint input must be a regular file",
      };
    }
    if (listed.size > BigInt(maxInputBytes)) {
      return {
        ok: false,
        reason: "input-too-large",
        detail: "fingerprint input exceeds maximum size limit",
      };
    }
    try {
      srcFd = openSync(filePath, fileReadFlags);
    } catch (error) {
      const code = errCode(error);
      if (code === "ELOOP") {
        return { ok: false, reason: "input-escape", detail: "fingerprint input is a symlink" };
      }
      if (code === "ENOENT") {
        return { ok: false, reason: "input-missing", detail: "fingerprint input disappeared" };
      }
      return {
        ok: false,
        reason: "input-invalid",
        detail: "cannot open fingerprint input (" + code + ")",
      };
    }
    const opened = fstatSync(srcFd, { bigint: true });
    if (!opened.isFile() || opened.dev !== listed.dev || opened.ino !== listed.ino) {
      return {
        ok: false,
        reason: "input-not-regular",
        detail: "fingerprint input changed or is not a regular file",
      };
    }
    if (opened.size > BigInt(maxInputBytes)) {
      return {
        ok: false,
        reason: "input-too-large",
        detail: "fingerprint input exceeds maximum size limit",
      };
    }
    const fileHash = createHash("sha256");
    const buffer = Buffer.alloc(readChunkBytes);
    let total = 0;
    for (;;) {
      const n = readSync(srcFd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxInputBytes) {
        return {
          ok: false,
          reason: "input-too-large",
          detail: "fingerprint input exceeded maximum size limit while reading",
        };
      }
      fileHash.update(n === buffer.length ? buffer : buffer.subarray(0, n));
    }
    return { ok: true, digestHex: fileHash.digest("hex"), size: BigInt(total) };
  } finally {
    safeClose(srcFd);
    if (ownsCurFd) safeClose(curFd);
  }
}

const maxSymlinkHops = 40;
const maxCanonicalPathBytes = 4096;

function pushSegmentsReversed(stack: string[], pathText: string): void {
  const parts = pathText.split("/");
  for (let i = parts.length - 1; i >= 0; i--) {
    const seg = parts[i] as string;
    if (seg !== "" && seg !== ".") stack.push(seg);
  }
}

// Walk relPath inside canonicalTarget segment-by-segment using lstatSync and
// readlinkSync (allowed by worktree-program lint). Supports intermediate
// symlinks (such as pnpm's node_modules/<pkg>/index.js) while rejecting
// dangling, cyclic, or escaping targets, and resolves ".." against the walked
// parent rather than lexically.
function installedPathExists(canonicalTarget: string, relPath: string): boolean {
  if (!validateSafeRelativePath(relPath)) return false;
  const normRoot = normalizeDirPath(canonicalTarget);
  let cur = normRoot;
  const stack: string[] = [];
  pushSegmentsReversed(stack, relPath);
  let hops = 0;
  while (stack.length > 0) {
    const seg = stack.pop() as string;
    if (seg === "..") {
      const parent = dirname(cur);
      if (parent !== normRoot && !insideRoot(parent, normRoot)) return false;
      cur = parent;
      continue;
    }
    const next = cur === "/" ? "/" + seg : cur + "/" + seg;
    if (Buffer.byteLength(next, "utf8") > maxCanonicalPathBytes) return false;
    if (next !== normRoot && !insideRoot(next, normRoot) && !insideRoot(normRoot, next)) {
      return false;
    }
    let st: BigIntStats;
    try {
      st = lstatSync(next, { bigint: true });
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) {
      hops++;
      if (hops > maxSymlinkHops) return false;
      let target: string;
      try {
        target = readlinkSync(next);
      } catch {
        return false;
      }
      if (target === "" || target.includes("\0")) return false;
      if (Buffer.byteLength(target, "utf8") > maxCanonicalPathBytes) return false;
      if (isAbsolute(target)) {
        cur = "/";
        if (target !== "/") pushSegmentsReversed(stack, target.slice(1));
      } else {
        pushSegmentsReversed(stack, target);
      }
      continue;
    }
    if (stack.length > 0 && !st.isDirectory()) return false;
    cur = next;
  }
  return insideRoot(cur, normRoot);
}

export async function computeSetupFingerprint(
  options: ComputeSetupFingerprintOptions,
): Promise<ComputeSetupFingerprintResult> {
  if (
    options.projectId === "" ||
    controlChars.test(options.projectId) ||
    !isValidStepId(options.stepId) ||
    !isValidAbsPath(options.canonicalTarget)
  ) {
    return {
      ok: false,
      reason: "invalid-options",
      detail: "projectId, stepId, and canonicalTarget must be valid non-empty values",
    };
  }
  const maxInputBytes = options.maxInputBytes ?? fingerprintDefaultMaxInputBytes;
  const maxToolchainOutputBytes =
    options.maxToolchainOutputBytes ?? fingerprintDefaultMaxToolchainBytes;
  if (
    !Number.isSafeInteger(maxInputBytes) ||
    maxInputBytes < 1 ||
    !Number.isSafeInteger(maxToolchainOutputBytes) ||
    maxToolchainOutputBytes < 1
  ) {
    return {
      ok: false,
      reason: "invalid-options",
      detail: "fingerprint size limits must be positive safe integers",
    };
  }

  const normTarget = normalizeDirPath(options.canonicalTarget);
  let rootFd: number | undefined;
  try {
    try {
      rootFd = openSync(normTarget, dirOpenFlags);
    } catch (error) {
      return {
        ok: false,
        reason: "invalid-options",
        detail: "cannot open target checkout directory (" + errCode(error) + ")",
      };
    }
    const openedRoot = fstatSync(rootFd, { bigint: true });
    if (!openedRoot.isDirectory()) {
      return {
        ok: false,
        reason: "invalid-options",
        detail: "target checkout path is not a directory",
      };
    }
    const useProcFd =
      (options.platform ?? process.platform) === "linux" || options.readFdPath !== undefined;
    if (useProcFd) {
      const resolvedRoot = readFdCanonicalPath(rootFd, options);
      if (resolvedRoot === undefined || resolvedRoot !== normTarget) {
        return {
          ok: false,
          reason: "input-escape",
          detail: "target checkout directory does not match canonical path",
        };
      }
    }

    const overall = createHash("sha256");
    updateLengthPrefixed(overall, "version", Buffer.from(String(fingerprintSchemaVersion), "utf8"));
    updateLengthPrefixed(overall, "projectId", Buffer.from(options.projectId, "utf8"));
    updateLengthPrefixed(overall, "stepId", Buffer.from(options.stepId, "utf8"));
    updateLengthPrefixed(overall, "canonicalTarget", Buffer.from(normTarget, "utf8"));

    const sortedInputs = [...new Set(options.spec.inputs)].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const relPath of sortedInputs) {
      const fileResult = hashInputFileAnchored(rootFd, normTarget, relPath, maxInputBytes, options);
      if (!fileResult.ok) {
        return {
          ok: false,
          reason: fileResult.reason,
          detail: sanitizeDiagnostic(fileResult.detail + " (" + relPath + ")"),
        };
      }
      updateLengthPrefixed(overall, "input-path", Buffer.from(relPath, "utf8"));
      updateLengthPrefixed(
        overall,
        "input-meta",
        Buffer.from(fileResult.digestHex + ":" + fileResult.size.toString(10), "utf8"),
      );
    }

    for (const command of options.spec.toolchainCommands) {
      const res = await options.runToolchain(command, normTarget);
      if (!res.ok) {
        return {
          ok: false,
          reason: "toolchain-failed",
          detail: sanitizeDiagnostic(res.detail ?? "toolchain command failed"),
        };
      }
      const stdoutBytes =
        typeof res.stdout === "string" ? Buffer.from(res.stdout, "utf8") : res.stdout;
      if (stdoutBytes.length > maxToolchainOutputBytes) {
        return {
          ok: false,
          reason: "toolchain-output-too-large",
          detail: "toolchain command output exceeds maximum size limit",
        };
      }
      updateLengthPrefixed(overall, "toolchain-argc", Buffer.from(String(command.length), "utf8"));
      for (const arg of command) {
        updateLengthPrefixed(overall, "toolchain-arg", Buffer.from(arg, "utf8"));
      }
      updateLengthPrefixed(overall, "toolchain-stdout", stdoutBytes);
    }

    const missingInstalledPaths: string[] = [];
    for (const installed of options.spec.installedPaths) {
      if (!installedPathExists(normTarget, installed)) {
        missingInstalledPaths.push(installed);
      }
    }

    return {
      ok: true,
      digest: overall.digest("hex"),
      allInstalledExist: missingInstalledPaths.length === 0,
      missingInstalledPaths,
    };
  } finally {
    safeClose(rootFd);
  }
}

type ReadStoredResult =
  | { readonly ok: true; readonly record: FingerprintRecordV2 }
  | {
      readonly ok: false;
      readonly reason: "fingerprint-missing" | "fingerprint-unsafe" | "fingerprint-corrupt";
      readonly detail: string;
    };

function parseStoredRecord(rawText: string): FingerprintRecordV2 | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const proto: unknown = Object.getPrototypeOf(parsed);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const keys = Object.getOwnPropertyNames(parsed);
  for (const key of keys) {
    if (forbiddenObjectKeys.has(key) || !allowedRecordKeys.has(key)) return undefined;
  }
  if (keys.length !== allowedRecordKeys.size) return undefined;
  const rec = parsed as Record<string, unknown>;
  if (rec.version !== fingerprintSchemaVersion) return undefined;
  if (typeof rec.projectId !== "string" || rec.projectId === "" || controlChars.test(rec.projectId))
    return undefined;
  if (typeof rec.stepId !== "string" || !isValidStepId(rec.stepId)) return undefined;
  if (typeof rec.canonicalTarget !== "string" || !isValidAbsPath(rec.canonicalTarget))
    return undefined;
  if (typeof rec.digest !== "string" || !sha256Pattern.test(rec.digest)) return undefined;
  return {
    version: 2,
    projectId: rec.projectId,
    stepId: rec.stepId,
    canonicalTarget: rec.canonicalTarget,
    digest: rec.digest,
  };
}

function readStoredFingerprint(
  stateHome: string,
  canonicalTarget: string,
  stepId: string,
  uid: bigint,
): ReadStoredResult {
  const dirResult = openFingerprintStorageDir(stateHome, uid, false);
  if (!dirResult.ok) {
    return {
      ok: false,
      reason: dirResult.missing ? "fingerprint-missing" : "fingerprint-unsafe",
      detail: dirResult.detail,
    };
  }
  const filePath = fingerprintFilePath(canonicalTarget, stepId, stateHome);
  let fd: number | undefined;
  try {
    let listed: BigIntStats;
    try {
      listed = lstatSync(filePath, { bigint: true });
    } catch (error) {
      const code = errCode(error);
      if (code === "ENOENT") {
        return {
          ok: false,
          reason: "fingerprint-missing",
          detail: "stored fingerprint file does not exist",
        };
      }
      return {
        ok: false,
        reason: "fingerprint-unsafe",
        detail: "cannot inspect stored fingerprint file (" + code + ")",
      };
    }
    if (!validOwnedFile(listed, uid)) {
      return {
        ok: false,
        reason: "fingerprint-unsafe",
        detail: "stored fingerprint file must be an owned 0600 regular file with nlink=1",
      };
    }
    try {
      fd = openSync(filePath, fileReadFlags);
    } catch (error) {
      return {
        ok: false,
        reason: "fingerprint-unsafe",
        detail: "cannot open stored fingerprint file (" + errCode(error) + ")",
      };
    }
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== listed.dev || opened.ino !== listed.ino || !validOwnedFile(opened, uid)) {
      return {
        ok: false,
        reason: "fingerprint-unsafe",
        detail: "stored fingerprint file identity or permissions check failed",
      };
    }
    const buf = Buffer.alloc(fingerprintMaxRecordBytes + 1);
    let len = 0;
    for (;;) {
      const n = readSync(fd, buf, len, buf.length - len, null);
      if (n === 0) break;
      len += n;
      if (len > fingerprintMaxRecordBytes) {
        return {
          ok: false,
          reason: "fingerprint-unsafe",
          detail: "stored fingerprint file exceeds maximum size",
        };
      }
    }
    let decoded: string;
    try {
      decoded = utf8Fatal.decode(buf.subarray(0, len));
    } catch {
      return {
        ok: false,
        reason: "fingerprint-corrupt",
        detail: "stored fingerprint file contains invalid UTF-8",
      };
    }
    const record = parseStoredRecord(decoded);
    if (record === undefined) {
      return {
        ok: false,
        reason: "fingerprint-corrupt",
        detail: "stored fingerprint file failed strict v2 schema validation",
      };
    }
    return { ok: true, record };
  } finally {
    safeClose(fd);
    safeClose(dirResult.fd);
  }
}

function writeAllSync(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const n = writeSync(fd, data, offset, data.length - offset);
    if (n <= 0) throw new Error("short write returned 0 bytes");
    offset += n;
  }
}

export async function checkSetupFingerprint(
  options: CheckSetupFingerprintOptions,
): Promise<CheckSetupFingerprintResult> {
  const computed = await computeSetupFingerprint(options);
  if (!computed.ok) {
    return { fresh: false, reason: computed.reason, detail: computed.detail };
  }
  if (!computed.allInstalledExist) {
    return {
      fresh: false,
      reason: "installed-paths-missing",
      detail: "one or more installedPaths entries are missing",
      digest: computed.digest,
      missingInstalledPaths: computed.missingInstalledPaths,
    };
  }
  const rawUid = resolveExpectedUid(options.expectedUid);
  if (rawUid === undefined) {
    return {
      fresh: false,
      reason: "invalid-uid",
      detail: "expectedUid must be a non-negative safe integer",
      digest: computed.digest,
    };
  }
  const stateHome = resolveStateHome(options.stateHome, options.env);
  if (stateHome === undefined) {
    return {
      fresh: false,
      reason: "state-home-unavailable",
      detail: "cannot determine XDG state home directory",
      digest: computed.digest,
    };
  }
  const normTarget = normalizeDirPath(options.canonicalTarget);
  const stored = readStoredFingerprint(stateHome, normTarget, options.stepId, BigInt(rawUid));
  if (!stored.ok) {
    return {
      fresh: false,
      reason: stored.reason,
      detail: sanitizeDiagnostic(stored.detail),
      digest: computed.digest,
    };
  }
  if (
    stored.record.projectId !== options.projectId ||
    stored.record.stepId !== options.stepId ||
    stored.record.canonicalTarget !== normTarget ||
    stored.record.digest !== computed.digest
  ) {
    return {
      fresh: false,
      reason: "fingerprint-mismatch",
      detail: "stored fingerprint does not match current project, step, checkout, or input digest",
      digest: computed.digest,
    };
  }
  return { fresh: true, digest: computed.digest };
}

export async function writeStableSetupFingerprint(
  options: WriteStableSetupFingerprintOptions,
): Promise<WriteStableSetupFingerprintResult> {
  if (!sha256Pattern.test(options.before.digest)) {
    return {
      updated: false,
      reason: "invalid-options",
      detail: "before.digest must be a 64-character lowercase hex SHA-256 digest",
    };
  }
  const after = await computeSetupFingerprint(options);
  if (!after.ok) {
    return { updated: false, reason: after.reason, detail: after.detail };
  }
  if (options.before.digest !== after.digest) {
    return {
      updated: false,
      reason: "fingerprint-drifted",
      detail:
        "install inputs or toolchain outputs changed during install; skipping fingerprint write",
      beforeDigest: options.before.digest,
      afterDigest: after.digest,
    };
  }
  if (!after.allInstalledExist) {
    return {
      updated: false,
      reason: "installed-paths-missing",
      detail: "one or more installedPaths entries are missing; skipping fingerprint write",
      missingInstalledPaths: after.missingInstalledPaths,
    };
  }
  const rawUid = resolveExpectedUid(options.expectedUid);
  if (rawUid === undefined) {
    return {
      updated: false,
      reason: "invalid-uid",
      detail: "expectedUid must be a non-negative safe integer",
    };
  }
  const stateHome = resolveStateHome(options.stateHome, options.env);
  if (stateHome === undefined) {
    return {
      updated: false,
      reason: "state-home-unavailable",
      detail: "cannot determine XDG state home directory",
    };
  }
  const uid = BigInt(rawUid);
  const normTarget = normalizeDirPath(options.canonicalTarget);
  const record: FingerprintRecordV2 = {
    version: 2,
    projectId: options.projectId,
    stepId: options.stepId,
    canonicalTarget: normTarget,
    digest: after.digest,
  };
  const bytes = Buffer.from(JSON.stringify(record) + "\n", "utf8");
  if (bytes.length > fingerprintMaxRecordBytes) {
    return {
      updated: false,
      reason: "fingerprint-write-failed",
      detail: "serialized fingerprint exceeds " + String(fingerprintMaxRecordBytes) + " bytes",
    };
  }
  const dirResult = openFingerprintStorageDir(stateHome, uid, true);
  if (!dirResult.ok) {
    return {
      updated: false,
      reason: "fingerprint-write-failed",
      detail: sanitizeDiagnostic(dirResult.detail),
    };
  }
  const finalPath = fingerprintFilePath(normTarget, options.stepId, stateHome);
  const tempPath = join(
    dirResult.dirPath,
    ".tmp-fingerprint-" + String(process.pid) + "-" + randomUUID() + ".json",
  );
  let tempFd: number | undefined;
  let created = false;
  try {
    tempFd = openSync(tempPath, tempWriteFlags, 0o600);
    created = true;
    fchmodSync(tempFd, 0o600);
    const stat = fstatSync(tempFd, { bigint: true });
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o7777n) !== 0o600n) {
      throw new Error("created fingerprint temp file does not have owner-only mode 0600");
    }
    writeAllSync(tempFd, bytes);
    fsyncSync(tempFd);
    closeSync(tempFd);
    tempFd = undefined;
    renameSync(tempPath, finalPath);
    created = false;
    bestEffortFsyncDir(dirResult.fd);
    return { updated: true, digest: after.digest, path: finalPath };
  } catch (error) {
    return {
      updated: false,
      reason: "fingerprint-write-failed",
      detail: sanitizeDiagnostic("failed writing fingerprint (" + errCode(error) + ")"),
    };
  } finally {
    safeClose(tempFd);
    if (created) safeUnlink(tempPath);
    safeClose(dirResult.fd);
  }
}
