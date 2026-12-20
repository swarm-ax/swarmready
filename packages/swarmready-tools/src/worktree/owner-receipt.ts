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
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  defaultJournalDir,
  hashPathBytes,
  hexToPathBytes,
  journalRepoDir,
  pathBytesToHex,
  utf8PathBytes,
  withExcludedDirs,
  type InodePin,
} from "./journal.ts";
import {
  closeOnExec,
  currentUid,
  ensureLockDirectory,
  isTmpPath,
  verifyLockDirectory,
  type DirectoryCheckOptions,
} from "./lock-dir.ts";
import { parseMounts, resolveMountForPath } from "./mounts.ts";
import {
  captureTargetPin,
  computeCheckoutId,
  isValidAbsolutePath,
  isValidCheckoutId,
  isValidProjectId,
  normalizeAbsolutePath,
  validateInodePin,
  type CaptureTargetPinOptions,
  type CaptureTargetPinResult,
  type TargetPinProblem,
} from "./resource-registry.ts";
import { sanitizeDiagnostic } from "./setup-config.ts";

export {
  captureTargetPin,
  defaultJournalDir,
  validateInodePin,
  type CaptureTargetPinOptions,
  type CaptureTargetPinResult,
  type InodePin,
  type TargetPinProblem,
};

export const setupOwnerReceiptSchema = 1 as const;
export const setupOwnerReceiptMaxBytes = 65536;

const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const linuxCloseOnExec = process.platform === "linux" ? closeOnExec : 0;
const dirOpenFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | linuxCloseOnExec;
const fileReadFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | linuxCloseOnExec;
const tempWriteFlags =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_NOFOLLOW |
  linuxCloseOnExec;

const forbiddenObjectKeys = new Set(["__proto__", "constructor", "prototype"]);
const allowedReceiptKeys = new Set([
  "schema",
  "projectId",
  "ownerId",
  "commonHex",
  "canonicalTargetHex",
  "canonicalAdminHex",
  "targetPin",
  "gitFilePin",
  "recordedAt",
]);
const isoTimestampPattern =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
const tempFilePrefix = ".tmp-owner-";
const defaultReceiptLockTimeoutMs = 5000;
const ignorableDirFsyncCodes = new Set(["EINVAL", "EBADF", "EROFS"]);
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
const readChunkBytes = 16384;

export interface SetupOwnerReceipt {
  readonly schema: 1;
  readonly projectId: string;
  readonly ownerId: string;
  readonly commonHex: string;
  readonly canonicalTargetHex: string;
  readonly canonicalAdminHex: string;
  readonly targetPin: InodePin;
  readonly gitFilePin?: InodePin;
  readonly recordedAt: string;
}

export interface DecodedOwnerReceiptPaths {
  readonly repoCommon: string;
  readonly canonicalTarget: string;
  readonly canonicalAdmin: string;
}

export type OwnerReceiptProblem =
  | "symlink"
  | "not-regular"
  | "hardlink"
  | "owner"
  | "mode"
  | "oversized"
  | "tmpfs"
  | "excluded"
  | "unreadable"
  | "corrupt";

export interface OwnerReceiptStoreOptions {
  readonly journalRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly expectedUid?: number;
  readonly dirCheck?: DirectoryCheckOptions;
  readonly allowTmpfsForTest?: boolean;
}

export interface ValidateSetupOwnerReceiptOptions {
  readonly expectedCommonHash?: string;
  readonly expectedTargetHash?: string;
}

export type ValidateSetupOwnerReceiptResult =
  | {
      readonly ok: true;
      readonly receipt: SetupOwnerReceipt;
      readonly paths: DecodedOwnerReceiptPaths;
    }
  | { readonly ok: false; readonly detail: string };

export interface CreateSetupOwnerReceiptInput {
  readonly projectId: string;
  readonly repoCommon: string;
  readonly canonicalTarget: string;
  readonly canonicalAdmin: string;
  readonly targetPin: InodePin;
  readonly gitFilePin?: InodePin;
  readonly recordedAt?: string;
}

export interface ReadSetupOwnerReceiptOptions extends OwnerReceiptStoreOptions {
  readonly repoCommon: string;
  readonly canonicalTarget: string;
  readonly canonicalAdmin?: string;
}

export type ReadSetupOwnerReceiptResult =
  | { readonly status: "ok"; readonly path: string; readonly receipt: SetupOwnerReceipt }
  | { readonly status: "missing"; readonly path: string }
  | {
      readonly status: "invalid";
      readonly path: string;
      readonly problem: OwnerReceiptProblem;
      readonly detail: string;
    };

export interface WriteSetupOwnerReceiptOptions extends OwnerReceiptStoreOptions {
  readonly receipt: SetupOwnerReceipt;
  readonly allowOverwriteDifferentOwner?: boolean;
  readonly lockTimeoutMs?: number;
}

export type WriteSetupOwnerReceiptResult =
  | { readonly ok: true; readonly path: string; readonly receipt: SetupOwnerReceipt }
  | {
      readonly ok: false;
      readonly reason: "invalid-receipt" | "owner-conflict" | "unsafe-directory" | "write-failed";
      readonly detail: string;
    };

export type CaptureGitFilePinResult =
  | { readonly ok: true; readonly pin: InodePin }
  | {
      readonly ok: false;
      readonly problem:
        | "invalid-path"
        | "missing"
        | "symlink"
        | "not-regular"
        | "changed"
        | "unreadable";
      readonly detail: string;
    };

function errCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? "unknown";
}

function safeClose(fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    closeSync(fd);
  } catch {
    // Ignore descriptor close errors during cleanup.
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

function checkPlainObject(value: unknown, where: string): Record<string, unknown> | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return where + " must be a JSON object";
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return where + " must be a plain object";
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (forbiddenObjectKeys.has(key)) {
      return where + " contains forbidden key " + key;
    }
  }
  return value as Record<string, unknown>;
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !isoTimestampPattern.test(value)) return false;
  return !Number.isNaN(Date.parse(value));
}

function decodeCanonicalPathHex(
  value: unknown,
  field: string,
):
  | { readonly ok: true; readonly bytes: Buffer; readonly path: string; readonly hex: string }
  | { readonly ok: false; readonly detail: string } {
  if (typeof value !== "string") {
    return { ok: false, detail: field + " must be a lowercase hex string" };
  }
  const bytes = hexToPathBytes(value);
  if (bytes === undefined || bytes.length === 0 || bytes[0] !== 0x2f || bytes.includes(0)) {
    return { ok: false, detail: field + " must encode a non-empty absolute path without NUL" };
  }
  let decoded: string;
  try {
    decoded = utf8Fatal.decode(bytes);
  } catch {
    return { ok: false, detail: field + " must encode valid UTF-8" };
  }
  if (!isValidAbsolutePath(decoded) || normalizeAbsolutePath(decoded) !== decoded) {
    return { ok: false, detail: field + " must encode a canonical absolute path" };
  }
  return { ok: true, bytes, path: decoded, hex: value };
}

export function ownerReceiptFilename(canonicalTargetBytes: Buffer): string {
  return "owner-" + hashPathBytes(canonicalTargetBytes) + ".json";
}

function ownerReceiptLockFilename(canonicalTargetBytes: Buffer): string {
  return ".owner-" + hashPathBytes(canonicalTargetBytes) + ".lock";
}

function receiptOwnershipMatches(
  existing: SetupOwnerReceipt,
  candidate: SetupOwnerReceipt,
): boolean {
  return (
    existing.ownerId === candidate.ownerId &&
    existing.projectId === candidate.projectId &&
    verifyTargetPinMatches(existing.targetPin, candidate.targetPin)
  );
}

export function ownerReceiptPath(
  journalRoot: string,
  commonBytes: Buffer,
  canonicalTargetBytes: Buffer,
): string {
  return join(journalRepoDir(journalRoot, commonBytes), ownerReceiptFilename(canonicalTargetBytes));
}

export function verifyTargetPinMatches(livePin: InodePin, receiptPin: InodePin): boolean {
  const validLive = validateInodePin(livePin, "livePin");
  if (!validLive.ok) return false;
  const validReceipt = validateInodePin(receiptPin, "receiptPin");
  if (!validReceipt.ok) return false;
  return (
    validLive.pin.dev === validReceipt.pin.dev &&
    validLive.pin.ino === validReceipt.pin.ino &&
    validLive.pin.birthtimeNs === validReceipt.pin.birthtimeNs
  );
}

export function validateSetupOwnerReceipt(
  value: unknown,
  options: ValidateSetupOwnerReceiptOptions = {},
): ValidateSetupOwnerReceiptResult {
  const checked = checkPlainObject(value, "receipt");
  if (typeof checked === "string") return { ok: false, detail: checked };
  for (const key of Object.getOwnPropertyNames(checked)) {
    if (!allowedReceiptKeys.has(key)) {
      return { ok: false, detail: "receipt contains unknown key " + sanitizeDiagnostic(key) };
    }
  }
  if (ownProp(checked, "schema") !== setupOwnerReceiptSchema) {
    return { ok: false, detail: "receipt.schema must be 1" };
  }
  const projectId = ownProp(checked, "projectId");
  if (!isValidProjectId(projectId)) {
    return { ok: false, detail: "receipt.projectId is invalid" };
  }
  const ownerId = ownProp(checked, "ownerId");
  if (!isValidCheckoutId(ownerId)) {
    return { ok: false, detail: "receipt.ownerId must be a 64-char hex SHA-256" };
  }

  const commonDecoded = decodeCanonicalPathHex(ownProp(checked, "commonHex"), "receipt.commonHex");
  if (!commonDecoded.ok) return commonDecoded;
  const targetDecoded = decodeCanonicalPathHex(
    ownProp(checked, "canonicalTargetHex"),
    "receipt.canonicalTargetHex",
  );
  if (!targetDecoded.ok) return targetDecoded;
  const adminDecoded = decodeCanonicalPathHex(
    ownProp(checked, "canonicalAdminHex"),
    "receipt.canonicalAdminHex",
  );
  if (!adminDecoded.ok) return adminDecoded;

  const expectedOwnerId = computeCheckoutId(targetDecoded.path, commonDecoded.path);
  if (ownerId !== expectedOwnerId) {
    return {
      ok: false,
      detail: "receipt.ownerId does not match computeCheckoutId(canonicalTarget, repoCommon)",
    };
  }
  if (
    options.expectedCommonHash !== undefined &&
    hashPathBytes(commonDecoded.bytes) !== options.expectedCommonHash
  ) {
    return { ok: false, detail: "receipt.commonHex does not match repository journal directory" };
  }
  if (
    options.expectedTargetHash !== undefined &&
    hashPathBytes(targetDecoded.bytes) !== options.expectedTargetHash
  ) {
    return { ok: false, detail: "receipt.canonicalTargetHex does not match receipt filename" };
  }

  const targetPinCheck = validateInodePin(ownProp(checked, "targetPin"), "receipt.targetPin");
  if (!targetPinCheck.ok) return targetPinCheck;

  let gitFilePin: InodePin | undefined;
  const rawGitFilePin = ownProp(checked, "gitFilePin");
  if (rawGitFilePin !== undefined) {
    const gitPinCheck = validateInodePin(rawGitFilePin, "receipt.gitFilePin");
    if (!gitPinCheck.ok) return gitPinCheck;
    gitFilePin = gitPinCheck.pin;
  }

  const recordedAt = ownProp(checked, "recordedAt");
  if (!isValidIsoTimestamp(recordedAt)) {
    return { ok: false, detail: "receipt.recordedAt must be a valid ISO-8601 timestamp" };
  }

  return {
    ok: true,
    receipt: Object.freeze({
      schema: setupOwnerReceiptSchema,
      projectId,
      ownerId,
      commonHex: commonDecoded.hex,
      canonicalTargetHex: targetDecoded.hex,
      canonicalAdminHex: adminDecoded.hex,
      targetPin: targetPinCheck.pin,
      ...(gitFilePin !== undefined ? { gitFilePin } : {}),
      recordedAt,
    }),
    paths: Object.freeze({
      repoCommon: commonDecoded.path,
      canonicalTarget: targetDecoded.path,
      canonicalAdmin: adminDecoded.path,
    }),
  };
}

export function createSetupOwnerReceipt(
  input: CreateSetupOwnerReceiptInput,
):
  | { readonly ok: true; readonly receipt: SetupOwnerReceipt }
  | { readonly ok: false; readonly detail: string } {
  if (!isValidProjectId(input.projectId)) {
    return { ok: false, detail: "invalid projectId" };
  }
  if (
    !isValidAbsolutePath(input.repoCommon) ||
    !isValidAbsolutePath(input.canonicalTarget) ||
    !isValidAbsolutePath(input.canonicalAdmin)
  ) {
    return {
      ok: false,
      detail: "repoCommon, canonicalTarget, and canonicalAdmin must be valid absolute paths",
    };
  }
  const repoCommon = normalizeAbsolutePath(input.repoCommon);
  const canonicalTarget = normalizeAbsolutePath(input.canonicalTarget);
  const canonicalAdmin = normalizeAbsolutePath(input.canonicalAdmin);
  const ownerId = computeCheckoutId(canonicalTarget, repoCommon);
  const recordedAt = input.recordedAt ?? new Date().toISOString();
  const validated = validateSetupOwnerReceipt({
    schema: setupOwnerReceiptSchema,
    projectId: input.projectId,
    ownerId,
    commonHex: pathBytesToHex(utf8PathBytes(repoCommon)),
    canonicalTargetHex: pathBytesToHex(utf8PathBytes(canonicalTarget)),
    canonicalAdminHex: pathBytesToHex(utf8PathBytes(canonicalAdmin)),
    targetPin: input.targetPin,
    ...(input.gitFilePin !== undefined ? { gitFilePin: input.gitFilePin } : {}),
    recordedAt,
  });
  if (!validated.ok) return validated;
  return { ok: true, receipt: validated.receipt };
}

// Capture a durable regular-file inode pin for <canonicalTarget>/.git using
// target dirfd anchoring + O_NOFOLLOW + fstat === lstat (no symlink following).
export function captureGitFilePin(
  canonicalTarget: string,
  options: { readonly platform?: NodeJS.Platform; readonly readMountinfo?: () => string } = {},
): CaptureGitFilePinResult {
  if (!isValidAbsolutePath(canonicalTarget)) {
    return {
      ok: false,
      problem: "invalid-path",
      detail: "target path must be a valid absolute path",
    };
  }
  const normTarget = normalizeAbsolutePath(canonicalTarget);
  const platform = options.platform ?? process.platform;
  if (platform === "linux") {
    const procCheck = verifyReceiptProcFs(
      options.readMountinfo !== undefined
        ? { dirCheck: { readMountinfo: options.readMountinfo } }
        : {},
    );
    if (!procCheck.ok) {
      return { ok: false, problem: "unreadable", detail: sanitizeDiagnostic(procCheck.detail) };
    }
  }
  let dirFd: number | undefined;
  let fileFd: number | undefined;
  try {
    try {
      dirFd = openSync(normTarget, dirOpenFlags);
    } catch (error) {
      const code = errCode(error);
      if (code === "ENOENT") return { ok: false, problem: "missing", detail: "target missing" };
      if (code === "ELOOP") {
        return { ok: false, problem: "symlink", detail: "target must not be a symlink" };
      }
      return { ok: false, problem: "unreadable", detail: "cannot open target (" + code + ")" };
    }
    const openPath =
      platform === "linux" ? "/proc/self/fd/" + String(dirFd) + "/.git" : join(normTarget, ".git");
    try {
      fileFd = openSync(openPath, fileReadFlags);
    } catch (error) {
      const code = errCode(error);
      if (code === "ENOENT") {
        return { ok: false, problem: "missing", detail: ".git file does not exist" };
      }
      if (code === "ELOOP") {
        return { ok: false, problem: "symlink", detail: ".git must not be a symlink" };
      }
      return { ok: false, problem: "unreadable", detail: "cannot open .git (" + code + ")" };
    }
    const opened = fstatSync(fileFd, { bigint: true });
    const listed = lstatSync(openPath, { bigint: true });
    if (listed.isSymbolicLink()) {
      return { ok: false, problem: "symlink", detail: ".git must not be a symlink" };
    }
    if (!opened.isFile() || !listed.isFile()) {
      return { ok: false, problem: "not-regular", detail: ".git is not a regular file" };
    }
    if (opened.dev !== listed.dev || opened.ino !== listed.ino) {
      return { ok: false, problem: "changed", detail: ".git changed during pin capture" };
    }
    return {
      ok: true,
      pin: Object.freeze({
        dev: String(opened.dev),
        ino: String(opened.ino),
        birthtimeNs: String(opened.birthtimeNs),
      }),
    };
  } catch (error) {
    return {
      ok: false,
      problem: "unreadable",
      detail: "cannot inspect .git (" + errCode(error) + ")",
    };
  } finally {
    safeClose(fileFd);
    safeClose(dirFd);
  }
}

function resolveJournalRoot(options: OwnerReceiptStoreOptions): string | undefined {
  if (options.journalRoot !== undefined) {
    return isValidAbsolutePath(options.journalRoot)
      ? normalizeAbsolutePath(options.journalRoot)
      : undefined;
  }
  const dir = defaultJournalDir(options.env);
  if (dir === undefined || !isValidAbsolutePath(dir)) return undefined;
  return normalizeAbsolutePath(dir);
}

function resolveExpectedUid(options: OwnerReceiptStoreOptions): number | undefined {
  if (options.expectedUid !== undefined) {
    return Number.isSafeInteger(options.expectedUid) && options.expectedUid >= 0
      ? options.expectedUid
      : undefined;
  }
  if (options.dirCheck?.euid !== undefined) {
    return options.dirCheck.euid();
  }
  let raw: number | undefined;
  try {
    raw = currentUid();
  } catch {
    raw = undefined;
  }
  return raw !== undefined && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
}

function buildDirCheckOptions(
  options: OwnerReceiptStoreOptions,
  uid: number,
  excluded: readonly string[],
): DirectoryCheckOptions {
  const base = withExcludedDirs(options.dirCheck, excluded);
  return {
    ...base,
    label: base.label ?? "Journal",
    euid: () => uid,
  };
}

function verifyReceiptProcFs(
  options: OwnerReceiptStoreOptions = {},
): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  if (process.platform !== "linux") return { ok: true };
  let table: ReturnType<typeof parseMounts>;
  try {
    const mountinfo = (
      options.dirCheck?.readMountinfo ?? (() => readFileSync("/proc/self/mountinfo", "latin1"))
    )();
    table = parseMounts(mountinfo);
  } catch (error) {
    const code = errCode(error);
    return {
      ok: false,
      detail:
        code !== "unknown"
          ? "cannot read /proc/self/mountinfo (" + code + ")"
          : "cannot parse /proc/self/mountinfo",
    };
  }
  const procMount = resolveMountForPath(table, "/proc/self/fd");
  if (procMount === undefined || procMount.type !== "proc") {
    return { ok: false, detail: "/proc/self/fd is not backed by procfs" };
  }
  const procFdinfoMount = resolveMountForPath(table, "/proc/self/fdinfo");
  if (procFdinfoMount === undefined || procFdinfoMount.type !== "proc") {
    return { ok: false, detail: "/proc/self/fdinfo is not backed by procfs" };
  }
  return { ok: true };
}

function findMountTypeById(mountinfo: string, mntId: string): string | undefined {
  for (const line of mountinfo.split("\n")) {
    if (!line) continue;
    const parts = line.split(" ");
    if (parts[0] !== mntId) continue;
    const dash = parts.indexOf("-", 6);
    if (dash < 6 || parts.length !== dash + 4) return undefined;
    return parts[dash + 1];
  }
  return undefined;
}

function mapDirFailureCode(code: string): OwnerReceiptProblem {
  if (code === "symlink") return "symlink";
  if (code === "not-directory") return "not-regular";
  if (code === "owner") return "owner";
  if (code === "mode") return "mode";
  if (code === "tmp" || code === "filesystem") return "tmpfs";
  if (code === "excluded") return "excluded";
  return "unreadable";
}

function checkAncestorFsTypeBeforeCreate(
  journalRoot: string,
  repoDir: string,
  options: OwnerReceiptStoreOptions,
): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  const ancestorFlags = constants.O_RDONLY | constants.O_DIRECTORY | linuxCloseOnExec;
  let cur = repoDir;
  let ancestorFd: number | undefined;
  try {
    for (;;) {
      const noFollow = cur === repoDir || cur === journalRoot;
      try {
        ancestorFd = openSync(cur, noFollow ? dirOpenFlags : ancestorFlags);
        break;
      } catch (error) {
        const code = errCode(error);
        if (code === "ENOENT") {
          const parent = dirname(cur);
          if (parent === cur) return { ok: true };
          cur = parent;
          continue;
        }
        if (noFollow && (code === "ELOOP" || code === "ENOTDIR")) {
          try {
            if (lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
              return {
                ok: false,
                detail: "Journal directory must be a real directory (not a symlink).",
              };
            }
          } catch {
            // Fall through to standard verification path.
          }
        }
        return { ok: true };
      }
    }

    if (process.platform !== "linux") return { ok: true };

    const procCheck = verifyReceiptProcFs(options);
    if (!procCheck.ok) return { ok: false, detail: sanitizeDiagnostic(procCheck.detail) };

    let mntId: string | undefined;
    try {
      const fdinfo = (
        options.dirCheck?.readFdinfo ??
        ((id: number) => readFileSync("/proc/self/fdinfo/" + String(id), "latin1"))
      )(ancestorFd);
      mntId = /^mnt_id:\s+(\d+)$/mu.exec(fdinfo)?.[1];
    } catch {
      mntId = undefined;
    }
    if (mntId === undefined) {
      return {
        ok: false,
        detail: sanitizeDiagnostic(
          "Cannot determine mount id for journal directory " + repoDir + ".",
        ),
      };
    }

    let mountinfo: string;
    try {
      mountinfo = (
        options.dirCheck?.readMountinfo ?? (() => readFileSync("/proc/self/mountinfo", "latin1"))
      )();
    } catch {
      return {
        ok: false,
        detail: sanitizeDiagnostic(
          "Cannot inspect mount table for journal directory " + repoDir + ".",
        ),
      };
    }
    const fsType = findMountTypeById(mountinfo, mntId);
    if (fsType === undefined) {
      return {
        ok: false,
        detail: sanitizeDiagnostic(
          "Cannot inspect mount table for journal directory " + repoDir + ".",
        ),
      };
    }
    if ((fsType === "tmpfs" || fsType === "ramfs") && options.allowTmpfsForTest !== true) {
      return {
        ok: false,
        detail: sanitizeDiagnostic(
          "Journal directory " + repoDir + " must not be on " + fsType + ".",
        ),
      };
    }
    if (!localFlockFilesystems.has(fsType)) {
      return {
        ok: false,
        detail: sanitizeDiagnostic(
          "Journal directory " + repoDir + " is on unsupported filesystem " + fsType + ".",
        ),
      };
    }
    return { ok: true };
  } finally {
    safeClose(ancestorFd);
  }
}

function buildInodeCapturingDirCheck(
  options: OwnerReceiptStoreOptions,
  uid: number,
  excluded: readonly string[],
  onStat: (stat: BigIntStats) => void,
): DirectoryCheckOptions {
  const base = buildDirCheckOptions(options, uid, excluded);
  const origReadFdPath = base.readFdPath ?? ((id: number) => readlinkSync("/proc/self/fd/" + id));
  return {
    ...base,
    readFdPath: (verifiedFd: number) => {
      onStat(fstatSync(verifiedFd, { bigint: true }));
      return origReadFdPath(verifiedFd);
    },
  };
}

function openVerifiedRootReadOnly(
  journalRoot: string,
  uid: number,
  options: OwnerReceiptStoreOptions,
  excluded: readonly string[],
):
  | { readonly status: "ok"; readonly fd: number; readonly canonical: string }
  | { readonly status: "missing" }
  | { readonly status: "invalid"; readonly problem: OwnerReceiptProblem; readonly detail: string } {
  if (isTmpPath(journalRoot)) {
    return {
      status: "invalid",
      problem: "tmpfs",
      detail: "Journal directory must not be under /tmp.",
    };
  }
  let verifiedStat: BigIntStats | undefined;
  const check = verifyLockDirectory(
    journalRoot,
    buildInodeCapturingDirCheck(options, uid, excluded, (st) => {
      verifiedStat = st;
    }),
  );
  if (!check.ok) {
    if (check.code === "missing") return { status: "missing" };
    return {
      status: "invalid",
      problem: mapDirFailureCode(check.code),
      detail: sanitizeDiagnostic(check.detail),
    };
  }
  if (
    (check.fsType === "tmpfs" || check.fsType === "ramfs") &&
    options.allowTmpfsForTest !== true
  ) {
    return {
      status: "invalid",
      problem: "tmpfs",
      detail: sanitizeDiagnostic(
        "Journal directory " + journalRoot + " must not be on " + check.fsType + ".",
      ),
    };
  }
  if (verifiedStat === undefined) {
    return {
      status: "invalid",
      problem: "unreadable",
      detail: "Journal root inode could not be captured during verification.",
    };
  }
  let rootFd: number;
  try {
    rootFd = openSync(journalRoot, dirOpenFlags);
  } catch (error) {
    const code = errCode(error);
    if (code === "ENOENT") return { status: "missing" };
    if (code === "ELOOP") {
      return {
        status: "invalid",
        problem: "symlink",
        detail: "Journal root must not be a symlink.",
      };
    }
    return {
      status: "invalid",
      problem: "unreadable",
      detail: "Cannot open journal root (" + code + ").",
    };
  }
  try {
    const opened = fstatSync(rootFd, { bigint: true });
    if (
      !opened.isDirectory() ||
      opened.dev !== verifiedStat.dev ||
      opened.ino !== verifiedStat.ino ||
      opened.uid !== BigInt(uid) ||
      (opened.mode & 0o077n) !== 0n ||
      (opened.mode & 0o700n) !== 0o700n
    ) {
      safeClose(rootFd);
      return {
        status: "invalid",
        problem: "unreadable",
        detail: "Journal root changed or failed owner/mode verification.",
      };
    }
    return { status: "ok", fd: rootFd, canonical: check.canonical };
  } catch (error) {
    safeClose(rootFd);
    return {
      status: "invalid",
      problem: "unreadable",
      detail: "Cannot stat journal root (" + errCode(error) + ").",
    };
  }
}

function openVerifiedRepoDirReadOnly(
  journalRoot: string,
  commonHash: string,
  options: OwnerReceiptStoreOptions,
  uid: number,
  excluded: readonly string[],
):
  | { readonly status: "ok"; readonly canonical: string; readonly dirFd: number }
  | { readonly status: "missing" }
  | { readonly status: "invalid"; readonly problem: OwnerReceiptProblem; readonly detail: string } {
  const rootCheck = openVerifiedRootReadOnly(journalRoot, uid, options, excluded);
  if (rootCheck.status !== "ok") return rootCheck;

  let dirFd: number | undefined;
  let keepDirFd = false;
  try {
    const repoDir = join(rootCheck.canonical, commonHash);
    let verifiedStat: BigIntStats | undefined;
    const check = verifyLockDirectory(
      repoDir,
      buildInodeCapturingDirCheck(options, uid, excluded, (st) => {
        verifiedStat = st;
      }),
    );
    if (!check.ok) {
      if (check.code === "missing") return { status: "missing" };
      return {
        status: "invalid",
        problem: mapDirFailureCode(check.code),
        detail: sanitizeDiagnostic(check.detail),
      };
    }
    if (
      (check.fsType === "tmpfs" || check.fsType === "ramfs") &&
      options.allowTmpfsForTest !== true
    ) {
      return {
        status: "invalid",
        problem: "tmpfs",
        detail: sanitizeDiagnostic(
          "Journal directory " + repoDir + " must not be on " + check.fsType + ".",
        ),
      };
    }
    if (verifiedStat === undefined) {
      return {
        status: "invalid",
        problem: "unreadable",
        detail: "Journal repo directory inode could not be captured during verification.",
      };
    }
    const procCheck = verifyReceiptProcFs(options);
    if (!procCheck.ok) {
      return {
        status: "invalid",
        problem: "unreadable",
        detail: sanitizeDiagnostic(procCheck.detail),
      };
    }
    const openPath =
      process.platform === "linux"
        ? "/proc/self/fd/" + String(rootCheck.fd) + "/" + commonHash
        : check.canonical;
    try {
      dirFd = openSync(openPath, dirOpenFlags);
    } catch (error) {
      const code = errCode(error);
      if (code === "ENOENT") return { status: "missing" };
      if (code === "ELOOP") {
        return {
          status: "invalid",
          problem: "symlink",
          detail: "Journal repo directory must not be a symlink.",
        };
      }
      return {
        status: "invalid",
        problem: "unreadable",
        detail: "Cannot open journal repo directory (" + code + ").",
      };
    }
    const dirStat = fstatSync(dirFd, { bigint: true });
    if (dirStat.dev !== verifiedStat.dev || dirStat.ino !== verifiedStat.ino) {
      return {
        status: "invalid",
        problem: "unreadable",
        detail: "Journal repo directory changed during verification.",
      };
    }
    if (
      !dirStat.isDirectory() ||
      dirStat.uid !== BigInt(uid) ||
      (dirStat.mode & 0o077n) !== 0n ||
      (dirStat.mode & 0o700n) !== 0o700n
    ) {
      return {
        status: "invalid",
        problem: "mode",
        detail: "Journal repo directory failed mode/owner verification.",
      };
    }
    keepDirFd = true;
    return { status: "ok", canonical: check.canonical, dirFd };
  } catch (error) {
    return {
      status: "invalid",
      problem: "unreadable",
      detail: "Cannot verify journal repo directory (" + errCode(error) + ").",
    };
  } finally {
    if (!keepDirFd) safeClose(dirFd);
    safeClose(rootCheck.fd);
  }
}

function ensureRepoDirForWrite(
  journalRoot: string,
  commonHash: string,
  options: OwnerReceiptStoreOptions,
  uid: number,
  excluded: readonly string[],
):
  | { readonly ok: true; readonly canonical: string; readonly dirFd: number }
  | { readonly ok: false; readonly detail: string } {
  const repoDir = join(journalRoot, commonHash);
  if (isTmpPath(journalRoot) || isTmpPath(repoDir)) {
    return { ok: false, detail: "Journal directory must not be under /tmp." };
  }
  const preMount = checkAncestorFsTypeBeforeCreate(journalRoot, repoDir, options);
  if (!preMount.ok) return preMount;

  let rootFd: number | undefined;
  let dirFd: number | undefined;
  let keepDirFd = false;
  try {
    const existingRoot = openVerifiedRootReadOnly(journalRoot, uid, options, excluded);
    let canonicalRoot: string;
    if (existingRoot.status === "ok") {
      rootFd = existingRoot.fd;
      canonicalRoot = existingRoot.canonical;
    } else if (existingRoot.status === "invalid") {
      return { ok: false, detail: existingRoot.detail };
    } else {
      const rootDirOpts = buildDirCheckOptions(options, uid, excluded);
      const createdCheck = ensureLockDirectory(journalRoot, rootDirOpts);
      if (!createdCheck.ok) {
        return { ok: false, detail: sanitizeDiagnostic(createdCheck.detail) };
      }
      if (
        (createdCheck.fsType === "tmpfs" || createdCheck.fsType === "ramfs") &&
        options.allowTmpfsForTest !== true
      ) {
        return {
          ok: false,
          detail: sanitizeDiagnostic(
            "Journal directory " + journalRoot + " must not be on " + createdCheck.fsType + ".",
          ),
        };
      }
      const reopened = openVerifiedRootReadOnly(journalRoot, uid, options, excluded);
      if (reopened.status !== "ok") {
        return {
          ok: false,
          detail:
            reopened.status === "invalid"
              ? reopened.detail
              : "Journal root disappeared after creation.",
        };
      }
      rootFd = reopened.fd;
      canonicalRoot = reopened.canonical;
    }

    const canonicalRepoDir = join(canonicalRoot, commonHash);
    const procCheck = verifyReceiptProcFs(options);
    if (!procCheck.ok) {
      return { ok: false, detail: sanitizeDiagnostic(procCheck.detail) };
    }

    const repoOpenPath =
      process.platform === "linux"
        ? "/proc/self/fd/" + String(rootFd) + "/" + commonHash
        : canonicalRepoDir;
    try {
      mkdirSync(repoOpenPath, { mode: 0o700 });
    } catch (mkdirError) {
      if (errCode(mkdirError) !== "EEXIST") {
        return {
          ok: false,
          detail: "Cannot create journal repo directory (" + errCode(mkdirError) + ").",
        };
      }
    }

    let verifiedStat: BigIntStats | undefined;
    const check = verifyLockDirectory(
      canonicalRepoDir,
      buildInodeCapturingDirCheck(options, uid, excluded, (st) => {
        verifiedStat = st;
      }),
    );
    if (!check.ok) {
      return { ok: false, detail: sanitizeDiagnostic(check.detail) };
    }
    if (
      (check.fsType === "tmpfs" || check.fsType === "ramfs") &&
      options.allowTmpfsForTest !== true
    ) {
      return {
        ok: false,
        detail: sanitizeDiagnostic(
          "Journal directory " + canonicalRepoDir + " must not be on " + check.fsType + ".",
        ),
      };
    }
    if (verifiedStat === undefined) {
      return {
        ok: false,
        detail: "Journal repo directory inode could not be captured during verification.",
      };
    }

    try {
      dirFd = openSync(repoOpenPath, dirOpenFlags);
    } catch (error) {
      const code = errCode(error);
      if (code === "ELOOP") {
        return { ok: false, detail: "Journal repo directory must not be a symlink." };
      }
      return { ok: false, detail: "Cannot open journal repo directory (" + code + ")." };
    }
    const dirStat = fstatSync(dirFd, { bigint: true });
    if (dirStat.dev !== verifiedStat.dev || dirStat.ino !== verifiedStat.ino) {
      return { ok: false, detail: "Journal repo directory changed during verification." };
    }
    if (
      !dirStat.isDirectory() ||
      dirStat.uid !== BigInt(uid) ||
      (dirStat.mode & 0o077n) !== 0n ||
      (dirStat.mode & 0o700n) !== 0o700n
    ) {
      return { ok: false, detail: "Journal repo directory failed mode/owner verification." };
    }
    keepDirFd = true;
    return { ok: true, canonical: check.canonical, dirFd };
  } catch (error) {
    return { ok: false, detail: "Cannot verify journal repo directory (" + errCode(error) + ")." };
  } finally {
    if (!keepDirFd) safeClose(dirFd);
    safeClose(rootFd);
  }
}

function readReceiptFileAt(
  dirFd: number,
  fileName: string,
  logicalPath: string,
  expectedCommonHash: string,
  expectedTargetHash: string,
  uid: bigint,
): ReadSetupOwnerReceiptResult {
  const openPath =
    process.platform === "linux" ? "/proc/self/fd/" + String(dirFd) + "/" + fileName : logicalPath;
  let listed: BigIntStats;
  try {
    listed = lstatSync(openPath, { bigint: true });
  } catch (error) {
    const code = errCode(error);
    if (code === "ENOENT") return { status: "missing", path: logicalPath };
    if (code === "ELOOP") {
      return {
        status: "invalid",
        path: logicalPath,
        problem: "symlink",
        detail: "Setup owner receipt must not be a symlink.",
      };
    }
    return {
      status: "invalid",
      path: logicalPath,
      problem: "unreadable",
      detail: "Cannot stat setup owner receipt (" + code + ").",
    };
  }
  if (listed.isSymbolicLink()) {
    return {
      status: "invalid",
      path: logicalPath,
      problem: "symlink",
      detail: "Setup owner receipt must not be a symlink.",
    };
  }
  if (!listed.isFile()) {
    return {
      status: "invalid",
      path: logicalPath,
      problem: "not-regular",
      detail: "Setup owner receipt is not a regular file.",
    };
  }
  if (listed.uid !== uid) {
    return {
      status: "invalid",
      path: logicalPath,
      problem: "owner",
      detail: "Setup owner receipt is not owned by the current user.",
    };
  }
  if ((listed.mode & 0o7777n) !== 0o600n) {
    return {
      status: "invalid",
      path: logicalPath,
      problem: "mode",
      detail: "Setup owner receipt must have mode 0600.",
    };
  }
  if (listed.nlink !== 1n) {
    return {
      status: "invalid",
      path: logicalPath,
      problem: "hardlink",
      detail: "Setup owner receipt must not have multiple hard links.",
    };
  }
  if (listed.size > BigInt(setupOwnerReceiptMaxBytes)) {
    return {
      status: "invalid",
      path: logicalPath,
      problem: "oversized",
      detail: "Setup owner receipt exceeds " + String(setupOwnerReceiptMaxBytes) + " bytes.",
    };
  }

  let fd: number | undefined;
  try {
    try {
      fd = openSync(openPath, fileReadFlags);
    } catch (error) {
      const code = errCode(error);
      if (code === "ENOENT") return { status: "missing", path: logicalPath };
      if (code === "ELOOP") {
        return {
          status: "invalid",
          path: logicalPath,
          problem: "symlink",
          detail: "Setup owner receipt must not be a symlink.",
        };
      }
      return {
        status: "invalid",
        path: logicalPath,
        problem: "unreadable",
        detail: "Cannot open setup owner receipt (" + code + ").",
      };
    }

    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile()) {
      return {
        status: "invalid",
        path: logicalPath,
        problem: "not-regular",
        detail: "Setup owner receipt is not a regular file.",
      };
    }
    if (opened.dev !== listed.dev || opened.ino !== listed.ino) {
      return {
        status: "invalid",
        path: logicalPath,
        problem: "unreadable",
        detail: "Setup owner receipt changed during read.",
      };
    }
    if (opened.uid !== uid) {
      return {
        status: "invalid",
        path: logicalPath,
        problem: "owner",
        detail: "Setup owner receipt is not owned by the current user.",
      };
    }
    if ((opened.mode & 0o7777n) !== 0o600n) {
      return {
        status: "invalid",
        path: logicalPath,
        problem: "mode",
        detail: "Setup owner receipt must have mode 0600.",
      };
    }
    if (opened.nlink !== 1n) {
      return {
        status: "invalid",
        path: logicalPath,
        problem: "hardlink",
        detail: "Setup owner receipt must not have multiple hard links.",
      };
    }
    if (opened.size > BigInt(setupOwnerReceiptMaxBytes)) {
      return {
        status: "invalid",
        path: logicalPath,
        problem: "oversized",
        detail: "Setup owner receipt exceeds " + String(setupOwnerReceiptMaxBytes) + " bytes.",
      };
    }

    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(readChunkBytes);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > setupOwnerReceiptMaxBytes) {
        return {
          status: "invalid",
          path: logicalPath,
          problem: "oversized",
          detail: "Setup owner receipt exceeds " + String(setupOwnerReceiptMaxBytes) + " bytes.",
        };
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }

    let text: string;
    try {
      text = utf8Fatal.decode(Buffer.concat(chunks));
    } catch {
      return {
        status: "invalid",
        path: logicalPath,
        problem: "corrupt",
        detail: "Setup owner receipt is not valid UTF-8.",
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        status: "invalid",
        path: logicalPath,
        problem: "corrupt",
        detail: "Setup owner receipt is not valid JSON.",
      };
    }

    const validated = validateSetupOwnerReceipt(parsed, {
      expectedCommonHash,
      expectedTargetHash,
    });
    if (!validated.ok) {
      return {
        status: "invalid",
        path: logicalPath,
        problem: "corrupt",
        detail: validated.detail,
      };
    }
    return { status: "ok", path: logicalPath, receipt: validated.receipt };
  } catch (error) {
    return {
      status: "invalid",
      path: logicalPath,
      problem: "unreadable",
      detail: "Cannot read setup owner receipt (" + errCode(error) + ").",
    };
  } finally {
    safeClose(fd);
  }
}

export function readSetupOwnerReceipt(
  options: ReadSetupOwnerReceiptOptions,
): ReadSetupOwnerReceiptResult {
  if (!isValidAbsolutePath(options.repoCommon) || !isValidAbsolutePath(options.canonicalTarget)) {
    return {
      status: "invalid",
      path: "",
      problem: "unreadable",
      detail: "repoCommon and canonicalTarget must be valid absolute paths.",
    };
  }
  if (options.canonicalAdmin !== undefined && !isValidAbsolutePath(options.canonicalAdmin)) {
    return {
      status: "invalid",
      path: "",
      problem: "unreadable",
      detail: "canonicalAdmin must be a valid absolute path.",
    };
  }
  const normCommon = normalizeAbsolutePath(options.repoCommon);
  const normTarget = normalizeAbsolutePath(options.canonicalTarget);
  const normAdmin =
    options.canonicalAdmin !== undefined
      ? normalizeAbsolutePath(options.canonicalAdmin)
      : undefined;
  const commonBytes = utf8PathBytes(normCommon);
  const targetBytes = utf8PathBytes(normTarget);
  const commonHash = hashPathBytes(commonBytes);
  const targetHash = hashPathBytes(targetBytes);
  const root = resolveJournalRoot(options);
  if (root === undefined) {
    return {
      status: "invalid",
      path: "",
      problem: "unreadable",
      detail: "Cannot determine journal root without journalRoot, XDG_STATE_HOME, or HOME.",
    };
  }
  const logicalPath = ownerReceiptPath(root, commonBytes, targetBytes);
  const uid = resolveExpectedUid(options);
  if (uid === undefined) {
    return {
      status: "invalid",
      path: logicalPath,
      problem: "owner",
      detail: "Cannot determine effective user id.",
    };
  }
  const excluded = normAdmin !== undefined ? [normTarget, normAdmin] : [normTarget];
  const dirCheck = openVerifiedRepoDirReadOnly(root, commonHash, options, uid, excluded);
  if (dirCheck.status === "missing") return { status: "missing", path: logicalPath };
  if (dirCheck.status === "invalid") {
    return {
      status: "invalid",
      path: logicalPath,
      problem: dirCheck.problem,
      detail: dirCheck.detail,
    };
  }
  try {
    const fileName = ownerReceiptFilename(targetBytes);
    const canonicalPath = join(dirCheck.canonical, fileName);
    return readReceiptFileAt(
      dirCheck.dirFd,
      fileName,
      canonicalPath,
      commonHash,
      targetHash,
      BigInt(uid),
    );
  } finally {
    safeClose(dirCheck.dirFd);
  }
}

function ensureLockFileForWrite(
  lockPath: string,
  uid: number,
):
  | { readonly ok: true; readonly stat: BigIntStats }
  | {
      readonly ok: false;
      readonly reason: "unsafe-directory" | "write-failed";
      readonly detail: string;
    } {
  const expectedUid = BigInt(uid);
  const createFlags =
    constants.O_RDWR |
    constants.O_CREAT |
    constants.O_EXCL |
    constants.O_NOFOLLOW |
    linuxCloseOnExec;
  const openFlags = constants.O_RDWR | constants.O_NOFOLLOW | linuxCloseOnExec;

  let fd: number | undefined;
  try {
    let created = false;
    try {
      fd = openSync(lockPath, createFlags, 0o600);
      created = true;
    } catch (error) {
      const code = errCode(error);
      if (code === "ELOOP") {
        return {
          ok: false,
          reason: "unsafe-directory",
          detail: "Setup owner receipt lock file must not be a symlink.",
        };
      }
      if (code !== "EEXIST") {
        return {
          ok: false,
          reason: "write-failed",
          detail: "Cannot create setup owner receipt lock file (" + code + ").",
        };
      }
      try {
        fd = openSync(lockPath, openFlags);
      } catch (openError) {
        const openCode = errCode(openError);
        if (openCode === "ELOOP" || openCode === "EISDIR") {
          return {
            ok: false,
            reason: "unsafe-directory",
            detail: "Setup owner receipt lock file must be a regular file.",
          };
        }
        return {
          ok: false,
          reason: "write-failed",
          detail: "Cannot open setup owner receipt lock file (" + openCode + ").",
        };
      }
    }

    if (created) {
      fchmodSync(fd, 0o600);
    }
    const opened = fstatSync(fd, { bigint: true });
    const listed = lstatSync(lockPath, { bigint: true });
    if (
      !opened.isFile() ||
      listed.isSymbolicLink() ||
      !listed.isFile() ||
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino ||
      opened.uid !== expectedUid ||
      (opened.mode & 0o7777n) !== 0o600n ||
      opened.nlink !== 1n
    ) {
      return {
        ok: false,
        reason: "unsafe-directory",
        detail: "Setup owner receipt lock file failed 0600 ownership verification.",
      };
    }
    return { ok: true, stat: opened };
  } catch (error) {
    const code = errCode(error);
    if (code === "ELOOP") {
      return {
        ok: false,
        reason: "unsafe-directory",
        detail: "Setup owner receipt lock file must not be a symlink.",
      };
    }
    return {
      ok: false,
      reason: "write-failed",
      detail: "Cannot inspect setup owner receipt lock file (" + code + ").",
    };
  } finally {
    // Always close before DatabaseSync acquires POSIX fcntl locks on this inode.
    safeClose(fd);
  }
}

export function writeSetupOwnerReceipt(
  options: WriteSetupOwnerReceiptOptions,
): WriteSetupOwnerReceiptResult {
  const validated = validateSetupOwnerReceipt(options.receipt);
  if (!validated.ok) {
    return { ok: false, reason: "invalid-receipt", detail: validated.detail };
  }
  const receipt = validated.receipt;
  const { repoCommon, canonicalTarget, canonicalAdmin } = validated.paths;
  const commonBytes = utf8PathBytes(repoCommon);
  const targetBytes = utf8PathBytes(canonicalTarget);
  const commonHash = hashPathBytes(commonBytes);
  const targetHash = hashPathBytes(targetBytes);

  const lockTimeoutMs = options.lockTimeoutMs ?? defaultReceiptLockTimeoutMs;
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 0 || lockTimeoutMs > 2147483647) {
    return {
      ok: false,
      reason: "write-failed",
      detail: "lockTimeoutMs must be a non-negative 32-bit safe integer.",
    };
  }

  const root = resolveJournalRoot(options);
  if (root === undefined) {
    return {
      ok: false,
      reason: "unsafe-directory",
      detail: "Cannot determine journal root without journalRoot, XDG_STATE_HOME, or HOME.",
    };
  }
  const uid = resolveExpectedUid(options);
  if (uid === undefined) {
    return {
      ok: false,
      reason: "unsafe-directory",
      detail: "Cannot determine effective user id.",
    };
  }

  const excluded = [canonicalTarget, canonicalAdmin];
  const ensured = ensureRepoDirForWrite(root, commonHash, options, uid, excluded);
  if (!ensured.ok) {
    return { ok: false, reason: "unsafe-directory", detail: ensured.detail };
  }

  const payload = Buffer.from(JSON.stringify(receipt, null, 2) + "\n", "utf8");
  if (payload.length > setupOwnerReceiptMaxBytes) {
    safeClose(ensured.dirFd);
    return {
      ok: false,
      reason: "invalid-receipt",
      detail:
        "Serialized setup owner receipt exceeds " + String(setupOwnerReceiptMaxBytes) + " bytes.",
    };
  }

  const dirFd = ensured.dirFd;
  const fileName = ownerReceiptFilename(targetBytes);
  const lockFileName = ownerReceiptLockFilename(targetBytes);
  const finalLogicalPath = join(ensured.canonical, fileName);
  const tempName = tempFilePrefix + String(process.pid) + "-" + randomUUID();
  let tempFd: number | undefined;
  let tempPath: string | undefined;
  let tempNeedsUnlink = false;
  let lockDb: DatabaseSync | undefined;
  let lockHeld = false;

  try {
    const useProcFd = process.platform === "linux";
    const lockPath = useProcFd
      ? "/proc/self/fd/" + String(dirFd) + "/" + lockFileName
      : join(ensured.canonical, lockFileName);
    tempPath = useProcFd
      ? "/proc/self/fd/" + String(dirFd) + "/" + tempName
      : join(ensured.canonical, tempName);
    const targetPath = useProcFd
      ? "/proc/self/fd/" + String(dirFd) + "/" + fileName
      : finalLogicalPath;

    const lockFile = ensureLockFileForWrite(lockPath, uid);
    if (!lockFile.ok) {
      return lockFile;
    }

    lockDb = new DatabaseSync(lockPath);
    try {
      lockDb.exec("PRAGMA busy_timeout = " + String(lockTimeoutMs));
      lockDb.exec("BEGIN IMMEDIATE");
      lockHeld = true;
    } catch (error) {
      const failure = error as { errcode?: number; code?: string };
      if (failure.errcode === 5 || failure.code === "SQLITE_BUSY") {
        return {
          ok: false,
          reason: "write-failed",
          detail: "Timed out waiting for exclusive setup owner receipt lock.",
        };
      }
      return {
        ok: false,
        reason: "write-failed",
        detail: "Failed acquiring exclusive setup owner receipt lock (" + errCode(error) + ").",
      };
    }

    // Re-verify the lock path via lstatSync (does not open/close an fd) to confirm
    // the locked inode still matches the verified 0600 regular file.
    const lockCheck = lstatSync(lockPath, { bigint: true });
    if (
      lockCheck.isSymbolicLink() ||
      !lockCheck.isFile() ||
      lockCheck.dev !== lockFile.stat.dev ||
      lockCheck.ino !== lockFile.stat.ino ||
      lockCheck.uid !== BigInt(uid) ||
      (lockCheck.mode & 0o7777n) !== 0o600n ||
      lockCheck.nlink !== 1n
    ) {
      return {
        ok: false,
        reason: "unsafe-directory",
        detail: "Setup owner receipt lock file changed during acquisition.",
      };
    }

    let existingExists = false;
    try {
      const existingStat = lstatSync(targetPath, { bigint: true });
      if (!existingStat.isFile()) {
        return {
          ok: false,
          reason: "unsafe-directory",
          detail: "Refusing to overwrite non-regular setup owner receipt entry.",
        };
      }
      existingExists = true;
    } catch (error) {
      if (errCode(error) !== "ENOENT") {
        return {
          ok: false,
          reason: "write-failed",
          detail: "Cannot inspect existing setup owner receipt (" + errCode(error) + ").",
        };
      }
    }

    if (existingExists && options.allowOverwriteDifferentOwner !== true) {
      const existing = readReceiptFileAt(
        dirFd,
        fileName,
        finalLogicalPath,
        commonHash,
        targetHash,
        BigInt(uid),
      );
      if (existing.status === "invalid") {
        return {
          ok: false,
          reason: "owner-conflict",
          detail: "Refusing to overwrite invalid existing setup owner receipt: " + existing.detail,
        };
      }
      if (existing.status === "ok" && !receiptOwnershipMatches(existing.receipt, receipt)) {
        return {
          ok: false,
          reason: "owner-conflict",
          detail:
            "Refusing to overwrite setup owner receipt belonging to a different owner or target directory identity.",
        };
      }
      if (existing.status === "missing") {
        existingExists = false;
      }
    }

    tempFd = openSync(tempPath, tempWriteFlags, 0o600);
    tempNeedsUnlink = true;
    fchmodSync(tempFd, 0o600);
    const tempStat = fstatSync(tempFd, { bigint: true });
    if (
      !tempStat.isFile() ||
      tempStat.uid !== BigInt(uid) ||
      (tempStat.mode & 0o7777n) !== 0o600n ||
      tempStat.nlink !== 1n
    ) {
      return {
        ok: false,
        reason: "write-failed",
        detail: "Created setup owner receipt temp file failed 0600 ownership verification.",
      };
    }

    writeAllSync(tempFd, payload);
    fsyncSync(tempFd);
    closeSync(tempFd);
    tempFd = undefined;

    if (!existingExists) {
      let linkExisted = false;
      try {
        linkSync(tempPath, targetPath);
      } catch (error) {
        if (errCode(error) === "EEXIST") {
          linkExisted = true;
        } else {
          throw error;
        }
      }
      if (!linkExisted) {
        unlinkSync(tempPath);
        tempNeedsUnlink = false;
        bestEffortFsyncDir(dirFd);
        return { ok: true, path: finalLogicalPath, receipt };
      }

      if (options.allowOverwriteDifferentOwner === true) {
        let racedStat: BigIntStats;
        try {
          racedStat = lstatSync(targetPath, { bigint: true });
        } catch (error) {
          return {
            ok: false,
            reason: "write-failed",
            detail: "Cannot inspect raced setup owner receipt (" + errCode(error) + ").",
          };
        }
        if (!racedStat.isFile()) {
          return {
            ok: false,
            reason: "unsafe-directory",
            detail: "Refusing to overwrite non-regular setup owner receipt entry.",
          };
        }
        renameSync(tempPath, targetPath);
        tempNeedsUnlink = false;
        bestEffortFsyncDir(dirFd);
        return { ok: true, path: finalLogicalPath, receipt };
      }

      safeUnlink(tempPath);
      tempNeedsUnlink = false;
      const winner = readReceiptFileAt(
        dirFd,
        fileName,
        finalLogicalPath,
        commonHash,
        targetHash,
        BigInt(uid),
      );
      if (winner.status === "ok" && receiptOwnershipMatches(winner.receipt, receipt)) {
        bestEffortFsyncDir(dirFd);
        return { ok: true, path: finalLogicalPath, receipt: winner.receipt };
      }
      return {
        ok: false,
        reason: "owner-conflict",
        detail:
          winner.status === "invalid"
            ? "Refusing to overwrite invalid existing setup owner receipt: " + winner.detail
            : "Refusing to overwrite setup owner receipt belonging to a different owner or target directory identity.",
      };
    }

    renameSync(tempPath, targetPath);
    tempNeedsUnlink = false;
    bestEffortFsyncDir(dirFd);

    return { ok: true, path: finalLogicalPath, receipt };
  } catch (error) {
    return {
      ok: false,
      reason: "write-failed",
      detail: "Failed writing setup owner receipt (" + errCode(error) + ").",
    };
  } finally {
    safeClose(tempFd);
    if (tempNeedsUnlink && tempPath !== undefined) {
      safeUnlink(tempPath);
    }
    if (lockHeld && lockDb !== undefined) {
      try {
        lockDb.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors during cleanup.
      }
    }
    if (lockDb !== undefined) {
      try {
        lockDb.close();
      } catch {
        // Ignore database close errors during cleanup.
      }
    }
    safeClose(dirFd);
  }
}
