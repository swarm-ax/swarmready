import { shellQuote } from "../shared/output.ts";
import {
  defaultPassBudgetMs,
  evaluateEligibility,
  type CandidateEligibility,
  type EligibilityOptions,
  type EligibilityResult,
} from "./eligibility.ts";
import { withNeededUntil } from "./export-proof.ts";
import { inspectionTimeout, outsideLstatBatch } from "./git.ts";
import { utf8PathBytes, type CheckoutPins } from "./journal.ts";
import { captureCheckoutPins, pinsEqual, type LstatBatchFn } from "./recovery.ts";
import { hasUserinfo } from "./remote-url.ts";
import { createLinuxStallWitness } from "./stall-witness.ts";

// Default monotonic budgets for Step 5 (D_final), Step 6 (D_seal), Step 7 (D_commit).
export const defaultFinalBudgetMs = defaultPassBudgetMs;
export const defaultSealBudgetMs = 5000;
export const defaultCommitBudgetMs = 300_000;

export interface RevalidationOptions extends Omit<
  EligibilityOptions,
  "releasedAt" | "capturePeerGitBaseline" | "mountTable"
> {
  readonly releasedAt: number;
  readonly expectedPinsByTarget: ReadonlyMap<string, CheckoutPins>;
  readonly sealBudgetMs?: number;
  readonly commitBudgetMs?: number;
  readonly lstatBatch?: LstatBatchFn;
}

// Step 5: repeat every gate from scratch under the same uninterrupted admission
// with releasedAt freshness (F4), live evidence pin horizon > now + D_seal + D_commit,
// peer .git baseline capture (O9), and Step 1 (dev, ino, birthtimeNs) pin verification.
export async function revalidateCandidates(
  options: RevalidationOptions,
): Promise<EligibilityResult> {
  const now = options.now ?? Date.now;
  const monotonic = options.monotonic ?? (() => performance.now());
  const explicitDeadlineMs =
    options.deadlineMs ??
    (options.passBudgetMs !== undefined ? monotonic() + options.passBudgetMs : undefined);
  const sealBudgetMs = options.sealBudgetMs ?? defaultSealBudgetMs;
  const commitBudgetMs = options.commitBudgetMs ?? defaultCommitBudgetMs;
  const neededUntil = now() + sealBudgetMs + commitBudgetMs;
  const witness = options.stallWitness ?? createLinuxStallWitness();

  const proof =
    options.proof === undefined ? undefined : withNeededUntil(options.proof, neededUntil);
  const evalOptions: EligibilityOptions = {
    ignored: options.ignored,
    proof,
    evidenceProofCli: options.evidenceProofCli,
    ownership: options.ownership,
    processAllowlist: options.processAllowlist,
    now: options.now,
    forge: options.forge,
    branchPublication: options.branchPublication,
    remoteLookup: options.remoteLookup,
    remoteReachability: options.remoteReachability,
    trustedRemotes: options.trustedRemotes,
    lookupTimeoutMs: options.lookupTimeoutMs,
    identityLookup: options.identityLookup,
    releasedAt: options.releasedAt,
    processes: options.processes,
    repo: options.repo,
    cwd: options.cwd,
    detached: options.detached,
    allowDetachedWithoutPolicy: options.allowDetachedWithoutPolicy,
    defaultBranch: options.defaultBranch,
    refs: options.refs,
    patterns: options.patterns,
    minIdleHours: options.minIdleHours,
    walkBudgetMs: options.walkBudgetMs,
    monotonic,
    stallWitness: witness,
    journalDir: options.journalDir,
    lockDir: options.lockDir,
    recoveryCommand: options.recoveryCommand,
    journalDirCheck: options.journalDirCheck,
    admissionProbe: options.admissionProbe,
    journalLstat: options.journalLstat,
    automatic: options.automatic,
    autoRetireEnabled: options.autoRetireEnabled,
    optOutLabels: options.optOutLabels,
    singlePathRetry: options.singlePathRetry,
    mountTable: undefined,
    processMount: options.processMount,
    treeLstat: options.treeLstat,
    excludedSubtrees: options.excludedSubtrees,
    deadlineMs: explicitDeadlineMs,
    containersConfig: options.containersConfig,
    passBudgetMs: options.passBudgetMs,
    validationChildren: options.validationChildren,
    capturePeerGitBaseline: true,
    runner: options.runner,
    previewFilter: undefined,
    selectedTarget: options.processMount?.readAnchored
      ? Array.from(options.expectedPinsByTarget.keys())[0]
      : options.selectedTarget,
    selectedTargets: options.processMount?.readAnchored ? undefined : options.selectedTargets,
    selectedRegistration: undefined,
    selectedRegistrations: undefined,
  };
  const eligibility = await evaluateEligibility(evalOptions);
  const deadlineMs = explicitDeadlineMs ?? eligibility.deadlineMs;

  const rawListNext = "git -C " + shellQuote(options.repo) + " worktree list --porcelain";
  const listNext = hasUserinfo(rawListNext) ? "swarmready help worktree" : rawListNext;
  const safeRetryFor = (item: CandidateEligibility): string => {
    const retryNext = options.singlePathRetry?.(item.context) ?? item.context.retry;
    return hasUserinfo(retryNext) ? "swarmready help worktree" : retryNext;
  };
  const commonBytes = utf8PathBytes(eligibility.common);
  const updated: CandidateEligibility[] = [];

  const withKeep = (
    item: CandidateEligibility,
    reason: string,
    next: string,
  ): CandidateEligibility => ({
    entry: item.entry,
    target: item.target,
    admin: item.admin,
    context: item.context,
    decision: { verdict: "keep", reason, next },
  });

  for (const item of eligibility.candidates) {
    if (item.decision.verdict !== "pass") {
      updated.push(item);
      continue;
    }
    const target = item.target;
    const admin = item.admin;
    if (target === undefined || admin === undefined) {
      updated.push(withKeep(item, "checkout-changed", listNext));
      continue;
    }
    const expectedPins = options.expectedPinsByTarget.get(target);
    if (expectedPins === undefined) {
      updated.push(withKeep(item, "checkout-changed", listNext));
      continue;
    }
    const remaining = Math.min(inspectionTimeout, Math.floor(deadlineMs - monotonic()));
    if (remaining <= 0) {
      updated.push(withKeep(item, "inspection-timeout", safeRetryFor(item)));
      continue;
    }
    const livePins = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin), {
      commonBytes,
      witness,
      lstatBatch: options.lstatBatch ?? ((paths) => outsideLstatBatch(paths, remaining)),
    });
    if (!livePins.ok) {
      const timedOut = livePins.reason === "inspection-timeout";
      updated.push(
        withKeep(
          item,
          timedOut ? "inspection-timeout" : "checkout-changed",
          timedOut ? safeRetryFor(item) : listNext,
        ),
      );
      continue;
    }
    if (!pinsEqual(expectedPins, livePins.pins)) {
      updated.push(withKeep(item, "checkout-changed", listNext));
      continue;
    }
    updated.push(item);
  }

  return {
    common: eligibility.common,
    cwd: eligibility.cwd,
    entries: eligibility.entries,
    ownership: eligibility.ownership,
    mountTable: eligibility.mountTable,
    processScanObservedAt: eligibility.processScanObservedAt,
    deadlineMs,
    ...(eligibility.peerGitBaseline === undefined
      ? {}
      : { peerGitBaseline: eligibility.peerGitBaseline }),
    candidates: updated,
  };
}
