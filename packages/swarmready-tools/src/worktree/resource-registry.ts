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
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import type { InodePin } from "./journal.ts";
import {
  closeOnExec,
  currentUid,
  ensureLockDirectory,
  isTmpPath,
  verifyLockDirectory,
  type DirectoryCheckOptions,
} from "./lock-dir.ts";
import { parseMounts, resolveMountForPath } from "./mounts.ts";
import { sanitizeDiagnostic, type ProfileConfig, type ProfilePortSpec } from "./setup-config.ts";

export const resourceRecordVersion = 1 as const;
export const resourceRecordMaxBytes = 65536;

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

const controlChars = /[\p{Cc}]/u;
const decimalIntPattern = /^\d+$/u;
const safeIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u;
const sha256Pattern = /^[0-9a-f]{64}$/u;
const recordFilenamePattern = /^([0-9a-f]{64})\.json$/u;
const tempFilePrefix = ".tmp-res-";
const isoTimestampPattern =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
const forbiddenObjectKeys = new Set(["__proto__", "constructor", "prototype"]);
const allowedInodePinKeys = new Set(["dev", "ino", "birthtimeNs"]);
const allowedRecordKeys = new Set([
  "version",
  "projectId",
  "checkoutId",
  "repoCommon",
  "canonicalTarget",
  "adminDir",
  "targetPin",
  "slot",
  "ports",
  "configDigest",
  "status",
  "createdAt",
  "updatedAt",
  "allocatedBy",
]);
const validStatuses = new Set<ResourceRecordStatus>(["active", "preserved-by-policy", "orphan"]);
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
const maxIdentifierLength = 128;
const readChunkBytes = 16384;

export type ResourceRecordStatus = "active" | "preserved-by-policy" | "orphan";

export interface CheckoutIdentity {
  readonly projectId: string;
  readonly checkoutId?: string;
  readonly repoCommon: string;
  readonly canonicalTarget: string;
  readonly adminDir: string;
}

export interface ResolvedCheckoutIdentity {
  readonly projectId: string;
  readonly checkoutId: string;
  readonly repoCommon: string;
  readonly canonicalTarget: string;
  readonly adminDir: string;
}

export interface ResourceOwnerRecord {
  readonly version: 1;
  readonly projectId: string;
  readonly checkoutId: string;
  readonly repoCommon: string;
  readonly canonicalTarget: string;
  readonly adminDir: string;
  readonly targetPin?: InodePin;
  readonly slot: number;
  readonly ports: Readonly<Record<string, number>>;
  readonly configDigest: string;
  readonly status: ResourceRecordStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly allocatedBy: string;
}

export type TargetPinProblem =
  | "invalid-path"
  | "missing"
  | "symlink"
  | "not-directory"
  | "tmpfs"
  | "changed"
  | "unreadable";

export interface CaptureTargetPinOptions {
  readonly allowTmpfsForTest?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly readMountinfo?: () => string;
  readonly readFdinfo?: (fd: number) => string;
  readonly readFdPath?: (fd: number) => string;
}

export type CaptureTargetPinResult =
  | { readonly ok: true; readonly pin: InodePin }
  | { readonly ok: false; readonly problem: TargetPinProblem; readonly detail: string };

export interface RegistryOptions {
  readonly stateRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly expectedUid?: number;
  readonly dirCheck?: DirectoryCheckOptions;
  readonly allowTmpfsForTest?: boolean;
}

export interface ReadResourceRecordOptions extends RegistryOptions {
  readonly projectId: string;
  readonly checkoutId: string;
}

export type ReadResourceRecordResult =
  | { readonly status: "found"; readonly record: ResourceOwnerRecord; readonly path: string }
  | { readonly status: "missing" }
  | { readonly status: "invalid"; readonly detail: string };

export interface InvalidRegistryEntry {
  readonly filename: string;
  readonly detail: string;
}

export interface ListProjectResourcesOptions extends RegistryOptions {
  readonly projectId: string;
}

export type ListProjectResourcesResult =
  | {
      readonly ok: true;
      readonly records: readonly ResourceOwnerRecord[];
      readonly invalidEntries: readonly InvalidRegistryEntry[];
    }
  | {
      readonly ok: false;
      readonly detail: string;
    };

export interface WriteResourceRecordOptions extends RegistryOptions {
  readonly record: ResourceOwnerRecord;
}

export type WriteResourceRecordResult =
  | { readonly ok: true; readonly path: string; readonly record: ResourceOwnerRecord }
  | { readonly ok: false; readonly detail: string };

export type ValidateRecordResult =
  | { readonly ok: true; readonly record: ResourceOwnerRecord }
  | { readonly ok: false; readonly detail: string };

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

export function normalizeAbsolutePath(pathText: string): string {
  const resolved = resolve(pathText);
  return resolved.length > 1 && resolved.endsWith("/") ? resolved.slice(0, -1) : resolved;
}

export function isValidAbsolutePath(value: unknown): value is string {
  if (typeof value !== "string" || value === "" || !isAbsolute(value)) return false;
  if (value.includes("\0") || controlChars.test(value)) return false;
  const segments = value.split("/");
  for (const seg of segments) {
    if (seg === "..") return false;
  }
  return true;
}

export function isValidProjectId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxIdentifierLength &&
    safeIdPattern.test(value) &&
    !value.includes("..")
  );
}

export function isValidCheckoutId(value: unknown): value is string {
  return typeof value === "string" && sha256Pattern.test(value);
}

export function computeCheckoutId(canonicalTarget: string, repoCommon: string): string {
  if (!isValidAbsolutePath(canonicalTarget) || !isValidAbsolutePath(repoCommon)) {
    throw new Error("canonicalTarget and repoCommon must be valid absolute paths.");
  }
  return createHash("sha256")
    .update(normalizeAbsolutePath(canonicalTarget), "utf8")
    .update("\0", "utf8")
    .update(normalizeAbsolutePath(repoCommon), "utf8")
    .digest("hex");
}

export function resolveCheckoutIdentity(
  identity: CheckoutIdentity,
):
  | { readonly ok: true; readonly identity: ResolvedCheckoutIdentity }
  | { readonly ok: false; readonly detail: string } {
  if (!isValidProjectId(identity.projectId)) {
    return { ok: false, detail: "invalid projectId in checkout identity" };
  }
  if (
    !isValidAbsolutePath(identity.repoCommon) ||
    !isValidAbsolutePath(identity.canonicalTarget) ||
    !isValidAbsolutePath(identity.adminDir)
  ) {
    return {
      ok: false,
      detail: "checkout identity paths (repoCommon, canonicalTarget, adminDir) must be absolute",
    };
  }
  const repoCommon = normalizeAbsolutePath(identity.repoCommon);
  const canonicalTarget = normalizeAbsolutePath(identity.canonicalTarget);
  const adminDir = normalizeAbsolutePath(identity.adminDir);
  const checkoutId = identity.checkoutId ?? computeCheckoutId(canonicalTarget, repoCommon);
  if (!isValidCheckoutId(checkoutId)) {
    return { ok: false, detail: "checkoutId must be a 64-character lowercase hex SHA-256" };
  }
  return {
    ok: true,
    identity: {
      projectId: identity.projectId,
      checkoutId,
      repoCommon,
      canonicalTarget,
      adminDir,
    },
  };
}

/**
 * Computes a deterministic SHA-256 digest of the allocation-affecting profile
 * configuration (`projectId`, `slotCount`, `ports`, `sharedReservedSlots`).
 * Execution-time and local-cache fields (`command`, `timeoutMs`, `cachePath`)
 * are intentionally excluded so hook or cache-path edits do not invalidate
 * existing slot allocations unless allocation parameters change.
 */
export function computeProfileConfigDigest(
  profile: Pick<ProfileConfig, "projectId" | "slotCount" | "ports" | "sharedReservedSlots">,
): string {
  if (!isValidProjectId(profile.projectId)) {
    throw new Error("profile.projectId is invalid.");
  }
  if (!Number.isSafeInteger(profile.slotCount) || profile.slotCount < 1) {
    throw new Error("profile.slotCount must be a positive safe integer.");
  }
  const sortedPorts: ProfilePortSpec[] = [...profile.ports]
    .map(({ name, base, stride }) => ({
      name,
      base,
      ...(stride !== undefined && stride !== 1 ? { stride } : {}),
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const sortedReserved = [...new Set(profile.sharedReservedSlots ?? [])].sort((a, b) => a - b);
  const canonical = JSON.stringify({
    projectId: profile.projectId,
    slotCount: profile.slotCount,
    ports: sortedPorts,
    sharedReservedSlots: sortedReserved,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function defaultResourceStateRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const xdg = env.XDG_STATE_HOME;
  if (xdg !== undefined && xdg !== "" && isValidAbsolutePath(xdg)) {
    return join(normalizeAbsolutePath(xdg), "swarmready", "worktree-resources");
  }
  const home = env.HOME;
  if (home !== undefined && home !== "" && isValidAbsolutePath(home)) {
    return join(normalizeAbsolutePath(home), ".local", "state", "swarmready", "worktree-resources");
  }
  return undefined;
}

export function resolveResourceStateRoot(options: RegistryOptions = {}): string | undefined {
  if (options.stateRoot !== undefined) {
    return isValidAbsolutePath(options.stateRoot)
      ? normalizeAbsolutePath(options.stateRoot)
      : undefined;
  }
  return defaultResourceStateRoot(options.env);
}

export function projectResourceDir(projectId: string, options: RegistryOptions = {}): string {
  if (!isValidProjectId(projectId)) {
    throw new Error("projectId must match /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/ without path traversal.");
  }
  const root = resolveResourceStateRoot(options);
  if (root === undefined) {
    throw new Error(
      "Cannot determine resource state directory without XDG_STATE_HOME, HOME, or stateRoot.",
    );
  }
  return join(root, projectId);
}

function resolveExpectedUid(options: RegistryOptions): number | undefined {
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

function buildDirCheckOptions(options: RegistryOptions, uid: number): DirectoryCheckOptions {
  return {
    ...options.dirCheck,
    label: options.dirCheck?.label ?? "Resource state",
    euid: () => uid,
  };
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

export function validateInodePin(
  value: unknown,
  where = "targetPin",
): { readonly ok: true; readonly pin: InodePin } | { readonly ok: false; readonly detail: string } {
  const checked = checkPlainObject(value, where);
  if (typeof checked === "string") return { ok: false, detail: checked };
  const keys = Object.getOwnPropertyNames(checked);
  for (const key of keys) {
    if (!allowedInodePinKeys.has(key)) {
      return { ok: false, detail: where + " contains unknown key " + sanitizeDiagnostic(key) };
    }
  }
  const dev = ownProp(checked, "dev");
  const ino = ownProp(checked, "ino");
  const birthtimeNs = ownProp(checked, "birthtimeNs");
  if (typeof dev !== "string" || !decimalIntPattern.test(dev)) {
    return { ok: false, detail: where + ".dev must be a non-negative decimal integer string" };
  }
  if (typeof ino !== "string" || !decimalIntPattern.test(ino)) {
    return { ok: false, detail: where + ".ino must be a non-negative decimal integer string" };
  }
  if (typeof birthtimeNs !== "string" || !decimalIntPattern.test(birthtimeNs)) {
    return {
      ok: false,
      detail: where + ".birthtimeNs must be a non-negative decimal integer string",
    };
  }
  return {
    ok: true,
    pin: Object.freeze({ dev, ino, birthtimeNs }),
  };
}

export function validateResourceOwnerRecord(value: unknown): ValidateRecordResult {
  const checked = checkPlainObject(value, "record");
  if (typeof checked === "string") return { ok: false, detail: checked };
  for (const key of Object.getOwnPropertyNames(checked)) {
    if (!allowedRecordKeys.has(key)) {
      return { ok: false, detail: "record contains unknown key " + sanitizeDiagnostic(key) };
    }
  }

  if (ownProp(checked, "version") !== resourceRecordVersion) {
    return { ok: false, detail: "record.version must be 1" };
  }
  const projectId = ownProp(checked, "projectId");
  if (!isValidProjectId(projectId)) {
    return { ok: false, detail: "record.projectId is invalid" };
  }
  const checkoutId = ownProp(checked, "checkoutId");
  if (!isValidCheckoutId(checkoutId)) {
    return { ok: false, detail: "record.checkoutId must be a 64-char hex SHA-256" };
  }
  const repoCommon = ownProp(checked, "repoCommon");
  if (!isValidAbsolutePath(repoCommon)) {
    return { ok: false, detail: "record.repoCommon must be a valid absolute path" };
  }
  const canonicalTarget = ownProp(checked, "canonicalTarget");
  if (!isValidAbsolutePath(canonicalTarget)) {
    return { ok: false, detail: "record.canonicalTarget must be a valid absolute path" };
  }
  const adminDir = ownProp(checked, "adminDir");
  if (!isValidAbsolutePath(adminDir)) {
    return { ok: false, detail: "record.adminDir must be a valid absolute path" };
  }
  const rawTargetPin = ownProp(checked, "targetPin");
  let targetPin: InodePin | undefined;
  if (rawTargetPin !== undefined) {
    const validatedPin = validateInodePin(rawTargetPin, "record.targetPin");
    if (!validatedPin.ok) return validatedPin;
    targetPin = validatedPin.pin;
  }
  const slot = ownProp(checked, "slot");
  if (typeof slot !== "number" || !Number.isSafeInteger(slot) || slot < 0) {
    return { ok: false, detail: "record.slot must be a non-negative safe integer" };
  }
  const rawPorts = checkPlainObject(ownProp(checked, "ports"), "record.ports");
  if (typeof rawPorts === "string") return { ok: false, detail: rawPorts };
  const portNames = Object.getOwnPropertyNames(rawPorts);
  if (portNames.length === 0) {
    return { ok: false, detail: "record.ports must be a non-empty object" };
  }
  const cleanPorts: Record<string, number> = Object.create(null) as Record<string, number>;
  const seenPortNumbers = new Set<number>();
  for (const name of portNames) {
    if (!safeIdPattern.test(name) || name.length > maxIdentifierLength) {
      return { ok: false, detail: "record.ports contains invalid port name" };
    }
    const port = ownProp(rawPorts, name);
    if (typeof port !== "number" || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
      return {
        ok: false,
        detail: "record.ports." + sanitizeDiagnostic(name) + " must be an integer in 1..65535",
      };
    }
    if (seenPortNumbers.has(port)) {
      return { ok: false, detail: "record.ports contains duplicate port " + String(port) };
    }
    seenPortNumbers.add(port);
    cleanPorts[name] = port;
  }

  const configDigest = ownProp(checked, "configDigest");
  if (typeof configDigest !== "string" || !sha256Pattern.test(configDigest)) {
    return { ok: false, detail: "record.configDigest must be a 64-char hex SHA-256" };
  }
  const status = ownProp(checked, "status");
  if (typeof status !== "string" || !validStatuses.has(status as ResourceRecordStatus)) {
    return {
      ok: false,
      detail: 'record.status must be "active", "preserved-by-policy", or "orphan"',
    };
  }
  const createdAt = ownProp(checked, "createdAt");
  if (!isValidIsoTimestamp(createdAt)) {
    return { ok: false, detail: "record.createdAt must be a valid ISO-8601 timestamp" };
  }
  const updatedAt = ownProp(checked, "updatedAt");
  if (!isValidIsoTimestamp(updatedAt)) {
    return { ok: false, detail: "record.updatedAt must be a valid ISO-8601 timestamp" };
  }
  const allocatedBy = ownProp(checked, "allocatedBy");
  if (
    typeof allocatedBy !== "string" ||
    allocatedBy.length === 0 ||
    allocatedBy.length > maxIdentifierLength ||
    controlChars.test(allocatedBy)
  ) {
    return { ok: false, detail: "record.allocatedBy must be a short non-empty safe string" };
  }

  const frozenPorts: Record<string, number> = {};
  for (const name of portNames.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    frozenPorts[name] = cleanPorts[name] as number;
  }

  return {
    ok: true,
    record: Object.freeze({
      version: resourceRecordVersion,
      projectId,
      checkoutId,
      repoCommon: normalizeAbsolutePath(repoCommon),
      canonicalTarget: normalizeAbsolutePath(canonicalTarget),
      adminDir: normalizeAbsolutePath(adminDir),
      ...(targetPin !== undefined ? { targetPin } : {}),
      slot,
      ports: Object.freeze(frozenPorts),
      configDigest,
      status: status as ResourceRecordStatus,
      createdAt,
      updatedAt,
      allocatedBy,
    }),
  };
}

export function isRecordOwnedByCheckout(
  record: ResourceOwnerRecord,
  identity: CheckoutIdentity,
): boolean {
  const resolved = resolveCheckoutIdentity(identity);
  if (!resolved.ok) return false;
  const id = resolved.identity;
  return (
    record.projectId === id.projectId &&
    record.checkoutId === id.checkoutId &&
    normalizeAbsolutePath(record.repoCommon) === id.repoCommon &&
    normalizeAbsolutePath(record.canonicalTarget) === id.canonicalTarget
  );
}

function validRecordFileStat(stat: BigIntStats, uid: bigint): boolean {
  return (
    stat.isFile() &&
    stat.nlink === 1n &&
    stat.uid === uid &&
    (stat.mode & 0o7777n) === 0o600n &&
    stat.size >= 0n &&
    stat.size <= BigInt(resourceRecordMaxBytes)
  );
}

function verifyRegistryProcFs(
  options: RegistryOptions = {},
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

// Capture a durable directory identity pin { dev, ino, birthtimeNs } for a
// canonical checkout target using O_RDONLY | O_DIRECTORY | O_NOFOLLOW | closeOnExec
// + fstat === lstat, rejecting symlinks, non-directories, and tmpfs/ramfs unless
// explicitly allowed in tests.
export function captureTargetPin(
  canonicalTarget: string,
  options: CaptureTargetPinOptions = {},
): CaptureTargetPinResult {
  if (!isValidAbsolutePath(canonicalTarget)) {
    return {
      ok: false,
      problem: "invalid-path",
      detail: "target path must be a valid absolute path without control characters or ..",
    };
  }
  const normTarget = normalizeAbsolutePath(canonicalTarget);
  let fd: number | undefined;
  try {
    try {
      fd = openSync(normTarget, dirOpenFlags);
    } catch (error) {
      const code = errCode(error);
      if (code === "ENOENT") {
        return { ok: false, problem: "missing", detail: "target directory does not exist" };
      }
      if (code === "ELOOP") {
        return {
          ok: false,
          problem: "symlink",
          detail: "target directory must not be a symlink",
        };
      }
      if (code === "ENOTDIR") {
        try {
          if (lstatSync(normTarget, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
            return {
              ok: false,
              problem: "symlink",
              detail: "target directory must not be a symlink",
            };
          }
        } catch {
          // Fall through to non-directory failure.
        }
        return {
          ok: false,
          problem: "not-directory",
          detail: "target path is not a directory",
        };
      }
      return {
        ok: false,
        problem: "unreadable",
        detail: "cannot open target directory (" + code + ")",
      };
    }

    let opened: BigIntStats;
    let listed: BigIntStats;
    try {
      opened = fstatSync(fd, { bigint: true });
      listed = lstatSync(normTarget, { bigint: true });
    } catch (error) {
      return {
        ok: false,
        problem: "unreadable",
        detail: "cannot stat target directory (" + errCode(error) + ")",
      };
    }
    if (listed.isSymbolicLink()) {
      return {
        ok: false,
        problem: "symlink",
        detail: "target directory must not be a symlink",
      };
    }
    if (!opened.isDirectory() || !listed.isDirectory()) {
      return {
        ok: false,
        problem: "not-directory",
        detail: "target path is not a directory",
      };
    }
    if (opened.dev !== listed.dev || opened.ino !== listed.ino) {
      return {
        ok: false,
        problem: "changed",
        detail: "target directory changed during pin capture",
      };
    }

    const platform = options.platform ?? process.platform;
    if (platform === "linux") {
      const procCheck = verifyRegistryProcFs(
        options.readMountinfo !== undefined
          ? { dirCheck: { readMountinfo: options.readMountinfo } }
          : {},
      );
      if (!procCheck.ok) {
        return {
          ok: false,
          problem: "unreadable",
          detail: sanitizeDiagnostic(procCheck.detail),
        };
      }

      let resolvedFdPath: string;
      try {
        resolvedFdPath = (
          options.readFdPath ?? ((id: number) => readlinkSync("/proc/self/fd/" + String(id)))
        )(fd);
      } catch (error) {
        return {
          ok: false,
          problem: "unreadable",
          detail: "cannot resolve opened target directory path (" + errCode(error) + ")",
        };
      }
      if (
        !isValidAbsolutePath(resolvedFdPath) ||
        resolvedFdPath.endsWith(" (deleted)") ||
        normalizeAbsolutePath(resolvedFdPath) !== normTarget
      ) {
        return {
          ok: false,
          problem: "changed",
          detail: "target directory path is deleted or does not match canonical target",
        };
      }

      let mntId: string | undefined;
      try {
        const fdinfo = (
          options.readFdinfo ??
          ((id: number) => readFileSync("/proc/self/fdinfo/" + String(id), "latin1"))
        )(fd);
        mntId = /^mnt_id:\s+(\d+)$/mu.exec(fdinfo)?.[1];
      } catch {
        mntId = undefined;
      }
      if (mntId === undefined) {
        return {
          ok: false,
          problem: "unreadable",
          detail: "cannot determine mount id for target directory",
        };
      }

      let mountinfo: string;
      try {
        mountinfo = (
          options.readMountinfo ?? (() => readFileSync("/proc/self/mountinfo", "latin1"))
        )();
      } catch {
        return {
          ok: false,
          problem: "unreadable",
          detail: "cannot inspect mount table for target directory",
        };
      }
      const fsType = findMountTypeById(mountinfo, mntId);
      if (fsType === undefined) {
        return {
          ok: false,
          problem: "unreadable",
          detail: "cannot determine filesystem type for target directory",
        };
      }
      if ((fsType === "tmpfs" || fsType === "ramfs") && options.allowTmpfsForTest !== true) {
        return {
          ok: false,
          problem: "tmpfs",
          detail: sanitizeDiagnostic("target directory must not reside on " + fsType),
        };
      }
    }

    return {
      ok: true,
      pin: Object.freeze({
        dev: String(opened.dev),
        ino: String(opened.ino),
        birthtimeNs: String(opened.birthtimeNs),
      }),
    };
  } finally {
    safeClose(fd);
  }
}

function checkAncestorFsTypeBeforeCreate(
  stateRoot: string,
  projectDir: string,
  options: RegistryOptions,
): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  const ancestorFlags = constants.O_RDONLY | constants.O_DIRECTORY | linuxCloseOnExec;
  let cur = projectDir;
  let ancestorFd: number | undefined;
  try {
    for (;;) {
      const noFollow = cur === projectDir || cur === stateRoot;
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
                detail: "Resource state directory must be a real directory (not a symlink).",
              };
            }
          } catch {
            // Fall through to normal validation path.
          }
        }
        return { ok: true };
      }
    }

    if (process.platform !== "linux") return { ok: true };

    const procCheck = verifyRegistryProcFs(options);
    if (!procCheck.ok) {
      return { ok: false, detail: sanitizeDiagnostic(procCheck.detail) };
    }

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
          "Cannot determine mount id for resource state directory " + projectDir + ".",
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
          "Cannot inspect mount table for resource state directory " + projectDir + ".",
        ),
      };
    }
    const fsType = findMountTypeById(mountinfo, mntId);
    if (fsType === undefined) {
      return {
        ok: false,
        detail: sanitizeDiagnostic(
          "Cannot inspect mount table for resource state directory " + projectDir + ".",
        ),
      };
    }
    if (fsType === "tmpfs" && options.allowTmpfsForTest !== true) {
      return {
        ok: false,
        detail: sanitizeDiagnostic(
          "Resource state directory " + projectDir + " must not be on tmpfs.",
        ),
      };
    }
    if (!localFlockFilesystems.has(fsType)) {
      return {
        ok: false,
        detail: sanitizeDiagnostic(
          "Resource state directory " +
            projectDir +
            " is on unsupported filesystem " +
            fsType +
            ".",
        ),
      };
    }
    return { ok: true };
  } finally {
    safeClose(ancestorFd);
  }
}

function openVerifiedStateRoot(
  stateRoot: string,
  uid: number,
):
  | { readonly status: "ok"; readonly fd: number }
  | { readonly status: "missing" }
  | { readonly status: "invalid"; readonly detail: string } {
  if (isTmpPath(stateRoot)) {
    return {
      status: "invalid",
      detail: sanitizeDiagnostic("Resource state directory must not be under /tmp."),
    };
  }
  let rootFd: number;
  try {
    rootFd = openSync(stateRoot, dirOpenFlags);
  } catch (error) {
    const code = errCode(error);
    if (code === "ENOENT") return { status: "missing" };
    if (code === "ELOOP") {
      return {
        status: "invalid",
        detail: "Resource state root must be a real directory (not a symlink).",
      };
    }
    if (code === "ENOTDIR") {
      try {
        if (lstatSync(stateRoot, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
          return {
            status: "invalid",
            detail: "Resource state root must be a real directory (not a symlink).",
          };
        }
      } catch {
        // Fall through to non-directory error.
      }
      return {
        status: "invalid",
        detail: "Resource state root must be a directory.",
      };
    }
    return {
      status: "invalid",
      detail: "Cannot open resource state root (" + code + ").",
    };
  }
  try {
    const opened = fstatSync(rootFd, { bigint: true });
    const listed = lstatSync(stateRoot, { bigint: true });
    if (
      !opened.isDirectory() ||
      !listed.isDirectory() ||
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino
    ) {
      safeClose(rootFd);
      return {
        status: "invalid",
        detail: "Resource state root changed during verification.",
      };
    }
    if (opened.uid !== BigInt(uid)) {
      safeClose(rootFd);
      return {
        status: "invalid",
        detail: "Resource state root is not owned by the current user.",
      };
    }
    if ((opened.mode & 0o077n) !== 0n || (opened.mode & 0o700n) !== 0o700n) {
      safeClose(rootFd);
      return {
        status: "invalid",
        detail: "Resource state root must have mode 0700.",
      };
    }
    return { status: "ok", fd: rootFd };
  } catch (error) {
    safeClose(rootFd);
    return {
      status: "invalid",
      detail: "Cannot inspect resource state root (" + errCode(error) + ").",
    };
  }
}

function buildInodeCapturingDirCheck(
  options: RegistryOptions,
  uid: number,
  onStat: (stat: BigIntStats) => void,
): DirectoryCheckOptions {
  const base = buildDirCheckOptions(options, uid);
  const origReadFdPath = base.readFdPath ?? ((id: number) => readlinkSync("/proc/self/fd/" + id));
  return {
    ...base,
    readFdPath: (verifiedFd: number) => {
      onStat(fstatSync(verifiedFd, { bigint: true }));
      return origReadFdPath(verifiedFd);
    },
  };
}

function openVerifiedProjectDirReadOnly(
  stateRoot: string,
  projectId: string,
  options: RegistryOptions,
  uid: number,
):
  | { readonly status: "ok"; readonly canonical: string; readonly dirFd: number }
  | { readonly status: "missing" }
  | { readonly status: "invalid"; readonly detail: string } {
  const dir = join(stateRoot, projectId);
  const rootCheck = openVerifiedStateRoot(stateRoot, uid);
  if (rootCheck.status === "missing") return { status: "missing" };
  if (rootCheck.status === "invalid") return rootCheck;

  let dirFd: number | undefined;
  let keepDirFd = false;
  try {
    let verifiedStat: BigIntStats | undefined;
    const check = verifyLockDirectory(
      dir,
      buildInodeCapturingDirCheck(options, uid, (st) => {
        verifiedStat = st;
      }),
    );
    if (!check.ok) {
      if (check.code === "missing") return { status: "missing" };
      return { status: "invalid", detail: sanitizeDiagnostic(check.detail) };
    }
    if (check.fsType === "tmpfs" && options.allowTmpfsForTest !== true) {
      return {
        status: "invalid",
        detail: sanitizeDiagnostic("Resource state directory " + dir + " must not be on tmpfs."),
      };
    }
    if (verifiedStat === undefined) {
      return {
        status: "invalid",
        detail: "Resource state directory inode could not be captured during verification.",
      };
    }
    const procCheck = verifyRegistryProcFs(options);
    if (!procCheck.ok) {
      return { status: "invalid", detail: sanitizeDiagnostic(procCheck.detail) };
    }
    const openPath =
      process.platform === "linux"
        ? "/proc/self/fd/" + String(rootCheck.fd) + "/" + projectId
        : check.canonical;
    try {
      dirFd = openSync(openPath, dirOpenFlags);
    } catch (error) {
      const code = errCode(error);
      if (code === "ENOENT") return { status: "missing" };
      if (code === "ELOOP") {
        return { status: "invalid", detail: "Resource state directory must not be a symlink." };
      }
      return {
        status: "invalid",
        detail: "Cannot open resource state directory (" + code + ").",
      };
    }
    const dirStat = fstatSync(dirFd, { bigint: true });
    if (dirStat.dev !== verifiedStat.dev || dirStat.ino !== verifiedStat.ino) {
      return {
        status: "invalid",
        detail: "Resource state directory changed during verification.",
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
        detail: "Resource state directory failed mode/owner verification.",
      };
    }
    keepDirFd = true;
    return { status: "ok", canonical: check.canonical, dirFd };
  } catch (error) {
    return {
      status: "invalid",
      detail: "Cannot verify resource state directory (" + errCode(error) + ").",
    };
  } finally {
    if (!keepDirFd) safeClose(dirFd);
    safeClose(rootCheck.fd);
  }
}

function ensureProjectDirForWrite(
  stateRoot: string,
  projectId: string,
  projectDir: string,
  options: RegistryOptions,
  uid: number,
):
  | { readonly ok: true; readonly canonical: string; readonly dirFd: number }
  | { readonly ok: false; readonly detail: string } {
  if (isTmpPath(stateRoot) || isTmpPath(projectDir)) {
    return {
      ok: false,
      detail: sanitizeDiagnostic("Resource state directory must not be under /tmp."),
    };
  }
  const preMount = checkAncestorFsTypeBeforeCreate(stateRoot, projectDir, options);
  if (!preMount.ok) {
    return preMount;
  }
  let rootFd: number | undefined;
  let dirFd: number | undefined;
  let keepDirFd = false;
  try {
    const existingRoot = openVerifiedStateRoot(stateRoot, uid);
    if (existingRoot.status === "ok") {
      rootFd = existingRoot.fd;
    } else if (existingRoot.status === "invalid") {
      return { ok: false, detail: existingRoot.detail };
    } else {
      try {
        mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
      } catch (mkdirError) {
        if (errCode(mkdirError) !== "EEXIST") {
          return {
            ok: false,
            detail: "Cannot create resource state root (" + errCode(mkdirError) + ").",
          };
        }
      }
      const createdRoot = openVerifiedStateRoot(stateRoot, uid);
      if (createdRoot.status !== "ok") {
        return {
          ok: false,
          detail:
            createdRoot.status === "invalid"
              ? createdRoot.detail
              : "Resource state root disappeared after creation.",
        };
      }
      rootFd = createdRoot.fd;
    }

    let verifiedStat: BigIntStats | undefined;
    const check = ensureLockDirectory(
      projectDir,
      buildInodeCapturingDirCheck(options, uid, (st) => {
        verifiedStat = st;
      }),
    );
    if (!check.ok) {
      return { ok: false, detail: sanitizeDiagnostic(check.detail) };
    }
    if (check.fsType === "tmpfs" && options.allowTmpfsForTest !== true) {
      return {
        ok: false,
        detail: sanitizeDiagnostic(
          "Resource state directory " + projectDir + " must not be on tmpfs.",
        ),
      };
    }
    if (verifiedStat === undefined) {
      return {
        ok: false,
        detail: "Resource state directory inode could not be captured during verification.",
      };
    }
    const procCheck = verifyRegistryProcFs(options);
    if (!procCheck.ok) {
      return { ok: false, detail: sanitizeDiagnostic(procCheck.detail) };
    }
    const openPath =
      process.platform === "linux"
        ? "/proc/self/fd/" + String(rootFd) + "/" + projectId
        : check.canonical;
    try {
      dirFd = openSync(openPath, dirOpenFlags);
    } catch (error) {
      const code = errCode(error);
      if (code === "ELOOP") {
        return { ok: false, detail: "Resource state directory must not be a symlink." };
      }
      return {
        ok: false,
        detail: "Cannot open resource state directory (" + code + ").",
      };
    }
    const dirStat = fstatSync(dirFd, { bigint: true });
    if (dirStat.dev !== verifiedStat.dev || dirStat.ino !== verifiedStat.ino) {
      return {
        ok: false,
        detail: "Resource state directory changed during verification.",
      };
    }
    if (
      !dirStat.isDirectory() ||
      dirStat.uid !== BigInt(uid) ||
      (dirStat.mode & 0o077n) !== 0n ||
      (dirStat.mode & 0o700n) !== 0o700n
    ) {
      return { ok: false, detail: "Resource state directory failed mode/owner verification." };
    }
    keepDirFd = true;
    return { ok: true, canonical: check.canonical, dirFd };
  } catch (error) {
    return {
      ok: false,
      detail: "Cannot verify resource state directory (" + errCode(error) + ").",
    };
  } finally {
    if (!keepDirFd) safeClose(dirFd);
    safeClose(rootFd);
  }
}

function readRecordFileAt(
  dirFd: number,
  fileName: string,
  logicalPath: string,
  expectedProjectId: string,
  expectedCheckoutId: string,
  uid: bigint,
): ReadResourceRecordResult {
  const openPath =
    process.platform === "linux" ? "/proc/self/fd/" + String(dirFd) + "/" + fileName : logicalPath;
  let fd: number | undefined;
  try {
    try {
      fd = openSync(openPath, fileReadFlags);
    } catch (error) {
      const code = errCode(error);
      if (code === "ENOENT") return { status: "missing" };
      if (code === "ELOOP") {
        return { status: "invalid", detail: "resource record must not be a symlink" };
      }
      return { status: "invalid", detail: "cannot open resource record (" + code + ")" };
    }
    let opened: BigIntStats;
    let listed: BigIntStats;
    try {
      opened = fstatSync(fd, { bigint: true });
      listed = lstatSync(openPath, { bigint: true });
    } catch (error) {
      return { status: "invalid", detail: "cannot stat resource record (" + errCode(error) + ")" };
    }
    if (
      opened.size > BigInt(resourceRecordMaxBytes) ||
      listed.size > BigInt(resourceRecordMaxBytes)
    ) {
      return {
        status: "invalid",
        detail:
          "resource record exceeds maximum size (" + String(resourceRecordMaxBytes) + " bytes)",
      };
    }
    if (
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino ||
      !validRecordFileStat(opened, uid) ||
      !validRecordFileStat(listed, uid)
    ) {
      return {
        status: "invalid",
        detail: "resource record must be an owned 0600 regular file without extra links",
      };
    }

    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(readChunkBytes);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > resourceRecordMaxBytes) {
        return {
          status: "invalid",
          detail:
            "resource record exceeds maximum size (" + String(resourceRecordMaxBytes) + " bytes)",
        };
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }

    let text: string;
    try {
      text = utf8Fatal.decode(Buffer.concat(chunks));
    } catch {
      return { status: "invalid", detail: "resource record is not valid UTF-8" };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { status: "invalid", detail: "resource record is not valid JSON" };
    }

    const validated = validateResourceOwnerRecord(parsed);
    if (!validated.ok) {
      return { status: "invalid", detail: validated.detail };
    }
    if (validated.record.projectId !== expectedProjectId) {
      return { status: "invalid", detail: "resource record projectId does not match directory" };
    }
    if (validated.record.checkoutId !== expectedCheckoutId) {
      return { status: "invalid", detail: "resource record checkoutId does not match filename" };
    }
    return { status: "found", record: validated.record, path: logicalPath };
  } finally {
    safeClose(fd);
  }
}

export function readResourceRecord(options: ReadResourceRecordOptions): ReadResourceRecordResult {
  if (!isValidProjectId(options.projectId)) {
    return { status: "invalid", detail: "invalid projectId" };
  }
  if (!isValidCheckoutId(options.checkoutId)) {
    return { status: "invalid", detail: "invalid checkoutId" };
  }
  const uid = resolveExpectedUid(options);
  if (uid === undefined) {
    return { status: "invalid", detail: "cannot determine effective user id" };
  }
  const root = resolveResourceStateRoot(options);
  if (root === undefined) {
    return { status: "invalid", detail: "cannot determine resource state root" };
  }
  const dirCheck = openVerifiedProjectDirReadOnly(root, options.projectId, options, uid);
  if (dirCheck.status === "missing") return { status: "missing" };
  if (dirCheck.status === "invalid") return { status: "invalid", detail: dirCheck.detail };
  try {
    const fileName = options.checkoutId + ".json";
    const logicalPath = join(dirCheck.canonical, fileName);
    return readRecordFileAt(
      dirCheck.dirFd,
      fileName,
      logicalPath,
      options.projectId,
      options.checkoutId,
      BigInt(uid),
    );
  } finally {
    safeClose(dirCheck.dirFd);
  }
}

// Read-only enumeration of all records in a project's resource directory.
// NEVER silently prunes or deletes records whose canonicalTarget no longer exists (WL-resource-orphan).
export function listProjectResources(
  options: ListProjectResourcesOptions,
): ListProjectResourcesResult {
  if (!isValidProjectId(options.projectId)) {
    return { ok: false, detail: "invalid projectId" };
  }
  const uid = resolveExpectedUid(options);
  if (uid === undefined) {
    return { ok: false, detail: "cannot determine effective user id" };
  }
  const root = resolveResourceStateRoot(options);
  if (root === undefined) {
    return { ok: false, detail: "cannot determine resource state root" };
  }
  const dirCheck = openVerifiedProjectDirReadOnly(root, options.projectId, options, uid);
  if (dirCheck.status === "missing") {
    return { ok: true, records: [], invalidEntries: [] };
  }
  if (dirCheck.status === "invalid") {
    return { ok: false, detail: dirCheck.detail };
  }

  try {
    const dirReadPath =
      process.platform === "linux" ? "/proc/self/fd/" + String(dirCheck.dirFd) : dirCheck.canonical;
    let entries: string[];
    try {
      entries = readdirSync(dirReadPath);
    } catch (error) {
      return {
        ok: false,
        detail: "cannot read resource state directory (" + errCode(error) + ")",
      };
    }

    const records: ResourceOwnerRecord[] = [];
    const invalidEntries: InvalidRegistryEntry[] = [];
    const bigUid = BigInt(uid);

    for (const name of entries.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (name.startsWith(tempFilePrefix)) continue;
      const match = recordFilenamePattern.exec(name);
      if (match === null) {
        invalidEntries.push({
          filename: sanitizeDiagnostic(name),
          detail: "unexpected file in resource state directory",
        });
        continue;
      }
      const checkoutId = match[1] as string;
      const logicalPath = join(dirCheck.canonical, name);
      const loaded = readRecordFileAt(
        dirCheck.dirFd,
        name,
        logicalPath,
        options.projectId,
        checkoutId,
        bigUid,
      );
      if (loaded.status === "found") {
        records.push(loaded.record);
      } else if (loaded.status === "invalid") {
        invalidEntries.push({
          filename: name,
          detail: sanitizeDiagnostic(loaded.detail),
        });
      }
    }

    return { ok: true, records, invalidEntries };
  } finally {
    safeClose(dirCheck.dirFd);
  }
}

export function writeResourceRecord(
  options: WriteResourceRecordOptions,
): WriteResourceRecordResult {
  const validated = validateResourceOwnerRecord(options.record);
  if (!validated.ok) {
    return { ok: false, detail: validated.detail };
  }
  const record = validated.record;
  const uid = resolveExpectedUid(options);
  if (uid === undefined) {
    return { ok: false, detail: "cannot determine effective user id" };
  }
  const root = resolveResourceStateRoot(options);
  if (root === undefined) {
    return { ok: false, detail: "cannot determine resource state root" };
  }
  const projectDir = join(root, record.projectId);
  const ensured = ensureProjectDirForWrite(root, record.projectId, projectDir, options, uid);
  if (!ensured.ok) {
    return { ok: false, detail: ensured.detail };
  }

  const payload = Buffer.from(JSON.stringify(record, null, 2) + "\n", "utf8");
  if (payload.length > resourceRecordMaxBytes) {
    safeClose(ensured.dirFd);
    return {
      ok: false,
      detail:
        "serialized resource record exceeds maximum size (" +
        String(resourceRecordMaxBytes) +
        " bytes)",
    };
  }

  const dirFd = ensured.dirFd;
  let tempFd: number | undefined;
  const tempName = tempFilePrefix + String(process.pid) + "-" + randomUUID();
  const targetName = record.checkoutId + ".json";
  let tempPath: string | undefined;
  let tempNeedsUnlink = false;

  try {
    const useProcFd = process.platform === "linux";
    tempPath = useProcFd
      ? "/proc/self/fd/" + String(dirFd) + "/" + tempName
      : join(ensured.canonical, tempName);
    const targetPath = useProcFd
      ? "/proc/self/fd/" + String(dirFd) + "/" + targetName
      : join(ensured.canonical, targetName);

    // Refuse to replace a symlink or non-regular target file.
    try {
      const existingTarget = lstatSync(targetPath, { bigint: true });
      if (!existingTarget.isFile()) {
        return {
          ok: false,
          detail: "refusing to overwrite non-regular resource record entry",
        };
      }
    } catch (error) {
      if (errCode(error) !== "ENOENT") {
        return {
          ok: false,
          detail: "cannot inspect existing resource record (" + errCode(error) + ")",
        };
      }
    }

    tempFd = openSync(tempPath, tempWriteFlags, 0o600);
    tempNeedsUnlink = true;
    fchmodSync(tempFd, 0o600);
    writeAllSync(tempFd, payload);
    fsyncSync(tempFd);
    closeSync(tempFd);
    tempFd = undefined;

    renameSync(tempPath, targetPath);
    tempNeedsUnlink = false;
    bestEffortFsyncDir(dirFd);

    return {
      ok: true,
      path: join(ensured.canonical, targetName),
      record,
    };
  } catch (error) {
    return {
      ok: false,
      detail: "failed writing resource record (" + errCode(error) + ")",
    };
  } finally {
    safeClose(tempFd);
    if (tempNeedsUnlink && tempPath !== undefined) {
      safeUnlink(tempPath);
    }
    safeClose(dirFd);
  }
}
