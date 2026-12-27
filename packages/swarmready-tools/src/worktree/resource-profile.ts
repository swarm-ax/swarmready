import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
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
import { basename, isAbsolute, resolve } from "node:path";

import { createLinuxAdmissionProvider } from "./admission.ts";
import { inspectionPath, nodeProgram, programPath, resolveProgram } from "./git-program.ts";
import { closeOnExec, type DirectoryCheckOptions } from "./lock-dir.ts";
import { parseMounts, resolveMountForPath } from "./mounts.ts";
import type { AdmissionHold } from "./platform.ts";
import {
  captureTargetPin,
  computeProfileConfigDigest,
  isRecordOwnedByCheckout,
  isValidAbsolutePath,
  isValidCheckoutId,
  isValidProjectId,
  listProjectResources,
  normalizeAbsolutePath,
  readResourceRecord,
  resolveCheckoutIdentity,
  writeResourceRecord,
  type CheckoutIdentity,
  type ResolvedCheckoutIdentity,
  type ResourceOwnerRecord,
} from "./resource-registry.ts";
import {
  isLoopbackPortAvailable,
  selectExplicitSlot,
  selectFreeSlot,
  withResourcePoolLock,
  type ExplicitSlotConflictKind,
  type PortAvailabilityProbe,
  type PreferredSlotFn,
  type ResourcePoolLockProvider,
} from "./resource-slots.ts";
import {
  sanitizeDiagnostic,
  validateSafeRelativePath,
  type ProjectWorktreeConfig,
} from "./setup-config.ts";
import { configuredEnvironment, superviseProcess } from "./supervise-process.ts";

export const profileCacheVersion = 1 as const;
export const profileCacheMaxBytes = 65536;
export const defaultProfileCommandTimeoutMs = 30_000;
export const defaultAllocatedBy = "worktree-resource";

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
const sha256Pattern = /^[0-9a-f]{64}$/u;
const safePortNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u;
const forbiddenObjectKeys = new Set(["__proto__", "constructor", "prototype"]);
const allowedCacheKeys = new Set([
  "version",
  "projectId",
  "checkoutId",
  "repoCommon",
  "canonicalTarget",
  "slot",
  "ports",
  "configDigest",
  "updatedAt",
]);
const ignorableDirFsyncCodes = new Set(["EINVAL", "EBADF", "EROFS"]);
const readChunkBytes = 16384;

// Constant Node.js launcher that enforces umask 077, closes all inherited
// non-CLOEXEC FDs >= 3 on Linux (preserving SWARMREADY_WITNESS_LOCK if active),
// chdirs into the target checkout, validates env assignments without shell or
// eval, spawns the resolved command directly, and forwards termination signals.
export const profileCommandLauncher = [
  'const fs = require("node:fs");',
  'const cp = require("node:child_process");',
  'const os = require("node:os");',
  "process.umask(0o077);",
  'const keep = process.env.SWARMREADY_WITNESS_LOCK || "";',
  'if (process.platform === "linux") {',
  "  let fdBestLen = -1;",
  '  let fdBestType = "";',
  "  let fdinfoBestLen = -1;",
  '  let fdinfoBestType = "";',
  '  const under = (t, m) => m === "/" || t === m || (m.length > 1 && t.startsWith(m + "/"));',
  '  for (const line of fs.readFileSync("/proc/self/mountinfo", "latin1").split("\\n")) {',
  "    if (!line) continue;",
  '    const parts = line.split(" ");',
  '    const dash = parts.indexOf("-", 6);',
  "    if (dash < 6 || parts.length !== dash + 4) process.exit(1);",
  "    const mp = parts[4];",
  '    if (under("/proc/self/fd", mp) && mp.length >= fdBestLen) {',
  "      fdBestLen = mp.length;",
  "      fdBestType = parts[dash + 1];",
  "    }",
  '    if (under("/proc/self/fdinfo", mp) && mp.length >= fdinfoBestLen) {',
  "      fdinfoBestLen = mp.length;",
  "      fdinfoBestType = parts[dash + 1];",
  "    }",
  "  }",
  '  if (fdBestType !== "proc" || fdinfoBestType !== "proc") process.exit(1);',
  '  for (const name of fs.readdirSync("/proc/self/fd")) {',
  "    const fd = Number(name);",
  "    if (!Number.isInteger(fd) || fd < 3) continue;",
  "    let fdinfo;",
  "    try {",
  '      fdinfo = fs.readFileSync("/proc/self/fdinfo/" + name, "latin1");',
  "    } catch (err) {",
  '      if (err && (err.code === "ENOENT" || err.code === "EBADF")) continue;',
  "      process.exit(1);",
  "    }",
  "    const m = /^flags:\\s+([0-7]+)$/mu.exec(fdinfo);",
  "    if (!m) process.exit(1);",
  "    if ((Number.parseInt(m[1], 8) & 0o2000000) !== 0) continue;",
  "    if (keep) {",
  "      let target;",
  "      try {",
  '        target = fs.readlinkSync("/proc/self/fd/" + name);',
  "      } catch {}",
  "      if (target === keep) continue;",
  "    }",
  "    try {",
  "      fs.closeSync(fd);",
  "    } catch (err) {",
  '      if (!err || err.code !== "EBADF") process.exit(1);',
  "    }",
  "  }",
  "}",
  "const args = process.argv.slice(1);",
  "if (args.length < 3) process.exit(2);",
  "const cwd = args[0];",
  "const count = Number(args[1]);",
  "if (!Number.isSafeInteger(count) || count < 0 || args.length < 3 + count) process.exit(2);",
  "const env = Object.create(null);",
  "for (let i = 0; i < count; i++) {",
  "  const kv = args[2 + i];",
  '  const eq = kv.indexOf("=");',
  "  if (eq <= 0) process.exit(2);",
  "  const k = kv.slice(0, eq);",
  "  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(k)) process.exit(2);",
  "  env[k] = kv.slice(eq + 1);",
  "}",
  "process.chdir(cwd);",
  "const cmd = args[2 + count];",
  "const cmdArgs = args.slice(3 + count);",
  'const child = cp.spawn(cmd, cmdArgs, { stdio: "inherit", env });',
  "const forward = (sig) => {",
  "  try {",
  "    child.kill(sig);",
  "  } catch {}",
  "};",
  'process.on("SIGTERM", forward);',
  'process.on("SIGINT", forward);',
  'child.on("error", () => process.exit(1));',
  'child.on("exit", (code, signal) => {',
  "  if (signal !== null) process.exit(128 + (os.constants.signals[signal] || 1));",
  "  process.exit(code ?? 1);",
  "});",
].join("\n");

export interface LocalProfileCacheRecord {
  readonly version: 1;
  readonly projectId: string;
  readonly checkoutId: string;
  readonly repoCommon: string;
  readonly canonicalTarget: string;
  readonly slot: number;
  readonly ports: Readonly<Record<string, number>>;
  readonly configDigest: string;
  readonly updatedAt: string;
}

export interface ProcFsOptions {
  readonly platform?: NodeJS.Platform;
  readonly readFdPath?: (fd: number) => string;
  readonly readMountinfo?: () => string;
}

export interface InspectProfileOptions extends ProcFsOptions {
  readonly config: ProjectWorktreeConfig;
  readonly identity: CheckoutIdentity;
  readonly canonicalPrimary?: string;
  readonly stateRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly expectedUid?: number;
  readonly dirCheck?: DirectoryCheckOptions;
  readonly allowTmpfsForTest?: boolean;
}

export type InspectProfileStatus =
  | "unallocated"
  | "allocated"
  | "cache-missing"
  | "foreign-cache"
  | "config-changed";

export type InspectProfileResult =
  | {
      readonly ok: true;
      readonly status: "unallocated";
      readonly configDigest: string;
    }
  | {
      readonly ok: true;
      readonly status: "allocated" | "cache-missing";
      readonly record: ResourceOwnerRecord;
      readonly configDigest: string;
    }
  | {
      readonly ok: true;
      readonly status: "foreign-cache";
      readonly configDigest: string;
      readonly foreignCache: LocalProfileCacheRecord;
      readonly record?: ResourceOwnerRecord;
    }
  | {
      readonly ok: true;
      readonly status: "config-changed";
      readonly record: ResourceOwnerRecord;
      readonly configDigest: string;
      readonly foreignCacheIgnored: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "resource-orphan";
      readonly record: ResourceOwnerRecord;
      readonly inspectCommand: string;
      readonly diagnostic: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "profile-not-configured"
        | "primary-checkout"
        | "invalid-identity"
        | "cache-symlink-escape"
        | "registry-invalid";
      readonly inspectCommand: string;
      readonly diagnostic: string;
    };

export interface ProfileCommandContext {
  readonly command: readonly [string, ...string[]];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly slot: number;
  readonly ports: Readonly<Record<string, number>>;
  readonly env: Readonly<Record<string, string>>;
  readonly monotonic: () => number;
}

export type ProfileCommandRunner = (
  ctx: ProfileCommandContext,
) => Promise<{ readonly ok: boolean; readonly detail?: string }>;

export interface EnsureProfileOptions extends ProcFsOptions {
  readonly config: ProjectWorktreeConfig;
  readonly identity: CheckoutIdentity;
  readonly canonicalPrimary?: string;
  readonly stateRoot?: string;
  readonly lockDir?: string;
  readonly provider?: ResourcePoolLockProvider;
  readonly admitBudgetMs?: number;
  readonly explicitSlot?: number;
  readonly apply?: boolean;
  readonly allocatedBy?: string;
  readonly hasLiveResource?: (record: ResourceOwnerRecord) => boolean | Promise<boolean>;
  readonly isPortAvailable?: PortAvailabilityProbe;
  readonly preferredSlotFn?: PreferredSlotFn;
  readonly runCommand?: ProfileCommandRunner;
  readonly now?: () => Date;
  readonly monotonic?: () => number;
  readonly env?: NodeJS.ProcessEnv;
  readonly expectedUid?: number;
  readonly dirCheck?: DirectoryCheckOptions;
  readonly allowTmpfsForTest?: boolean;
}

export type EnsureProfileAction = "allocated" | "reused" | "repaired-cache" | "replaced";

export type EnsureProfileResult =
  | {
      readonly ok: true;
      readonly action: EnsureProfileAction;
      readonly record: ResourceOwnerRecord;
      readonly foreignCacheIgnored: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "profile-change-deferred";
      readonly applyCommand: string;
      readonly live: boolean;
      readonly record: ResourceOwnerRecord;
      readonly diagnostic: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "slot-exhausted"
        | "admission-timeout"
        | "profile-command-failed"
        | "registry-write-failed"
        | "cache-write-failed";
      readonly retryCommand: string;
      readonly diagnostic: string;
    }
  | {
      readonly ok: false;
      readonly reason: "slot-unavailable";
      readonly conflictKind: ExplicitSlotConflictKind;
      readonly inspectCommand: string;
      readonly diagnostic: string;
    }
  | {
      readonly ok: false;
      readonly reason: "resource-orphan";
      readonly record: ResourceOwnerRecord;
      readonly inspectCommand: string;
      readonly diagnostic: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "profile-not-configured"
        | "primary-checkout"
        | "invalid-identity"
        | "cache-symlink-escape"
        | "registry-invalid";
      readonly inspectCommand: string;
      readonly diagnostic: string;
    };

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

function insideRoot(candidate: string, root: string): boolean {
  const normRoot = normalizeAbsolutePath(root);
  return normRoot === "/"
    ? candidate.startsWith("/") && candidate !== "/"
    : candidate.startsWith(normRoot + "/");
}

function anchoredPath(dirFd: number, name: string): string {
  return "/proc/self/fd/" + String(dirFd) + "/" + name;
}

function verifyProcFs(
  seams: ProcFsOptions,
): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  const platform = seams.platform ?? process.platform;
  if (platform !== "linux" && seams.readMountinfo === undefined) {
    if (seams.readFdPath === undefined) {
      return { ok: false, detail: "fd-anchored profile cache operations require Linux procfs" };
    }
    return { ok: true };
  }
  let mountinfo: string;
  try {
    mountinfo = (seams.readMountinfo ?? (() => readFileSync("/proc/self/mountinfo", "latin1")))();
  } catch (error) {
    return { ok: false, detail: "cannot read /proc/self/mountinfo (" + errCode(error) + ")" };
  }
  const table = parseMounts(mountinfo);
  const procMount = resolveMountForPath(table, "/proc/self/fd");
  if (procMount === undefined || procMount.type !== "proc") {
    return { ok: false, detail: "/proc/self/fd is not backed by procfs" };
  }
  return { ok: true };
}

function readVerifiedFdPath(
  fd: number,
  expectedRoot: string,
  mustBeStrictlyInside: boolean,
  seams: ProcFsOptions,
):
  | { readonly ok: true; readonly canonical: string }
  | { readonly ok: false; readonly detail: string } {
  let resolved: string;
  try {
    resolved = (seams.readFdPath ?? ((id) => readlinkSync("/proc/self/fd/" + String(id))))(fd);
  } catch (error) {
    return { ok: false, detail: "cannot resolve /proc/self/fd path (" + errCode(error) + ")" };
  }
  if (!isValidAbsolutePath(resolved) || resolved.endsWith(" (deleted)")) {
    return { ok: false, detail: "opened directory is deleted or unresolvable" };
  }
  const norm = normalizeAbsolutePath(resolved);
  const normRoot = normalizeAbsolutePath(expectedRoot);
  if (mustBeStrictlyInside) {
    if (!insideRoot(norm, normRoot)) {
      return { ok: false, detail: "profile cache path escaped checkout root" };
    }
  } else if (norm !== normRoot) {
    return { ok: false, detail: "target checkout root does not match canonical path" };
  }
  return { ok: true, canonical: norm };
}

function openVerifiedTargetRoot(
  canonicalTarget: string,
  seams: ProcFsOptions,
):
  | { readonly ok: true; readonly fd: number; readonly canonical: string }
  | { readonly ok: false; readonly detail: string } {
  const procCheck = verifyProcFs(seams);
  if (!procCheck.ok) return procCheck;
  const normTarget = normalizeAbsolutePath(canonicalTarget);
  let fd: number;
  try {
    fd = openSync(normTarget, dirOpenFlags);
  } catch (error) {
    return { ok: false, detail: "cannot open target checkout (" + errCode(error) + ")" };
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    const listed = lstatSync(normTarget, { bigint: true });
    if (
      !opened.isDirectory() ||
      !listed.isDirectory() ||
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino
    ) {
      safeClose(fd);
      return { ok: false, detail: "target checkout failed directory verification" };
    }
    const pathCheck = readVerifiedFdPath(fd, normTarget, false, seams);
    if (!pathCheck.ok) {
      safeClose(fd);
      return pathCheck;
    }
    return { ok: true, fd, canonical: pathCheck.canonical };
  } catch (error) {
    safeClose(fd);
    return { ok: false, detail: "cannot verify target checkout (" + errCode(error) + ")" };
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

function parseLocalProfileCache(value: unknown): LocalProfileCacheRecord | undefined {
  const checked = checkPlainObject(value, "cache");
  if (typeof checked === "string") return undefined;
  for (const key of Object.getOwnPropertyNames(checked)) {
    if (!allowedCacheKeys.has(key)) return undefined;
  }
  if (ownProp(checked, "version") !== profileCacheVersion) return undefined;
  const projectId = ownProp(checked, "projectId");
  const checkoutId = ownProp(checked, "checkoutId");
  const repoCommon = ownProp(checked, "repoCommon");
  const canonicalTarget = ownProp(checked, "canonicalTarget");
  const slot = ownProp(checked, "slot");
  const configDigest = ownProp(checked, "configDigest");
  const updatedAt = ownProp(checked, "updatedAt");

  if (
    !isValidProjectId(projectId) ||
    !isValidCheckoutId(checkoutId) ||
    !isValidAbsolutePath(repoCommon) ||
    !isValidAbsolutePath(canonicalTarget) ||
    typeof slot !== "number" ||
    !Number.isSafeInteger(slot) ||
    slot < 0 ||
    typeof configDigest !== "string" ||
    !sha256Pattern.test(configDigest) ||
    typeof updatedAt !== "string" ||
    updatedAt.length === 0 ||
    controlChars.test(updatedAt)
  ) {
    return undefined;
  }

  const rawPorts = checkPlainObject(ownProp(checked, "ports"), "cache.ports");
  if (typeof rawPorts === "string") return undefined;
  const portNames = Object.getOwnPropertyNames(rawPorts);
  if (portNames.length === 0) return undefined;
  const ports: Record<string, number> = {};
  for (const name of portNames.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!safePortNamePattern.test(name)) return undefined;
    const port = ownProp(rawPorts, name);
    if (typeof port !== "number" || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
      return undefined;
    }
    ports[name] = port;
  }

  return Object.freeze({
    version: profileCacheVersion,
    projectId,
    checkoutId,
    repoCommon: normalizeAbsolutePath(repoCommon),
    canonicalTarget: normalizeAbsolutePath(canonicalTarget),
    slot,
    ports: Object.freeze(ports),
    configDigest,
    updatedAt,
  });
}

type ReadCacheResult =
  | { readonly status: "missing" }
  | { readonly status: "corrupt" }
  | { readonly status: "escape"; readonly detail: string }
  | { readonly status: "ok"; readonly cache: LocalProfileCacheRecord };

function readLocalCacheAnchored(
  canonicalTarget: string,
  cachePath: string,
  seams: ProcFsOptions,
): ReadCacheResult {
  if (!validateSafeRelativePath(cachePath)) {
    return { status: "escape", detail: "profile cachePath is not a safe relative path" };
  }
  const root = openVerifiedTargetRoot(canonicalTarget, seams);
  if (!root.ok) {
    return { status: "escape", detail: root.detail };
  }
  const segments = cachePath.split("/");
  const parentSegments = segments.slice(0, -1);
  const fileName = segments[segments.length - 1] as string;
  let curFd = root.fd;
  let ownsCurFd = false;
  let fileFd: number | undefined;

  try {
    for (const seg of parentSegments) {
      const segPath = anchoredPath(curFd, seg);
      let nextFd: number;
      try {
        nextFd = openSync(segPath, dirOpenFlags);
      } catch (error) {
        const code = errCode(error);
        if (code === "ENOENT") return { status: "missing" };
        if (code === "ELOOP") {
          return { status: "escape", detail: "profile cache parent directory is a symlink" };
        }
        if (code === "ENOTDIR") {
          try {
            if (lstatSync(segPath, { bigint: true }).isSymbolicLink()) {
              return { status: "escape", detail: "profile cache parent directory is a symlink" };
            }
          } catch {
            // Fall through to non-directory error.
          }
          return { status: "escape", detail: "profile cache parent is not a directory" };
        }
        return {
          status: "escape",
          detail: "cannot open profile cache parent (" + code + ")",
        };
      }
      const check = readVerifiedFdPath(nextFd, root.canonical, true, seams);
      if (!check.ok) {
        safeClose(nextFd);
        return { status: "escape", detail: check.detail };
      }
      if (ownsCurFd) safeClose(curFd);
      curFd = nextFd;
      ownsCurFd = true;
    }

    const leafPath = anchoredPath(curFd, fileName);
    let listed: BigIntStats;
    try {
      listed = lstatSync(leafPath, { bigint: true });
    } catch (error) {
      const code = errCode(error);
      if (code === "ENOENT") return { status: "missing" };
      return { status: "escape", detail: "cannot inspect profile cache (" + code + ")" };
    }
    if (listed.isSymbolicLink() || !listed.isFile() || listed.nlink !== 1n) {
      return {
        status: "escape",
        detail: "profile cache must be a regular file without extra links (not a symlink)",
      };
    }
    if (listed.size > BigInt(profileCacheMaxBytes)) {
      return { status: "corrupt" };
    }

    try {
      fileFd = openSync(leafPath, fileReadFlags);
    } catch (error) {
      const code = errCode(error);
      if (code === "ENOENT") return { status: "missing" };
      if (code === "ELOOP") {
        return { status: "escape", detail: "profile cache became a symlink" };
      }
      return { status: "escape", detail: "cannot open profile cache (" + code + ")" };
    }
    const opened = fstatSync(fileFd, { bigint: true });
    if (
      !opened.isFile() ||
      opened.nlink !== 1n ||
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino
    ) {
      return {
        status: "escape",
        detail: "profile cache changed, is hardlinked, or is not a regular file",
      };
    }
    if (opened.size > BigInt(profileCacheMaxBytes)) {
      return { status: "corrupt" };
    }

    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(readChunkBytes);
    let total = 0;
    for (;;) {
      const n = readSync(fileFd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > profileCacheMaxBytes) return { status: "corrupt" };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }

    let text: string;
    try {
      text = utf8Fatal.decode(Buffer.concat(chunks));
    } catch {
      return { status: "corrupt" };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { status: "corrupt" };
    }

    const cache = parseLocalProfileCache(parsed);
    if (cache === undefined) return { status: "corrupt" };
    return { status: "ok", cache };
  } finally {
    safeClose(fileFd);
    if (ownsCurFd) safeClose(curFd);
    safeClose(root.fd);
  }
}

function writeLocalCacheAnchored(
  canonicalTarget: string,
  cachePath: string,
  record: ResourceOwnerRecord,
  seams: ProcFsOptions,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly escape: boolean; readonly detail: string } {
  if (!validateSafeRelativePath(cachePath)) {
    return { ok: false, escape: true, detail: "profile cachePath is not a safe relative path" };
  }
  const root = openVerifiedTargetRoot(canonicalTarget, seams);
  if (!root.ok) {
    return { ok: false, escape: true, detail: root.detail };
  }
  const cacheObj: LocalProfileCacheRecord = {
    version: profileCacheVersion,
    projectId: record.projectId,
    checkoutId: record.checkoutId,
    repoCommon: record.repoCommon,
    canonicalTarget: record.canonicalTarget,
    slot: record.slot,
    ports: record.ports,
    configDigest: record.configDigest,
    updatedAt: record.updatedAt,
  };
  const payload = Buffer.from(JSON.stringify(cacheObj, null, 2) + "\n", "utf8");
  if (payload.length > profileCacheMaxBytes) {
    safeClose(root.fd);
    return { ok: false, escape: false, detail: "profile cache exceeds maximum size" };
  }

  const segments = cachePath.split("/");
  const parentSegments = segments.slice(0, -1);
  const fileName = segments[segments.length - 1] as string;
  const openedDirs: { readonly fd: number; readonly created: boolean }[] = [];
  let curFd = root.fd;
  let tempFd: number | undefined;
  let tempPath: string | undefined;
  let tempNeedsUnlink = false;

  try {
    for (const seg of parentSegments) {
      const segPath = anchoredPath(curFd, seg);
      let created = false;
      let nextFd: number;
      try {
        nextFd = openSync(segPath, dirOpenFlags);
      } catch (error) {
        const code = errCode(error);
        if (code === "ELOOP") {
          return { ok: false, escape: true, detail: "profile cache parent directory is a symlink" };
        }
        if (code === "ENOTDIR") {
          try {
            if (lstatSync(segPath, { bigint: true }).isSymbolicLink()) {
              return {
                ok: false,
                escape: true,
                detail: "profile cache parent directory is a symlink",
              };
            }
          } catch {
            // Fall through to non-directory error.
          }
          return { ok: false, escape: true, detail: "profile cache parent is not a directory" };
        }
        if (code !== "ENOENT") {
          return {
            ok: false,
            escape: false,
            detail: "cannot open profile cache parent (" + code + ")",
          };
        }
        try {
          mkdirSync(segPath, { mode: 0o700 });
          created = true;
        } catch (mkdirError) {
          if (errCode(mkdirError) !== "EEXIST") {
            return {
              ok: false,
              escape: false,
              detail: "cannot create profile cache parent (" + errCode(mkdirError) + ")",
            };
          }
        }
        try {
          nextFd = openSync(segPath, dirOpenFlags);
        } catch (reopenError) {
          const reopenCode = errCode(reopenError);
          return {
            ok: false,
            escape: reopenCode === "ELOOP",
            detail: "cannot open created profile cache parent (" + reopenCode + ")",
          };
        }
      }
      const check = readVerifiedFdPath(nextFd, root.canonical, true, seams);
      if (!check.ok) {
        safeClose(nextFd);
        return { ok: false, escape: true, detail: check.detail };
      }
      if (created) {
        fchmodSync(nextFd, 0o700);
        bestEffortFsyncDir(curFd);
      }
      openedDirs.push({ fd: nextFd, created });
      curFd = nextFd;
    }

    const leafPath = anchoredPath(curFd, fileName);
    try {
      const existing = lstatSync(leafPath, { bigint: true });
      if (existing.isSymbolicLink() || !existing.isFile()) {
        return {
          ok: false,
          escape: true,
          detail: "refusing to overwrite non-regular profile cache entry",
        };
      }
    } catch (error) {
      if (errCode(error) !== "ENOENT") {
        return {
          ok: false,
          escape: false,
          detail: "cannot inspect existing profile cache (" + errCode(error) + ")",
        };
      }
    }

    const tempName = ".tmp-profile-" + String(process.pid) + "-" + randomUUID();
    tempPath = anchoredPath(curFd, tempName);
    tempFd = openSync(tempPath, tempWriteFlags, 0o600);
    tempNeedsUnlink = true;
    fchmodSync(tempFd, 0o600);
    writeAllSync(tempFd, payload);
    fsyncSync(tempFd);
    closeSync(tempFd);
    tempFd = undefined;

    if (openedDirs.length > 0) {
      const recheck = readVerifiedFdPath(curFd, root.canonical, true, seams);
      if (!recheck.ok) {
        return { ok: false, escape: true, detail: recheck.detail };
      }
    }
    try {
      const preRename = lstatSync(leafPath, { bigint: true });
      if (preRename.isSymbolicLink() || !preRename.isFile()) {
        return {
          ok: false,
          escape: true,
          detail: "profile cache became non-regular before rename",
        };
      }
    } catch (error) {
      if (errCode(error) !== "ENOENT") {
        return {
          ok: false,
          escape: false,
          detail: "cannot recheck profile cache before rename (" + errCode(error) + ")",
        };
      }
    }

    renameSync(tempPath, leafPath);
    tempNeedsUnlink = false;
    bestEffortFsyncDir(curFd);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      escape: false,
      detail: "failed writing profile cache (" + errCode(error) + ")",
    };
  } finally {
    safeClose(tempFd);
    if (tempNeedsUnlink && tempPath !== undefined) {
      safeUnlink(tempPath);
    }
    for (let i = openedDirs.length - 1; i >= 0; i--) {
      const entry = openedDirs[i];
      if (entry === undefined) continue;
      if (entry.created) {
        try {
          bestEffortFsyncDir(entry.fd);
        } catch {
          // Ignore fsync errors during cleanup.
        }
      }
      safeClose(entry.fd);
    }
    safeClose(root.fd);
  }
}

function isCacheOwnedByCheckout(
  cache: LocalProfileCacheRecord,
  identity: ResolvedCheckoutIdentity,
): boolean {
  return (
    cache.projectId === identity.projectId &&
    cache.checkoutId === identity.checkoutId &&
    normalizeAbsolutePath(cache.repoCommon) === identity.repoCommon &&
    normalizeAbsolutePath(cache.canonicalTarget) === identity.canonicalTarget
  );
}

function portsEqual(
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i] as string;
    if (k !== keysB[i] || a[k] !== b[k]) return false;
  }
  return true;
}

function cacheMatchesRecord(
  cache: LocalProfileCacheRecord,
  record: ResourceOwnerRecord,
  identity: ResolvedCheckoutIdentity,
): boolean {
  return (
    isCacheOwnedByCheckout(cache, identity) &&
    cache.slot === record.slot &&
    cache.configDigest === record.configDigest &&
    portsEqual(cache.ports, record.ports)
  );
}

export function profileEnvVars(
  slot: number,
  ports: Readonly<Record<string, number>>,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {
    SWARMREADY_SLOT: String(slot),
  };
  for (const name of Object.keys(ports).sort()) {
    const port = ports[name];
    if (port === undefined) continue;
    const key = "SWARMREADY_PORT_" + name.toUpperCase().replace(/[^A-Z0-9]+/gu, "_");
    if (Object.hasOwn(out, key)) {
      throw new Error("Normalized profile port environment variable collision: " + key);
    }
    out[key] = String(port);
  }
  return Object.freeze(out);
}

export async function defaultRunProfileCommand(
  ctx: ProfileCommandContext,
  useNativeLauncher = true,
): Promise<{ readonly ok: boolean; readonly detail?: string }> {
  const start = ctx.monotonic();
  const deadline = start + ctx.timeoutMs;
  if (!(ctx.timeoutMs > 0) || !Number.isFinite(deadline)) {
    return { ok: false, detail: "profile command timeout must be positive" };
  }

  const cmd0 = ctx.command[0];
  if (cmd0 === "" || cmd0.includes("\0") || controlChars.test(cmd0)) {
    return { ok: false, detail: "profile command executable is invalid" };
  }
  if (basename(cmd0) === "git") {
    return { ok: false, detail: "profile command must not invoke git directly" };
  }

  let candidate: string;
  if (isAbsolute(cmd0)) {
    candidate = cmd0;
  } else if (cmd0.includes("/")) {
    const resolvedRel = resolve(ctx.cwd, cmd0);
    if (!insideRoot(resolvedRel, ctx.cwd)) {
      return { ok: false, detail: "relative profile command escapes target checkout" };
    }
    candidate = resolvedRel;
  } else {
    candidate = cmd0;
  }

  const callerPath =
    ctx.env.PATH !== undefined && ctx.env.PATH !== "" ? ctx.env.PATH : inspectionPath;
  let resolvedProg;
  try {
    resolvedProg = await resolveProgram(candidate, callerPath);
  } catch {
    return { ok: false, detail: "profile command executable resolution failed" };
  }
  if (resolvedProg === undefined) {
    return { ok: false, detail: "profile command executable not found" };
  }

  const nativeTransport = process.argv[0] === "scriptc";
  const native = nativeTransport && useNativeLauncher;
  if (native && process.platform !== "linux")
    return { ok: false, detail: "Configured native profile commands require Linux." };
  const env = configuredEnvironment(ctx.env);
  if (env === undefined)
    return { ok: false, detail: "profile command environment contains NUL byte" };
  let launcherProg = resolvedProg;
  let argv = ctx.command.slice(1);
  if (!native) {
    try {
      const launcher = nodeProgram() ?? (await resolveProgram("node", inspectionPath));
      if (launcher === undefined)
        return { ok: false, detail: "profile command launcher runtime not found" };
      launcherProg = launcher;
    } catch {
      return { ok: false, detail: "profile command launcher runtime resolution failed" };
    }
    const envPairs = Object.entries(env).map(([key, value]) => key + "=" + value);
    argv = [
      "-e",
      profileCommandLauncher,
      "--",
      ctx.cwd,
      String(envPairs.length),
      ...envPairs,
      programPath(resolvedProg),
      ...argv,
    ];
  }

  const remaining = deadline - ctx.monotonic();
  if (remaining <= 0) {
    return { ok: false, detail: "profile command timed out before launch" };
  }

  // superviseProcess kills the process group on timeout and returns undefined on
  // nonzero exit or timeout, ensuring stdout/stderr secrets never leak on failure.
  const output = await superviseProcess(
    launcherProg,
    argv,
    remaining,
    nativeTransport,
    native ? { configured: { cwd: ctx.cwd, env } } : { keepLockEnv: true },
  );
  if (output === undefined || ctx.monotonic() >= deadline) {
    return { ok: false, detail: "profile command failed or exceeded its timeout" };
  }
  return { ok: true };
}

function validateInputs(
  config: ProjectWorktreeConfig,
  identity: CheckoutIdentity,
  canonicalPrimary?: string,
):
  | {
      readonly ok: true;
      readonly profile: NonNullable<ProjectWorktreeConfig["profile"]>;
      readonly resolvedIdentity: ResolvedCheckoutIdentity;
      readonly configDigest: string;
    }
  | {
      readonly ok: false;
      readonly reason: "profile-not-configured" | "primary-checkout" | "invalid-identity";
      readonly inspectCommand: string;
      readonly diagnostic: string;
    } {
  const inspectCommand = config.commands.inspectResource;
  if (config.profile === undefined) {
    return {
      ok: false,
      reason: "profile-not-configured",
      inspectCommand,
      diagnostic: sanitizeDiagnostic(
        "No resource profile configured for " +
          config.projectId +
          "; inspect with: " +
          inspectCommand,
      ),
    };
  }
  const resolved = resolveCheckoutIdentity(identity);
  if (!resolved.ok) {
    return {
      ok: false,
      reason: "invalid-identity",
      inspectCommand,
      diagnostic: sanitizeDiagnostic(resolved.detail + "; inspect with: " + inspectCommand),
    };
  }
  if (
    resolved.identity.projectId !== config.projectId ||
    config.profile.projectId !== config.projectId
  ) {
    return {
      ok: false,
      reason: "invalid-identity",
      inspectCommand,
      diagnostic: sanitizeDiagnostic(
        "Project identity mismatch between checkout and config; inspect with: " + inspectCommand,
      ),
    };
  }
  if (canonicalPrimary !== undefined) {
    if (!isValidAbsolutePath(canonicalPrimary)) {
      return {
        ok: false,
        reason: "invalid-identity",
        inspectCommand,
        diagnostic: sanitizeDiagnostic(
          "canonicalPrimary must be a valid absolute path; inspect with: " + inspectCommand,
        ),
      };
    }
    if (normalizeAbsolutePath(canonicalPrimary) === resolved.identity.canonicalTarget) {
      return {
        ok: false,
        reason: "primary-checkout",
        inspectCommand,
        diagnostic: sanitizeDiagnostic(
          "Refusing to allocate worktree resource profile on primary checkout; inspect with: " +
            inspectCommand,
        ),
      };
    }
  }
  let configDigest: string;
  try {
    configDigest = computeProfileConfigDigest(config.profile);
  } catch (error) {
    return {
      ok: false,
      reason: "invalid-identity",
      inspectCommand,
      diagnostic: sanitizeDiagnostic(
        (error instanceof Error ? error.message : "invalid resource profile configuration") +
          "; inspect with: " +
          inspectCommand,
      ),
    };
  }
  return {
    ok: true,
    profile: config.profile,
    resolvedIdentity: resolved.identity,
    configDigest,
  };
}

// Pure read-only profile inspection. Performs ZERO registry or cache writes (WL-resource-lazy).
export function inspectProfile(options: InspectProfileOptions): InspectProfileResult {
  const checked = validateInputs(options.config, options.identity, options.canonicalPrimary);
  if (!checked.ok) return checked;

  const { profile, resolvedIdentity, configDigest } = checked;
  const inspectCommand = options.config.commands.inspectResource;

  const cacheRead = readLocalCacheAnchored(
    resolvedIdentity.canonicalTarget,
    profile.cachePath,
    options,
  );
  if (cacheRead.status === "escape") {
    return {
      ok: false,
      reason: "cache-symlink-escape",
      inspectCommand,
      diagnostic: sanitizeDiagnostic(cacheRead.detail + "; inspect with: " + inspectCommand),
    };
  }

  const regRead = readResourceRecord({
    projectId: resolvedIdentity.projectId,
    checkoutId: resolvedIdentity.checkoutId,
    ...(options.stateRoot !== undefined ? { stateRoot: options.stateRoot } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.expectedUid !== undefined ? { expectedUid: options.expectedUid } : {}),
    ...(options.dirCheck !== undefined ? { dirCheck: options.dirCheck } : {}),
    ...(options.allowTmpfsForTest !== undefined
      ? { allowTmpfsForTest: options.allowTmpfsForTest }
      : {}),
  });
  if (regRead.status === "invalid") {
    return {
      ok: false,
      reason: "registry-invalid",
      inspectCommand,
      diagnostic: sanitizeDiagnostic(regRead.detail + "; inspect with: " + inspectCommand),
    };
  }

  const isForeignCache =
    cacheRead.status === "ok" && !isCacheOwnedByCheckout(cacheRead.cache, resolvedIdentity);

  if (regRead.status === "missing") {
    if (isForeignCache) {
      return {
        ok: true,
        status: "foreign-cache",
        configDigest,
        foreignCache: cacheRead.cache,
      };
    }
    return { ok: true, status: "unallocated", configDigest };
  }

  const record = regRead.record;
  if (!isRecordOwnedByCheckout(record, resolvedIdentity)) {
    return {
      ok: false,
      reason: "registry-invalid",
      inspectCommand,
      diagnostic: sanitizeDiagnostic(
        "Stored resource record identity does not match checkout; inspect with: " + inspectCommand,
      ),
    };
  }

  if (record.configDigest !== configDigest) {
    return {
      ok: true,
      status: "config-changed",
      record,
      configDigest,
      foreignCacheIgnored: isForeignCache,
    };
  }

  if (isForeignCache) {
    return {
      ok: true,
      status: "foreign-cache",
      configDigest,
      foreignCache: cacheRead.cache,
      record,
    };
  }

  if (cacheRead.status === "ok" && cacheMatchesRecord(cacheRead.cache, record, resolvedIdentity)) {
    return { ok: true, status: "allocated", record, configDigest };
  }

  return { ok: true, status: "cache-missing", record, configDigest };
}

async function isRecordLive(
  record: ResourceOwnerRecord,
  hasLiveResource: EnsureProfileOptions["hasLiveResource"],
  isPortAvailable: PortAvailabilityProbe,
): Promise<boolean> {
  if (hasLiveResource !== undefined) {
    try {
      if ((await hasLiveResource(record)) === true) return true;
    } catch {
      // Fail closed: treat probe error or unknown state as live.
      return true;
    }
  }
  for (const port of Object.values(record.ports)) {
    try {
      const available = await isPortAvailable(port);
      if (available !== true) return true;
    } catch {
      // Fail closed: treat port probe error as live listener.
      return true;
    }
  }
  return false;
}

function captureProfileTargetPin(canonicalTarget: string, options: EnsureProfileOptions) {
  const readMountinfo = options.readMountinfo ?? options.dirCheck?.readMountinfo;
  const readFdPath = options.readFdPath ?? options.dirCheck?.readFdPath;
  const readFdinfo = options.dirCheck?.readFdinfo;
  return captureTargetPin(canonicalTarget, {
    ...(options.allowTmpfsForTest !== undefined
      ? { allowTmpfsForTest: options.allowTmpfsForTest }
      : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(readMountinfo !== undefined ? { readMountinfo } : {}),
    ...(readFdinfo !== undefined ? { readFdinfo } : {}),
    ...(readFdPath !== undefined ? { readFdPath } : {}),
  });
}

export async function ensureProfile(options: EnsureProfileOptions): Promise<EnsureProfileResult> {
  const checked = validateInputs(options.config, options.identity, options.canonicalPrimary);
  if (!checked.ok) return checked;

  const { profile, resolvedIdentity, configDigest } = checked;
  const commands = options.config.commands;

  // Pre-check target checkout and cachePath before taking the resource pool lock.
  const preCacheCheck = readLocalCacheAnchored(
    resolvedIdentity.canonicalTarget,
    profile.cachePath,
    options,
  );
  if (preCacheCheck.status === "escape") {
    return {
      ok: false,
      reason: "cache-symlink-escape",
      inspectCommand: commands.inspectResource,
      diagnostic: sanitizeDiagnostic(
        preCacheCheck.detail + "; inspect with: " + commands.inspectResource,
      ),
    };
  }

  const monotonic = options.monotonic ?? (() => performance.now());
  const now = options.now ?? (() => new Date());
  const portProbe = options.isPortAvailable ?? isLoopbackPortAvailable;
  const runCommand = options.runCommand ?? defaultRunProfileCommand;
  const allocatedBy = options.allocatedBy ?? defaultAllocatedBy;
  const registryOpts = {
    ...(options.stateRoot !== undefined ? { stateRoot: options.stateRoot } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.expectedUid !== undefined ? { expectedUid: options.expectedUid } : {}),
    ...(options.dirCheck !== undefined ? { dirCheck: options.dirCheck } : {}),
    ...(options.allowTmpfsForTest !== undefined
      ? { allowTmpfsForTest: options.allowTmpfsForTest }
      : {}),
  };

  const provider: ResourcePoolLockProvider =
    options.provider ??
    createLinuxAdmissionProvider({
      ...(options.lockDir !== undefined ? { lockDir: options.lockDir } : {}),
      monotonic,
      ...(options.dirCheck !== undefined ? { dirCheck: options.dirCheck } : {}),
    });

  const lockResult = await withResourcePoolLock(
    {
      poolId: profile.projectId,
      provider,
      ...(options.admitBudgetMs !== undefined ? { admitBudgetMs: options.admitBudgetMs } : {}),
      monotonic,
      ...(options.dirCheck !== undefined ? { dirCheck: options.dirCheck } : {}),
      commands,
    },
    async (hold: AdmissionHold): Promise<EnsureProfileResult> => {
      // F12: re-verify the rank-2 admission lock is still held on disk before every mutation.
      const verifyLockStillHeld = async (
        phase: string,
      ): Promise<
        | { readonly ok: true }
        | {
            readonly ok: false;
            readonly reason: "admission-timeout";
            readonly retryCommand: string;
            readonly diagnostic: string;
          }
      > => {
        let held = false;
        try {
          held = (await provider.verifyHeld(hold)) === true;
        } catch {
          held = false;
        }
        if (held) return { ok: true };
        return {
          ok: false,
          reason: "admission-timeout",
          retryCommand: commands.allocateRetry,
          diagnostic: sanitizeDiagnostic(
            "Resource pool lock lost before " +
              phase +
              " for " +
              profile.projectId +
              "; retry with: " +
              commands.allocateRetry,
          ),
        };
      };

      const listed = listProjectResources({
        projectId: profile.projectId,
        ...registryOpts,
      });
      if (!listed.ok) {
        return {
          ok: false,
          reason: "registry-invalid",
          inspectCommand: commands.inspectResource,
          diagnostic: sanitizeDiagnostic(
            listed.detail + "; inspect with: " + commands.inspectResource,
          ),
        };
      }
      if (listed.invalidEntries.length > 0) {
        const firstInvalid = listed.invalidEntries[0];
        return {
          ok: false,
          reason: "registry-invalid",
          inspectCommand: commands.inspectResource,
          diagnostic: sanitizeDiagnostic(
            "Corrupt or unsafe resource registry entry " +
              (firstInvalid?.filename ?? "") +
              " (" +
              (firstInvalid?.detail ?? "invalid") +
              "); inspect with: " +
              commands.inspectResource,
          ),
        };
      }

      // Re-read local cache inside the lock to detect foreign caches or concurrent swaps.
      const cacheRead = readLocalCacheAnchored(
        resolvedIdentity.canonicalTarget,
        profile.cachePath,
        options,
      );
      if (cacheRead.status === "escape") {
        return {
          ok: false,
          reason: "cache-symlink-escape",
          inspectCommand: commands.inspectResource,
          diagnostic: sanitizeDiagnostic(
            cacheRead.detail + "; inspect with: " + commands.inspectResource,
          ),
        };
      }
      const foreignCacheIgnored =
        cacheRead.status === "ok" && !isCacheOwnedByCheckout(cacheRead.cache, resolvedIdentity);

      const existing = listed.records.find((rec) => isRecordOwnedByCheckout(rec, resolvedIdentity));

      // Fail closed on orphan records so ensure matches --check rather than silently reusing or replacing them.
      if (existing !== undefined && existing.status === "orphan") {
        return {
          ok: false,
          reason: "resource-orphan",
          record: existing,
          inspectCommand: commands.inspectResource,
          diagnostic: sanitizeDiagnostic(
            "Resource slot " +
              String(existing.slot) +
              " for checkout " +
              resolvedIdentity.canonicalTarget +
              " is marked orphan; inspect with: " +
              commands.inspectResource,
          ),
        };
      }

      // Case 1: Durable record exists for this checkout and configDigest matches.
      if (existing !== undefined && existing.configDigest === configDigest) {
        if (options.explicitSlot !== undefined && options.explicitSlot !== existing.slot) {
          return {
            ok: false,
            reason: "slot-unavailable",
            conflictKind: "leased",
            inspectCommand: commands.inspectResource,
            diagnostic: sanitizeDiagnostic(
              "Checkout already holds slot " +
                String(existing.slot) +
                ", cannot switch to explicit slot " +
                String(options.explicitSlot) +
                "; inspect with: " +
                commands.inspectResource,
            ),
          };
        }
        if (
          cacheRead.status === "ok" &&
          cacheMatchesRecord(cacheRead.cache, existing, resolvedIdentity)
        ) {
          return {
            ok: true,
            action: "reused",
            record: existing,
            foreignCacheIgnored: false,
          };
        }
        const preRepairLock = await verifyLockStillHeld("repairing local profile cache");
        if (!preRepairLock.ok) return preRepairLock;
        const repair = writeLocalCacheAnchored(
          resolvedIdentity.canonicalTarget,
          profile.cachePath,
          existing,
          options,
        );
        if (!repair.ok) {
          if (repair.escape) {
            return {
              ok: false,
              reason: "cache-symlink-escape",
              inspectCommand: commands.inspectResource,
              diagnostic: sanitizeDiagnostic(
                repair.detail + "; inspect with: " + commands.inspectResource,
              ),
            };
          }
          return {
            ok: false,
            reason: "cache-write-failed",
            retryCommand: commands.allocateRetry,
            diagnostic: sanitizeDiagnostic(
              repair.detail + "; retry with: " + commands.allocateRetry,
            ),
          };
        }
        return {
          ok: true,
          action: "repaired-cache",
          record: existing,
          foreignCacheIgnored,
        };
      }

      // Case 2: Durable record exists for this checkout, but configDigest changed.
      if (existing !== undefined && existing.configDigest !== configDigest) {
        const live = await isRecordLive(existing, options.hasLiveResource, portProbe);
        if (live || options.apply !== true) {
          return {
            ok: false,
            reason: "profile-change-deferred",
            applyCommand: commands.applyProfileAfterStop,
            live,
            record: existing,
            diagnostic: sanitizeDiagnostic(
              (live
                ? "Profile configuration changed while slot " +
                  String(existing.slot) +
                  " has live resources; stop services and apply with: "
                : "Profile configuration changed for slot " +
                  String(existing.slot) +
                  "; apply replacement with: ") + commands.applyProfileAfterStop,
            ),
          };
        }

        const otherSlotRecords = listed.records
          .filter((rec) => rec.checkoutId !== existing.checkoutId)
          .map(({ slot, status }) => ({ slot, status }));
        const selection =
          options.explicitSlot !== undefined
            ? await selectExplicitSlot({
                profile,
                requestedSlot: options.explicitSlot,
                existingRecords: otherSlotRecords,
                isPortAvailable: portProbe,
                commands,
              })
            : await selectFreeSlot({
                profile,
                canonicalTarget: resolvedIdentity.canonicalTarget,
                existingRecords: otherSlotRecords,
                isPortAvailable: portProbe,
                ...(options.preferredSlotFn !== undefined
                  ? { preferredSlotFn: options.preferredSlotFn }
                  : {}),
                commands,
              });
        if (!selection.ok) return selection;

        if (profile.command !== undefined) {
          const preCmdLock = await verifyLockStillHeld("running profile command");
          if (!preCmdLock.ok) return preCmdLock;
          const cmdResult = await executeProfileHook(
            profile.command,
            resolvedIdentity.canonicalTarget,
            profile.timeoutMs ?? defaultProfileCommandTimeoutMs,
            selection.slot,
            selection.ports,
            options.env,
            monotonic,
            runCommand,
            commands.allocateRetry,
          );
          if (!cmdResult.ok) return cmdResult;
        }

        const targetPinResult = captureProfileTargetPin(resolvedIdentity.canonicalTarget, options);
        if (!targetPinResult.ok) {
          return {
            ok: false,
            reason:
              targetPinResult.problem === "symlink" ? "cache-symlink-escape" : "invalid-identity",
            inspectCommand: commands.inspectResource,
            diagnostic: sanitizeDiagnostic(
              "Cannot capture target directory identity: " +
                targetPinResult.detail +
                "; inspect with: " +
                commands.inspectResource,
            ),
          };
        }

        // Preserve existing status (e.g. "preserved-by-policy") rather than silently
        // resetting policy-preserved records back to "active" during config replacement.
        const updatedRecord: ResourceOwnerRecord = Object.freeze<ResourceOwnerRecord>({
          version: 1,
          projectId: resolvedIdentity.projectId,
          checkoutId: resolvedIdentity.checkoutId,
          repoCommon: resolvedIdentity.repoCommon,
          canonicalTarget: resolvedIdentity.canonicalTarget,
          adminDir: resolvedIdentity.adminDir,
          targetPin: targetPinResult.pin,
          slot: selection.slot,
          ports: selection.ports,
          configDigest,
          status: existing.status,
          createdAt: existing.createdAt,
          updatedAt: now().toISOString(),
          allocatedBy,
        });

        const preWriteLock = await verifyLockStillHeld("persisting resource record");
        if (!preWriteLock.ok) return preWriteLock;
        const persisted = writeResourceRecord({ ...registryOpts, record: updatedRecord });
        if (!persisted.ok) {
          return {
            ok: false,
            reason: "registry-write-failed",
            retryCommand: commands.allocateRetry,
            diagnostic: sanitizeDiagnostic(
              persisted.detail + "; retry with: " + commands.allocateRetry,
            ),
          };
        }

        const preCacheLock = await verifyLockStillHeld("writing local profile cache");
        if (!preCacheLock.ok) return preCacheLock;
        const cached = writeLocalCacheAnchored(
          resolvedIdentity.canonicalTarget,
          profile.cachePath,
          persisted.record,
          options,
        );
        if (!cached.ok) {
          if (cached.escape) {
            return {
              ok: false,
              reason: "cache-symlink-escape",
              inspectCommand: commands.inspectResource,
              diagnostic: sanitizeDiagnostic(
                cached.detail + "; inspect with: " + commands.inspectResource,
              ),
            };
          }
          return {
            ok: false,
            reason: "cache-write-failed",
            retryCommand: commands.allocateRetry,
            diagnostic: sanitizeDiagnostic(
              cached.detail + "; retry with: " + commands.allocateRetry,
            ),
          };
        }

        return {
          ok: true,
          action: "replaced",
          record: persisted.record,
          foreignCacheIgnored,
        };
      }

      // Case 3: First-time lazy allocation (WL-resource-lazy).
      const existingSlotRecords = listed.records.map(({ slot, status }) => ({ slot, status }));
      const selection =
        options.explicitSlot !== undefined
          ? await selectExplicitSlot({
              profile,
              requestedSlot: options.explicitSlot,
              existingRecords: existingSlotRecords,
              isPortAvailable: portProbe,
              commands,
            })
          : await selectFreeSlot({
              profile,
              canonicalTarget: resolvedIdentity.canonicalTarget,
              existingRecords: existingSlotRecords,
              isPortAvailable: portProbe,
              ...(options.preferredSlotFn !== undefined
                ? { preferredSlotFn: options.preferredSlotFn }
                : {}),
              commands,
            });
      if (!selection.ok) return selection;

      // Run optional profile command BEFORE persisting active record so a failed
      // command never leaves behind a stale active record claiming success.
      if (profile.command !== undefined) {
        const preCmdLock = await verifyLockStillHeld("running profile command");
        if (!preCmdLock.ok) return preCmdLock;
        const cmdResult = await executeProfileHook(
          profile.command,
          resolvedIdentity.canonicalTarget,
          profile.timeoutMs ?? defaultProfileCommandTimeoutMs,
          selection.slot,
          selection.ports,
          options.env,
          monotonic,
          runCommand,
          commands.allocateRetry,
        );
        if (!cmdResult.ok) return cmdResult;
      }

      const targetPinResult = captureProfileTargetPin(resolvedIdentity.canonicalTarget, options);
      if (!targetPinResult.ok) {
        return {
          ok: false,
          reason:
            targetPinResult.problem === "symlink" ? "cache-symlink-escape" : "invalid-identity",
          inspectCommand: commands.inspectResource,
          diagnostic: sanitizeDiagnostic(
            "Cannot capture target directory identity: " +
              targetPinResult.detail +
              "; inspect with: " +
              commands.inspectResource,
          ),
        };
      }

      const timestamp = now().toISOString();
      const newRecord: ResourceOwnerRecord = Object.freeze<ResourceOwnerRecord>({
        version: 1,
        projectId: resolvedIdentity.projectId,
        checkoutId: resolvedIdentity.checkoutId,
        repoCommon: resolvedIdentity.repoCommon,
        canonicalTarget: resolvedIdentity.canonicalTarget,
        adminDir: resolvedIdentity.adminDir,
        targetPin: targetPinResult.pin,
        slot: selection.slot,
        ports: selection.ports,
        configDigest,
        status: "active",
        createdAt: timestamp,
        updatedAt: timestamp,
        allocatedBy,
      });

      const preWriteLock = await verifyLockStillHeld("persisting resource record");
      if (!preWriteLock.ok) return preWriteLock;
      const persisted = writeResourceRecord({ ...registryOpts, record: newRecord });
      if (!persisted.ok) {
        return {
          ok: false,
          reason: "registry-write-failed",
          retryCommand: commands.allocateRetry,
          diagnostic: sanitizeDiagnostic(
            persisted.detail + "; retry with: " + commands.allocateRetry,
          ),
        };
      }

      const preCacheLock = await verifyLockStillHeld("writing local profile cache");
      if (!preCacheLock.ok) return preCacheLock;
      const cached = writeLocalCacheAnchored(
        resolvedIdentity.canonicalTarget,
        profile.cachePath,
        persisted.record,
        options,
      );
      if (!cached.ok) {
        if (cached.escape) {
          return {
            ok: false,
            reason: "cache-symlink-escape",
            inspectCommand: commands.inspectResource,
            diagnostic: sanitizeDiagnostic(
              cached.detail + "; inspect with: " + commands.inspectResource,
            ),
          };
        }
        return {
          ok: false,
          reason: "cache-write-failed",
          retryCommand: commands.allocateRetry,
          diagnostic: sanitizeDiagnostic(cached.detail + "; retry with: " + commands.allocateRetry),
        };
      }

      return {
        ok: true,
        action: "allocated",
        record: persisted.record,
        foreignCacheIgnored,
      };
    },
  );

  if (!lockResult.ok) return lockResult;
  return lockResult.value;
}

/**
 * Executes an optional project profile hook inside the target checkout with a
 * minimal, deterministic child environment (`LC_ALL=C`, `PATH`, and the
 * allocated `SWARMREADY_SLOT` / `SWARMREADY_PORT_*` variables).
 *
 * Ambient caller session variables — including `HOME`, `XDG_*`, `DOCKER_HOST`,
 * `GIT_*`, and `SWARMREADY_WITNESS_LOCK` — are intentionally stripped so hooks
 * do not depend on or leak caller state. Config authors whose hooks need host
 * paths or endpoints must derive them from `cwd` or explicit command arguments.
 */
async function executeProfileHook(
  command: readonly [string, ...string[]],
  cwd: string,
  timeoutMs: number,
  slot: number,
  ports: Readonly<Record<string, number>>,
  callerEnv: NodeJS.ProcessEnv | undefined,
  monotonic: () => number,
  runCommand: ProfileCommandRunner,
  retryCommand: string,
): Promise<
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "profile-command-failed";
      readonly retryCommand: string;
      readonly diagnostic: string;
    }
> {
  let slotEnv: Readonly<Record<string, string>>;
  try {
    slotEnv = profileEnvVars(slot, ports);
  } catch (error) {
    return {
      ok: false,
      reason: "profile-command-failed",
      retryCommand,
      diagnostic: sanitizeDiagnostic(
        (error instanceof Error ? error.message : "invalid profile port env") +
          "; retry with: " +
          retryCommand,
      ),
    };
  }
  const sourceEnv = callerEnv ?? process.env;
  const env: Record<string, string> = {
    LC_ALL: "C",
    PATH: sourceEnv.PATH !== undefined && sourceEnv.PATH !== "" ? sourceEnv.PATH : inspectionPath,
    ...slotEnv,
  };
  let result: { readonly ok: boolean; readonly detail?: string };
  try {
    result = await runCommand({
      command,
      cwd,
      timeoutMs,
      slot,
      ports,
      env: Object.freeze(env),
      monotonic,
    });
  } catch {
    return {
      ok: false,
      reason: "profile-command-failed",
      retryCommand,
      diagnostic: sanitizeDiagnostic(
        "Profile command threw an unexpected error; retry with: " + retryCommand,
      ),
    };
  }
  if (!result.ok) {
    return {
      ok: false,
      reason: "profile-command-failed",
      retryCommand,
      diagnostic: sanitizeDiagnostic(
        (result.detail ?? "Profile command failed") + "; retry with: " + retryCommand,
      ),
    };
  }
  return { ok: true };
}
