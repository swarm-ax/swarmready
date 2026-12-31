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
} from "node:fs";
import { join } from "node:path";

import {
  adminAdmissionKey,
  admissionTimeoutDiagnostic,
  AdmissionUnavailableError,
  defaultAdmitBudgetMs,
  pathAdmissionKey,
  resourcePoolAdmissionKey,
  type LinuxAdmissionLockProvider,
} from "./admission.ts";
import { superviseMutator } from "./git.ts";
import {
  defaultJournalDir,
  ensureRepoJournalDirectory,
  hashPathBytes,
  utf8PathBytes,
  withExcludedDirs,
} from "./journal.ts";
import { closeOnExec, currentUid, type DirectoryCheckOptions } from "./lock-dir.ts";
import type { Ownership } from "./ownership.ts";
import type { AdmissionHold } from "./platform.ts";
import {
  computeClosePlanSha256,
  defaultRunReleaseHookCommand,
  executeReleaseHook,
  mergeStepReceipts,
  releaseHookMaxDetailLength,
  serializeClosePlan,
  type ClosePlan,
  type ReleaseHookCommandRunner,
  type ReleaseStep,
  type StepReceipt,
  type StepReceiptStatus,
} from "./release-hook.ts";
import {
  computeCheckoutId,
  isRecordOwnedByCheckout,
  isValidAbsolutePath,
  normalizeAbsolutePath,
  resolveCheckoutIdentity,
  validateResourceOwnerRecord,
  type CheckoutIdentity,
  type ResolvedCheckoutIdentity,
  type ResourceOwnerRecord,
} from "./resource-registry.ts";
import type { ReleaseHookConfig, SetupCommands } from "./setup-config.ts";
import { superviseProcess } from "./supervise-process.ts";
import { readUserRetireConfig } from "./user-config.ts";

export {
  computeClosePlanSha256,
  serializeClosePlan,
  type ClosePlan,
  type ReleaseStep,
  type StepReceipt,
  type StepReceiptStatus,
};

// Default monotonic release budget per candidate (D_release = 30,000 ms).
export const defaultReleaseBudgetMs = 30_000;
const receiptMaxBytes = 1 << 20;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const receiptControlChars = /[\p{Cc}]/u;
const receiptIsoTimestampPattern =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-](\d{2}):(\d{2}))$/u;
const receiptForbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);
const allowedReceiptRootKeys = new Set([
  "schema",
  "attemptId",
  "targetHash",
  "planSha256",
  "steps",
]);
const allowedReceiptStepKeys = new Set(["id", "status", "updatedAt", "detail"]);

export interface ValidationChildPlan {
  readonly target: string;
  readonly admin: string;
  readonly common: string;
  readonly retireChild: () => Promise<
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly reason: string;
        readonly next: string;
        readonly mutated?: boolean;
      }
  >;
}

interface ReleaseReceiptFile {
  readonly schema: 1;
  readonly attemptId: string;
  readonly targetHash: string;
  readonly planSha256: string;
  readonly steps: StepReceipt[];
}

export interface ExecuteReleaseOptions {
  // Synchronous check of the current in-memory orchestration snapshot.
  readonly recheckOwnership?: () => ReturnType<Ownership["inspect"]>;
  readonly common: string;
  readonly target: string;
  readonly admin: string;
  readonly admission: LinuxAdmissionLockProvider;
  readonly hold: AdmissionHold;
  readonly journalDir?: string;
  readonly journalDirCheck?: DirectoryCheckOptions;
  readonly userConfigPath?: string;
  readonly preferenceCommand?: string;
  readonly automatic?: boolean;
  readonly recordDir?: string;
  readonly recordInspectCommand?: string;
  // Ignored for WL-unsafe-record-entry: symlinks/FIFOs never allow an override.
  readonly allowDiscardOverride?: boolean;
  readonly attemptId?: string;
  readonly plan?: ClosePlan;
  readonly expectedPlanSha256?: string;
  readonly validationChildren?: readonly ValidationChildPlan[];
  readonly recheckParentAfterChildren?: () => Promise<
    { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly next: string }
  >;
  readonly verifyLiveOwnership?: () => Promise<boolean>;
  readonly onStepStart?: (stepId: string) => void;
  readonly releaseBudgetMs?: number;
  readonly admitBudgetMs?: number;
  readonly monotonic?: () => number;
  readonly now?: () => number;
  readonly groupAlive?: (pgid: number) => boolean;
  readonly retryCommand: string;
  readonly resourceRetryCommand: string;
  readonly recoveryCommand: string;
}

export type ExecuteReleaseResult =
  | {
      readonly ok: true;
      readonly releasedAt: number;
      readonly mutated: boolean;
      readonly receiptPath: string | undefined;
      readonly receipts: readonly StepReceipt[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly next: string;
      readonly mutated: boolean;
      readonly batchHalted?: boolean;
      readonly diagnostic?: string;
      readonly detail?: string;
      readonly receiptPath?: string;
      readonly receipts: readonly StepReceipt[];
    };

// Step 4.3 (WL-unsafe-record-entry): walk checkout-owned record directory
// without following symlinks; reject any symlink, FIFO, socket, or special file
// with zero override (even when discard confirmation was supplied).
function walkRecordDirSafe(
  rootDir: string,
  monotonic: () => number,
  deadlineMs: number,
): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  const stack = [rootDir];
  while (stack.length > 0) {
    if (monotonic() >= deadlineMs) return { ok: false, detail: "record directory walk timed out" };
    const dir = stack.pop();
    if (dir === undefined) break;
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(dir);
    } catch (error) {
      return {
        ok: false,
        detail:
          "cannot lstat record directory: " + ((error as NodeJS.ErrnoException).code ?? "error"),
      };
    }
    if (!stat.isDirectory() || stat.isSymbolicLink())
      return { ok: false, detail: "record directory entry is not a real directory" };
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (error) {
      return {
        ok: false,
        detail:
          "cannot read record directory: " + ((error as NodeJS.ErrnoException).code ?? "error"),
      };
    }
    for (const name of entries) {
      if (monotonic() >= deadlineMs)
        return { ok: false, detail: "record directory walk timed out" };
      const full = join(dir, name);
      let child: ReturnType<typeof lstatSync>;
      try {
        child = lstatSync(full);
      } catch (error) {
        return {
          ok: false,
          detail:
            "cannot lstat record entry: " + ((error as NodeJS.ErrnoException).code ?? "error"),
        };
      }
      if (child.isSymbolicLink())
        return { ok: false, detail: "symlink in record directory: " + name };
      if (child.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!child.isFile())
        return { ok: false, detail: "non-regular entry in record directory: " + name };
    }
  }
  return { ok: true };
}

function readExistingReceipts(
  receiptPath: string,
  expectedPlanSha256: string,
  expectedAttemptId: string,
): StepReceipt[] | undefined {
  let listed: ReturnType<typeof lstatSync>;
  try {
    listed = lstatSync(receiptPath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return undefined;
  }
  const rawUid = currentUid();
  if (rawUid === undefined) return undefined;
  const uid = BigInt(rawUid);
  if (
    !listed.isFile() ||
    listed.isSymbolicLink() ||
    listed.uid !== uid ||
    (listed.mode & 0o177n) !== 0n ||
    listed.size > BigInt(receiptMaxBytes)
  )
    return undefined;
  let fd: number;
  try {
    fd = openSync(
      receiptPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec,
    );
  } catch {
    return undefined;
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (
      !opened.isFile() ||
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino ||
      opened.uid !== uid ||
      opened.nlink !== 1n
    )
      return undefined;
    const buf = Buffer.alloc(receiptMaxBytes + 1);
    let len = 0;
    for (;;) {
      const n = readSync(fd, buf, len, buf.length - len, null);
      if (n === 0) break;
      len += n;
      if (len > receiptMaxBytes) return undefined;
    }
    const parsed = JSON.parse(utf8.decode(buf.subarray(0, len))) as Record<string, unknown>;
    if (
      parsed.schema !== 1 ||
      parsed.attemptId !== expectedAttemptId ||
      parsed.planSha256 !== expectedPlanSha256 ||
      !Array.isArray(parsed.steps)
    )
      return undefined;
    const steps: StepReceipt[] = [];
    for (const rawItem of parsed.steps) {
      if (typeof rawItem !== "object" || rawItem === null || Array.isArray(rawItem)) continue;
      const item = rawItem as Record<string, unknown>;
      if (
        typeof item.id === "string" &&
        (item.status === "completed" ||
          item.status === "blocked" ||
          item.status === "preserved by policy") &&
        typeof item.updatedAt === "string"
      ) {
        steps.push({
          id: item.id,
          status: item.status,
          updatedAt: item.updatedAt,
          ...(typeof item.detail === "string" ? { detail: item.detail } : {}),
        });
      }
    }
    return steps;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function isPlainReceiptObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (receiptForbiddenKeys.has(key)) return false;
  }
  return true;
}

function receiptOwnProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function isValidReceiptIsoTimestamp(value: string): boolean {
  const match = receiptIsoTimestampPattern.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const frac = match[7];
  const ms = frac === undefined ? 0 : Number(frac.padEnd(3, "0").slice(0, 3));
  const tz = match[8];
  if (tz !== "Z") {
    const tzHour = Number(match[9]);
    const tzMinute = Number(match[10]);
    if (tzHour > 23 || tzMinute > 59) return false;
  }
  const timestamp = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  if (!Number.isFinite(timestamp)) return false;
  const check = new Date(timestamp);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second ||
    check.getUTCMilliseconds() !== ms
  ) {
    return false;
  }
  return !Number.isNaN(Date.parse(value));
}

function readExistingReceiptsStrict(
  receiptPath: string,
  expectedTargetHash: string,
  expectedPlanSha256: string,
  expectedAttemptId: string,
  knownStepIds: ReadonlySet<string>,
):
  | { readonly ok: true; readonly existed: boolean; readonly steps: StepReceipt[] }
  | { readonly ok: false } {
  let listed: ReturnType<typeof lstatSync>;
  try {
    listed = lstatSync(receiptPath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, existed: false, steps: [] };
    }
    return { ok: false };
  }
  const rawUid = currentUid();
  if (rawUid === undefined) return { ok: false };
  const uid = BigInt(rawUid);
  if (
    !listed.isFile() ||
    listed.isSymbolicLink() ||
    listed.uid !== uid ||
    (listed.mode & 0o177n) !== 0n ||
    listed.size > BigInt(receiptMaxBytes)
  ) {
    return { ok: false };
  }
  let fd: number;
  try {
    fd = openSync(
      receiptPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec,
    );
  } catch {
    return { ok: false };
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (
      !opened.isFile() ||
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino ||
      opened.uid !== uid ||
      opened.nlink !== 1n
    ) {
      return { ok: false };
    }
    const buf = Buffer.alloc(receiptMaxBytes + 1);
    let len = 0;
    for (;;) {
      const n = readSync(fd, buf, len, buf.length - len, null);
      if (n === 0) break;
      len += n;
      if (len > receiptMaxBytes) return { ok: false };
    }
    const parsed: unknown = JSON.parse(utf8.decode(buf.subarray(0, len)));
    if (!isPlainReceiptObject(parsed)) return { ok: false };
    for (const key of Object.getOwnPropertyNames(parsed)) {
      if (!allowedReceiptRootKeys.has(key)) return { ok: false };
    }
    if (
      receiptOwnProp(parsed, "schema") !== 1 ||
      receiptOwnProp(parsed, "attemptId") !== expectedAttemptId ||
      receiptOwnProp(parsed, "targetHash") !== expectedTargetHash ||
      receiptOwnProp(parsed, "planSha256") !== expectedPlanSha256
    ) {
      return { ok: false };
    }
    const rawSteps = receiptOwnProp(parsed, "steps");
    if (!Array.isArray(rawSteps)) return { ok: false };
    const seenIds = new Set<string>();
    const steps: StepReceipt[] = [];
    for (const rawItem of rawSteps) {
      if (!isPlainReceiptObject(rawItem)) return { ok: false };
      for (const key of Object.getOwnPropertyNames(rawItem)) {
        if (!allowedReceiptStepKeys.has(key)) return { ok: false };
      }
      const id = receiptOwnProp(rawItem, "id");
      if (
        typeof id !== "string" ||
        id === "" ||
        receiptControlChars.test(id) ||
        !knownStepIds.has(id) ||
        seenIds.has(id)
      ) {
        return { ok: false };
      }
      seenIds.add(id);
      const status = receiptOwnProp(rawItem, "status");
      if (status !== "completed" && status !== "blocked" && status !== "preserved by policy") {
        return { ok: false };
      }
      const updatedAt = receiptOwnProp(rawItem, "updatedAt");
      if (typeof updatedAt !== "string" || !isValidReceiptIsoTimestamp(updatedAt)) {
        return { ok: false };
      }
      if (Object.hasOwn(rawItem, "detail")) {
        const rawDetail = rawItem.detail;
        if (
          typeof rawDetail !== "string" ||
          rawDetail === "" ||
          receiptControlChars.test(rawDetail) ||
          rawDetail.length > releaseHookMaxDetailLength
        ) {
          return { ok: false };
        }
        steps.push({ id, status, updatedAt, detail: rawDetail });
      } else {
        steps.push({ id, status, updatedAt });
      }
    }
    return { ok: true, existed: true, steps };
  } catch {
    return { ok: false };
  } finally {
    closeSync(fd);
  }
}

function writeReceiptAtomic(
  repoJournalDir: string,
  receiptPath: string,
  payload: ReleaseReceiptFile,
): boolean {
  const tempPath = join(
    repoJournalDir,
    ".tmp-release-" + process.pid + "-" + randomUUID() + ".json",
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
    writeFileSync(fd, JSON.stringify(payload) + "\n", "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, receiptPath);
    const dirFd = openSync(
      repoJournalDir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | closeOnExec,
    );
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
    return true;
  } catch {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error during rollback.
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore cleanup error.
    }
    return false;
  }
}

// Step 4: release verified resources and validation children under admission
// within D_release per candidate.
export async function executeResourceRelease(
  options: ExecuteReleaseOptions,
): Promise<ExecuteReleaseResult> {
  const monotonic = options.monotonic ?? (() => performance.now());
  const now = options.now ?? Date.now;
  const releaseBudgetMs = options.releaseBudgetMs ?? defaultReleaseBudgetMs;
  const admitBudgetMs = options.admitBudgetMs ?? defaultAdmitBudgetMs;
  const deadlineMs = monotonic() + releaseBudgetMs;
  const commonBytes = utf8PathBytes(options.common);
  const targetBytes = utf8PathBytes(options.target);
  const targetHash = hashPathBytes(targetBytes);
  let mutated = false;
  const receipts: StepReceipt[] = [];

  const ownershipFailure = (receiptPath?: string): ExecuteReleaseResult | undefined => {
    const owned = options.recheckOwnership?.();
    if (owned === undefined || owned.state === "clear") return undefined;
    return {
      ok: false,
      reason: owned.state + "-orchestration-owner",
      next: owned.next,
      mutated,
      ...(receiptPath === undefined ? {} : { receiptPath }),
      receipts,
    };
  };

  // Step 4.1: Pre-release rechecks (F9 user pref + global auto switch, F12 verifyHeld).
  const pref = await readUserRetireConfig({
    ...(options.userConfigPath === undefined ? {} : { configPath: options.userConfigPath }),
    ...(options.preferenceCommand === undefined
      ? {}
      : { preferenceCommand: options.preferenceCommand }),
    excludedRoots: [options.target, options.admin, options.common],
  });
  if (pref.status === "disabled") {
    return { ok: false, reason: pref.reason, next: pref.next, mutated, receipts };
  }
  if (pref.status === "unknown") {
    return {
      ok: false,
      reason: pref.reason,
      next: pref.next,
      mutated,
      detail: pref.detail,
      receipts,
    };
  }
  if (options.automatic === true) {
    if (pref.autoRetireEnabled === false) {
      return {
        ok: false,
        reason: "automatic-retirement-opt-out",
        next: options.retryCommand,
        mutated,
        receipts,
      };
    }
    if (pref.autoRetireEnabled !== true) {
      return {
        ok: false,
        reason: "unverified-policy",
        next: "swarmready help worktree",
        mutated,
        receipts,
      };
    }
  }
  if (!(await options.admission.verifyHeld(options.hold))) {
    return {
      ok: false,
      reason: "admission-lost",
      next: options.retryCommand,
      mutated,
      receipts,
    };
  }

  // Validate Step 4.2 validation-child descriptors BEFORE any journal write or mutation (F3).
  const children = options.validationChildren ?? [];
  for (const child of children) {
    if (child.common !== options.common || !child.target.startsWith(options.target + "/")) {
      return {
        ok: false,
        reason: "nested-repository",
        next: options.retryCommand,
        mutated,
        detail: "validation child is not a linked worktree sharing parent common dir",
        receipts,
      };
    }
  }

  // Step 4.3: Owner record directory safety (WL-unsafe-record-entry — zero override).
  if (options.recordDir !== undefined) {
    const walk = walkRecordDirSafe(options.recordDir, monotonic, deadlineMs);
    if (!walk.ok) {
      return {
        ok: false,
        reason: "unsafe-record-entry",
        next: options.recordInspectCommand ?? "ls -la " + options.recordDir,
        mutated,
        detail: walk.detail,
        receipts,
      };
    }
  }

  // No close plan and no validation children: pass release barrier succeeds cleanly.
  if (options.plan === undefined && children.length === 0) {
    return { ok: true, releasedAt: now(), mutated, receiptPath: undefined, receipts };
  }

  // Verify close-plan SHA-256 digest (binding resolved program paths) & ownership scope
  // BEFORE any journal write or validation-child retirement (WL-release-plan).
  let actualPlanSha: string;
  if (options.plan !== undefined) {
    try {
      actualPlanSha = computeClosePlanSha256(options.plan);
    } catch {
      return {
        ok: false,
        reason: "release-plan-invalid",
        next: options.resourceRetryCommand,
        mutated,
        detail: "close-plan step contains an invalid program handle",
        receipts,
      };
    }
    if (
      options.expectedPlanSha256 === undefined ||
      options.expectedPlanSha256 !== actualPlanSha ||
      options.plan.ownerTarget !== options.target
    ) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        next: options.resourceRetryCommand,
        mutated,
        detail: "close-plan digest or owner target mismatch",
        receipts,
      };
    }
    for (const step of options.plan.steps) {
      if (step.ownerTarget === undefined || step.ownerTarget === "") {
        return {
          ok: false,
          reason: "resource-ownership-unknown",
          next: options.resourceRetryCommand,
          mutated,
          detail: "missing owner scope for step " + step.id,
          receipts,
        };
      }
      if (step.ownerTarget !== options.target) {
        return {
          ok: false,
          reason: "release-plan-invalid",
          next: options.resourceRetryCommand,
          mutated,
          detail: "foreign owner target for step " + step.id,
          receipts,
        };
      }
      if (step.preserveByPolicy !== true && step.program === undefined) {
        return {
          ok: false,
          reason: "release-plan-invalid",
          next: options.resourceRetryCommand,
          mutated,
          detail: "missing release hook program for step " + step.id,
          receipts,
        };
      }
    }
  } else {
    actualPlanSha = createHash("sha256")
      .update(
        JSON.stringify({
          ownerTarget: options.target,
          validationChildren: children.map((c) => ({ target: c.target, admin: c.admin })),
        }),
      )
      .digest("hex");
  }

  // Step 4.4a: Validate journal directory and persist initial attempt/plan receipt
  // outside target & admin BEFORE retiring any validation child or running any hook.
  const journalBase = options.journalDir ?? defaultJournalDir();
  if (journalBase === undefined) {
    return {
      ok: false,
      reason: "record-failed",
      next: options.recoveryCommand,
      mutated,
      batchHalted: true,
      detail: "journal directory unavailable",
      receipts,
    };
  }
  const dirCheck = withExcludedDirs(options.journalDirCheck, [options.target, options.admin]);
  const beforeJournal = ownershipFailure();
  if (beforeJournal !== undefined) return beforeJournal;
  const repoJournalDir = ensureRepoJournalDirectory(journalBase, commonBytes, dirCheck);
  if (!repoJournalDir.ok) {
    return {
      ok: false,
      reason: "record-failed",
      next: options.recoveryCommand,
      mutated,
      batchHalted: true,
      detail: repoJournalDir.detail,
      receipts,
    };
  }
  const attemptId = options.attemptId ?? randomUUID();
  const receiptPath = join(
    repoJournalDir.canonical,
    "release-" + targetHash + "-" + attemptId + ".json",
  );
  const prior = readExistingReceipts(receiptPath, actualPlanSha, attemptId);
  if (prior === undefined) {
    return {
      ok: false,
      reason: "record-failed",
      next: options.recoveryCommand,
      mutated,
      batchHalted: true,
      detail: "existing release receipt is unreadable or corrupt",
      receiptPath,
      receipts,
    };
  }
  const priorById = new Map<string, StepReceipt>();
  for (const item of prior) {
    priorById.set(item.id, item);
    receipts.push(item);
  }
  const upsertReceipt = (entry: StepReceipt): boolean => {
    const idx = receipts.findIndex((r) => r.id === entry.id);
    if (idx >= 0) receipts[idx] = entry;
    else receipts.push(entry);
    return writeReceiptAtomic(repoJournalDir.canonical, receiptPath, {
      schema: 1,
      attemptId,
      targetHash,
      planSha256: actualPlanSha,
      steps: receipts,
    });
  };

  const beforeReceipt = ownershipFailure(receiptPath);
  if (beforeReceipt !== undefined) return beforeReceipt;
  if (
    !writeReceiptAtomic(repoJournalDir.canonical, receiptPath, {
      schema: 1,
      attemptId,
      targetHash,
      planSha256: actualPlanSha,
      steps: receipts,
    })
  ) {
    return {
      ok: false,
      reason: "record-failed",
      next: options.recoveryCommand,
      mutated,
      batchHalted: true,
      detail: "failed to persist initial release receipt",
      receiptPath,
      receipts,
    };
  }

  // Step 4.2 execution: Validation children first (F3, WL-validation-children),
  // now safely preceded by durable journal validation and initial record persistence.
  if (children.length > 0) {
    for (const child of children) {
      if (monotonic() >= deadlineMs) {
        return {
          ok: false,
          reason: "release-failed",
          next: options.resourceRetryCommand,
          mutated,
          detail: "validation child retirement exceeded D_release",
          receiptPath,
          receipts,
        };
      }
      const blocked = ownershipFailure(receiptPath);
      if (blocked !== undefined) return blocked;
      const childRes = await child.retireChild();
      if (childRes.ok) {
        mutated = true;
      } else {
        if (childRes.mutated === true) mutated = true;
        return {
          ok: false,
          reason: childRes.reason,
          next: childRes.next,
          mutated,
          receiptPath,
          receipts,
        };
      }
    }
    if (options.recheckParentAfterChildren !== undefined) {
      const recheck = await options.recheckParentAfterChildren();
      if (!recheck.ok) {
        return {
          ok: false,
          reason: recheck.reason,
          next: recheck.next,
          mutated,
          receiptPath,
          receipts,
        };
      }
    }
  }

  const beforePlan = ownershipFailure(receiptPath);
  if (beforePlan !== undefined) return beforePlan;
  if (options.plan === undefined) {
    return { ok: true, releasedAt: now(), mutated, receiptPath, receipts };
  }

  for (const step of options.plan.steps) {
    const existing = priorById.get(step.id);
    if (existing?.status === "completed" || existing?.status === "preserved by policy") continue;

    // Recheck admission, live ownership, and deadline before each outstanding step.
    if (!(await options.admission.verifyHeld(options.hold))) {
      return {
        ok: false,
        reason: "admission-lost",
        next: options.retryCommand,
        mutated,
        receiptPath,
        receipts,
      };
    }
    if (options.verifyLiveOwnership !== undefined && !(await options.verifyLiveOwnership())) {
      return {
        ok: false,
        reason: "resource-ownership-unknown",
        next: options.resourceRetryCommand,
        mutated,
        receiptPath,
        receipts,
      };
    }
    const remainingMs = Math.floor(deadlineMs - monotonic());
    if (remainingMs <= 0) {
      const blocked = ownershipFailure(receiptPath);
      if (blocked !== undefined) return blocked;
      upsertReceipt({
        id: step.id,
        status: "blocked",
        updatedAt: new Date(now()).toISOString(),
        detail: "D_release deadline exceeded",
      });
      return {
        ok: false,
        reason: "release-failed",
        next: options.resourceRetryCommand,
        mutated,
        receiptPath,
        receipts,
      };
    }

    if (step.preserveByPolicy === true) {
      const blocked = ownershipFailure(receiptPath);
      if (blocked !== undefined) return blocked;
      if (
        !upsertReceipt({
          id: step.id,
          status: "preserved by policy",
          updatedAt: new Date(now()).toISOString(),
        })
      ) {
        return {
          ok: false,
          reason: "record-failed",
          next: options.recoveryCommand,
          mutated,
          batchHalted: true,
          receiptPath,
          receipts,
        };
      }
      continue;
    }

    // Acquire rank-2 resource-pool lock (EX) strictly after rank 0 & rank 1 (O14).
    let poolHold: AdmissionHold | undefined;
    if (step.poolKey !== undefined) {
      const poolKey = resourcePoolAdmissionKey(commonBytes, step.poolKey);
      const poolDeadline = Math.min(deadlineMs, monotonic() + admitBudgetMs);
      try {
        poolHold = await options.admission.acquire([poolKey], "exclusive", poolDeadline);
      } catch (error) {
        if (error instanceof AdmissionUnavailableError) {
          return {
            ok: false,
            reason: "admission-unavailable",
            next: error.next,
            mutated,
            detail: error.message,
            receiptPath,
            receipts,
          };
        }
        return {
          ok: false,
          reason: "release-failed",
          next: options.resourceRetryCommand,
          mutated,
          detail: error instanceof Error ? error.message : String(error),
          receiptPath,
          receipts,
        };
      }
      if (poolHold === undefined) {
        const lockDir = options.admission.lockDir ?? "";
        const diagnostic = admissionTimeoutDiagnostic(lockDir, [poolKey]);
        return {
          ok: false,
          reason: "admission-timeout",
          next: options.retryCommand,
          mutated,
          diagnostic,
          receiptPath,
          receipts,
        };
      }
    }

    try {
      const program = step.program;
      if (program === undefined) {
        return {
          ok: false,
          reason: "release-plan-invalid",
          next: options.resourceRetryCommand,
          mutated,
          receiptPath,
          receipts,
        };
      }
      const stepCap =
        step.stepTimeoutMs === undefined ? remainingMs : Math.min(step.stepTimeoutMs, remainingMs);
      const lockFds = options.admission.mutatorFds(options.hold);
      const blocked = ownershipFailure(receiptPath);
      if (blocked !== undefined) return blocked;
      if (options.onStepStart !== undefined) {
        options.onStepStart(step.id);
        const afterNotification = ownershipFailure(receiptPath);
        if (afterNotification !== undefined) return afterNotification;
      }
      mutated = true;
      const result = await superviseMutator(program, [...(step.args ?? [])], {
        cwd: step.cwd ?? options.common,
        env: step.env ?? { LC_ALL: "C", PATH: process.env.PATH ?? "/usr/bin:/bin" },
        lockFds,
        timeoutMs: Math.max(1, stepCap),
        ...(options.groupAlive === undefined ? {} : { groupAlive: options.groupAlive }),
      });
      // Record the outcome of the launched step even if ownership has expired.
      const afterStep = ownershipFailure(receiptPath);
      if (!result.ok) {
        upsertReceipt({
          id: step.id,
          status: "blocked",
          updatedAt: new Date(now()).toISOString(),
          detail: result.timedOut
            ? "step timed out"
            : "exit=" + String(result.exitCode) + " signal=" + String(result.signal),
        });
        if (afterStep !== undefined && !result.groupSurvived) return afterStep;
        return {
          ok: false,
          reason: "release-failed",
          next: options.resourceRetryCommand,
          mutated: true,
          ...(result.groupSurvived ? { batchHalted: true } : {}),
          ...(result.stderrTail !== "" ? { detail: result.stderrTail } : {}),
          receiptPath,
          receipts,
        };
      }
      if (
        !upsertReceipt({
          id: step.id,
          status: "completed",
          updatedAt: new Date(now()).toISOString(),
        })
      ) {
        return {
          ok: false,
          reason: "record-failed",
          next: options.recoveryCommand,
          mutated: true,
          batchHalted: true,
          receiptPath,
          receipts,
        };
      }
      if (afterStep !== undefined) return afterStep;
    } finally {
      if (poolHold !== undefined) await options.admission.release(poolHold);
    }
  }

  return { ok: true, releasedAt: now(), mutated, receiptPath, receipts };
}

export interface ExecuteResourceReleaseWithHookOptions {
  // Synchronous check of the current in-memory orchestration snapshot.
  readonly recheckOwnership?: () => ReturnType<Ownership["inspect"]>;
  readonly common: string;
  readonly target: string;
  readonly admin: string;
  readonly admission: LinuxAdmissionLockProvider;
  readonly hold: AdmissionHold;
  readonly journalDir?: string;
  readonly journalDirCheck?: DirectoryCheckOptions;
  readonly userConfigPath?: string;
  readonly preferenceCommand?: string;
  readonly automatic?: boolean;
  readonly recordDir?: string;
  readonly recordInspectCommand?: string;
  readonly attemptId?: string;
  readonly plan: ClosePlan;
  readonly expectedPlanSha256: string;
  readonly hook: ReleaseHookConfig;
  readonly identity: CheckoutIdentity;
  readonly preserveVolumes: boolean;
  readonly volumeStepIds?: readonly string[];
  readonly outstandingStepIds?: readonly string[];
  readonly ownerRecord: ResourceOwnerRecord | undefined;
  readonly hasLiveOwnership?: (
    record: ResourceOwnerRecord,
    identity: ResolvedCheckoutIdentity,
  ) => boolean | Promise<boolean>;
  readonly commands: Pick<SetupCommands, "releaseRetry" | "inspectResource">;
  readonly runCommand?: ReleaseHookCommandRunner;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly readMountinfo?: () => string;
  readonly releaseBudgetMs?: number;
  readonly monotonic?: () => number;
  readonly now?: () => number;
  readonly retryCommand: string;
  readonly recoveryCommand: string;
}

export type ExecuteResourceReleaseWithHookResult =
  | {
      readonly ok: true;
      readonly status: "released";
      readonly releasedAt: number;
      readonly planSha256: string;
      readonly retainOwnerRecord: false;
      readonly mutated: boolean;
      readonly receiptPath: string;
      readonly receipts: readonly StepReceipt[];
    }
  | {
      readonly ok: true;
      readonly status: "preserved-by-policy";
      readonly releasedAt: number;
      readonly planSha256: string;
      readonly retainOwnerRecord: true;
      readonly nextOwnerStatus: "preserved-by-policy";
      readonly mutated: boolean;
      readonly receiptPath: string;
      readonly receipts: readonly StepReceipt[];
    }
  | {
      readonly ok: false;
      readonly status: "retryable-failure" | "error";
      readonly reason: string;
      readonly next: string;
      readonly planSha256?: string;
      readonly retainOwnerRecord: true;
      readonly mutated: boolean;
      readonly batchHalted?: boolean;
      readonly diagnostic?: string;
      readonly detail?: string;
      readonly receiptPath?: string;
      readonly receipts: readonly StepReceipt[];
      readonly remainingStepIds: readonly string[];
    };

// Additive Step 4 composition for JSON project release hooks: enforces user
// preferences, held admission, record-dir safety, ClosePlan SHA-256 verification,
// durable atomic receipt persistence, and retainOwnerRecord semantics.
export async function executeResourceReleaseWithHook(
  options: ExecuteResourceReleaseWithHookOptions,
): Promise<ExecuteResourceReleaseWithHookResult> {
  const monotonic = options.monotonic ?? (() => performance.now());
  const now = options.now ?? Date.now;
  const releaseBudgetMs = options.releaseBudgetMs ?? defaultReleaseBudgetMs;
  const deadlineMs = monotonic() + releaseBudgetMs;

  // Check user preferences and the global automatic retirement switch.
  const pref = await readUserRetireConfig({
    ...(options.userConfigPath === undefined ? {} : { configPath: options.userConfigPath }),
    ...(options.preferenceCommand === undefined
      ? {}
      : { preferenceCommand: options.preferenceCommand }),
    excludedRoots: [options.target, options.admin, options.common],
  });
  if (pref.status === "disabled") {
    return {
      ok: false,
      status: "error",
      reason: pref.reason,
      next: pref.next,
      retainOwnerRecord: true,
      mutated: false,
      receipts: [],
      remainingStepIds: [],
    };
  }
  if (pref.status === "unknown") {
    return {
      ok: false,
      status: "error",
      reason: pref.reason,
      next: pref.next,
      retainOwnerRecord: true,
      mutated: false,
      detail: pref.detail,
      receipts: [],
      remainingStepIds: [],
    };
  }
  if (options.automatic === true) {
    if (pref.autoRetireEnabled === false) {
      return {
        ok: false,
        status: "error",
        reason: "automatic-retirement-opt-out",
        next: options.retryCommand,
        retainOwnerRecord: true,
        mutated: false,
        receipts: [],
        remainingStepIds: [],
      };
    }
    if (pref.autoRetireEnabled !== true) {
      return {
        ok: false,
        status: "error",
        reason: "unverified-policy",
        next: "swarmready help worktree",
        retainOwnerRecord: true,
        mutated: false,
        receipts: [],
        remainingStepIds: [],
      };
    }
  }
  // Owner record directory safety (WL-unsafe-record-entry — zero override).
  if (options.recordDir !== undefined) {
    const walk = walkRecordDirSafe(options.recordDir, monotonic, deadlineMs);
    if (!walk.ok) {
      return {
        ok: false,
        status: "error",
        reason: "unsafe-record-entry",
        next: options.recordInspectCommand ?? "ls -la " + options.recordDir,
        retainOwnerRecord: true,
        mutated: false,
        detail: walk.detail,
        receipts: [],
        remainingStepIds: [],
      };
    }
  }

  // Validate admission context paths before creating journal or launching hooks.
  if (
    !isValidAbsolutePath(options.common) ||
    !isValidAbsolutePath(options.target) ||
    !isValidAbsolutePath(options.admin)
  ) {
    return {
      ok: false,
      status: "error",
      reason: "resource-ownership-unknown",
      next: options.commands.inspectResource,
      retainOwnerRecord: true,
      mutated: false,
      detail: "admission context paths (common, target, admin) must be valid absolute paths",
      receipts: [],
      remainingStepIds: [],
    };
  }
  const expectedCommon = normalizeAbsolutePath(options.common);
  const expectedTarget = normalizeAbsolutePath(options.target);
  const expectedAdmin = normalizeAbsolutePath(options.admin);
  const commonBytes = utf8PathBytes(expectedCommon);
  const targetBytes = utf8PathBytes(expectedTarget);
  const targetHash = hashPathBytes(targetBytes);

  // Verify ClosePlan SHA-256 digest, target alignment, and step definitions before any journal write or hook launch.
  let actualPlanSha: string;
  try {
    actualPlanSha = computeClosePlanSha256(options.plan);
  } catch {
    return {
      ok: false,
      status: "error",
      reason: "release-plan-invalid",
      next: options.commands.inspectResource,
      retainOwnerRecord: true,
      mutated: false,
      detail: "close-plan step contains an invalid program handle",
      receipts: [],
      remainingStepIds: [],
    };
  }
  if (
    options.expectedPlanSha256 !== actualPlanSha ||
    !isValidAbsolutePath(options.plan.ownerTarget) ||
    options.plan.ownerTarget !== options.target ||
    normalizeAbsolutePath(options.plan.ownerTarget) !== expectedTarget
  ) {
    return {
      ok: false,
      status: "error",
      reason: "release-plan-invalid",
      next: options.commands.inspectResource,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: false,
      detail: "close-plan digest or owner target mismatch",
      receipts: [],
      remainingStepIds: [],
    };
  }
  const knownStepIds = new Set<string>();
  for (const step of options.plan.steps) {
    if (typeof step.id !== "string" || step.id === "" || receiptControlChars.test(step.id)) {
      return {
        ok: false,
        status: "error",
        reason: "release-plan-invalid",
        next: options.commands.inspectResource,
        planSha256: actualPlanSha,
        retainOwnerRecord: true,
        mutated: false,
        detail: "close-plan contains an invalid step id",
        receipts: [],
        remainingStepIds: [],
      };
    }
    if (knownStepIds.has(step.id)) {
      return {
        ok: false,
        status: "error",
        reason: "release-plan-invalid",
        next: options.commands.inspectResource,
        planSha256: actualPlanSha,
        retainOwnerRecord: true,
        mutated: false,
        detail: "close-plan contains duplicate step id " + step.id,
        receipts: [],
        remainingStepIds: [],
      };
    }
    if (step.ownerTarget !== undefined) {
      if (step.ownerTarget === "") {
        return {
          ok: false,
          status: "error",
          reason: "resource-ownership-unknown",
          next: options.commands.inspectResource,
          planSha256: actualPlanSha,
          retainOwnerRecord: true,
          mutated: false,
          detail: "close-plan step " + step.id + " is missing ownerTarget",
          receipts: [],
          remainingStepIds: [],
        };
      }
      if (
        !isValidAbsolutePath(step.ownerTarget) ||
        normalizeAbsolutePath(step.ownerTarget) !== expectedTarget
      ) {
        return {
          ok: false,
          status: "error",
          reason: "release-plan-invalid",
          next: options.commands.inspectResource,
          planSha256: actualPlanSha,
          retainOwnerRecord: true,
          mutated: false,
          detail: "close-plan step " + step.id + " targets a foreign checkout",
          receipts: [],
          remainingStepIds: [],
        };
      }
    }
    knownStepIds.add(step.id);
  }

  // Resolve checkout identity and cross-check both identity and durable ownerRecord
  // against the admitted checkout context (common, target, admin) before creating the journal.
  const resolvedIdentity = resolveCheckoutIdentity(options.identity);
  if (!resolvedIdentity.ok) {
    return {
      ok: false,
      status: "error",
      reason: "resource-ownership-unknown",
      next: options.commands.inspectResource,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: false,
      detail: resolvedIdentity.detail,
      receipts: [],
      remainingStepIds: [],
    };
  }
  const identity = resolvedIdentity.identity;
  if (
    identity.checkoutId !== computeCheckoutId(identity.canonicalTarget, identity.repoCommon) ||
    identity.repoCommon !== expectedCommon ||
    identity.canonicalTarget !== expectedTarget ||
    identity.adminDir !== expectedAdmin
  ) {
    return {
      ok: false,
      status: "error",
      reason: "resource-ownership-unknown",
      next: options.commands.inspectResource,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: false,
      detail: "checkout identity does not match admission context (common, target, admin)",
      receipts: [],
      remainingStepIds: [],
    };
  }
  if (options.ownerRecord === undefined) {
    return {
      ok: false,
      status: "error",
      reason: "resource-ownership-unknown",
      next: options.commands.inspectResource,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: false,
      detail: "missing durable resource owner record for checkout",
      receipts: [],
      remainingStepIds: [],
    };
  }
  const recordValid = validateResourceOwnerRecord(options.ownerRecord);
  if (
    !recordValid.ok ||
    recordValid.record.checkoutId !==
      computeCheckoutId(recordValid.record.canonicalTarget, recordValid.record.repoCommon) ||
    !isRecordOwnedByCheckout(recordValid.record, identity) ||
    normalizeAbsolutePath(recordValid.record.repoCommon) !== expectedCommon ||
    normalizeAbsolutePath(recordValid.record.canonicalTarget) !== expectedTarget ||
    normalizeAbsolutePath(recordValid.record.adminDir) !== expectedAdmin
  ) {
    return {
      ok: false,
      status: "error",
      reason: "resource-ownership-unknown",
      next: options.commands.inspectResource,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: false,
      detail: "resource owner record does not match checkout identity and admission context",
      receipts: [],
      remainingStepIds: [],
    };
  }

  const requiredKeys = [
    pathAdmissionKey(commonBytes, identity.canonicalTarget),
    adminAdmissionKey(commonBytes, identity.adminDir),
  ];
  const verifyAdmission = async (): Promise<boolean> => {
    const { admission, hold } = options;
    try {
      return (
        typeof admission.verifyHeldExclusive === "function" &&
        (await admission.verifyHeld(hold)) === true &&
        (await admission.verifyHeldExclusive(hold, requiredKeys)) === true
      );
    } catch {
      return false;
    }
  };
  if (!(await verifyAdmission())) {
    return {
      ok: false,
      status: "error",
      reason: "admission-lost",
      next: options.retryCommand,
      retainOwnerRecord: true,
      mutated: false,
      receipts: [],
      remainingStepIds: [],
    };
  }

  const beforeJournal = options.recheckOwnership?.();
  if (beforeJournal !== undefined && beforeJournal.state !== "clear") {
    return {
      ok: false,
      status: "error",
      reason: beforeJournal.state + "-orchestration-owner",
      next: beforeJournal.next,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: false,
      receipts: [],
      remainingStepIds: [],
    };
  }

  // Validate durable journal directory and strictly load prior persisted receipts for this attempt.
  const journalBase = options.journalDir ?? defaultJournalDir(options.env);
  if (journalBase === undefined) {
    return {
      ok: false,
      status: "error",
      reason: "record-failed",
      next: options.recoveryCommand,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: false,
      batchHalted: true,
      detail: "journal directory unavailable",
      receipts: [],
      remainingStepIds: [],
    };
  }
  const dirCheck = withExcludedDirs(options.journalDirCheck, [options.target, options.admin]);
  const repoJournalDir = ensureRepoJournalDirectory(journalBase, commonBytes, dirCheck);
  if (!repoJournalDir.ok) {
    return {
      ok: false,
      status: "error",
      reason: "record-failed",
      next: options.recoveryCommand,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: false,
      batchHalted: true,
      detail: repoJournalDir.detail,
      receipts: [],
      remainingStepIds: [],
    };
  }
  const attemptId = options.attemptId ?? randomUUID();
  const receiptPath = join(
    repoJournalDir.canonical,
    "release-" + targetHash + "-" + attemptId + ".json",
  );
  const priorResult = readExistingReceiptsStrict(
    receiptPath,
    targetHash,
    actualPlanSha,
    attemptId,
    knownStepIds,
  );
  if (!priorResult.ok) {
    return {
      ok: false,
      status: "error",
      reason: "record-failed",
      next: options.recoveryCommand,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: false,
      batchHalted: true,
      detail: "existing release receipt is unreadable or corrupt",
      receiptPath,
      receipts: [],
      remainingStepIds: [],
    };
  }
  const prior = priorResult.steps;
  const priorExisted = priorResult.existed;
  const priorById = new Map<string, StepReceipt>();
  for (const item of prior) {
    priorById.set(item.id, item);
  }
  const pendingStepIds: string[] = [];
  for (const step of options.plan.steps) {
    if (
      step.preserveByPolicy === true ||
      (options.preserveVolumes && options.volumeStepIds?.includes(step.id) === true)
    )
      continue;
    const prevStatus = priorById.get(step.id)?.status;
    if (prevStatus === "completed") continue;
    if (options.preserveVolumes && prevStatus === "preserved by policy") continue;
    pendingStepIds.push(step.id);
  }

  const ownershipFailure = (
    mutated: boolean,
    receipts: readonly StepReceipt[],
    remainingStepIds: readonly string[],
  ): ExecuteResourceReleaseWithHookResult | undefined => {
    const owned = options.recheckOwnership?.();
    if (owned === undefined || owned.state === "clear") return undefined;
    return {
      ok: false,
      status: "error",
      reason: owned.state + "-orchestration-owner",
      next: owned.next,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated,
      receiptPath,
      receipts,
      remainingStepIds,
    };
  };

  // Recheck held admission and remaining D_release budget before entering ownership check / hook execution.
  if (!(await verifyAdmission())) {
    return {
      ok: false,
      status: "error",
      reason: "admission-lost",
      next: options.retryCommand,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: false,
      receiptPath,
      receipts: prior,
      remainingStepIds: [],
    };
  }
  if (!(deadlineMs - monotonic() > 0)) {
    return {
      ok: false,
      status: "retryable-failure",
      reason: "release-failed",
      next: options.commands.releaseRetry,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: false,
      detail: "D_release deadline exceeded",
      receiptPath,
      receipts: prior,
      remainingStepIds: pendingStepIds,
    };
  }

  const launchState = {
    admissionLostBeforeLaunch: false,
    budgetExhaustedBeforeLaunch: false,
    initialRecordFailed: false,
    initialReceiptWritten: false,
    beforeSpawnCalled: false,
    hookLaunched: false,
  };
  let blockedLaunch: ExecuteResourceReleaseWithHookResult | undefined;
  let launchDeadlineMs = deadlineMs;

  const wrappedHasLiveOwnership =
    options.hasLiveOwnership === undefined
      ? undefined
      : async (
          record: ResourceOwnerRecord,
          resolvedCheckout: ResolvedCheckoutIdentity,
        ): Promise<boolean> => {
          const live = (await options.hasLiveOwnership?.(record, resolvedCheckout)) === true;
          if (!live) return false;
          if (!(await verifyAdmission())) {
            launchState.admissionLostBeforeLaunch = true;
            return false;
          }
          return true;
        };

  const beforeSpawn = async (): Promise<boolean> => {
    launchState.beforeSpawnCalled = true;
    if (!(await verifyAdmission())) {
      launchState.admissionLostBeforeLaunch = true;
      return false;
    }
    if (!(Math.min(deadlineMs, launchDeadlineMs) - monotonic() > 0)) {
      launchState.budgetExhaustedBeforeLaunch = true;
      return false;
    }
    return true;
  };

  // The runner awaits beforeSpawn. Gate both the receipt and actual dispatch
  // synchronously in the supervisor callback, after that await.
  const supervise: typeof superviseProcess = (...args) => {
    blockedLaunch = ownershipFailure(false, prior, pendingStepIds);
    if (blockedLaunch !== undefined) return Promise.resolve(undefined);
    if (!priorExisted && !launchState.initialReceiptWritten) {
      if (
        !writeReceiptAtomic(repoJournalDir.canonical, receiptPath, {
          schema: 1,
          attemptId,
          targetHash,
          planSha256: actualPlanSha,
          steps: prior,
        })
      ) {
        launchState.initialRecordFailed = true;
        return Promise.resolve(undefined);
      }
      launchState.initialReceiptWritten = true;
      blockedLaunch = ownershipFailure(false, prior, pendingStepIds);
      if (blockedLaunch !== undefined) return Promise.resolve(undefined);
    }
    launchState.hookLaunched = true;
    return superviseProcess(...args);
  };

  const baseRunCommand = options.runCommand ?? defaultRunReleaseHookCommand;
  const wrappedRunCommand: ReleaseHookCommandRunner = async (ctx) => {
    if (!(await verifyAdmission())) {
      launchState.admissionLostBeforeLaunch = true;
      return { ok: false, detail: "admission lost before hook launch" };
    }
    const launchStart = monotonic();
    const remainingBeforeLaunch = deadlineMs - launchStart;
    if (!(remainingBeforeLaunch > 0)) {
      launchState.budgetExhaustedBeforeLaunch = true;
      return {
        ok: false,
        timedOut: true,
        detail: "D_release deadline exceeded before hook launch",
      };
    }
    const launchTimeoutMs = Math.min(ctx.timeoutMs, Math.max(1, Math.floor(remainingBeforeLaunch)));
    launchDeadlineMs = Math.min(deadlineMs, launchStart + launchTimeoutMs);
    blockedLaunch = ownershipFailure(false, prior, pendingStepIds);
    if (blockedLaunch !== undefined) return { ok: false, detail: "ownership is not clear" };
    const result = await baseRunCommand({
      ...ctx,
      timeoutMs: launchTimeoutMs,
      deadlineMs,
      supervise,
    });
    if (!launchState.beforeSpawnCalled && result.ok) {
      launchState.hookLaunched = true;
    }
    return result;
  };

  const hookResult = await executeReleaseHook({
    hook: options.hook,
    plan: options.plan,
    expectedPlanSha256: actualPlanSha,
    identity: options.identity,
    preserveVolumes: options.preserveVolumes,
    ...(options.volumeStepIds === undefined ? {} : { volumeStepIds: options.volumeStepIds }),
    priorReceipts: prior,
    ...(options.outstandingStepIds === undefined
      ? {}
      : { outstandingStepIds: options.outstandingStepIds }),
    ownerRecord: options.ownerRecord,
    ...(wrappedHasLiveOwnership === undefined ? {} : { hasLiveOwnership: wrappedHasLiveOwnership }),
    commands: options.commands,
    runCommand: wrappedRunCommand,
    beforeSpawn,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
    deadlineMs,
    monotonic,
    now: () => new Date(now()),
    ...(options.readMountinfo === undefined ? {} : { readMountinfo: options.readMountinfo }),
  });

  if (blockedLaunch !== undefined) return blockedLaunch;
  if (launchState.admissionLostBeforeLaunch) {
    return {
      ok: false,
      status: "error",
      reason: "admission-lost",
      next: options.retryCommand,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: false,
      receiptPath,
      receipts: prior,
      remainingStepIds: pendingStepIds,
    };
  }
  if (launchState.budgetExhaustedBeforeLaunch) {
    return {
      ok: false,
      status: "retryable-failure",
      reason: "release-failed",
      next: options.commands.releaseRetry,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: false,
      detail: "D_release deadline exceeded",
      receiptPath,
      receipts: prior,
      remainingStepIds: [...hookResult.remainingStepIds],
    };
  }
  if (launchState.initialRecordFailed) {
    return {
      ok: false,
      status: "error",
      reason: "record-failed",
      next: options.recoveryCommand,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: false,
      batchHalted: true,
      detail: "failed to persist initial release receipt",
      receiptPath,
      receipts: prior,
      remainingStepIds: [...hookResult.remainingStepIds],
    };
  }

  // Verify admission is still held before persisting ANY outcome (including partial failures).
  if (!(await verifyAdmission())) {
    return {
      ok: false,
      status: "error",
      reason: "admission-lost",
      next: options.retryCommand,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: hookResult.mutated,
      receiptPath,
      receipts: prior,
      remainingStepIds: [...hookResult.remainingStepIds],
    };
  }

  // Persist merged non-regressing step receipts durably before returning.
  const protectedPreservedStepIds = new Set<string>();
  for (const step of options.plan.steps) {
    if (
      step.preserveByPolicy === true ||
      (options.preserveVolumes && options.volumeStepIds?.includes(step.id) === true)
    )
      protectedPreservedStepIds.add(step.id);
  }
  if (options.preserveVolumes) {
    for (const receipt of prior) {
      if (receipt.status === "preserved by policy") protectedPreservedStepIds.add(receipt.id);
    }
    for (const receipt of hookResult.stepReceipts) {
      if (receipt.status === "preserved by policy") protectedPreservedStepIds.add(receipt.id);
    }
  }
  const persistedReceipts = mergeStepReceipts(prior, hookResult.stepReceipts, {
    protectedPreservedStepIds,
  });

  const shouldPersist =
    hookResult.ok || (launchState.hookLaunched && hookResult.status === "retryable-failure");
  if (shouldPersist) {
    // Receipts for dispatched effects remain durable even when ownership expires.
    // A zero-step completion has no such effect to record.
    const blocked = ownershipFailure(hookResult.mutated, prior, pendingStepIds);
    if (blocked !== undefined && !launchState.hookLaunched) return blocked;

    if (
      !writeReceiptAtomic(repoJournalDir.canonical, receiptPath, {
        schema: 1,
        attemptId,
        targetHash,
        planSha256: actualPlanSha,
        steps: [...persistedReceipts],
      })
    ) {
      return {
        ok: false,
        status: "error",
        reason: "record-failed",
        next: options.recoveryCommand,
        planSha256: actualPlanSha,
        retainOwnerRecord: true,
        mutated: hookResult.mutated,
        batchHalted: true,
        detail: "failed to persist release step receipts",
        receiptPath,
        receipts: persistedReceipts,
        remainingStepIds: [...hookResult.remainingStepIds],
      };
    }
  }

  // Final admission verification after persistence before authorizing owner record release or preserved completion.
  if (hookResult.ok && !(await verifyAdmission())) {
    return {
      ok: false,
      status: "error",
      reason: "admission-lost",
      next: options.retryCommand,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: hookResult.mutated,
      receiptPath,
      receipts: persistedReceipts,
      remainingStepIds: [],
    };
  }

  const beforeOwnerChange = ownershipFailure(
    hookResult.mutated,
    persistedReceipts,
    hookResult.remainingStepIds,
  );
  if (beforeOwnerChange !== undefined) return beforeOwnerChange;

  if (hookResult.ok) {
    if (hookResult.status === "released") {
      return {
        ok: true,
        status: "released",
        releasedAt: now(),
        planSha256: actualPlanSha,
        retainOwnerRecord: false,
        mutated: hookResult.mutated,
        receiptPath,
        receipts: persistedReceipts,
      };
    }
    return {
      ok: true,
      status: "preserved-by-policy",
      releasedAt: now(),
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      nextOwnerStatus: "preserved-by-policy",
      mutated: hookResult.mutated,
      receiptPath,
      receipts: persistedReceipts,
    };
  }

  if (hookResult.status === "retryable-failure") {
    return {
      ok: false,
      status: "retryable-failure",
      reason: hookResult.reason,
      next: hookResult.retryCommand,
      planSha256: actualPlanSha,
      retainOwnerRecord: true,
      mutated: hookResult.mutated,
      diagnostic: hookResult.diagnostic,
      receiptPath,
      receipts: persistedReceipts,
      remainingStepIds: hookResult.remainingStepIds,
    };
  }

  return {
    ok: false,
    status: "error",
    reason: hookResult.reason,
    next: hookResult.nextCommand,
    ...(hookResult.planSha256 === undefined ? {} : { planSha256: hookResult.planSha256 }),
    retainOwnerRecord: true,
    mutated: hookResult.mutated,
    diagnostic: hookResult.diagnostic,
    receiptPath,
    receipts: persistedReceipts,
    remainingStepIds: hookResult.remainingStepIds,
  };
}
