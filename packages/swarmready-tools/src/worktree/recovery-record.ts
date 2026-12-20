import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { IgnoredEntrySummary, PrunedDisposableSummary } from "./gate.ts";
import { emptyIgnoredPolicy, type IgnoredPolicy } from "./ignored-policy.ts";
import {
  defaultJournalDir,
  ensureRepoJournalDirectory,
  hashPathBytes,
  pathBytesToHex,
  withExcludedDirs,
  type CheckoutPins,
  type InodePin,
} from "./journal.ts";
import { closeOnExec, type DirectoryCheckOptions } from "./lock-dir.ts";
import { hasUserinfo } from "./remote-url.ts";

// O10: 16 MiB cap on serialized compact recovery record (checked BEFORE any write).
export const maxRecoveryRecordBytes = 16 * 1024 * 1024;
const maxAttemptIdLength = 128;
const maxPathBytes = 4096;
const maxStringFieldLength = 4096;
const maxPointerFieldLength = 8192;
const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function isValidAttemptId(attemptId: string): boolean {
  if (attemptId.length === 0 || attemptId.length > maxAttemptIdLength) return false;
  if (attemptId.includes("..")) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(attemptId);
}

export function recoveryRecordPath(
  repoJournalDir: string,
  canonicalTargetBytes: Buffer,
  attemptId: string,
): string | undefined {
  if (!isValidAttemptId(attemptId)) return undefined;
  const targetHash = hashPathBytes(canonicalTargetBytes);
  return join(repoJournalDir, "recovery-" + targetHash + "-" + attemptId + ".json");
}

export interface RecoveryRecordPointers {
  readonly gitFile: string;
  readonly adminGitdir: string;
  readonly adminCommondir: string;
}

export interface RecoveryRecordSparseConfig {
  readonly enabled: boolean;
  readonly patterns?: readonly string[];
  readonly skipWorktree: readonly string[];
}

export interface RecoveryRecordSummaries {
  readonly step3At?: number;
  readonly releasedAt: number;
  readonly step5At?: number;
  readonly sealedAt: number;
  readonly containerInspection?: "skipped-by-config";
}

export interface RecoveryChecksAttested {
  readonly stagedAndHiddenClean: true;
  readonly unlocked: true;
  readonly noOperationMarkers: true;
  readonly localOnlyRefsVerified: true;
  readonly lfsStorageSafe: true;
  readonly worktreeRefOids: readonly string[];
}

export interface IgnoredEntryMeta {
  readonly relPath: string;
  readonly kind: "file" | "symlink";
  readonly size: number;
  readonly mode: number;
  readonly dev: string;
  readonly ino: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
  readonly classification: "evidence" | "disposable" | "copied-config" | "unknown";
  readonly proofRef?: string | undefined;
}

interface RecoveryProof {
  readonly admissionHoldId?: string;
  readonly checksAttested?: RecoveryChecksAttested;
  readonly ignoredEntryMeta?: readonly IgnoredEntryMeta[];
  readonly normalizedBlobs?: Readonly<Record<string, string>>;
  readonly ignoredPolicyDigest?: string;
}

export function ignoredPolicyDigest(policy: IgnoredPolicy = emptyIgnoredPolicy()): string {
  // Fixed lexicographic key order, independent of how CLI flags were supplied.
  const fields: string[] = [];
  function add(key: string, value: string | string[] | number | undefined) {
    if (value !== undefined) fields.push(JSON.stringify(key) + ":" + JSON.stringify(value));
  }
  add("classifyCommand", policy.classifyCommand);
  add("copiedConfig", policy.copiedConfig);
  add("disposable", policy.disposable);
  add("evidence", policy.evidence);
  add("exportCommand", policy.exportCommand);
  add("unknownBytes", policy.unknownBytes);
  const canonical = "{" + fields.join(",") + "}";
  return createHash("sha256").update(canonical).digest("hex");
}

export interface CompactRecoveryRecord extends RecoveryProof {
  readonly schema: 1;
  readonly generation?: string;
  readonly attemptId: string;
  readonly commonHex: string;
  readonly canonicalTargetHex: string;
  readonly rawTargetHex: string;
  readonly canonicalAdminHex: string;
  readonly pins: CheckoutPins;
  readonly pointers: RecoveryRecordPointers;
  readonly branch: string | null;
  // F11: O(1) tracked manifest referencing HEAD tree in $common/objects.
  readonly headOid: string;
  readonly sparseConfig: RecoveryRecordSparseConfig;
  // Non-pruned inspected ignored entries: [relPath, kind, size, class, proofRef?].
  // Zero file contents and zero .env values (WL-copied-ignored-config).
  readonly ignoredEntries: readonly (readonly [string, string, number, string, string?])[];
  // Pruned disposableTree() prefixes: [prefix, rule, dev, ino].
  readonly prunedDisposable: readonly (readonly [string, string, string, string])[];
  readonly checkSummaries: RecoveryRecordSummaries;
}

export interface BuildRecoveryRecordInput extends RecoveryProof {
  readonly generation?: string;
  readonly attemptId: string;
  readonly commonBytes: Buffer;
  readonly canonicalTargetBytes: Buffer;
  readonly rawTargetBytes: Buffer;
  readonly canonicalAdminBytes: Buffer;
  readonly pins: CheckoutPins;
  readonly pointers: RecoveryRecordPointers;
  readonly branch: string | null;
  readonly headOid: string;
  readonly sparseConfig: RecoveryRecordSparseConfig;
  readonly ignoredEntries: readonly IgnoredEntrySummary[];
  readonly prunedDisposable: readonly PrunedDisposableSummary[];
  readonly checkSummaries: RecoveryRecordSummaries;
  readonly maxBytes?: number;
}

export type BuildRecoveryRecordResult =
  | { readonly ok: true; readonly record: CompactRecoveryRecord; readonly serialized: string }
  | { readonly ok: false; readonly reason: "inspection-incomplete"; readonly detail: string };

function sanitizePointer(value: string): string {
  return hasUserinfo(value) ? "<redacted>" : value;
}

// Step 6.4: build compact recovery record containing zero file contents, zero
// .env values, and zero userinfo, enforcing the 16 MiB cap before any write (O10).
export function buildRecoveryRecord(input: BuildRecoveryRecordInput): BuildRecoveryRecordResult {
  if (!isValidAttemptId(input.attemptId)) {
    return {
      ok: false,
      reason: "inspection-incomplete",
      detail: "invalid attemptId",
    };
  }
  const maxBytes = input.maxBytes ?? maxRecoveryRecordBytes;
  const checkSummaries: RecoveryRecordSummaries = {
    ...(input.checkSummaries.step3At === undefined
      ? {}
      : { step3At: input.checkSummaries.step3At }),
    releasedAt: input.checkSummaries.releasedAt,
    ...(input.checkSummaries.step5At === undefined
      ? {}
      : { step5At: input.checkSummaries.step5At }),
    sealedAt: input.checkSummaries.sealedAt,
    ...(input.checkSummaries.containerInspection === undefined
      ? {}
      : { containerInspection: input.checkSummaries.containerInspection }),
  };
  const record: CompactRecoveryRecord = {
    schema: 1,
    ...(input.admissionHoldId === undefined ? {} : { admissionHoldId: input.admissionHoldId }),
    ...(input.checksAttested === undefined ? {} : { checksAttested: input.checksAttested }),
    ...(input.normalizedBlobs === undefined ? {} : { normalizedBlobs: input.normalizedBlobs }),
    ...(input.ignoredPolicyDigest === undefined
      ? {}
      : { ignoredPolicyDigest: input.ignoredPolicyDigest }),
    ...(input.ignoredEntryMeta === undefined
      ? {}
      : {
          ignoredEntryMeta: input.ignoredEntryMeta.map((item) => ({
            relPath: item.relPath,
            kind: item.kind,
            size: item.size,
            mode: item.mode,
            dev: item.dev,
            ino: item.ino,
            mtimeNs: item.mtimeNs,
            ctimeNs: item.ctimeNs,
            classification: item.classification,
            proofRef: item.proofRef === undefined ? undefined : sanitizePointer(item.proofRef),
          })),
        }),
    ...(input.generation === undefined ? {} : { generation: input.generation }),
    attemptId: input.attemptId,
    commonHex: pathBytesToHex(input.commonBytes),
    canonicalTargetHex: pathBytesToHex(input.canonicalTargetBytes),
    rawTargetHex: pathBytesToHex(input.rawTargetBytes),
    canonicalAdminHex: pathBytesToHex(input.canonicalAdminBytes),
    pins: input.pins,
    pointers: {
      gitFile: sanitizePointer(input.pointers.gitFile),
      adminGitdir: sanitizePointer(input.pointers.adminGitdir),
      adminCommondir: sanitizePointer(input.pointers.adminCommondir),
    },
    branch: input.branch,
    headOid: input.headOid,
    sparseConfig: {
      enabled: input.sparseConfig.enabled,
      ...(input.sparseConfig.patterns === undefined
        ? {}
        : { patterns: [...input.sparseConfig.patterns] }),
      skipWorktree: [...input.sparseConfig.skipWorktree],
    },
    ignoredEntries: input.ignoredEntries.map((item) =>
      item.proofRef === undefined
        ? ([item.path, item.kind, item.size, item.classification] as const)
        : ([
            item.path,
            item.kind,
            item.size,
            item.classification,
            sanitizePointer(item.proofRef),
          ] as const),
    ),
    prunedDisposable: input.prunedDisposable.map(
      (item) => [item.prefix, item.rule, item.dev, item.ino] as const,
    ),
    checkSummaries,
  };
  const serialized = JSON.stringify(record) + "\n";
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    return {
      ok: false,
      reason: "inspection-incomplete",
      detail: "ignored-manifest-too-large",
    };
  }
  return { ok: true, record, serialized };
}

export type PersistRecoveryRecordResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly record: CompactRecoveryRecord;
      readonly digest: string;
    }
  | {
      readonly ok: false;
      readonly reason: "inspection-incomplete";
      readonly detail: string;
      readonly next: string;
    }
  | {
      readonly ok: false;
      readonly reason: "record-failed";
      readonly detail: string;
      readonly next: string;
      readonly batchHalted: true;
    };

export function persistRecoveryRecord(
  input: BuildRecoveryRecordInput,
  options: {
    readonly target: string;
    readonly admin: string;
    readonly journalDir?: string;
    readonly journalDirCheck?: DirectoryCheckOptions;
    readonly retryCommand: string;
    readonly recoveryCommand: string;
  },
): PersistRecoveryRecordResult {
  const built = buildRecoveryRecord(input);
  if (!built.ok) {
    return {
      ok: false,
      reason: "inspection-incomplete",
      detail: built.detail,
      next: options.retryCommand,
    };
  }
  const journalBase = options.journalDir ?? defaultJournalDir();
  if (journalBase === undefined) {
    return {
      ok: false,
      reason: "record-failed",
      detail: "journal directory unavailable",
      next: options.recoveryCommand,
      batchHalted: true,
    };
  }
  const repoDir = ensureRepoJournalDirectory(
    journalBase,
    input.commonBytes,
    withExcludedDirs(options.journalDirCheck, [options.target, options.admin]),
  );
  if (!repoDir.ok) {
    return {
      ok: false,
      reason: "record-failed",
      detail: repoDir.detail,
      next: options.recoveryCommand,
      batchHalted: true,
    };
  }
  const finalPath = recoveryRecordPath(
    repoDir.canonical,
    input.canonicalTargetBytes,
    input.attemptId,
  );
  if (finalPath === undefined) {
    return {
      ok: false,
      reason: "record-failed",
      detail: "invalid attemptId",
      next: options.recoveryCommand,
      batchHalted: true,
    };
  }
  const tempPath = join(
    repoDir.canonical,
    ".tmp-recovery-" + process.pid + "-" + randomUUID() + ".json",
  );
  let fd: number | undefined;
  try {
    fd = openSync(
      tempPath,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW |
        closeOnExec,
      0o600,
    );
    writeFileSync(fd, built.serialized, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, finalPath);
    const dirFd = openSync(
      repoDir.canonical,
      constants.O_RDONLY |
        constants.O_DIRECTORY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        closeOnExec,
    );
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
    return {
      ok: true,
      path: finalPath,
      record: built.record,
      digest: createHash("sha256").update(built.serialized).digest("hex"),
    };
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore temp cleanup error.
    }
    return {
      ok: false,
      reason: "record-failed",
      detail: error instanceof Error ? error.message : String(error),
      next: options.recoveryCommand,
      batchHalted: true,
    };
  }
}

export type ValidateRecoveryRecordResult =
  | { readonly ok: true; readonly record: CompactRecoveryRecord }
  | { readonly ok: false; readonly detail: string };

const forbiddenObjectKeys = new Set(["__proto__", "constructor", "prototype"]);
const allowedRecordKeys = new Set([
  "schema",
  "generation",
  "attemptId",
  "commonHex",
  "canonicalTargetHex",
  "rawTargetHex",
  "canonicalAdminHex",
  "pins",
  "pointers",
  "branch",
  "headOid",
  "sparseConfig",
  "ignoredEntries",
  "prunedDisposable",
  "checkSummaries",
  "admissionHoldId",
  "checksAttested",
  "ignoredEntryMeta",
  "normalizedBlobs",
  "ignoredPolicyDigest",
]);
const allowedPinsKeys = new Set(["target", "gitFile", "admin"]);
const allowedInodePinKeys = new Set(["dev", "ino", "birthtimeNs"]);
const allowedPointersKeys = new Set(["gitFile", "adminGitdir", "adminCommondir"]);
const allowedSparseConfigKeys = new Set(["enabled", "patterns", "skipWorktree"]);
const allowedCheckSummariesKeys = new Set([
  "step3At",
  "releasedAt",
  "step5At",
  "sealedAt",
  "containerInspection",
]);
const allowedChecksAttestedKeys = new Set([
  "stagedAndHiddenClean",
  "unlocked",
  "noOperationMarkers",
  "localOnlyRefsVerified",
  "lfsStorageSafe",
  "worktreeRefOids",
]);
const allowedIgnoredMetaKeys = new Set([
  "relPath",
  "kind",
  "size",
  "mode",
  "dev",
  "ino",
  "mtimeNs",
  "ctimeNs",
  "classification",
  "proofRef",
]);

function isPlainRecord(
  value: unknown,
  allowedKeys?: ReadonlySet<string>,
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return false;
    if (forbiddenObjectKeys.has(key)) return false;
    if (allowedKeys !== undefined && !allowedKeys.has(key)) return false;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc === undefined || desc.enumerable !== true || !("value" in desc)) return false;
  }
  return true;
}

function isPlainArray(value: unknown): value is readonly unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return false;
  if (Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let i = 0; i < value.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(value, i);
    if (desc === undefined || desc.enumerable !== true || !("value" in desc)) return false;
  }
  return true;
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function isDecimalIntString(value: unknown): value is string {
  return (
    typeof value === "string" && value.length >= 1 && value.length <= 32 && /^\d+$/u.test(value)
  );
}

export function isWellFormedUtf16(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit < 0xd800 || unit > 0xdfff) continue;
    if (unit >= 0xdc00) return false;
    const next = value.charCodeAt(index + 1);
    if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    index += 1;
  }
  return true;
}

function isBoundedString(value: unknown, maxLen: number, allowEmpty = false): value is string {
  if (typeof value !== "string") return false;
  if (!allowEmpty && value.length === 0) return false;
  if (value.length > maxLen) return false;
  if (!isWellFormedUtf16(value)) return false;
  return !value.includes("\0");
}

function isSafeRelativePath(value: unknown, allowTrailingSlash = false): value is string {
  if (!isBoundedString(value, maxStringFieldLength)) return false;
  if (value.startsWith("/") || value.includes("\\")) return false;
  const body = allowTrailingSlash && value.endsWith("/") ? value.slice(0, -1) : value;
  if (body.length === 0 || body.endsWith("/")) return false;
  const parts = body.split("/");
  return parts.every(
    (segment) => segment !== "" && segment !== "." && segment !== ".." && segment !== ".git",
  );
}

function isValidAbsPathHex(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length % 2 !== 0 || value.length > maxPathBytes * 2) return false;
  if (!/^[0-9a-fA-F]+$/u.test(value)) return false;
  const decoded = Buffer.from(value, "hex");
  if (decoded.length === 0 || decoded[0] !== 0x2f || decoded.includes(0)) return false;
  return true;
}

function parseInodePin(value: unknown): InodePin | undefined {
  if (!isPlainRecord(value, allowedInodePinKeys)) return undefined;
  const dev = ownProp(value, "dev");
  const ino = ownProp(value, "ino");
  const birthtimeNs = ownProp(value, "birthtimeNs");
  if (!isDecimalIntString(dev) || !isDecimalIntString(ino) || !isDecimalIntString(birthtimeNs)) {
    return undefined;
  }
  return { dev, ino, birthtimeNs };
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function parseMeta(value: unknown): IgnoredEntryMeta | undefined {
  if (!isPlainRecord(value, allowedIgnoredMetaKeys)) return undefined;
  const relPath = ownProp(value, "relPath");
  const kind = ownProp(value, "kind");
  const size = ownProp(value, "size");
  const mode = ownProp(value, "mode");
  const dev = ownProp(value, "dev");
  const ino = ownProp(value, "ino");
  const mtimeNs = ownProp(value, "mtimeNs");
  const ctimeNs = ownProp(value, "ctimeNs");
  const classification = ownProp(value, "classification");
  const proofRef = ownProp(value, "proofRef");
  if (
    !isSafeRelativePath(relPath) ||
    (kind !== "file" && kind !== "symlink") ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    typeof mode !== "number" ||
    !Number.isInteger(mode) ||
    mode < 0 ||
    mode > 0o7777 ||
    !isDecimalIntString(dev) ||
    !isDecimalIntString(ino) ||
    !isDecimalIntString(mtimeNs) ||
    !isDecimalIntString(ctimeNs) ||
    (classification !== "disposable" &&
      classification !== "evidence" &&
      classification !== "copied-config" &&
      classification !== "unknown")
  ) {
    return undefined;
  }
  if (proofRef !== undefined) {
    if (!isBoundedString(proofRef, maxStringFieldLength) || hasUserinfo(proofRef)) {
      return undefined;
    }
    return { relPath, kind, size, mode, dev, ino, mtimeNs, ctimeNs, classification, proofRef };
  }
  return { relPath, kind, size, mode, dev, ino, mtimeNs, ctimeNs, classification };
}

function parseChecks(value: unknown): RecoveryChecksAttested | undefined {
  if (!isPlainRecord(value, allowedChecksAttestedKeys)) return undefined;
  const rawOids = ownProp(value, "worktreeRefOids");
  if (
    ownProp(value, "stagedAndHiddenClean") !== true ||
    ownProp(value, "unlocked") !== true ||
    ownProp(value, "noOperationMarkers") !== true ||
    ownProp(value, "localOnlyRefsVerified") !== true ||
    ownProp(value, "lfsStorageSafe") !== true ||
    !isPlainArray(rawOids)
  ) {
    return undefined;
  }
  const worktreeRefOids: string[] = [];
  for (const oid of rawOids) {
    if (typeof oid !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(oid)) {
      return undefined;
    }
    worktreeRefOids.push(oid);
  }
  return {
    stagedAndHiddenClean: true,
    unlocked: true,
    noOperationMarkers: true,
    localOnlyRefsVerified: true,
    lfsStorageSafe: true,
    worktreeRefOids,
  };
}

function parseBlobs(value: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const path of Object.keys(value)) {
    const hash = ownProp(value, path);
    if (!isSafeRelativePath(path) || !digest(hash)) return undefined;
    Object.defineProperty(out, path, {
      value: hash,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function hasDuplicateJsonKeys(text: string): boolean {
  const frames: (
    | { readonly kind: "object"; readonly keys: Set<string>; expectKey: boolean }
    | { readonly kind: "array" }
  )[] = [];
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
      i++;
      continue;
    }
    if (ch === 0x7b) {
      frames.push({ kind: "object", keys: new Set<string>(), expectKey: true });
      i++;
      continue;
    }
    if (ch === 0x7d || ch === 0x5d) {
      frames.pop();
      i++;
      continue;
    }
    if (ch === 0x5b) {
      frames.push({ kind: "array" });
      i++;
      continue;
    }
    if (ch === 0x3a) {
      const top = frames[frames.length - 1];
      if (top !== undefined && top.kind === "object") top.expectKey = false;
      i++;
      continue;
    }
    if (ch === 0x2c) {
      const top = frames[frames.length - 1];
      if (top !== undefined && top.kind === "object") top.expectKey = true;
      i++;
      continue;
    }
    if (ch === 0x22) {
      let j = i + 1;
      let escaped = false;
      while (j < len) {
        const c = text.charCodeAt(j);
        if (c === 0x5c) {
          escaped = true;
          j += 2;
          continue;
        }
        if (c === 0x22) break;
        j++;
      }
      const top = frames[frames.length - 1];
      if (top !== undefined && top.kind === "object" && top.expectKey) {
        const key = escaped ? (JSON.parse(text.slice(i, j + 1)) as string) : text.slice(i + 1, j);
        if (top.keys.has(key)) return true;
        top.keys.add(key);
        top.expectKey = false;
      }
      i = j + 1;
      continue;
    }
    while (i < len) {
      const c = text.charCodeAt(i);
      if (
        c === 0x20 ||
        c === 0x09 ||
        c === 0x0a ||
        c === 0x0d ||
        c === 0x2c ||
        c === 0x7d ||
        c === 0x5d
      ) {
        break;
      }
      i++;
    }
  }
  return false;
}

export function validateRecoveryRecord(raw: unknown): ValidateRecoveryRecordResult {
  if (!isPlainRecord(raw, allowedRecordKeys))
    return { ok: false, detail: "record is not an object" };
  if (ownProp(raw, "schema") !== 1) return { ok: false, detail: "unsupported schema" };

  const rawHoldId = ownProp(raw, "admissionHoldId");
  const rawChecks = ownProp(raw, "checksAttested");
  const rawMeta = ownProp(raw, "ignoredEntryMeta");
  const rawBlobs = ownProp(raw, "normalizedBlobs");
  const rawPolicyDigest = ownProp(raw, "ignoredPolicyDigest");

  let admissionHoldId: string | undefined;
  if (rawHoldId !== undefined) {
    if (!digest(rawHoldId)) return { ok: false, detail: "invalid missing-admin proof" };
    admissionHoldId = rawHoldId;
  }
  let checksAttested: RecoveryChecksAttested | undefined;
  if (rawChecks !== undefined) {
    checksAttested = parseChecks(rawChecks);
    if (checksAttested === undefined) return { ok: false, detail: "invalid missing-admin proof" };
  }
  let ignoredEntryMeta: IgnoredEntryMeta[] | undefined;
  if (rawMeta !== undefined) {
    if (!isPlainArray(rawMeta)) return { ok: false, detail: "invalid missing-admin proof" };
    ignoredEntryMeta = [];
    for (const item of rawMeta) {
      const parsedMeta = parseMeta(item);
      if (parsedMeta === undefined) return { ok: false, detail: "invalid missing-admin proof" };
      ignoredEntryMeta.push(parsedMeta);
    }
  }
  let normalizedBlobs: Record<string, string> | undefined;
  if (rawBlobs !== undefined) {
    normalizedBlobs = parseBlobs(rawBlobs);
    if (normalizedBlobs === undefined) return { ok: false, detail: "invalid missing-admin proof" };
  }
  let policyDigest: string | undefined;
  if (rawPolicyDigest !== undefined) {
    if (!digest(rawPolicyDigest)) return { ok: false, detail: "invalid missing-admin proof" };
    policyDigest = rawPolicyDigest;
  }

  let generation: string | undefined;
  const rawGeneration = ownProp(raw, "generation");
  if (rawGeneration !== undefined) {
    if (!isBoundedString(rawGeneration, maxAttemptIdLength)) {
      return { ok: false, detail: "invalid generation" };
    }
    generation = rawGeneration;
  }

  const attemptId = ownProp(raw, "attemptId");
  if (typeof attemptId !== "string" || !isValidAttemptId(attemptId)) {
    return { ok: false, detail: "invalid attemptId" };
  }

  const commonHex = ownProp(raw, "commonHex");
  const canonicalTargetHex = ownProp(raw, "canonicalTargetHex");
  const rawTargetHex = ownProp(raw, "rawTargetHex");
  const canonicalAdminHex = ownProp(raw, "canonicalAdminHex");
  if (
    !isValidAbsPathHex(commonHex) ||
    !isValidAbsPathHex(canonicalTargetHex) ||
    !isValidAbsPathHex(rawTargetHex) ||
    !isValidAbsPathHex(canonicalAdminHex)
  ) {
    return { ok: false, detail: "invalid path hex field" };
  }

  const rawPins = ownProp(raw, "pins");
  if (!isPlainRecord(rawPins, allowedPinsKeys)) return { ok: false, detail: "invalid pins" };
  const targetPin = parseInodePin(ownProp(rawPins, "target"));
  const gitFilePin = parseInodePin(ownProp(rawPins, "gitFile"));
  const adminPin = parseInodePin(ownProp(rawPins, "admin"));
  if (targetPin === undefined || gitFilePin === undefined || adminPin === undefined) {
    return { ok: false, detail: "invalid checkout inode pins" };
  }

  const rawPointers = ownProp(raw, "pointers");
  if (!isPlainRecord(rawPointers, allowedPointersKeys))
    return { ok: false, detail: "invalid pointers" };
  const gitFile = ownProp(rawPointers, "gitFile");
  const adminGitdir = ownProp(rawPointers, "adminGitdir");
  const adminCommondir = ownProp(rawPointers, "adminCommondir");
  if (
    !isBoundedString(gitFile, maxPointerFieldLength, true) ||
    !isBoundedString(adminGitdir, maxPointerFieldLength, true) ||
    !isBoundedString(adminCommondir, maxPointerFieldLength, true) ||
    hasUserinfo(gitFile) ||
    hasUserinfo(adminGitdir) ||
    hasUserinfo(adminCommondir)
  ) {
    return { ok: false, detail: "invalid pointer fields" };
  }

  const branch = ownProp(raw, "branch");
  if (branch !== null && !isBoundedString(branch, maxStringFieldLength)) {
    return { ok: false, detail: "invalid branch" };
  }

  const headOid = ownProp(raw, "headOid");
  if (typeof headOid !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(headOid)) {
    return { ok: false, detail: "invalid headOid" };
  }

  const rawSparse = ownProp(raw, "sparseConfig");
  if (!isPlainRecord(rawSparse, allowedSparseConfigKeys))
    return { ok: false, detail: "invalid sparseConfig" };
  const sparseEnabled = ownProp(rawSparse, "enabled");
  if (typeof sparseEnabled !== "boolean") {
    return { ok: false, detail: "invalid sparseConfig.enabled" };
  }
  let patterns: string[] | undefined;
  const rawPatterns = ownProp(rawSparse, "patterns");
  if (rawPatterns !== undefined) {
    if (!isPlainArray(rawPatterns)) {
      return { ok: false, detail: "invalid sparseConfig.patterns" };
    }
    patterns = [];
    for (const item of rawPatterns) {
      if (!isBoundedString(item, maxStringFieldLength, true)) {
        return { ok: false, detail: "invalid sparseConfig pattern entry" };
      }
      patterns.push(item);
    }
  }
  const rawSkipWorktree = ownProp(rawSparse, "skipWorktree");
  if (!isPlainArray(rawSkipWorktree)) {
    return { ok: false, detail: "invalid sparseConfig.skipWorktree" };
  }
  const skipWorktree: string[] = [];
  for (const item of rawSkipWorktree) {
    if (!isSafeRelativePath(item)) {
      return { ok: false, detail: "invalid sparseConfig.skipWorktree entry" };
    }
    skipWorktree.push(item);
  }

  const rawIgnored = ownProp(raw, "ignoredEntries");
  if (!isPlainArray(rawIgnored)) return { ok: false, detail: "invalid ignoredEntries" };
  if (ignoredEntryMeta !== undefined && ignoredEntryMeta.length !== rawIgnored.length)
    return { ok: false, detail: "ignored metadata count mismatch" };
  let metaIndex = 0;
  const ignoredEntries: (readonly [string, string, number, string, string?])[] = [];
  for (const entry of rawIgnored) {
    if (!isPlainArray(entry) || (entry.length !== 4 && entry.length !== 5)) {
      return { ok: false, detail: "invalid ignoredEntries tuple" };
    }
    const [relPath, kind, size, classification, proofRef] = entry;
    if (
      !isSafeRelativePath(relPath) ||
      !isBoundedString(kind, 64) ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      !isBoundedString(classification, 128)
    ) {
      return { ok: false, detail: "invalid ignoredEntries fields" };
    }
    if (ignoredEntryMeta !== undefined) {
      const meta = ignoredEntryMeta[metaIndex++];
      if (
        meta === undefined ||
        meta.relPath !== relPath ||
        meta.kind !== kind ||
        meta.size !== size ||
        meta.classification !== classification ||
        meta.proofRef !== proofRef
      )
        return { ok: false, detail: "ignored metadata mismatch" };
    }
    if (entry.length === 5) {
      if (!isBoundedString(proofRef, maxStringFieldLength) || hasUserinfo(proofRef)) {
        return { ok: false, detail: "invalid ignoredEntries proofRef" };
      }
      ignoredEntries.push([relPath, kind, size, classification, proofRef] as const);
    } else {
      ignoredEntries.push([relPath, kind, size, classification] as const);
    }
  }

  const rawPruned = ownProp(raw, "prunedDisposable");
  if (!isPlainArray(rawPruned)) {
    return { ok: false, detail: "invalid prunedDisposable" };
  }
  const prunedDisposable: (readonly [string, string, string, string])[] = [];
  for (const entry of rawPruned) {
    if (!isPlainArray(entry) || entry.length !== 4) {
      return { ok: false, detail: "invalid prunedDisposable tuple" };
    }
    const [prefix, rule, dev, ino] = entry;
    if (
      !isSafeRelativePath(prefix, true) ||
      !isBoundedString(rule, 256) ||
      !isDecimalIntString(dev) ||
      !isDecimalIntString(ino)
    ) {
      return { ok: false, detail: "invalid prunedDisposable fields" };
    }
    prunedDisposable.push([prefix, rule, dev, ino] as const);
  }

  const rawSummaries = ownProp(raw, "checkSummaries");
  if (!isPlainRecord(rawSummaries, allowedCheckSummariesKeys))
    return { ok: false, detail: "invalid checkSummaries" };
  const step3At = ownProp(rawSummaries, "step3At");
  const releasedAt = ownProp(rawSummaries, "releasedAt");
  const step5At = ownProp(rawSummaries, "step5At");
  const sealedAt = ownProp(rawSummaries, "sealedAt");
  const containerInspection = ownProp(rawSummaries, "containerInspection");
  if (!isNonNegativeFiniteNumber(releasedAt) || !isNonNegativeFiniteNumber(sealedAt)) {
    return { ok: false, detail: "invalid checkSummaries timestamps" };
  }
  if (step3At !== undefined && !isNonNegativeFiniteNumber(step3At)) {
    return { ok: false, detail: "invalid checkSummaries.step3At" };
  }
  if (step5At !== undefined && !isNonNegativeFiniteNumber(step5At)) {
    return { ok: false, detail: "invalid checkSummaries.step5At" };
  }
  if (containerInspection !== undefined && containerInspection !== "skipped-by-config") {
    return { ok: false, detail: "invalid checkSummaries.containerInspection" };
  }

  return {
    ok: true,
    record: {
      schema: 1,
      ...(admissionHoldId === undefined ? {} : { admissionHoldId }),
      ...(checksAttested === undefined ? {} : { checksAttested }),
      ...(ignoredEntryMeta === undefined ? {} : { ignoredEntryMeta }),
      ...(normalizedBlobs === undefined ? {} : { normalizedBlobs }),
      ...(policyDigest === undefined ? {} : { ignoredPolicyDigest: policyDigest }),
      ...(generation === undefined ? {} : { generation }),
      attemptId,
      commonHex,
      canonicalTargetHex,
      rawTargetHex,
      canonicalAdminHex,
      pins: { target: targetPin, gitFile: gitFilePin, admin: adminPin },
      pointers: { gitFile, adminGitdir, adminCommondir },
      branch,
      headOid,
      sparseConfig: {
        enabled: sparseEnabled,
        ...(patterns === undefined ? {} : { patterns }),
        skipWorktree,
      },
      ignoredEntries,
      prunedDisposable,
      checkSummaries: {
        ...(step3At === undefined ? {} : { step3At }),
        releasedAt,
        ...(step5At === undefined ? {} : { step5At }),
        sealedAt,
        ...(containerInspection === undefined ? {} : { containerInspection }),
      },
    },
  };
}

export interface ReadRecoveryRecordOptions {
  readonly path: string;
  readonly expectedAttemptId?: string;
  readonly expectedDigest?: string;
  readonly expectedTargetBytes?: Buffer;
  readonly expectedCommonBytes?: Buffer;
  readonly maxBytes?: number;
}

export type ReadRecoveryRecordResult =
  | { readonly ok: true; readonly path: string; readonly record: CompactRecoveryRecord }
  | { readonly ok: false; readonly reason: "missing" | "invalid"; readonly detail: string };

export function readRecoveryRecord(options: ReadRecoveryRecordOptions): ReadRecoveryRecordResult {
  if (options.expectedAttemptId !== undefined && !isValidAttemptId(options.expectedAttemptId)) {
    return { ok: false, reason: "invalid", detail: "invalid expectedAttemptId" };
  }
  const cap = options.maxBytes ?? maxRecoveryRecordBytes;
  if (!Number.isInteger(cap) || cap <= 0) {
    return { ok: false, reason: "invalid", detail: "invalid maxBytes" };
  }
  let fd: number;
  try {
    fd = openSync(
      options.path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec,
    );
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (code === "ENOENT") {
      return { ok: false, reason: "missing", detail: "recovery record not found" };
    }
    return {
      ok: false,
      reason: "invalid",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, reason: "invalid", detail: "recovery record is not a regular file" };
    }
    const euid = process.geteuid?.();
    if (euid !== undefined && st.uid !== euid) {
      return { ok: false, reason: "invalid", detail: "recovery record owned by another user" };
    }
    if ((st.mode & 0o077) !== 0) {
      return { ok: false, reason: "invalid", detail: "recovery record permissions are too wide" };
    }
    if (
      options.expectedDigest !== undefined &&
      (st.nlink !== 1 || (st.mode & 0o7777) !== 0o600 || euid === undefined)
    ) {
      return { ok: false, reason: "invalid", detail: "unsafe recovery proof file" };
    }
    if (st.size > cap) {
      return { ok: false, reason: "invalid", detail: "recovery record exceeds size cap" };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.alloc(Math.min(65536, cap + 1));
    while (total <= cap) {
      const toRead = Math.min(scratch.length, cap + 1 - total);
      const n = readSync(fd, scratch, 0, toRead, null);
      if (n <= 0) break;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
      total += n;
    }
    if (total > cap) {
      return { ok: false, reason: "invalid", detail: "recovery record exceeds size cap" };
    }
    const rawBytes = Buffer.concat(chunks, total);
    if (
      options.expectedDigest !== undefined &&
      createHash("sha256").update(rawBytes).digest("hex") !== options.expectedDigest
    ) {
      return { ok: false, reason: "invalid", detail: "recovery proof changed after sealing" };
    }
    let text: string;
    try {
      text = utf8Fatal.decode(rawBytes);
    } catch {
      return { ok: false, reason: "invalid", detail: "recovery record is not valid UTF-8" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, reason: "invalid", detail: "recovery record is not valid JSON" };
    }
    if (hasDuplicateJsonKeys(text)) {
      return {
        ok: false,
        reason: "invalid",
        detail: "recovery record contains duplicate JSON keys",
      };
    }
    const validated = validateRecoveryRecord(parsed);
    if (!validated.ok) {
      return { ok: false, reason: "invalid", detail: validated.detail };
    }
    if (
      options.expectedAttemptId !== undefined &&
      validated.record.attemptId !== options.expectedAttemptId
    ) {
      return { ok: false, reason: "invalid", detail: "attemptId mismatch" };
    }
    if (
      options.expectedTargetBytes !== undefined &&
      validated.record.canonicalTargetHex !== pathBytesToHex(options.expectedTargetBytes)
    ) {
      return { ok: false, reason: "invalid", detail: "canonicalTargetHex mismatch" };
    }
    if (
      options.expectedCommonBytes !== undefined &&
      validated.record.commonHex !== pathBytesToHex(options.expectedCommonBytes)
    ) {
      return { ok: false, reason: "invalid", detail: "commonHex mismatch" };
    }
    return { ok: true, path: options.path, record: validated.record };
  } catch (error) {
    return {
      ok: false,
      reason: "invalid",
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    closeSync(fd);
  }
}

export function readRecoveryRecordForAttempt(options: {
  readonly repoJournalDir: string;
  readonly canonicalTargetBytes: Buffer;
  readonly attemptId: string;
  readonly expectedCommonBytes?: Buffer;
  readonly maxBytes?: number;
}): ReadRecoveryRecordResult {
  const path = recoveryRecordPath(
    options.repoJournalDir,
    options.canonicalTargetBytes,
    options.attemptId,
  );
  if (path === undefined) {
    return { ok: false, reason: "invalid", detail: "invalid attemptId" };
  }
  return readRecoveryRecord({
    path,
    expectedAttemptId: options.attemptId,
    expectedTargetBytes: options.canonicalTargetBytes,
    ...(options.expectedCommonBytes === undefined
      ? {}
      : { expectedCommonBytes: options.expectedCommonBytes }),
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
  });
}
