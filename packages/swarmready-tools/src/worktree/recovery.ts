import { basename } from "node:path";

import { shellQuote } from "../shared/output.ts";
import {
  adminAdmissionKey,
  pathAdmissionKey,
  probeAdmissionHeld,
  type AdmissionProbeResult,
} from "./admission.ts";
import {
  outsideCanonicalTarget,
  outsideCheckoutAdmin,
  outsideLstatBatch,
  type CanonicalTargetResult,
  type CheckoutAdminResult,
  type PathStatResult,
} from "./git.ts";
import {
  builtInRecoveryCommand,
  commitTerminalRecord,
  defaultJournalDir,
  dispatchRecordPath,
  displayPathBytes,
  findMatchingTerminalForAttempt,
  generationCompletedPath,
  hashPathBytes,
  hexToPathBytes,
  latin1PathBytes,
  listDispatchFiles,
  readDispatchRecord,
  readTerminalRecord,
  removeDispatchFile,
  terminalRecordPath,
  utf8PathBytes,
  verifyRepoJournalDirectory,
  type CheckoutPins,
  type DispatchRecord,
  type InodePin,
  type JournalFileProblem,
  type RecoveryBranchKey,
} from "./journal.ts";
import type { DirectoryCheckOptions } from "./lock-dir.ts";
import type {
  AdmissionHold,
  AdmissionKey,
  AdmissionLockProvider,
  StallWitnessProvider,
} from "./platform.ts";
import type { Registration } from "./registrations.ts";
import { repoWitnessScope } from "./stall-witness.ts";
import { noopStallWitness } from "./witness-context.ts";

export type LstatBatchFn = (paths: readonly Buffer[]) => Promise<readonly PathStatResult[]>;
export type CanonicalTargetFn = (rawTarget: Buffer) => Promise<CanonicalTargetResult>;
export type CheckoutAdminFn = (canonicalTarget: Buffer) => Promise<CheckoutAdminResult>;
export type AdmissionProbeFn = (keys: readonly AdmissionKey[]) => Promise<AdmissionProbeResult>;

const gitSuffix = Buffer.from("/.git", "utf8");

export function gitFileBytes(canonicalTargetBytes: Buffer): Buffer {
  if (canonicalTargetBytes.length === 1 && canonicalTargetBytes[0] === 0x2f) return gitSuffix;
  return Buffer.concat([canonicalTargetBytes, gitSuffix]);
}

function listCommand(repo: string): string {
  return "git -C " + shellQuote(repo) + " worktree list --porcelain";
}

interface RecoveryRetry {
  readonly repo: string;
  readonly singlePathRetry?: (path: string) => string;
}

function singlePathRetryCommand(
  { repo, singlePathRetry }: RecoveryRetry,
  canonicalTargetBytes: Buffer,
): string {
  const target = displayPathBytes(canonicalTargetBytes);
  if (!target.valid) return listCommand(repo);
  if (singlePathRetry !== undefined) return singlePathRetry(target.display);
  return (
    "swarmready worktree retire --repo-dir " +
    shellQuote(repo) +
    " --apply --path " +
    shellQuote(target.display) +
    " --json"
  );
}

function sameInodePin(stat: PathStatResult, pin: InodePin): boolean {
  return (
    stat.status === "present" &&
    stat.dev === pin.dev &&
    stat.ino === pin.ino &&
    stat.birthtimeNs === pin.birthtimeNs
  );
}

function pinMatches(stat: PathStatResult, pin: InodePin, kind: "dir" | "file"): boolean {
  return stat.status === "present" && stat.kind === kind && sameInodePin(stat, pin);
}

export function pinsEqual(a: CheckoutPins, b: CheckoutPins): boolean {
  return (
    a.target.dev === b.target.dev &&
    a.target.ino === b.target.ino &&
    a.target.birthtimeNs === b.target.birthtimeNs &&
    a.gitFile.dev === b.gitFile.dev &&
    a.gitFile.ino === b.gitFile.ino &&
    a.gitFile.birthtimeNs === b.gitFile.birthtimeNs &&
    a.admin.dev === b.admin.dev &&
    a.admin.ino === b.admin.ino &&
    a.admin.birthtimeNs === b.admin.birthtimeNs
  );
}

// Capture (dev, ino, birthtimeNs) pins for (target, .git, admin) inside a
// bounded, witnessed helper (F1, F25, O19).
export async function captureCheckoutPins(
  canonicalTargetBytes: Buffer,
  canonicalAdminBytes: Buffer,
  options: {
    readonly commonBytes?: Buffer;
    readonly witness?: StallWitnessProvider;
    readonly lstatBatch?: LstatBatchFn;
  } = {},
): Promise<
  | { readonly ok: true; readonly pins: CheckoutPins }
  | {
      readonly ok: false;
      readonly reason: "inspection-timeout" | "checkout-changed" | "missing-admin";
    }
> {
  const lstat = options.lstatBatch ?? ((paths) => outsideLstatBatch(paths));
  const paths = [canonicalTargetBytes, gitFileBytes(canonicalTargetBytes), canonicalAdminBytes];
  let stats: readonly PathStatResult[];
  try {
    stats =
      options.witness !== undefined && options.commonBytes !== undefined
        ? await options.witness.wrapHelper(repoWitnessScope(options.commonBytes), () =>
            lstat(paths),
          )
        : await lstat(paths);
  } catch {
    return { ok: false, reason: "inspection-timeout" };
  }
  const [targetStat, gitStat, adminStat] = stats;
  if (targetStat === undefined || gitStat === undefined || adminStat === undefined)
    return { ok: false, reason: "inspection-timeout" };
  if (targetStat.status === "present" && adminStat.status === "missing")
    return { ok: false, reason: "missing-admin" };
  if (
    targetStat.status !== "present" ||
    targetStat.kind !== "dir" ||
    gitStat.status !== "present" ||
    gitStat.kind !== "file" ||
    adminStat.status !== "present" ||
    adminStat.kind !== "dir"
  )
    return { ok: false, reason: "checkout-changed" };
  return {
    ok: true,
    pins: {
      target: {
        dev: targetStat.dev,
        ino: targetStat.ino,
        birthtimeNs: targetStat.birthtimeNs,
      },
      gitFile: {
        dev: gitStat.dev,
        ino: gitStat.ino,
        birthtimeNs: gitStat.birthtimeNs,
      },
      admin: {
        dev: adminStat.dev,
        ino: adminStat.ino,
        birthtimeNs: adminStat.birthtimeNs,
      },
    },
  };
}

export interface DispatchClassificationInput {
  readonly record: DispatchRecord;
  readonly registered: boolean;
  readonly targetStat: PathStatResult;
  readonly gitFileStat: PathStatResult;
  readonly recordedAdminStat: PathStatResult;
  readonly liveAdminMatchesRecorded: boolean;
  readonly liveAdminStat?: PathStatResult;
}

export type DispatchClassification =
  | { readonly branch: 1; readonly outcome: "aborted"; readonly detail: string }
  | { readonly branch: 2; readonly outcome: "completed"; readonly detail: string }
  | { readonly branch: 3; readonly outcome: "recovery-required"; readonly detail: string }
  | { readonly branch: "superseded"; readonly outcome: "superseded"; readonly detail: string }
  | { readonly branch: 4; readonly outcome: "recovery-required"; readonly detail: string };

// Step 2.5 B13 four-branch state machine plus F27 superseded outcome.
// Pure deterministic classifier shared by Step 2.5 reconciliation, Step 1.5
// unfiltered/inventory classification (F24), and Step 7.2 post-failure checks.
export function classifyDispatchState(input: DispatchClassificationInput): DispatchClassification {
  const {
    record,
    registered,
    targetStat,
    gitFileStat,
    recordedAdminStat,
    liveAdminMatchesRecorded,
    liveAdminStat,
  } = input;

  // Branch 1: registration present AND live (target, .git, admin) pins equal
  // the dispatch marker's pins.
  if (
    registered &&
    liveAdminMatchesRecorded &&
    pinMatches(targetStat, record.pins.target, "dir") &&
    pinMatches(gitFileStat, record.pins.gitFile, "file") &&
    pinMatches(recordedAdminStat, record.pins.admin, "dir")
  ) {
    return {
      branch: 1,
      outcome: "aborted",
      detail: "Checkout registration and (target, .git, admin) pins match the dispatch record.",
    };
  }

  // Branch 2 (F27): registration absent, target ENOENT, admin ENOENT.
  // Local branch ref is NOT required so a later branch deletion never wedges.
  if (!registered && targetStat.status === "missing" && recordedAdminStat.status === "missing") {
    return {
      branch: 2,
      outcome: "completed",
      detail: "Registration, target directory, and admin directory are all absent.",
    };
  }

  // Branch 3 (B12): registration absent AND target exists on disk (orphan).
  if (!registered && targetStat.status === "present") {
    return {
      branch: 3,
      outcome: "recovery-required",
      detail: "Registration is absent while target directory still exists on disk.",
    };
  }

  // Superseded (F27): a new registered linked checkout now occupies the path,
  // none of the old (target, .git, admin) inodes remain, and the live admin
  // directory itself is confirmed present as a directory with a fresh inode.
  const oldAdminGone =
    recordedAdminStat.status === "missing" ||
    (recordedAdminStat.status === "present" && !sameInodePin(recordedAdminStat, record.pins.admin));
  const effectiveLiveAdminStat = liveAdminMatchesRecorded ? recordedAdminStat : liveAdminStat;
  const liveAdminFresh =
    effectiveLiveAdminStat !== undefined &&
    effectiveLiveAdminStat.status === "present" &&
    effectiveLiveAdminStat.kind === "dir" &&
    !sameInodePin(effectiveLiveAdminStat, record.pins.admin);
  if (
    registered &&
    targetStat.status === "present" &&
    targetStat.kind === "dir" &&
    !sameInodePin(targetStat, record.pins.target) &&
    gitFileStat.status === "present" &&
    gitFileStat.kind === "file" &&
    !sameInodePin(gitFileStat, record.pins.gitFile) &&
    oldAdminGone &&
    liveAdminFresh
  ) {
    return {
      branch: "superseded",
      outcome: "superseded",
      detail: "Previous checkout inodes are gone and a new registered checkout occupies the path.",
    };
  }

  // Branch 4: everything else (changed/broken pins with surviving old inode,
  // missing .git, prunable registration, lingering admin without registration,
  // or unreadable/stat error).
  return {
    branch: 4,
    outcome: "recovery-required",
    detail: "Checkout state does not match a clean intact, completed, or superseded outcome.",
  };
}

function recoveryCommandForRecord(
  journalPath: string,
  branch: RecoveryBranchKey,
  record: DispatchRecord | undefined,
  configuredH?: string,
  problem?: JournalFileProblem,
): string {
  const targetBytes = record === undefined ? undefined : hexToPathBytes(record.canonicalTargetHex);
  const decoded = targetBytes === undefined ? undefined : displayPathBytes(targetBytes);
  return builtInRecoveryCommand({
    journalPath,
    branch,
    ...(decoded?.valid === true ? { targetPath: decoded.display, targetUtf8Valid: true } : {}),
    ...(decoded?.valid === false ? { targetUtf8Valid: false } : {}),
    ...(problem === undefined ? {} : { problem }),
    ...(configuredH === undefined ? {} : { configuredH }),
  });
}

function branchKeyForNumber(branch: 1 | 2 | 3 | 4 | "superseded"): RecoveryBranchKey {
  if (branch === 1) return "branch1";
  if (branch === 2) return "branch2";
  if (branch === 3) return "branch3";
  if (branch === 4) return "branch4";
  return "superseded";
}

export interface ExplicitOrphanCheckOptions extends RecoveryRetry {
  readonly commonBytes: Buffer;
  readonly rawTargetBytes: Buffer;
  readonly journalDir?: string;
  readonly configuredH?: string;
  readonly requestedGeneration?: string;
  readonly dirCheck?: DirectoryCheckOptions;
  readonly witness?: StallWitnessProvider;
  readonly canonicalizeTarget?: CanonicalTargetFn;
  readonly lstatBatch?: LstatBatchFn;
}

export type ExplicitOrphanCheckResult =
  | {
      readonly outcome: "registration-missing";
      readonly verdict: "keep";
      readonly reason: "registration-missing";
      readonly next: string;
      readonly exitCode: 0;
    }
  | {
      readonly outcome: "already-retired";
      readonly verdict: "already-retired";
      readonly reason: "already-retired";
      readonly next: string;
      readonly exitCode: 0;
    }
  | {
      readonly outcome: "admit-for-reconciliation";
      readonly canonicalTargetBytes: Buffer;
      readonly canonicalAdminBytes: Buffer;
      readonly record: DispatchRecord;
      readonly journalPath: string;
    }
  | {
      readonly outcome: "recovery-required";
      readonly branch: 3 | 4 | "invalidJournal";
      readonly verdict: "keep";
      readonly reason: "recovery-required";
      readonly next: string;
      readonly exitCode: 1;
      readonly journalPath: string;
      readonly record?: DispatchRecord;
      readonly detail: string;
    }
  | {
      readonly outcome: "inspection-timeout";
      readonly verdict: "keep";
      readonly reason: "inspection-timeout";
      readonly next: string;
      readonly exitCode: 0;
    }
  | {
      readonly outcome: "record-failed";
      readonly verdict: "keep";
      readonly reason: "record-failed";
      readonly next: string;
      readonly exitCode: 1;
      readonly detail: string;
    };

// Step 1.5 explicit --path orphan journal check (B12, F22, F23, F25, F26, O19, O20).
// Runs read-only BEFORE returning registration-missing when --path is absent
// from worktree list.
export async function checkExplicitOrphanJournal(
  options: ExplicitOrphanCheckOptions,
): Promise<ExplicitOrphanCheckResult> {
  const L = listCommand(options.repo);
  const witness = options.witness ?? noopStallWitness;
  const repoScope = repoWitnessScope(options.commonBytes);
  const canonicalize = options.canonicalizeTarget ?? ((raw) => outsideCanonicalTarget(raw));
  const lstat = options.lstatBatch ?? ((paths) => outsideLstatBatch(paths));

  // F22 + F23 + F25: canonicalize target (using realpath(dirname) + basename on
  // ENOENT) inside a bounded, witnessed helper.
  let canonical: CanonicalTargetResult;
  try {
    canonical = await witness.wrapHelper(repoScope, () => canonicalize(options.rawTargetBytes));
  } catch {
    return {
      outcome: "inspection-timeout",
      verdict: "keep",
      reason: "inspection-timeout",
      next: singlePathRetryCommand(options, options.rawTargetBytes),
      exitCode: 0,
    };
  }
  if (!canonical.ok) {
    return {
      outcome: "registration-missing",
      verdict: "keep",
      reason: "registration-missing",
      next: L,
      exitCode: 0,
    };
  }

  const canonicalTargetBytes = canonical.canonical;
  const R = singlePathRetryCommand(options, canonicalTargetBytes);
  const journalRoot = options.journalDir ?? defaultJournalDir();
  if (journalRoot === undefined) {
    return {
      outcome: "record-failed",
      verdict: "keep",
      reason: "record-failed",
      next: "Set XDG_STATE_HOME to an owned 0700 directory on a local filesystem outside /tmp.",
      exitCode: 1,
      detail: "Cannot determine journal directory without XDG_STATE_HOME or HOME.",
    };
  }

  const dirCheck = verifyRepoJournalDirectory(journalRoot, options.commonBytes, options.dirCheck);
  if (!dirCheck.ok) {
    if (dirCheck.code === "missing") {
      return {
        outcome: "registration-missing",
        verdict: "keep",
        reason: "registration-missing",
        next: L,
        exitCode: 0,
      };
    }
    return {
      outcome: "record-failed",
      verdict: "keep",
      reason: "record-failed",
      next: dirCheck.next,
      exitCode: 1,
      detail: dirCheck.detail,
    };
  }

  const commonHash = hashPathBytes(options.commonBytes);
  const targetHash = hashPathBytes(canonicalTargetBytes);
  const journalPath = dispatchRecordPath(journalRoot, options.commonBytes, canonicalTargetBytes);
  const readOpts = {
    ...(options.dirCheck?.euid === undefined ? {} : { euid: options.dirCheck.euid }),
    expectedCommonHash: commonHash,
    expectedTargetHash: targetHash,
  };
  const dispatch = readDispatchRecord(journalPath, readOpts);

  if (dispatch.status === "invalid") {
    return {
      outcome: "recovery-required",
      branch: "invalidJournal",
      verdict: "keep",
      reason: "recovery-required",
      next: recoveryCommandForRecord(
        journalPath,
        "invalidJournal",
        undefined,
        options.configuredH,
        dispatch.problem,
      ),
      exitCode: 1,
      journalPath,
      detail: dispatch.detail,
    };
  }

  if (dispatch.status === "missing") {
    if (options.requestedGeneration !== undefined) {
      const genPath = generationCompletedPath(
        journalRoot,
        options.commonBytes,
        options.requestedGeneration,
      );
      const genRead = readTerminalRecord(genPath, "completed", {
        ...(options.dirCheck?.euid === undefined ? {} : { euid: options.dirCheck.euid }),
        expectedCommonHash: commonHash,
      });
      if (genRead.status === "invalid") {
        return {
          outcome: "recovery-required",
          branch: "invalidJournal",
          verdict: "keep",
          reason: "recovery-required",
          next: recoveryCommandForRecord(
            genPath,
            "invalidJournal",
            undefined,
            options.configuredH,
            genRead.problem,
          ),
          exitCode: 1,
          journalPath: genPath,
          detail: genRead.detail,
        };
      }
      if (genRead.status === "ok" && genRead.record.generation === options.requestedGeneration) {
        return {
          outcome: "already-retired",
          verdict: "already-retired",
          reason: "already-retired",
          next: L,
          exitCode: 0,
        };
      }
      const completedPath = terminalRecordPath(
        journalRoot,
        options.commonBytes,
        canonicalTargetBytes,
        "completed",
      );
      const completedRead = readTerminalRecord(completedPath, "completed", readOpts);
      if (completedRead.status === "invalid") {
        return {
          outcome: "recovery-required",
          branch: "invalidJournal",
          verdict: "keep",
          reason: "recovery-required",
          next: recoveryCommandForRecord(
            completedPath,
            "invalidJournal",
            undefined,
            options.configuredH,
            completedRead.problem,
          ),
          exitCode: 1,
          journalPath: completedPath,
          detail: completedRead.detail,
        };
      }
      if (
        completedRead.status === "ok" &&
        completedRead.record.generation === options.requestedGeneration
      ) {
        return {
          outcome: "already-retired",
          verdict: "already-retired",
          reason: "already-retired",
          next: L,
          exitCode: 0,
        };
      }
    }
    return {
      outcome: "registration-missing",
      verdict: "keep",
      reason: "registration-missing",
      next: L,
      exitCode: 0,
    };
  }

  const record = dispatch.record;
  const adminBytes = hexToPathBytes(record.canonicalAdminHex);
  if (adminBytes === undefined) {
    return {
      outcome: "recovery-required",
      branch: "invalidJournal",
      verdict: "keep",
      reason: "recovery-required",
      next: recoveryCommandForRecord(
        journalPath,
        "invalidJournal",
        record,
        options.configuredH,
        "corrupt",
      ),
      exitCode: 1,
      journalPath,
      record,
      detail: "Dispatch record contains invalid admin path bytes.",
    };
  }

  // Crash window: if a matching completed record for this exact attemptId
  // already exists, hand off to Step 2 admission to finalize cleanup.
  const matching = findMatchingTerminalForAttempt(
    dirCheck.canonical,
    commonHash,
    targetHash,
    record.attemptId,
    options.dirCheck?.euid === undefined ? {} : { euid: options.dirCheck.euid },
  );
  if (matching?.status === "completed") {
    return {
      outcome: "admit-for-reconciliation",
      canonicalTargetBytes,
      canonicalAdminBytes: adminBytes,
      record,
      journalPath,
    };
  }

  // F25: check target existence via bounded, witnessed lstat helper.
  let stats: readonly PathStatResult[];
  try {
    stats = await witness.wrapHelper(repoScope, () => lstat([canonicalTargetBytes]));
  } catch {
    return {
      outcome: "inspection-timeout",
      verdict: "keep",
      reason: "inspection-timeout",
      next: R,
      exitCode: 0,
    };
  }
  const targetStat = stats[0];
  if (targetStat === undefined) {
    return {
      outcome: "inspection-timeout",
      verdict: "keep",
      reason: "inspection-timeout",
      next: R,
      exitCode: 0,
    };
  }
  if (targetStat.status === "present") {
    return {
      outcome: "recovery-required",
      branch: 3,
      verdict: "keep",
      reason: "recovery-required",
      next: recoveryCommandForRecord(journalPath, "branch3", record, options.configuredH),
      exitCode: 1,
      journalPath,
      record,
      detail: "Unresolved remove-dispatched record exists and target directory remains on disk.",
    };
  }
  if (targetStat.status === "missing") {
    return {
      outcome: "admit-for-reconciliation",
      canonicalTargetBytes,
      canonicalAdminBytes: adminBytes,
      record,
      journalPath,
    };
  }
  return {
    outcome: "recovery-required",
    branch: 4,
    verdict: "keep",
    reason: "recovery-required",
    next: recoveryCommandForRecord(journalPath, "branch4", record, options.configuredH),
    exitCode: 1,
    journalPath,
    record,
    detail: "Failed to stat target directory (" + targetStat.code + ") with unresolved dispatch.",
  };
}

export interface ReconcileUnderAdmissionOptions extends RecoveryRetry {
  readonly commonBytes: Buffer;
  readonly canonicalTargetBytes: Buffer;
  readonly registered: boolean;
  readonly liveAdminBytes?: Buffer;
  readonly step1Pins?: CheckoutPins;
  readonly requestedGeneration?: string;
  readonly admission: AdmissionLockProvider;
  readonly hold: AdmissionHold;
  readonly journalDir?: string;
  readonly configuredH?: string;
  readonly dirCheck?: DirectoryCheckOptions;
  readonly witness?: StallWitnessProvider;
  readonly lstatBatch?: LstatBatchFn;
  readonly resolvedAt?: string;
}

export type ReconcileResult =
  | {
      readonly outcome: "aborted";
      readonly branch: 1;
      readonly action: "continue-live";
      readonly exitCode: 0;
      readonly terminalPath: string;
      readonly detail: string;
    }
  | {
      readonly outcome: "completed";
      readonly branch: 2;
      readonly verdict: "already-retired";
      readonly reason: "already-retired";
      readonly next: string;
      readonly exitCode: 0;
      readonly terminalPath: string;
      readonly detail: string;
    }
  | {
      readonly outcome: "superseded";
      readonly branch: "superseded";
      readonly action: "continue-live";
      readonly exitCode: 0;
      readonly terminalPath: string;
      readonly detail: string;
    }
  | {
      readonly outcome: "superseded";
      readonly branch: "superseded";
      readonly action: "stop";
      readonly verdict: "keep";
      readonly reason: "checkout-changed";
      readonly next: string;
      readonly exitCode: 0;
      readonly terminalPath: string;
      readonly detail: string;
    }
  | {
      readonly outcome: "already-retired";
      readonly verdict: "already-retired";
      readonly reason: "already-retired";
      readonly next: string;
      readonly exitCode: 0;
    }
  | {
      readonly outcome: "clear";
      readonly action: "continue-live";
      readonly exitCode: 0;
    }
  | {
      readonly outcome: "checkout-changed";
      readonly verdict: "keep";
      readonly reason: "checkout-changed";
      readonly next: string;
      readonly exitCode: 0;
    }
  | {
      readonly outcome: "registration-missing";
      readonly verdict: "keep";
      readonly reason: "registration-missing";
      readonly next: string;
      readonly exitCode: 0;
    }
  | {
      readonly outcome: "admission-lost";
      readonly verdict: "keep";
      readonly reason: "admission-lost";
      readonly next: string;
      readonly exitCode: 0;
    }
  | {
      readonly outcome: "inspection-timeout";
      readonly verdict: "keep";
      readonly reason: "inspection-timeout";
      readonly next: string;
      readonly exitCode: 0;
    }
  | {
      readonly outcome: "recovery-required";
      readonly branch: 3 | 4 | "invalidJournal" | "missingAdmin";
      readonly verdict: "keep";
      readonly reason: "recovery-required";
      readonly next: string;
      readonly exitCode: 1;
      readonly journalPath: string;
      readonly detail: string;
    }
  | {
      readonly outcome: "record-failed";
      readonly verdict: "keep";
      readonly reason: "record-failed";
      readonly next: string;
      readonly exitCode: 1;
      readonly detail: string;
    };

// Step 2.5 journal reconciliation and B13 4-branch + F27 superseded state machine.
// Must run while holding Step 2 admission on [pathLockFd, adminLockFd].
export async function reconcileJournalUnderAdmission(
  options: ReconcileUnderAdmissionOptions,
): Promise<ReconcileResult> {
  const L = listCommand(options.repo);
  const R = singlePathRetryCommand(options, options.canonicalTargetBytes);
  const witness = options.witness ?? noopStallWitness;
  const repoScope = repoWitnessScope(options.commonBytes);
  const lstat = options.lstatBatch ?? ((paths) => outsideLstatBatch(paths));

  // F12: prove admission is still held before reconciling or mutating journal state.
  if (!(await options.admission.verifyHeld(options.hold))) {
    return {
      outcome: "admission-lost",
      verdict: "keep",
      reason: "admission-lost",
      next: R,
      exitCode: 0,
    };
  }

  const journalRoot = options.journalDir ?? defaultJournalDir();
  if (journalRoot === undefined) {
    return {
      outcome: "record-failed",
      verdict: "keep",
      reason: "record-failed",
      next: "Set XDG_STATE_HOME to an owned 0700 directory on a local filesystem outside /tmp.",
      exitCode: 1,
      detail: "Cannot determine journal directory without XDG_STATE_HOME or HOME.",
    };
  }

  const commonHash = hashPathBytes(options.commonBytes);
  const targetHash = hashPathBytes(options.canonicalTargetBytes);
  const readOpts = {
    ...(options.dirCheck?.euid === undefined ? {} : { euid: options.dirCheck.euid }),
    expectedCommonHash: commonHash,
    expectedTargetHash: targetHash,
  };

  const dirCheck = verifyRepoJournalDirectory(journalRoot, options.commonBytes, options.dirCheck);
  if (!dirCheck.ok && dirCheck.code !== "missing") {
    return {
      outcome: "record-failed",
      verdict: "keep",
      reason: "record-failed",
      next: dirCheck.next,
      exitCode: 1,
      detail: dirCheck.detail,
    };
  }

  const dispatchPath = dispatchRecordPath(
    journalRoot,
    options.commonBytes,
    options.canonicalTargetBytes,
  );
  const dispatch = dirCheck.ok
    ? readDispatchRecord(dispatchPath, readOpts)
    : ({ status: "missing", path: dispatchPath } as const);

  if (dispatch.status === "invalid") {
    return {
      outcome: "recovery-required",
      branch: "invalidJournal",
      verdict: "keep",
      reason: "recovery-required",
      next: recoveryCommandForRecord(
        dispatchPath,
        "invalidJournal",
        undefined,
        options.configuredH,
        dispatch.problem,
      ),
      exitCode: 1,
      journalPath: dispatchPath,
      detail: dispatch.detail,
    };
  }

  // Case 1: Unresolved remove-dispatched record exists.
  if (dispatch.status === "ok" && dirCheck.ok) {
    const record = dispatch.record;
    // Crash window: matching terminal record for exact attemptId already synced.
    const priorTerminal = findMatchingTerminalForAttempt(
      dirCheck.canonical,
      commonHash,
      targetHash,
      record.attemptId,
      options.dirCheck?.euid === undefined ? {} : { euid: options.dirCheck.euid },
    );
    if (priorTerminal !== undefined) {
      const cleaned = removeDispatchFile(dispatchPath, dirCheck.canonical, options.dirCheck);
      if (!cleaned.ok) {
        return {
          outcome: "record-failed",
          verdict: "keep",
          reason: "record-failed",
          next: cleaned.next,
          exitCode: 1,
          detail: cleaned.detail,
        };
      }
      if (priorTerminal.status === "completed") {
        return {
          outcome: "completed",
          branch: 2,
          verdict: "already-retired",
          reason: "already-retired",
          next: L,
          exitCode: 0,
          terminalPath: terminalRecordPath(
            journalRoot,
            options.commonBytes,
            options.canonicalTargetBytes,
            "completed",
          ),
          detail:
            "Completed record for this attempt already existed; removed stale dispatch marker.",
        };
      }
      if (priorTerminal.status === "aborted") {
        return {
          outcome: "aborted",
          branch: 1,
          action: "continue-live",
          exitCode: 0,
          terminalPath: terminalRecordPath(
            journalRoot,
            options.commonBytes,
            options.canonicalTargetBytes,
            "aborted",
          ),
          detail: "Aborted record for this attempt already existed; removed stale dispatch marker.",
        };
      }
      if (
        options.requestedGeneration !== undefined &&
        options.requestedGeneration === record.generation
      ) {
        return {
          outcome: "superseded",
          branch: "superseded",
          action: "stop",
          verdict: "keep",
          reason: "checkout-changed",
          next: L,
          exitCode: 0,
          terminalPath: terminalRecordPath(
            journalRoot,
            options.commonBytes,
            options.canonicalTargetBytes,
            "superseded",
          ),
          detail:
            "Superseded record for this attempt already existed; removed stale dispatch marker.",
        };
      }
      return {
        outcome: "superseded",
        branch: "superseded",
        action: "continue-live",
        exitCode: 0,
        terminalPath: terminalRecordPath(
          journalRoot,
          options.commonBytes,
          options.canonicalTargetBytes,
          "superseded",
        ),
        detail:
          "Superseded record for this attempt already existed; removed stale dispatch marker.",
      };
    }

    const recordedAdminBytes = hexToPathBytes(record.canonicalAdminHex);
    if (recordedAdminBytes === undefined) {
      return {
        outcome: "recovery-required",
        branch: "invalidJournal",
        verdict: "keep",
        reason: "recovery-required",
        next: recoveryCommandForRecord(
          dispatchPath,
          "invalidJournal",
          record,
          options.configuredH,
          "corrupt",
        ),
        exitCode: 1,
        journalPath: dispatchPath,
        detail: "Dispatch record contains invalid admin path bytes.",
      };
    }

    const liveAdminMatchesRecorded =
      !options.registered ||
      (options.liveAdminBytes !== undefined && options.liveAdminBytes.equals(recordedAdminBytes));
    const pathsToStat = [
      options.canonicalTargetBytes,
      gitFileBytes(options.canonicalTargetBytes),
      recordedAdminBytes,
      ...(!liveAdminMatchesRecorded && options.liveAdminBytes !== undefined
        ? [options.liveAdminBytes]
        : []),
    ];

    let stats: readonly PathStatResult[];
    try {
      stats = await witness.wrapHelper(repoScope, () => lstat(pathsToStat));
    } catch {
      return {
        outcome: "inspection-timeout",
        verdict: "keep",
        reason: "inspection-timeout",
        next: R,
        exitCode: 0,
      };
    }
    const [targetStat, gitStat, recordedAdminStat, liveAdminStat] = stats;
    if (targetStat === undefined || gitStat === undefined || recordedAdminStat === undefined) {
      return {
        outcome: "inspection-timeout",
        verdict: "keep",
        reason: "inspection-timeout",
        next: R,
        exitCode: 0,
      };
    }

    const classified = classifyDispatchState({
      record,
      registered: options.registered,
      targetStat,
      gitFileStat: gitStat,
      recordedAdminStat,
      liveAdminMatchesRecorded,
      ...(liveAdminStat === undefined ? {} : { liveAdminStat }),
    });

    if (classified.branch === 1) {
      const committed = commitTerminalRecord(journalRoot, record, "aborted", classified.detail, {
        ...(options.resolvedAt === undefined ? {} : { resolvedAt: options.resolvedAt }),
        ...(options.dirCheck === undefined ? {} : { dirCheck: options.dirCheck }),
      });
      if (!committed.ok) {
        return {
          outcome: "record-failed",
          verdict: "keep",
          reason: "record-failed",
          next: committed.next,
          exitCode: 1,
          detail: committed.detail,
        };
      }
      return {
        outcome: "aborted",
        branch: 1,
        action: "continue-live",
        exitCode: 0,
        terminalPath: committed.path,
        detail: classified.detail,
      };
    }

    if (classified.branch === 2) {
      const committed = commitTerminalRecord(journalRoot, record, "completed", classified.detail, {
        ...(options.resolvedAt === undefined ? {} : { resolvedAt: options.resolvedAt }),
        ...(options.dirCheck === undefined ? {} : { dirCheck: options.dirCheck }),
      });
      if (!committed.ok) {
        return {
          outcome: "record-failed",
          verdict: "keep",
          reason: "record-failed",
          next: committed.next,
          exitCode: 1,
          detail: committed.detail,
        };
      }
      return {
        outcome: "completed",
        branch: 2,
        verdict: "already-retired",
        reason: "already-retired",
        next: L,
        exitCode: 0,
        terminalPath: committed.path,
        detail: classified.detail,
      };
    }

    if (classified.branch === "superseded") {
      const committed = commitTerminalRecord(journalRoot, record, "superseded", classified.detail, {
        ...(options.resolvedAt === undefined ? {} : { resolvedAt: options.resolvedAt }),
        ...(options.dirCheck === undefined ? {} : { dirCheck: options.dirCheck }),
      });
      if (!committed.ok) {
        return {
          outcome: "record-failed",
          verdict: "keep",
          reason: "record-failed",
          next: committed.next,
          exitCode: 1,
          detail: committed.detail,
        };
      }
      if (
        options.requestedGeneration !== undefined &&
        options.requestedGeneration === record.generation
      ) {
        return {
          outcome: "superseded",
          branch: "superseded",
          action: "stop",
          verdict: "keep",
          reason: "checkout-changed",
          next: L,
          exitCode: 0,
          terminalPath: committed.path,
          detail: classified.detail,
        };
      }
      return {
        outcome: "superseded",
        branch: "superseded",
        action: "continue-live",
        exitCode: 0,
        terminalPath: committed.path,
        detail: classified.detail,
      };
    }

    // Branch 3 (B12 orphan) or Branch 4 (ambiguous/broken): retain marker.
    return {
      outcome: "recovery-required",
      branch: classified.branch,
      verdict: "keep",
      reason: "recovery-required",
      next: recoveryCommandForRecord(
        dispatchPath,
        branchKeyForNumber(classified.branch),
        record,
        options.configuredH,
      ),
      exitCode: 1,
      journalPath: dispatchPath,
      detail: classified.detail,
    };
  }

  // Case 2: No unresolved remove-dispatched marker exists.
  if (dirCheck.ok) {
    if (options.requestedGeneration !== undefined) {
      const genPath = generationCompletedPath(
        journalRoot,
        options.commonBytes,
        options.requestedGeneration,
      );
      const genRead = readTerminalRecord(genPath, "completed", {
        ...(options.dirCheck?.euid === undefined ? {} : { euid: options.dirCheck.euid }),
        expectedCommonHash: commonHash,
      });
      if (genRead.status === "invalid") {
        return {
          outcome: "recovery-required",
          branch: "invalidJournal",
          verdict: "keep",
          reason: "recovery-required",
          next: recoveryCommandForRecord(
            genPath,
            "invalidJournal",
            undefined,
            options.configuredH,
            genRead.problem,
          ),
          exitCode: 1,
          journalPath: genPath,
          detail: genRead.detail,
        };
      }
      if (genRead.status === "ok" && genRead.record.generation === options.requestedGeneration) {
        return {
          outcome: "already-retired",
          verdict: "already-retired",
          reason: "already-retired",
          next: L,
          exitCode: 0,
        };
      }
    }

    const completedPath = terminalRecordPath(
      journalRoot,
      options.commonBytes,
      options.canonicalTargetBytes,
      "completed",
    );
    const completedRead = readTerminalRecord(completedPath, "completed", readOpts);
    if (completedRead.status === "invalid") {
      return {
        outcome: "recovery-required",
        branch: "invalidJournal",
        verdict: "keep",
        reason: "recovery-required",
        next: recoveryCommandForRecord(
          completedPath,
          "invalidJournal",
          undefined,
          options.configuredH,
          completedRead.problem,
        ),
        exitCode: 1,
        journalPath: completedPath,
        detail: completedRead.detail,
      };
    }
    if (completedRead.status === "ok") {
      const genMatch =
        options.requestedGeneration !== undefined &&
        completedRead.record.generation === options.requestedGeneration;
      const pinMatch =
        options.step1Pins !== undefined && pinsEqual(completedRead.record.pins, options.step1Pins);
      if (genMatch || pinMatch) {
        return {
          outcome: "already-retired",
          verdict: "already-retired",
          reason: "already-retired",
          next: L,
          exitCode: 0,
        };
      }
    }
  }

  if (!options.registered) {
    return {
      outcome: "registration-missing",
      verdict: "keep",
      reason: "registration-missing",
      next: L,
      exitCode: 0,
    };
  }

  if (options.step1Pins !== undefined) {
    const adminBytes = options.liveAdminBytes;
    if (adminBytes === undefined) {
      return {
        outcome: "recovery-required",
        branch: "missingAdmin",
        verdict: "keep",
        reason: "recovery-required",
        next: builtInRecoveryCommand({
          journalPath: dispatchPath,
          journalExists: false,
          repoPath: options.repo,
          branch: "missingAdmin",
          ...(displayPathBytes(options.canonicalTargetBytes).valid
            ? { targetPath: displayPathBytes(options.canonicalTargetBytes).display }
            : {}),
          ...(options.configuredH === undefined ? {} : { configuredH: options.configuredH }),
        }),
        exitCode: 1,
        journalPath: dispatchPath,
        detail: "Checkout admin directory is missing without a verified completion record.",
      };
    }
    const captured = await captureCheckoutPins(options.canonicalTargetBytes, adminBytes, {
      commonBytes: options.commonBytes,
      witness,
      lstatBatch: lstat,
    });
    if (!captured.ok) {
      if (captured.reason === "inspection-timeout") {
        return {
          outcome: "inspection-timeout",
          verdict: "keep",
          reason: "inspection-timeout",
          next: R,
          exitCode: 0,
        };
      }
      if (captured.reason === "missing-admin") {
        return {
          outcome: "recovery-required",
          branch: "missingAdmin",
          verdict: "keep",
          reason: "recovery-required",
          next: builtInRecoveryCommand({
            journalPath: dispatchPath,
            journalExists: false,
            repoPath: options.repo,
            branch: "missingAdmin",
            ...(displayPathBytes(options.canonicalTargetBytes).valid
              ? { targetPath: displayPathBytes(options.canonicalTargetBytes).display }
              : {}),
            ...(options.configuredH === undefined ? {} : { configuredH: options.configuredH }),
          }),
          exitCode: 1,
          journalPath: dispatchPath,
          detail: "Checkout admin directory is missing without a verified completion record.",
        };
      }
      return {
        outcome: "checkout-changed",
        verdict: "keep",
        reason: "checkout-changed",
        next: L,
        exitCode: 0,
      };
    }
    if (!pinsEqual(captured.pins, options.step1Pins)) {
      return {
        outcome: "checkout-changed",
        verdict: "keep",
        reason: "checkout-changed",
        next: L,
        exitCode: 0,
      };
    }
  }

  return {
    outcome: "clear",
    action: "continue-live",
    exitCode: 0,
  };
}

export interface RegisteredTargetInfo {
  readonly index: number;
  readonly entry: Registration;
  readonly canonicalTarget?: string;
  readonly canonicalAdmin?: string;
}

export interface OrphanJournalScanOptions {
  readonly repo: string;
  readonly commonBytes: Buffer;
  readonly registered: readonly RegisteredTargetInfo[];
  readonly retry: string;
  readonly journalDir?: string;
  readonly lockDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly configuredH?: string;
  readonly dirCheck?: DirectoryCheckOptions;
  readonly witness?: StallWitnessProvider;
  readonly admissionProbe?: AdmissionProbeFn;
  readonly lstatBatch?: LstatBatchFn;
  readonly canonicalizeTarget?: CanonicalTargetFn;
  readonly resolveAdmin?: CheckoutAdminFn;
}

export type OrphanJournalFinding =
  | {
      readonly kind: "in-progress";
      readonly targetHash: string;
      readonly journalPath: string;
      readonly record: DispatchRecord;
      readonly registeredIndex: number | undefined;
      readonly reason: "retirement-in-progress";
      readonly next: string;
      readonly exitCode: 0;
    }
  | {
      readonly kind: "branch-1-intact";
      readonly targetHash: string;
      readonly journalPath: string;
      readonly record: DispatchRecord;
      readonly registeredIndex: number;
      readonly reason: "inspection-incomplete";
      readonly next: string;
      readonly exitCode: 0;
    }
  | {
      readonly kind: "superseded";
      readonly targetHash: string;
      readonly journalPath: string;
      readonly record: DispatchRecord;
      readonly registeredIndex: number;
      readonly reason: "inspection-incomplete";
      readonly next: string;
      readonly exitCode: 0;
    }
  | {
      readonly kind: "admin-unverified";
      readonly targetHash: string;
      readonly journalPath: string;
      readonly record: DispatchRecord;
      readonly registeredIndex: number;
      readonly reason: "inspection-incomplete";
      readonly next: string;
      readonly exitCode: 0;
    }
  | {
      readonly kind: "stat-timeout";
      readonly targetHash: string;
      readonly journalPath: string;
      readonly record: DispatchRecord;
      readonly registeredIndex: number | undefined;
      readonly reason: "inspection-timeout";
      readonly next: string;
      readonly exitCode: 0;
    }
  | {
      readonly kind: "recovery-required";
      readonly branch: 2 | 3 | 4;
      readonly targetHash: string;
      readonly journalPath: string;
      readonly record: DispatchRecord;
      readonly registeredIndex: number | undefined;
      readonly reason: "recovery-required";
      readonly next: string;
      readonly exitCode: 1;
      readonly detail: string;
    }
  | {
      readonly kind: "invalid-journal";
      readonly targetHash: string;
      readonly journalPath: string;
      readonly problem: JournalFileProblem;
      readonly reason: "recovery-required";
      readonly next: string;
      readonly exitCode: 1;
      readonly detail: string;
    };

export interface OrphanJournalScanResult {
  readonly degraded: boolean;
  readonly degradeReason?: string;
  readonly findings: readonly OrphanJournalFinding[];
}

export function displayIdForRecord(record: DispatchRecord): string {
  const targetBytes = hexToPathBytes(record.canonicalTargetHex);
  const hash =
    targetBytes === undefined
      ? record.canonicalTargetHex.slice(0, 12)
      : hashPathBytes(targetBytes).slice(0, 12);
  if (targetBytes !== undefined) {
    const decoded = displayPathBytes(targetBytes);
    if (decoded.valid) {
      const name = basename(decoded.display);
      if (name !== "" && name !== "/") return name + "~" + hash;
    }
  }
  return "journal~" + hash;
}

// Step 1.5 unfiltered & inventory journal scan (B12, F22, F23, F24, F25, F26, F27, O19, O20).
// Read-only: never creates directories or mutates journal files.
// Degrades cleanly when the journal directory is unset or unusable, so inventory
// stays ok (never COMMAND_FAILED or a hang).
export async function scanOrphanJournal(
  options: OrphanJournalScanOptions,
): Promise<OrphanJournalScanResult> {
  const journalRoot = options.journalDir ?? defaultJournalDir(options.env);
  if (journalRoot === undefined) {
    return { degraded: true, degradeReason: "journal-dir-unset", findings: [] };
  }
  const dirCheck = verifyRepoJournalDirectory(journalRoot, options.commonBytes, options.dirCheck);
  if (!dirCheck.ok) {
    if (dirCheck.code === "missing") return { degraded: false, findings: [] };
    return { degraded: true, degradeReason: "journal-dir-" + dirCheck.code, findings: [] };
  }

  const files = listDispatchFiles(dirCheck.canonical);
  if (files === undefined) {
    return { degraded: true, degradeReason: "journal-dir-unreadable", findings: [] };
  }
  if (files.length === 0) return { degraded: false, findings: [] };

  const commonHash = hashPathBytes(options.commonBytes);
  const findings: OrphanJournalFinding[] = [];
  const unresolved: {
    readonly targetHash: string;
    readonly journalPath: string;
    readonly record: DispatchRecord;
    readonly targetBytes: Buffer;
    readonly adminBytes: Buffer;
  }[] = [];

  for (const { filePath, targetHash } of files) {
    const read = readDispatchRecord(filePath, {
      ...(options.dirCheck?.euid === undefined ? {} : { euid: options.dirCheck.euid }),
      expectedCommonHash: commonHash,
      expectedTargetHash: targetHash,
    });
    if (read.status === "missing") continue;
    if (read.status === "invalid") {
      findings.push({
        kind: "invalid-journal",
        targetHash,
        journalPath: filePath,
        problem: read.problem,
        reason: "recovery-required",
        next: recoveryCommandForRecord(
          filePath,
          "invalidJournal",
          undefined,
          options.configuredH,
          read.problem,
        ),
        exitCode: 1,
        detail: read.detail,
      });
      continue;
    }
    const prior = findMatchingTerminalForAttempt(
      dirCheck.canonical,
      commonHash,
      targetHash,
      read.record.attemptId,
      options.dirCheck?.euid === undefined ? {} : { euid: options.dirCheck.euid },
    );
    if (prior !== undefined) continue;
    const targetBytes = hexToPathBytes(read.record.canonicalTargetHex);
    const adminBytes = hexToPathBytes(read.record.canonicalAdminHex);
    if (targetBytes === undefined || adminBytes === undefined) {
      findings.push({
        kind: "invalid-journal",
        targetHash,
        journalPath: filePath,
        problem: "corrupt",
        reason: "recovery-required",
        next: recoveryCommandForRecord(
          filePath,
          "invalidJournal",
          read.record,
          options.configuredH,
          "corrupt",
        ),
        exitCode: 1,
        detail: "Dispatch record contains invalid path bytes.",
      });
      continue;
    }
    unresolved.push({
      targetHash,
      journalPath: filePath,
      record: read.record,
      targetBytes,
      adminBytes,
    });
  }

  if (unresolved.length === 0) return { degraded: false, findings };

  // Build map from canonical target hash -> live registration (handling F22/F23/O19).
  // F25: wrap canonicalize, resolveAdmin, and lstat in the repo stall witness
  // when an explicit witness is supplied, and never swallow canonicalize
  // stalls/timeouts as unregistered orphans.
  const repoScope = repoWitnessScope(options.commonBytes);
  const runWitnessed = <T>(fn: () => Promise<T>): Promise<T> =>
    options.witness === undefined ? fn() : options.witness.wrapHelper(repoScope, fn);
  const canonicalize = options.canonicalizeTarget ?? ((raw) => outsideCanonicalTarget(raw));
  const resolveAdmin = options.resolveAdmin ?? ((target) => outsideCheckoutAdmin(target));
  const registeredByHash = new Map<
    string,
    { readonly index: number; readonly adminBytes: Buffer | undefined }
  >();
  let canonicalizeTimedOut = false;
  for (const item of options.registered) {
    let targetBytes: Buffer | undefined;
    if (item.canonicalTarget !== undefined) {
      targetBytes = utf8PathBytes(item.canonicalTarget);
    } else {
      try {
        const res = await runWitnessed(() => canonicalize(latin1PathBytes(item.entry.raw)));
        if (res.ok) targetBytes = res.canonical;
      } catch {
        canonicalizeTimedOut = true;
      }
    }
    if (targetBytes !== undefined) {
      registeredByHash.set(hashPathBytes(targetBytes), {
        index: item.index,
        adminBytes:
          item.canonicalAdmin === undefined ? undefined : utf8PathBytes(item.canonicalAdmin),
      });
    }
  }

  // F24: probe admission non-blocking for every unresolved dispatch record first.
  const probeFn: AdmissionProbeFn =
    options.admissionProbe ??
    ((keys) =>
      probeAdmissionHeld(keys, {
        ...(options.lockDir === undefined ? {} : { lockDir: options.lockDir }),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.dirCheck === undefined ? {} : { dirCheck: options.dirCheck }),
      }));

  const toStat: {
    readonly item: (typeof unresolved)[number];
    readonly reg: { readonly index: number; readonly adminBytes: Buffer | undefined } | undefined;
    readonly liveAdminBytes: Buffer | undefined;
    readonly liveAdminMatchesRecorded: boolean;
    readonly adminUnverified: boolean;
  }[] = [];

  for (const item of unresolved) {
    const reg = registeredByHash.get(item.targetHash);
    const keys = [
      pathAdmissionKey(options.commonBytes, item.targetBytes),
      adminAdmissionKey(options.commonBytes, item.adminBytes),
    ];
    let probe: AdmissionProbeResult = "unknown";
    try {
      probe = await probeFn(keys);
    } catch {
      probe = "unknown";
    }
    if (probe === "busy") {
      findings.push({
        kind: "in-progress",
        targetHash: item.targetHash,
        journalPath: item.journalPath,
        record: item.record,
        registeredIndex: reg?.index,
        reason: "retirement-in-progress",
        next: options.retry,
        exitCode: 0,
      });
      continue;
    }
    // F25: if canonicalizing a registration stalled/timed out and this dispatch
    // did not match any other registration, we cannot prove it is unregistered.
    if (reg === undefined && canonicalizeTimedOut) {
      findings.push({
        kind: "stat-timeout",
        targetHash: item.targetHash,
        journalPath: item.journalPath,
        record: item.record,
        registeredIndex: undefined,
        reason: "inspection-timeout",
        next: options.retry,
        exitCode: 0,
      });
      continue;
    }
    // F24: when a registered checkout's canonicalAdmin was cleared globally by
    // an unrelated peer's unknown identity (or native scriptc lookup failure),
    // resolve this single checkout's admin independently. If admin still cannot
    // be resolved, keep going to lstat so target/.git pin comparison can still
    // detect a replaced checkout (Branch 4) and only emit admin-unverified when
    // the pins match or cannot be read.
    let liveAdminBytes = reg?.adminBytes;
    let adminUnverified = false;
    if (reg !== undefined && liveAdminBytes === undefined) {
      let resolved: CheckoutAdminResult;
      try {
        resolved = await runWitnessed(() => resolveAdmin(item.targetBytes));
      } catch {
        findings.push({
          kind: "stat-timeout",
          targetHash: item.targetHash,
          journalPath: item.journalPath,
          record: item.record,
          registeredIndex: reg.index,
          reason: "inspection-timeout",
          next: options.retry,
          exitCode: 0,
        });
        continue;
      }
      if (resolved.ok) {
        liveAdminBytes = resolved.admin;
      } else if (resolved.kind === "unknown") {
        adminUnverified = true;
      }
    }
    const liveAdminMatchesRecorded =
      reg === undefined || (liveAdminBytes !== undefined && liveAdminBytes.equals(item.adminBytes));
    toStat.push({ item, reg, liveAdminBytes, liveAdminMatchesRecorded, adminUnverified });
  }

  if (toStat.length === 0) return { degraded: false, findings };

  // F25: batch all journal lstat checks in one bounded, witnessed helper call.
  const lstatPaths: Buffer[] = [];
  const offsets: {
    readonly targetIdx: number;
    readonly gitIdx: number;
    readonly recordedAdminIdx: number;
    readonly liveAdminIdx: number | undefined;
  }[] = [];
  for (const entry of toStat) {
    const targetIdx = lstatPaths.length;
    lstatPaths.push(entry.item.targetBytes);
    const gitIdx = lstatPaths.length;
    lstatPaths.push(gitFileBytes(entry.item.targetBytes));
    const recordedAdminIdx = lstatPaths.length;
    lstatPaths.push(entry.item.adminBytes);
    let liveAdminIdx: number | undefined;
    if (!entry.liveAdminMatchesRecorded && entry.liveAdminBytes !== undefined) {
      liveAdminIdx = lstatPaths.length;
      lstatPaths.push(entry.liveAdminBytes);
    }
    offsets.push({ targetIdx, gitIdx, recordedAdminIdx, liveAdminIdx });
  }

  const lstat = options.lstatBatch ?? ((paths) => outsideLstatBatch(paths));
  let stats: readonly PathStatResult[];
  try {
    stats = await runWitnessed(() => lstat(lstatPaths));
  } catch {
    for (const entry of toStat) {
      findings.push({
        kind: "stat-timeout",
        targetHash: entry.item.targetHash,
        journalPath: entry.item.journalPath,
        record: entry.item.record,
        registeredIndex: entry.reg?.index,
        reason: "inspection-timeout",
        next: options.retry,
        exitCode: 0,
      });
    }
    return { degraded: false, findings };
  }

  for (let i = 0; i < toStat.length; i++) {
    const entry = toStat[i];
    const offset = offsets[i];
    if (entry === undefined || offset === undefined) continue;
    const targetStat = stats[offset.targetIdx];
    const gitStat = stats[offset.gitIdx];
    const recordedAdminStat = stats[offset.recordedAdminIdx];
    const liveAdminStat =
      offset.liveAdminIdx === undefined ? undefined : stats[offset.liveAdminIdx];
    if (targetStat === undefined || gitStat === undefined || recordedAdminStat === undefined) {
      findings.push({
        kind: "stat-timeout",
        targetHash: entry.item.targetHash,
        journalPath: entry.item.journalPath,
        record: entry.item.record,
        registeredIndex: entry.reg?.index,
        reason: "inspection-timeout",
        next: options.retry,
        exitCode: 0,
      });
      continue;
    }

    if (entry.adminUnverified && entry.reg !== undefined) {
      const targetProvesReplacement =
        targetStat.status !== "error" &&
        !pinMatches(targetStat, entry.item.record.pins.target, "dir");
      const gitProvesReplacement =
        gitStat.status !== "error" && !pinMatches(gitStat, entry.item.record.pins.gitFile, "file");
      const adminProvesReplacement =
        recordedAdminStat.status !== "error" &&
        !pinMatches(recordedAdminStat, entry.item.record.pins.admin, "dir");
      if (!targetProvesReplacement && !gitProvesReplacement && !adminProvesReplacement) {
        findings.push({
          kind: "admin-unverified",
          targetHash: entry.item.targetHash,
          journalPath: entry.item.journalPath,
          record: entry.item.record,
          registeredIndex: entry.reg.index,
          reason: "inspection-incomplete",
          next: options.retry,
          exitCode: 0,
        });
        continue;
      }
    }

    const classified = classifyDispatchState({
      record: entry.item.record,
      registered: entry.reg !== undefined,
      targetStat,
      gitFileStat: gitStat,
      recordedAdminStat,
      liveAdminMatchesRecorded: entry.liveAdminMatchesRecorded,
      ...(liveAdminStat === undefined ? {} : { liveAdminStat }),
    });

    // F24: intact branch-1 checkouts must NOT be listed as recovery-required -> H.
    if (classified.branch === 1 && entry.reg !== undefined) {
      findings.push({
        kind: "branch-1-intact",
        targetHash: entry.item.targetHash,
        journalPath: entry.item.journalPath,
        record: entry.item.record,
        registeredIndex: entry.reg.index,
        reason: "inspection-incomplete",
        next: options.retry,
        exitCode: 0,
      });
      continue;
    }

    // F27: path reused by a new checkout (superseded) must NOT wedge as recovery-required -> H.
    if (classified.branch === "superseded" && entry.reg !== undefined) {
      findings.push({
        kind: "superseded",
        targetHash: entry.item.targetHash,
        journalPath: entry.item.journalPath,
        record: entry.item.record,
        registeredIndex: entry.reg.index,
        reason: "inspection-incomplete",
        next: options.retry,
        exitCode: 0,
      });
      continue;
    }

    const recoveryBranch: 2 | 3 | 4 =
      classified.branch === 2 || classified.branch === 3 ? classified.branch : 4;
    findings.push({
      kind: "recovery-required",
      branch: recoveryBranch,
      targetHash: entry.item.targetHash,
      journalPath: entry.item.journalPath,
      record: entry.item.record,
      registeredIndex: entry.reg?.index,
      reason: "recovery-required",
      next: recoveryCommandForRecord(
        entry.item.journalPath,
        branchKeyForNumber(recoveryBranch),
        entry.item.record,
        options.configuredH,
      ),
      exitCode: 1,
      detail: classified.detail,
    });
  }

  return { degraded: false, findings };
}
