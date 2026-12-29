import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";

import { isTimestamp } from "../shared/files.ts";
import { shellQuote } from "../shared/output.ts";
import {
  closeOnExec,
  currentUid,
  defaultJournalDir,
  ensureLockDirectory,
  localStateNext,
  verifyLockDirectory,
  type DirectoryCheck,
  type DirectoryCheckOptions,
} from "./lock-dir.ts";
import { hasUserinfo } from "./remote-url.ts";

export { defaultJournalDir };

// Maximum journal record file size (1 MiB, matching shared/files.ts recordBytes).
export const journalMaxBytes = 1 << 20;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const hexHashPattern = /^[0-9a-f]{64}$/u;
const hexBytesPattern = /^[0-9a-f]+$/u;
const decimalPattern = /^\d+$/u;
const headOidPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const dispatchFilenamePattern = /^dispatched-([0-9a-f]{64})\.json$/u;

// O19: hash raw OS path bytes with SHA-256 hex so digests match Python's
// hashlib.sha256(os.fsencode(path)).hexdigest() even for non-UTF-8 paths.
export function hashPathBytes(rawBytes: Buffer): string {
  return createHash("sha256").update(rawBytes).digest("hex");
}

export function utf8PathBytes(path: string): Buffer {
  return Buffer.from(path, "utf8");
}

export function latin1PathBytes(raw: string): Buffer {
  return Buffer.from(raw, "latin1");
}

export function pathBytesToHex(bytes: Buffer): string {
  return bytes.toString("hex");
}

export function hexToPathBytes(hex: string): Buffer | undefined {
  if (hex.length === 0 || hex.length % 2 !== 0 || !hexBytesPattern.test(hex)) return undefined;
  return Buffer.from(hex, "hex");
}

// Match registrations.ts display encoding: lossless control-free UTF-8 or "bytes:<hex>".
export function displayPathBytes(rawBytes: Buffer): {
  readonly valid: boolean;
  readonly display: string;
} {
  try {
    const decoded = utf8.decode(rawBytes);
    if (Buffer.from(decoded, "utf8").equals(rawBytes) && !/[\p{Cc}]/u.test(decoded))
      return { valid: true, display: decoded };
  } catch {
    // Non-UTF-8 bytes fall back to bytes:<hex>.
  }
  return { valid: false, display: "bytes:" + rawBytes.toString("hex") };
}

export interface InodePin {
  readonly dev: string;
  readonly ino: string;
  readonly birthtimeNs: string;
}

export interface CheckoutPins {
  readonly target: InodePin;
  readonly gitFile: InodePin;
  readonly admin: InodePin;
}

export interface DispatchRecord {
  readonly schema: 1;
  readonly status: "remove-dispatched";
  readonly attemptId: string;
  readonly generation?: string;
  // F22 + O19: keyed by canonical path (rank-0 admission key) while storing
  // raw registered bytes inside the record.
  readonly commonHex: string;
  readonly canonicalTargetHex: string;
  readonly rawTargetHex: string;
  readonly canonicalAdminHex: string;
  readonly targetDisplay: string;
  readonly branch: string | null;
  readonly headOid: string;
  readonly pins: CheckoutPins;
  readonly lockFiles?: readonly string[];
  readonly dispatchedAt: string;
}

export type TerminalStatus = "aborted" | "completed" | "superseded";

export interface TerminalRecord {
  readonly schema: 1;
  readonly status: TerminalStatus;
  readonly attemptId: string;
  readonly generation?: string;
  readonly commonHex: string;
  readonly canonicalTargetHex: string;
  readonly rawTargetHex: string;
  readonly canonicalAdminHex: string;
  readonly targetDisplay: string;
  readonly branch: string | null;
  readonly headOid: string;
  readonly pins: CheckoutPins;
  readonly dispatchedAt: string;
  readonly resolvedAt: string;
  readonly detail: string;
}

export type JournalFileProblem =
  | "symlink"
  | "not-regular"
  | "hardlink"
  | "owner"
  | "mode"
  | "oversized"
  | "unreadable"
  | "corrupt";

export type JournalReadResult<T> =
  | { readonly status: "ok"; readonly path: string; readonly record: T }
  | { readonly status: "missing"; readonly path: string }
  | {
      readonly status: "invalid";
      readonly path: string;
      readonly problem: JournalFileProblem;
      readonly detail: string;
    };

export type JournalWriteResult =
  | { readonly ok: true; readonly path: string }
  | {
      readonly ok: false;
      readonly reason: "record-failed";
      readonly detail: string;
      readonly next: string;
    };

// F26: document how each recovery branch is resolved so built-in H states the
// exact operator/reconciliation action for every branch.
export const builtInRecoveryGuide = Object.freeze({
  branch1:
    "branch 1 (intact checkout): re-run explicit retire (--apply --path) to mark dispatch aborted and re-inspect live",
  branch2:
    "branch 2 (target and admin gone): re-run explicit retire (--apply --path) to record completed / already-retired",
  branch3:
    "branch 3 (orphan dir after deregistration): inspect/rescue files, remove leftover dir, then retry retire (resolves completed or superseded)",
  branch4:
    "branch 4 (ambiguous pins or leftover admin): check git worktree list and admin/target; repair or remove leftover admin/checkout, then retry or move journal aside",
  superseded:
    "superseded (old inodes gone, path reused by new checkout): re-run explicit retire (--apply --path) to mark superseded and inspect the new checkout live",
  missingAdmin:
    "missing admin without verified completion: inspect checkout files and git worktree list, then recover or remove manually",
  invalidJournal:
    "invalid journal record: inspect file owner/mode/contents and git worktree list, then move journal aside",
} as const);

export type RecoveryBranchKey = keyof typeof builtInRecoveryGuide;

export interface RecoveryCommandOptions {
  readonly journalPath: string;
  readonly branch: RecoveryBranchKey;
  readonly targetPath?: string;
  readonly targetUtf8Valid?: boolean;
  readonly problem?: JournalFileProblem;
  readonly configuredH?: string;
  // Set false when no journal file exists on disk (e.g. missingAdmin without
  // an unresolved dispatch record) so H never cats a nonexistent path.
  readonly journalExists?: boolean;
  readonly repoPath?: string;
}

// F26 + B12: built-in recovery-inspection command H.
// Never falls back to unverified-policy when unconfigured. Uses ';' (never '&&')
// so the journal is still shown when target is ENOENT, and states how the
// branch is resolved.
export function builtInRecoveryCommand(options: RecoveryCommandOptions): string {
  const configured = options.configuredH?.trim();
  if (configured !== undefined && configured !== "" && !hasUserinfo(configured)) return configured;
  const guide = builtInRecoveryGuide[options.branch];
  const hasSafeTarget =
    options.targetPath !== undefined &&
    options.targetPath !== "" &&
    options.targetUtf8Valid !== false &&
    !hasUserinfo(options.targetPath);
  if (options.journalExists === false) {
    const list =
      options.repoPath !== undefined && options.repoPath !== "" && !hasUserinfo(options.repoPath)
        ? "git -C " + shellQuote(options.repoPath) + " worktree list --verbose"
        : undefined;
    const base = hasSafeTarget
      ? "ls -la " +
        shellQuote(options.targetPath as string) +
        (list === undefined ? "" : "; " + list)
      : (list ?? "ls -la " + shellQuote(options.journalPath));
    const command = base + " # " + guide;
    return hasUserinfo(command) ? "swarmready help worktree" : command;
  }
  const unsafeToCat =
    options.problem === "symlink" ||
    options.problem === "not-regular" ||
    options.problem === "hardlink" ||
    options.problem === "owner" ||
    options.problem === "mode" ||
    options.problem === "oversized";
  let base: string;
  if (unsafeToCat) {
    base = "ls -la " + shellQuote(options.journalPath);
  } else if (hasSafeTarget) {
    base =
      "ls -la " +
      shellQuote(options.targetPath as string) +
      "; cat " +
      shellQuote(options.journalPath);
  } else {
    base = "ls -la " + shellQuote(options.journalPath) + "; cat " + shellQuote(options.journalPath);
  }
  const command = base + " # " + guide;
  return hasUserinfo(command)
    ? "ls -la " + shellQuote(options.journalPath) + " # " + guide
    : command;
}

export function journalRepoDir(journalRoot: string, commonBytes: Buffer): string {
  return join(journalRoot, hashPathBytes(commonBytes));
}

export function dispatchRecordPath(
  journalRoot: string,
  commonBytes: Buffer,
  canonicalTargetBytes: Buffer,
): string {
  return join(
    journalRepoDir(journalRoot, commonBytes),
    "dispatched-" + hashPathBytes(canonicalTargetBytes) + ".json",
  );
}

export function terminalRecordPath(
  journalRoot: string,
  commonBytes: Buffer,
  canonicalTargetBytes: Buffer,
  status: TerminalStatus,
): string {
  return join(
    journalRepoDir(journalRoot, commonBytes),
    status + "-" + hashPathBytes(canonicalTargetBytes) + ".json",
  );
}

export function generationCompletedPath(
  journalRoot: string,
  commonBytes: Buffer,
  generation: string,
): string {
  return join(
    journalRepoDir(journalRoot, commonBytes),
    "completed-gen-" + hashPathBytes(utf8PathBytes(generation)) + ".json",
  );
}

export function withExcludedDirs(
  base: DirectoryCheckOptions | undefined,
  extra: readonly string[],
): DirectoryCheckOptions {
  return {
    ...(base?.label === undefined ? {} : { label: base.label }),
    ...(base?.darwinAdmission === true ? { darwinAdmission: true } : {}),
    excluded: [...(base?.excluded ?? []), ...extra],
    ...(base?.euid === undefined ? {} : { euid: base.euid }),
    ...(base?.readMountinfo === undefined ? {} : { readMountinfo: base.readMountinfo }),
    ...(base?.readFdinfo === undefined ? {} : { readFdinfo: base.readFdinfo }),
    ...(base?.readFdPath === undefined ? {} : { readFdPath: base.readFdPath }),
  };
}

function withJournalLabel(options: DirectoryCheckOptions): DirectoryCheckOptions {
  return {
    label: options.label ?? "Journal",
    ...(options.darwinAdmission === true ? { darwinAdmission: true } : {}),
    ...(options.excluded === undefined ? {} : { excluded: options.excluded }),
    ...(options.euid === undefined ? {} : { euid: options.euid }),
    ...(options.readMountinfo === undefined ? {} : { readMountinfo: options.readMountinfo }),
    ...(options.readFdinfo === undefined ? {} : { readFdinfo: options.readFdinfo }),
    ...(options.readFdPath === undefined ? {} : { readFdPath: options.readFdPath }),
  };
}

export function verifyJournalDirectory(
  dir: string,
  options: DirectoryCheckOptions = {},
): DirectoryCheck {
  return verifyLockDirectory(dir, withJournalLabel(options));
}

export function ensureJournalDirectory(
  dir: string,
  options: DirectoryCheckOptions = {},
): DirectoryCheck {
  return ensureLockDirectory(dir, withJournalLabel(options));
}

export function ensureRepoJournalDirectory(
  journalRoot: string,
  commonBytes: Buffer,
  options: DirectoryCheckOptions = {},
): DirectoryCheck {
  const rootCheck = ensureJournalDirectory(journalRoot, options);
  if (!rootCheck.ok) return rootCheck;
  return ensureJournalDirectory(journalRepoDir(rootCheck.canonical, commonBytes), options);
}

export function verifyRepoJournalDirectory(
  journalRoot: string,
  commonBytes: Buffer,
  options: DirectoryCheckOptions = {},
): DirectoryCheck {
  const rootCheck = verifyJournalDirectory(journalRoot, options);
  if (!rootCheck.ok) return rootCheck;
  return verifyJournalDirectory(journalRepoDir(rootCheck.canonical, commonBytes), options);
}

function isControlFreeNonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[\p{Cc}]/u.test(value);
}

function isInodePin(value: unknown): value is InodePin {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.dev === "string" &&
    decimalPattern.test(item.dev) &&
    typeof item.ino === "string" &&
    decimalPattern.test(item.ino) &&
    typeof item.birthtimeNs === "string" &&
    decimalPattern.test(item.birthtimeNs)
  );
}

function isCheckoutPins(value: unknown): value is CheckoutPins {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return isInodePin(item.target) && isInodePin(item.gitFile) && isInodePin(item.admin);
}

function validPathHex(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const bytes = hexToPathBytes(value);
  return bytes !== undefined && bytes.length > 0 && bytes[0] === 0x2f && !bytes.includes(0);
}

function validateCommonFields(
  raw: Record<string, unknown>,
  expectedCommonHash?: string,
  expectedTargetHash?: string,
): boolean {
  if (raw.schema !== 1) return false;
  if (!isControlFreeNonEmpty(raw.attemptId)) return false;
  if (raw.generation !== undefined && !isControlFreeNonEmpty(raw.generation)) return false;
  if (!validPathHex(raw.commonHex)) return false;
  if (!validPathHex(raw.canonicalTargetHex)) return false;
  if (!validPathHex(raw.rawTargetHex)) return false;
  if (!validPathHex(raw.canonicalAdminHex)) return false;
  if (!isControlFreeNonEmpty(raw.targetDisplay)) return false;
  if (raw.branch !== null && (typeof raw.branch !== "string" || raw.branch.includes("\0")))
    return false;
  if (typeof raw.headOid !== "string" || !headOidPattern.test(raw.headOid)) return false;
  if (!isCheckoutPins(raw.pins)) return false;
  if (!isTimestamp(raw.dispatchedAt)) return false;
  if (expectedCommonHash !== undefined) {
    const commonBytes = hexToPathBytes(raw.commonHex);
    if (commonBytes === undefined || hashPathBytes(commonBytes) !== expectedCommonHash)
      return false;
  }
  if (expectedTargetHash !== undefined) {
    const targetBytes = hexToPathBytes(raw.canonicalTargetHex);
    if (targetBytes === undefined || hashPathBytes(targetBytes) !== expectedTargetHash)
      return false;
  }
  return true;
}

function validateDispatchRecord(
  value: unknown,
  expectedCommonHash?: string,
  expectedTargetHash?: string,
): value is DispatchRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  if (raw.status !== "remove-dispatched") return false;
  if (
    raw.lockFiles !== undefined &&
    (!Array.isArray(raw.lockFiles) ||
      !raw.lockFiles.every((item) => typeof item === "string" && item.length > 0))
  )
    return false;
  return validateCommonFields(raw, expectedCommonHash, expectedTargetHash);
}

function validateTerminalRecord(
  value: unknown,
  expectedStatus: TerminalStatus,
  expectedCommonHash?: string,
  expectedTargetHash?: string,
): value is TerminalRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  if (raw.status !== expectedStatus) return false;
  if (!isTimestamp(raw.resolvedAt)) return false;
  if (typeof raw.detail !== "string") return false;
  return validateCommonFields(raw, expectedCommonHash, expectedTargetHash);
}

export interface JournalReadOptions {
  readonly euid?: () => number | undefined;
  readonly expectedCommonHash?: string;
  readonly expectedTargetHash?: string;
}

// O20: strictly validate journal file owner, mode (owner-only, no group/other
// or execute bits), regular-file identity (fstat === lstat, nlink === 1),
// non-blocking O_NOFOLLOW open, bounded read, strict UTF-8, and JSON parse.
function readJournalJson(
  filePath: string,
  options: JournalReadOptions = {},
):
  | { readonly status: "ok"; readonly path: string; readonly value: unknown }
  | { readonly status: "missing"; readonly path: string }
  | {
      readonly status: "invalid";
      readonly path: string;
      readonly problem: JournalFileProblem;
      readonly detail: string;
    } {
  let listed: BigIntStats;
  try {
    listed = lstatSync(filePath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { status: "missing", path: filePath };
    if (code === "ELOOP")
      return {
        status: "invalid",
        path: filePath,
        problem: "symlink",
        detail: "Journal record " + filePath + " is a symlink.",
      };
    return {
      status: "invalid",
      path: filePath,
      problem: "unreadable",
      detail: "Cannot stat journal record " + filePath + ".",
    };
  }
  if (listed.isSymbolicLink())
    return {
      status: "invalid",
      path: filePath,
      problem: "symlink",
      detail: "Journal record " + filePath + " must not be a symlink.",
    };
  if (!listed.isFile())
    return {
      status: "invalid",
      path: filePath,
      problem: "not-regular",
      detail: "Journal record " + filePath + " is not a regular file.",
    };
  let uid: number | undefined;
  try {
    uid = (options.euid ?? currentUid)();
  } catch {
    uid = undefined;
  }
  if (uid === undefined || listed.uid !== BigInt(uid))
    return {
      status: "invalid",
      path: filePath,
      problem: "owner",
      detail: "Journal record " + filePath + " is not owned by the current user.",
    };
  if ((listed.mode & 0o177n) !== 0n || (listed.mode & 0o400n) !== 0o400n)
    return {
      status: "invalid",
      path: filePath,
      problem: "mode",
      detail: "Journal record " + filePath + " must have owner-only mode 0600.",
    };
  if (listed.nlink !== 1n)
    return {
      status: "invalid",
      path: filePath,
      problem: "hardlink",
      detail: "Journal record " + filePath + " must not have multiple hard links.",
    };
  let fd: number;
  try {
    const flags =
      constants.O_RDONLY |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK |
      (process.platform === "linux" ? closeOnExec : 0);
    fd = openSync(filePath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { status: "missing", path: filePath };
    if (code === "ELOOP")
      return {
        status: "invalid",
        path: filePath,
        problem: "symlink",
        detail: "Journal record " + filePath + " must not be a symlink.",
      };
    return {
      status: "invalid",
      path: filePath,
      problem: "unreadable",
      detail: "Cannot open journal record " + filePath + ".",
    };
  }
  try {
    let opened: BigIntStats;
    try {
      opened = fstatSync(fd, { bigint: true });
    } catch {
      return {
        status: "invalid",
        path: filePath,
        problem: "unreadable",
        detail: "Cannot fstat journal record " + filePath + ".",
      };
    }
    if (!opened.isFile())
      return {
        status: "invalid",
        path: filePath,
        problem: "not-regular",
        detail: "Journal record " + filePath + " is not a regular file.",
      };
    if (opened.dev !== listed.dev || opened.ino !== listed.ino)
      return {
        status: "invalid",
        path: filePath,
        problem: "unreadable",
        detail: "Journal record " + filePath + " changed during read.",
      };
    if (opened.uid !== BigInt(uid))
      return {
        status: "invalid",
        path: filePath,
        problem: "owner",
        detail: "Journal record " + filePath + " is not owned by the current user.",
      };
    if ((opened.mode & 0o177n) !== 0n || (opened.mode & 0o400n) !== 0o400n)
      return {
        status: "invalid",
        path: filePath,
        problem: "mode",
        detail: "Journal record " + filePath + " must have owner-only mode 0600.",
      };
    if (opened.nlink !== 1n)
      return {
        status: "invalid",
        path: filePath,
        problem: "hardlink",
        detail: "Journal record " + filePath + " must not have multiple hard links.",
      };
    const size = Number(opened.size);
    if (!Number.isSafeInteger(size) || size < 0 || size > journalMaxBytes)
      return {
        status: "invalid",
        path: filePath,
        problem: "oversized",
        detail: "Journal record " + filePath + " exceeds " + journalMaxBytes + " bytes.",
      };
    const buf = Buffer.alloc(size + 1);
    let length = 0;
    try {
      for (;;) {
        const read = readSync(fd, buf, length, buf.length - length, null);
        if (read === 0) break;
        length += read;
        if (length > size)
          return {
            status: "invalid",
            path: filePath,
            problem: "oversized",
            detail: "Journal record " + filePath + " grew during read.",
          };
      }
    } catch {
      return {
        status: "invalid",
        path: filePath,
        problem: "unreadable",
        detail: "Cannot read journal record " + filePath + ".",
      };
    }
    let text: string;
    try {
      text = utf8.decode(buf.subarray(0, length));
    } catch {
      return {
        status: "invalid",
        path: filePath,
        problem: "corrupt",
        detail: "Journal record " + filePath + " is not valid UTF-8.",
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        status: "invalid",
        path: filePath,
        problem: "corrupt",
        detail: "Journal record " + filePath + " is not valid JSON.",
      };
    }
    return { status: "ok", path: filePath, value: parsed };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore descriptor close errors during cleanup.
    }
  }
}

export function readDispatchRecord(
  filePath: string,
  options: JournalReadOptions = {},
): JournalReadResult<DispatchRecord> {
  const result = readJournalJson(filePath, options);
  if (result.status !== "ok") return result;
  if (!validateDispatchRecord(result.value, options.expectedCommonHash, options.expectedTargetHash))
    return {
      status: "invalid",
      path: filePath,
      problem: "corrupt",
      detail: "Journal dispatch record " + filePath + " failed schema validation.",
    };
  return { status: "ok", path: filePath, record: result.value };
}

export function readTerminalRecord(
  filePath: string,
  status: TerminalStatus,
  options: JournalReadOptions = {},
): JournalReadResult<TerminalRecord> {
  const result = readJournalJson(filePath, options);
  if (result.status !== "ok") return result;
  if (
    !validateTerminalRecord(
      result.value,
      status,
      options.expectedCommonHash,
      options.expectedTargetHash,
    )
  )
    return {
      status: "invalid",
      path: filePath,
      problem: "corrupt",
      detail: "Journal " + status + " record " + filePath + " failed schema validation.",
    };
  return { status: "ok", path: filePath, record: result.value };
}

function fsyncDirectory(dir: string): void {
  const flags =
    constants.O_RDONLY |
    constants.O_DIRECTORY |
    constants.O_NOFOLLOW |
    (process.platform === "linux" ? closeOnExec : 0);
  const dirFd = openSync(dir, flags);
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

// O20: atomic 0600 temp file + fsync(file) + rename + fsync(dir) inside a
// verified 0700 journal directory.
function writeJournalFile(
  repoDir: string,
  filename: string,
  payload: string,
  options: DirectoryCheckOptions = {},
): JournalWriteResult {
  const bytes = Buffer.from(payload, "utf8");
  const finalPath = join(repoDir, filename);
  if (bytes.length > journalMaxBytes)
    return {
      ok: false,
      reason: "record-failed",
      detail: "Journal record " + finalPath + " exceeds " + journalMaxBytes + " bytes.",
      next: builtInRecoveryCommand({ journalPath: finalPath, branch: "invalidJournal" }),
    };
  const dirCheck = verifyJournalDirectory(repoDir, options);
  if (!dirCheck.ok)
    return {
      ok: false,
      reason: "record-failed",
      detail: dirCheck.detail,
      next: dirCheck.next,
    };
  const tempPath = join(dirCheck.canonical, "." + filename + "." + randomUUID() + ".tmp");
  const openFlags =
    constants.O_CREAT |
    constants.O_EXCL |
    constants.O_WRONLY |
    constants.O_NOFOLLOW |
    (process.platform === "linux" ? closeOnExec : 0);
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, openFlags, 0o600);
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || (stat.mode & 0o177n) !== 0n)
      throw new Error("Created journal file does not have owner-only mode 0600.");
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, join(dirCheck.canonical, filename));
    fsyncDirectory(dirCheck.canonical);
    return { ok: true, path: join(dirCheck.canonical, filename) };
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors after write failure.
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors after write failure.
    }
    return {
      ok: false,
      reason: "record-failed",
      detail:
        "Failed to persist journal record " +
        finalPath +
        ": " +
        (error instanceof Error ? error.message : String(error)),
      next: builtInRecoveryCommand({ journalPath: finalPath, branch: "invalidJournal" }),
    };
  }
}

export interface CreateDispatchInput {
  readonly attemptId?: string;
  readonly generation?: string;
  readonly commonBytes: Buffer;
  readonly canonicalTargetBytes: Buffer;
  readonly rawTargetBytes: Buffer;
  readonly canonicalAdminBytes: Buffer;
  readonly branch: string | null;
  readonly headOid: string;
  readonly pins: CheckoutPins;
  readonly lockFiles?: readonly string[];
  readonly dispatchedAt?: string;
}

export function createDispatchRecord(input: CreateDispatchInput): DispatchRecord {
  const targetDisplay = displayPathBytes(input.canonicalTargetBytes).display;
  const record: DispatchRecord = {
    schema: 1,
    status: "remove-dispatched",
    attemptId: input.attemptId ?? randomUUID(),
    ...(input.generation === undefined ? {} : { generation: input.generation }),
    commonHex: pathBytesToHex(input.commonBytes),
    canonicalTargetHex: pathBytesToHex(input.canonicalTargetBytes),
    rawTargetHex: pathBytesToHex(input.rawTargetBytes),
    canonicalAdminHex: pathBytesToHex(input.canonicalAdminBytes),
    targetDisplay,
    branch: input.branch,
    headOid: input.headOid,
    pins: input.pins,
    ...(input.lockFiles === undefined ? {} : { lockFiles: [...input.lockFiles] }),
    dispatchedAt: input.dispatchedAt ?? new Date().toISOString(),
  };
  return record;
}

// Only a live dispatch can attest that these exact journal directories
// were verified while both checkout exclusions still existed.
const dispatchAnchors = new WeakMap<
  DispatchRecord,
  { identity: string; excluded: readonly string[] }
>();
function directoryIdentity(root: string, repo: string): string {
  return [root, repo]
    .map((path) => {
      const st = lstatSync(path, { bigint: true });
      if (!st.isDirectory()) throw new Error("Journal directory changed.");
      return [String(st.dev), String(st.ino), String(st.birthtimeNs)].join("/");
    })
    .join("/");
}

export function writeDispatchRecord(
  journalRoot: string,
  record: DispatchRecord,
  options: DirectoryCheckOptions = {},
): JournalWriteResult {
  const commonBytes = hexToPathBytes(record.commonHex);
  const targetBytes = hexToPathBytes(record.canonicalTargetHex);
  if (commonBytes === undefined || targetBytes === undefined || !validateDispatchRecord(record))
    return {
      ok: false,
      reason: "record-failed",
      detail: "Invalid dispatch record payload.",
      next: "Set XDG_STATE_HOME to an owned 0700 directory on a local filesystem outside /tmp.",
    };
  const dirCheck = ensureRepoJournalDirectory(journalRoot, commonBytes, options);
  if (!dirCheck.ok)
    return {
      ok: false,
      reason: "record-failed",
      detail: dirCheck.detail,
      next: dirCheck.next,
    };
  const filename = "dispatched-" + hashPathBytes(targetBytes) + ".json";
  if (options.darwinAdmission === true) {
    try {
      const identity = directoryIdentity(journalRoot, dirCheck.canonical);
      const verified = verifyRepoJournalDirectory(journalRoot, commonBytes, options);
      if (
        !verified.ok ||
        verified.canonical !== dirCheck.canonical ||
        directoryIdentity(journalRoot, verified.canonical) !== identity
      )
        throw new Error("Journal changed.");
      dispatchAnchors.set(record, { identity, excluded: [...(options.excluded ?? [])] });
    } catch {
      return {
        ok: false,
        reason: "record-failed",
        detail: "Cannot pin the verified journal directories.",
        next: localStateNext,
      };
    }
  }
  return writeJournalFile(
    dirCheck.canonical,
    filename,
    JSON.stringify(record, null, 2) + "\n",
    options,
  );
}

export function removeDispatchFile(
  filePath: string,
  repoDir: string,
  options: DirectoryCheckOptions = {},
): JournalWriteResult {
  const dirCheck = verifyJournalDirectory(repoDir, options);
  if (!dirCheck.ok)
    return {
      ok: false,
      reason: "record-failed",
      detail: dirCheck.detail,
      next: dirCheck.next,
    };
  try {
    unlinkSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      return {
        ok: false,
        reason: "record-failed",
        detail: "Failed to remove resolved dispatch record " + filePath + ".",
        next: builtInRecoveryCommand({ journalPath: filePath, branch: "invalidJournal" }),
      };
  }
  try {
    fsyncDirectory(dirCheck.canonical);
  } catch {
    return {
      ok: false,
      reason: "record-failed",
      detail: "Failed to fsync journal directory " + dirCheck.canonical + ".",
      next: builtInRecoveryCommand({ journalPath: filePath, branch: "invalidJournal" }),
    };
  }
  return { ok: true, path: filePath };
}

// Atomically write the terminal record (aborted / completed / superseded) with
// fsync(file) + fsync(dir), then remove the resolved dispatched-*.json file.
export function commitTerminalRecord(
  journalRoot: string,
  dispatch: DispatchRecord,
  status: TerminalStatus,
  detail: string,
  options: {
    readonly resolvedAt?: string;
    readonly dirCheck?: DirectoryCheckOptions;
  } = {},
): JournalWriteResult {
  const commonBytes = hexToPathBytes(dispatch.commonHex);
  const targetBytes = hexToPathBytes(dispatch.canonicalTargetHex);
  if (commonBytes === undefined || targetBytes === undefined)
    return {
      ok: false,
      reason: "record-failed",
      detail: "Invalid dispatch record path bytes.",
      next: "Set XDG_STATE_HOME to an owned 0700 directory on a local filesystem outside /tmp.",
    };
  const anchors = dispatchAnchors.get(dispatch);
  let checks = options.dirCheck;
  let dirCheck: DirectoryCheck;
  if (anchors) {
    try {
      const target = targetBytes.toString("utf8");
      const admin = hexToPathBytes(dispatch.canonicalAdminHex)?.toString("utf8");
      // Ignore ENOENT only for the two names verified at dispatch. Live
      // replacements and unrelated exclusions still get native checks.
      const excluded = [...anchors.excluded, ...(checks?.excluded ?? [])].filter((path) => {
        if (path !== target && path !== admin) return true;
        try {
          lstatSync(path);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      });
      checks = { ...checks, darwinAdmission: true, excluded };
      dirCheck = verifyRepoJournalDirectory(journalRoot, commonBytes, checks);
      if (!dirCheck.ok || directoryIdentity(journalRoot, dirCheck.canonical) !== anchors.identity)
        throw new Error("Journal changed.");
      const live = readDispatchRecord(dispatchRecordPath(journalRoot, commonBytes, targetBytes));
      if (live.status !== "ok" || live.record.attemptId !== dispatch.attemptId)
        throw new Error("Dispatch changed.");
    } catch {
      return {
        ok: false,
        reason: "record-failed",
        detail: "Cannot verify the original dispatch and journal directories.",
        next: localStateNext,
      };
    }
  } else dirCheck = ensureRepoJournalDirectory(journalRoot, commonBytes, checks);
  if (!dirCheck.ok)
    return {
      ok: false,
      reason: "record-failed",
      detail: dirCheck.detail,
      next: dirCheck.next,
    };
  const terminal: TerminalRecord = {
    schema: 1,
    status,
    attemptId: dispatch.attemptId,
    ...(dispatch.generation === undefined ? {} : { generation: dispatch.generation }),
    commonHex: dispatch.commonHex,
    canonicalTargetHex: dispatch.canonicalTargetHex,
    rawTargetHex: dispatch.rawTargetHex,
    canonicalAdminHex: dispatch.canonicalAdminHex,
    targetDisplay: dispatch.targetDisplay,
    branch: dispatch.branch,
    headOid: dispatch.headOid,
    pins: dispatch.pins,
    dispatchedAt: dispatch.dispatchedAt,
    resolvedAt: options.resolvedAt ?? new Date().toISOString(),
    detail,
  };
  const targetHash = hashPathBytes(targetBytes);
  const payload = JSON.stringify(terminal, null, 2) + "\n";
  // Write completed-gen-* BEFORE completed-* so a crash between the two writes
  // leaves dispatched-*.json unresolved and retry finishes both files cleanly.
  if (status === "completed" && dispatch.generation !== undefined) {
    const genFile = "completed-gen-" + hashPathBytes(utf8PathBytes(dispatch.generation)) + ".json";
    const genWritten = writeJournalFile(dirCheck.canonical, genFile, payload, checks);
    if (!genWritten.ok) return genWritten;
  }
  const filename = status + "-" + targetHash + ".json";
  const written = writeJournalFile(dirCheck.canonical, filename, payload, checks);
  if (!written.ok) return written;
  const dispatchFile = join(dirCheck.canonical, "dispatched-" + targetHash + ".json");
  const removed = removeDispatchFile(dispatchFile, dirCheck.canonical, checks);
  if (!removed.ok) return removed;
  return written;
}

export interface ListedDispatchEntry {
  readonly filePath: string;
  readonly targetHash: string;
}

// List all dispatched-*.json files in a verified repo journal directory, sorted
// deterministically. Never follows symlinks or throws on unreadable dirs.
export function listDispatchFiles(repoDir: string): ListedDispatchEntry[] | undefined {
  let names: string[];
  try {
    names = readdirSync(repoDir);
  } catch {
    return undefined;
  }
  const found: ListedDispatchEntry[] = [];
  for (const name of names) {
    const match = dispatchFilenamePattern.exec(name);
    const targetHash = match?.[1];
    if (targetHash === undefined || !hexHashPattern.test(targetHash)) continue;
    found.push({ filePath: join(repoDir, name), targetHash });
  }
  found.sort((a, b) => (a.targetHash < b.targetHash ? -1 : a.targetHash > b.targetHash ? 1 : 0));
  return found;
}

// Check if any valid terminal record already recorded the exact same attemptId
// (covering the crash window after terminal fsync and before dispatch unlink).
export function findMatchingTerminalForAttempt(
  repoDir: string,
  commonHash: string,
  targetHash: string,
  attemptId: string,
  options: { readonly euid?: () => number | undefined } = {},
): TerminalRecord | undefined {
  for (const status of ["completed", "aborted", "superseded"] as const) {
    const read = readTerminalRecord(join(repoDir, status + "-" + targetHash + ".json"), status, {
      ...(options.euid === undefined ? {} : { euid: options.euid }),
      expectedCommonHash: commonHash,
      expectedTargetHash: targetHash,
    });
    if (read.status === "ok" && read.record.attemptId === attemptId) return read.record;
  }
  return undefined;
}
