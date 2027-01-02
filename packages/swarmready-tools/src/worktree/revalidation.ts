import { shellQuote } from "../shared/output.ts";
import {
  defaultPassBudgetMs,
  evaluateEligibility,
  type CandidateEligibility,
  type EligibilityOptions,
  type EligibilityResult,
} from "./eligibility.ts";
import {
  exported,
  exportedSet,
  withNeededUntil,
  type CheckoutEvidenceCandidate,
  type ProofPolicy,
} from "./export-proof.ts";
import { createOptions } from "./gate.ts";
import { inspectionTimeout, outsideLstatBatch } from "./git.ts";
import { formatTimeoutDiagnostic } from "./inventory.ts";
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

type ProofRefreshResult =
  | { readonly ok: true; readonly proof: ProofPolicy }
  | { readonly ok: false; readonly reason: string; readonly next: string };

async function refreshProofHorizon(
  item: CandidateEligibility,
  target: string,
  admin: string,
  proof: ProofPolicy,
  freshNeededUntil: number,
  monotonic: () => number,
  deadlineMs: number,
  retryNext: string,
  listNext: string,
  exportNext: string,
): Promise<ProofRefreshResult> {
  const freshProof = withNeededUntil(proof, freshNeededUntil);
  const evidence = item.context.evidenceFiles ?? [];
  if (evidence.length === 0) return { ok: true, proof: freshProof };

  const proofDeadlineMs =
    freshProof.timeoutMs === undefined
      ? deadlineMs
      : Math.min(deadlineMs, monotonic() + freshProof.timeoutMs);
  const expired = () => monotonic() >= proofDeadlineMs;
  const remainingMs = () => proofDeadlineMs - monotonic();
  if (expired()) return { ok: false, reason: "inspection-timeout", next: retryNext };

  if (freshProof.mode === "set") {
    const expectedDigest = item.context.evidenceSetProof?.setDigest;
    if (expectedDigest === undefined || evidence.some((ev) => ev.sha256 === undefined)) {
      return { ok: false, reason: "evidence-export-proof", next: exportNext };
    }
    const candidates: CheckoutEvidenceCandidate[] = [];
    for (const ev of evidence) {
      candidates.push({ relPath: ev.relPath, size: ev.size, sha256: ev.sha256 ?? "" });
    }
    const result = await exportedSet(freshProof, target, candidates, admin, expired, remainingMs);
    if (result.timedOut === true || expired())
      return { ok: false, reason: "inspection-timeout", next: retryNext };
    if (result.treeChanged === true)
      return { ok: false, reason: "checkout-changed", next: listNext };
    if (!result.ok || result.setDigest !== expectedDigest)
      return { ok: false, reason: "evidence-export-proof", next: exportNext };
    return { ok: true, proof: freshProof };
  }

  for (const ev of evidence) {
    const proofTimeout = { hit: false };
    const valid = await exported(
      freshProof,
      target,
      ev.relPath,
      ev.size,
      admin,
      expired,
      remainingMs,
      () => {
        proofTimeout.hit = true;
      },
    );
    if (proofTimeout.hit || expired())
      return { ok: false, reason: "inspection-timeout", next: retryNext };
    if (!valid) return { ok: false, reason: "evidence-export-proof", next: exportNext };
  }
  return { ok: true, proof: freshProof };
}

// Step 5: repeat every gate from scratch under the same uninterrupted admission
// with releasedAt freshness (F4), live evidence pin horizon > now + D_seal + D_commit,
// peer .git baseline capture (O9), and Step 1 (dev, ino, birthtimeNs) pin verification.
export async function revalidateCandidates(
  options: RevalidationOptions,
): Promise<EligibilityResult> {
  const now = options.now ?? Date.now;
  const monotonic = options.monotonic ?? (() => performance.now());
  const revalStart = monotonic();
  const explicitDeadlineMs =
    options.deadlineMs ??
    (options.passBudgetMs !== undefined ? revalStart + options.passBudgetMs : undefined);
  const sealBudgetMs = options.sealBudgetMs ?? defaultSealBudgetMs;
  const commitBudgetMs = options.commitBudgetMs ?? defaultCommitBudgetMs;
  const neededUntil = now() + sealBudgetMs + commitBudgetMs;
  const witness = options.stallWitness ?? createLinuxStallWitness();

  const proof =
    options.proof === undefined ? undefined : withNeededUntil(options.proof, neededUntil);
  const evalOptions: EligibilityOptions = {
    expectedRepoConfig: options.expectedRepoConfig,
    onRepoConfigInvalid: "keep",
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
    // Reuse the retirement provider with its validated process visibility.
    processMount: options.processMount,
    treeLstat: options.treeLstat,
    excludedSubtrees: options.excludedSubtrees,
    deadlineMs: explicitDeadlineMs,
    containersConfig: options.containersConfig,
    onOutside: options.onOutside,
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
  const revalBudgetMs = Math.max(0, deadlineMs - revalStart);
  const revalElapsedMs = () => Math.max(0, monotonic() - revalStart);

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
    diagnostic?: string,
  ): CandidateEligibility => ({
    entry: item.entry,
    target: item.target,
    admin: item.admin,
    context: item.context,
    decision:
      diagnostic === undefined
        ? { verdict: "keep", reason, next }
        : { verdict: "keep", reason, next, diagnostic },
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
      updated.push(
        withKeep(
          item,
          "inspection-timeout",
          safeRetryFor(item),
          formatTimeoutDiagnostic("step5-peer-git-snapshot", revalElapsedMs(), revalBudgetMs),
        ),
      );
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
          timedOut
            ? formatTimeoutDiagnostic("gate-40-git-identity", revalElapsedMs(), revalBudgetMs)
            : undefined,
        ),
      );
      continue;
    }
    if (!pinsEqual(expectedPins, livePins.pins)) {
      updated.push(withKeep(item, "checkout-changed", listNext));
      continue;
    }
    // When Step 5 consumed half or more of D_seal (e.g. multi-second identity
    // resolution on large worktree repos), refresh neededUntil to a fresh
    // post-Step-5 horizon and re-verify live pins before Step 6.1 checks it.
    const currentProof = item.context.options.proof;
    if (currentProof !== undefined) {
      const postNow = now();
      if (currentProof.neededUntil <= postNow + commitBudgetMs + Math.floor(sealBudgetMs / 2)) {
        const freshNeededUntil = postNow + sealBudgetMs + commitBudgetMs;
        const rawExportNext = options.ignored?.exportCommand ?? "swarmready help worktree";
        const exportNext = hasUserinfo(rawExportNext) ? "swarmready help worktree" : rawExportNext;
        const refreshed = await refreshProofHorizon(
          item,
          target,
          admin,
          currentProof,
          freshNeededUntil,
          monotonic,
          deadlineMs,
          safeRetryFor(item),
          listNext,
          exportNext,
        );
        if (!refreshed.ok) {
          const diag =
            refreshed.reason === "inspection-timeout"
              ? formatTimeoutDiagnostic("gate-80-ignored", revalElapsedMs(), revalBudgetMs)
              : undefined;
          updated.push(withKeep(item, refreshed.reason, refreshed.next, diag));
          continue;
        }
        const nextOptions = createOptions(item.context.options);
        nextOptions.proof = refreshed.proof;
        item.context.options = nextOptions;
      }
    }
    updated.push(item);
  }

  return {
    ...eligibility,
    deadlineMs,
    candidates: updated,
  };
}
