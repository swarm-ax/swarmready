import { shellQuote, type Warning } from "../shared/output.ts";
import { emptyOptions, type Context, type Options } from "./gate.ts";
import { policyRetry, validPolicy } from "./gates/protected-branch.ts";
import { gitProgram, requireProgram } from "./git-program.ts";
import {
  checkoutCeiling,
  discoverGit,
  inspectGit,
  inspectGitInput,
  InspectionTimeoutError,
  inspectionTimeout,
  outsideBatch,
  peerGitSnapshot,
  type DiscoveryQuery,
  type GitInspection,
  type PeerGitEntry,
} from "./git.ts";
import {
  identityBatchBudgetMs,
  identityBatchCount,
  identitySupervisorBudgetMs,
  lookupIdentities,
  resolveIdentities,
  type ClassifyOptions,
  type Identity,
} from "./identity-batch.ts";
import {
  checkIndex,
  formatTimeoutDiagnostic,
  gateVerdicts,
  gateWaveSize,
  type TimeoutStage,
} from "./inventory.ts";
import { latin1PathBytes } from "./journal.ts";
import { defaultWitnessDir } from "./lock-dir.ts";
import type { Table } from "./mounts.ts";
import { maxProcessScanBudgetMs } from "./observation.ts";
import { ownershipPass, type Ownership } from "./ownership.ts";
import type { StallWitnessProvider } from "./platform.ts";
import {
  createLinuxProcessMountProvider,
  type LinuxProcessMountProvider,
} from "./process-mount.ts";
import { isDetachedLinked, registrations, type Registration } from "./registrations.ts";
import { hasUserinfo } from "./remote-url.ts";
import {
  loadRepoWorktreeConfig,
  mergeRepoWorktreeConfig,
  repoConfigFix,
  repoConfigPin,
  type RepoConfigPin,
  type RepoWorktreeConfigResult,
} from "./repo-config.ts";
import {
  createLinuxStallWitness,
  discoverWitnessScope,
  repoWitnessScope,
  StalledWitnessError,
} from "./stall-witness.ts";

// Default base monotonic local inspection budget for Step 3 (D_pass) and Step 5 (D_final).
export const defaultPassBudgetMs = 5000;
export const defaultProcessScanBudgetMs = maxProcessScanBudgetMs;

const maxAdaptiveBudgetMs = 2_147_483_647;
const forgeBatchSize = 25;
const forgeFallbackWaveSize = 5;
const prLookupBatchSize = 50;
const defaultWalkBudgetMs = 1000;
const defaultLookupTimeoutMs = 15_000;

function addCapped(base: number, extra: number): number {
  if (Number.isNaN(extra) || extra <= 0) return base;
  if (!Number.isFinite(extra)) return maxAdaptiveBudgetMs;
  const total = base + extra;
  return !Number.isFinite(total) || total > maxAdaptiveBudgetMs ? maxAdaptiveBudgetMs : total;
}

export interface AdaptivePassBudgetInput {
  readonly identityBatches: number;
  readonly identityEntries?: number | undefined;
  readonly identityBudgetMs?: number | undefined;
  readonly identityBatchTimeoutMs?: number | undefined;
  readonly identityConcurrency?: number | undefined;
  readonly ownershipMode?: "none" | "file" | "command" | undefined;
  readonly ownershipTimeoutMs?: number | undefined;
  readonly ownershipHasPendingPrs?: boolean | undefined;
  readonly ownershipPendingPrCount?: number | undefined;
  readonly processScanBudgetMs?: number | undefined;
  readonly activeCount: number;
  readonly walkBudgetMs?: number | undefined;
  readonly proofTimeoutMs?: number | undefined;
  readonly hasForge: boolean;
  readonly forgeHasBatchLookup?: boolean | undefined;
  readonly uniqueAttachedBranches: number;
  readonly trustedRemoteCount: number;
  readonly remoteReachability?: Options["remoteReachability"];
  readonly branchPublication?: Options["branchPublication"];
  readonly lookupTimeoutMs?: number | undefined;
}

// Scale the default monotonic pass budget explicitly across each inspection
// stage (base, identity batches, ownership adapter + PR lookups, process scan,
// gate waves, GraphQL forge batches, and remote lookups). Explicit programmatic
// passBudgetMs or deadlineMs overrides bypass this calculation.
export function adaptivePassBudgetMs(input: AdaptivePassBudgetInput): number {
  let budget = defaultPassBudgetMs;
  const batches = Math.max(0, input.identityBatches);
  if (input.identityBudgetMs !== undefined) {
    budget = addCapped(budget, input.identityBudgetMs);
  } else if (batches > 0) {
    const concurrency =
      input.identityConcurrency !== undefined && input.identityConcurrency > 0
        ? Math.floor(input.identityConcurrency)
        : 1;
    let batchTimeoutMs: number;
    if (input.identityBatchTimeoutMs !== undefined) {
      batchTimeoutMs = Math.max(0, input.identityBatchTimeoutMs);
    } else if (input.identityEntries !== undefined && input.identityEntries > 0) {
      const entriesPerBatch = Math.ceil(input.identityEntries / batches);
      batchTimeoutMs = identityBatchBudgetMs(entriesPerBatch);
    } else {
      batchTimeoutMs = inspectionTimeout;
    }
    budget = addCapped(budget, Math.ceil(batches / concurrency) * batchTimeoutMs);
  }
  const lookupMs =
    input.lookupTimeoutMs === undefined || Number.isNaN(input.lookupTimeoutMs)
      ? defaultLookupTimeoutMs
      : Math.max(0, input.lookupTimeoutMs);
  if (input.ownershipMode === "command") {
    budget = addCapped(budget, Math.max(0, input.ownershipTimeoutMs ?? inspectionTimeout));
  } else if (input.ownershipMode === "file") {
    budget = addCapped(budget, inspectionTimeout);
  } else if (input.ownershipTimeoutMs !== undefined) {
    budget = addCapped(budget, Math.max(0, input.ownershipTimeoutMs));
  }
  const pendingPrCount =
    input.ownershipPendingPrCount !== undefined
      ? Math.max(0, input.ownershipPendingPrCount)
      : input.ownershipHasPendingPrs === true
        ? 1
        : 0;
  if (pendingPrCount > 0) {
    budget = addCapped(budget, Math.ceil(pendingPrCount / prLookupBatchSize) * lookupMs);
  }
  const active = Math.max(0, input.activeCount);
  if (active > 0) {
    const processScanMs = input.processScanBudgetMs ?? defaultProcessScanBudgetMs;
    budget = addCapped(budget, Math.max(0, processScanMs));
    const waves = Math.ceil(active / gateWaveSize);
    budget = addCapped(budget, waves * (2 * inspectionTimeout));
    const walkMs =
      input.walkBudgetMs === undefined || Number.isNaN(input.walkBudgetMs)
        ? defaultWalkBudgetMs
        : Math.max(0, input.walkBudgetMs);
    budget = addCapped(budget, active * walkMs);
    if (input.proofTimeoutMs !== undefined)
      budget = addCapped(budget, waves * input.proofTimeoutMs);
    if (input.hasForge && input.uniqueAttachedBranches > 0) {
      const forgeGroupSize =
        input.forgeHasBatchLookup === true ? forgeBatchSize : forgeFallbackWaveSize;
      budget = addCapped(
        budget,
        Math.ceil(input.uniqueAttachedBranches / forgeGroupSize) * lookupMs,
      );
    }
    if (input.remoteReachability !== "local-tracking") {
      const remoteLookups =
        Math.max(0, input.trustedRemoteCount) +
        (input.hasForge && input.branchPublication === "remote-reachable" ? 1 : 0);
      if (remoteLookups > 0) budget = addCapped(budget, remoteLookups * lookupMs);
    }
  }
  return budget;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type EligibilityDecision =
  | { readonly verdict: "pass" }
  | {
      readonly verdict: "keep";
      readonly reason: string;
      readonly next: string;
      readonly diagnostic?: string;
    };

export interface CandidateEligibility {
  readonly entry: Registration;
  readonly target: string | undefined;
  readonly admin: string | undefined;
  readonly context: Context;
  readonly decision: EligibilityDecision;
}

export interface PeerGitBaseline {
  readonly rawPaths: readonly Buffer[];
  readonly entries: readonly PeerGitEntry[];
  readonly adminFingerprints?: readonly (string | undefined)[];
}

export interface PreDiscoveredRepo {
  readonly entries: readonly Registration[];
  readonly common: string;
  readonly cwd: string;
}

export interface EligibilityOptions extends Options {
  readonly expectedRepoConfig?: RepoConfigPin | undefined;
  readonly onRepoConfigInvalid?: "keep" | undefined;
  readonly preDiscovered?: PreDiscoveredRepo | undefined;
  readonly previewFilter?: ((context: Context) => boolean) | undefined;
  readonly selectedTarget?: string | undefined;
  readonly selectedTargets?: ReadonlySet<string> | undefined;
  readonly selectedRegistration?: string | undefined;
  readonly selectedRegistrations?: ReadonlySet<string> | undefined;
  readonly identityScopePaths?: ReadonlySet<string> | undefined;
  readonly identityScopeBranch?: string | undefined;
  readonly passBudgetMs?: number | undefined;
  readonly processMount?: LinuxProcessMountProvider | undefined;
  readonly validationChildren?: ReadonlyMap<string, readonly string[]> | undefined;
  readonly capturePeerGitBaseline?: boolean | undefined;
  readonly runner?: GitInspection | undefined;
}

export interface EligibilityResult {
  readonly common: string;
  readonly cwd: string;
  readonly entries: readonly Registration[];
  readonly ownership: Ownership;
  readonly mountTable: Table | undefined;
  readonly processScanObservedAt: number;
  readonly deadlineMs: number;
  readonly peerGitBaseline?: PeerGitBaseline;
  readonly candidates: readonly CandidateEligibility[];
  readonly repoConfig: RepoWorktreeConfigResult | undefined;
  readonly repoConfigWarning: Warning | undefined;
}

function scopedGit(
  git: GitInspection,
  path: string,
  target: string | undefined,
  remainingTimeout: () => number,
): GitInspection {
  return (cwd, args, ceiling) => {
    const cap = remainingTimeout();
    if (cap <= 0) throw new InspectionTimeoutError("Eligibility pass exceeded monotonic deadline");
    const effectiveCeiling =
      target !== undefined && (cwd === target || cwd === path) ? checkoutCeiling(target) : ceiling;
    return git(cwd, args, effectiveCeiling);
  };
}

function selectIdentityIndices(
  entries: readonly Registration[],
  options: EligibilityOptions,
): Set<number> | undefined {
  const hasExplicitScope =
    options.selectedTarget !== undefined ||
    options.selectedTargets !== undefined ||
    options.selectedRegistration !== undefined ||
    options.selectedRegistrations !== undefined ||
    options.identityScopePaths !== undefined ||
    options.identityScopeBranch !== undefined;
  if (!hasExplicitScope && options.detached !== true) return undefined;
  const childTargets = new Set<string>();
  if (options.validationChildren !== undefined) {
    for (const children of options.validationChildren.values()) {
      for (const child of children) childTargets.add(child);
    }
  }
  const selected = new Set<number>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry === undefined) continue;
    if (hasExplicitScope) {
      if (
        (options.selectedRegistration !== undefined &&
          entry.raw === options.selectedRegistration) ||
        options.selectedRegistrations?.has(entry.raw) === true ||
        (entry.pathValid &&
          ((options.selectedTarget !== undefined && entry.path === options.selectedTarget) ||
            options.selectedTargets?.has(entry.path) === true ||
            options.identityScopePaths?.has(entry.path) === true ||
            childTargets.has(entry.path))) ||
        (options.identityScopeBranch !== undefined && entry.branch === options.identityScopeBranch)
      ) {
        selected.add(i);
      }
    } else if (options.detached === true && isDetachedLinked(entry)) {
      selected.add(i);
    }
  }
  return selected;
}

// Verify that declared validation children are registered linked worktrees
// sharing the parent's canonical common dir (F3). Clones, bare repos, and
// foreign-common checkouts are never excluded.
function verifyValidationSubtrees(
  declared: ReadonlyMap<string, readonly string[]> | undefined,
  entries: readonly Registration[],
  targets: readonly (string | undefined)[],
  identities: readonly Identity[],
  common: string,
  detached: boolean | undefined,
): Map<string, string[]> {
  const verified = new Map<string, string[]>();
  if (declared === undefined || declared.size === 0) return verified;
  const linkedByTarget = new Map<string, { admin: string }>();
  const expectedAdminParent = common + "/worktrees/";
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const target = targets[i];
    const candidate = identities[i]?.candidate;
    if (
      entry !== undefined &&
      !entry.primary &&
      (detached !== true || isDetachedLinked(entry)) &&
      target !== undefined &&
      candidate !== undefined &&
      candidate.target === target &&
      candidate.admin.startsWith(expectedAdminParent)
    ) {
      linkedByTarget.set(target, { admin: candidate.admin });
    }
  }
  for (const [parentTarget, children] of Array.from(declared)) {
    const validChildren: string[] = [];
    for (const child of children) {
      if (
        child !== parentTarget &&
        child.startsWith(parentTarget + "/") &&
        linkedByTarget.has(child)
      ) {
        validChildren.push(child);
      }
    }
    if (validChildren.length > 0) verified.set(parentTarget, validChildren);
  }
  return verified;
}

// Step 3 (and Step 5 revalidation): establish live eligibility directly under
// the active withGitSelection pass, sharing gateVerdicts without ever
// calling inventory() or reading any advisory cache (WL-live-retirement).
export async function evaluateEligibility(options: EligibilityOptions): Promise<EligibilityResult> {
  checkIndex();
  const monotonic = options.monotonic ?? (() => performance.now());
  const passStart = monotonic();
  const explicitDeadline =
    options.deadlineMs ??
    (options.passBudgetMs !== undefined ? passStart + options.passBudgetMs : undefined);
  let deadlineMs = explicitDeadline ?? passStart + defaultPassBudgetMs;
  const remainingTimeout = () =>
    Math.min(inspectionTimeout, Math.max(0, Math.floor(deadlineMs - monotonic())));

  const program = gitProgram();
  const git: GitInspection =
    options.runner ??
    ((cwd, args, ceiling) => {
      const cap = remainingTimeout();
      if (cap <= 0)
        return Promise.reject(new InspectionTimeoutError("Eligibility pass exceeded deadline"));
      return inspectGit(requireProgram(program), cwd, args, ceiling, cap);
    });
  const gitInput =
    options.runner !== undefined || program === undefined
      ? undefined
      : (cwd: string, args: string[], input: string | Buffer) => {
          const cap = remainingTimeout();
          if (cap <= 0)
            return Promise.reject(new InspectionTimeoutError("Eligibility pass exceeded deadline"));
          return inspectGitInput(requireProgram(program), cwd, args, input, undefined, cap);
        };
  const witnessDir = defaultWitnessDir(options.lockDir);
  const witness: StallWitnessProvider =
    options.stallWitness ?? createLinuxStallWitness(witnessDir === undefined ? {} : { witnessDir });
  const processMount =
    options.processMount ??
    createLinuxProcessMountProvider({
      ...(options.processes === undefined ? {} : { processSource: options.processes }),
      witness,
      monotonic,
      ...(options.containersConfig === undefined
        ? {}
        : { containersConfig: options.containersConfig }),
    });

  const { repo } = options;
  const discover = (query: DiscoveryQuery) =>
    discoverGit(program, repo, options.cwd, query, options.runner);
  const gitRepo = "git -C " + shellQuote(repo);

  let entries!: Registration[];
  let common!: string;
  let cwd!: string;
  if (options.preDiscovered !== undefined) {
    entries = [...options.preDiscovered.entries];
    common = options.preDiscovered.common;
    cwd = options.preDiscovered.cwd;
  } else {
    await witness.wrapHelper<void>(discoverWitnessScope(repo), async () => {
      const discoveredEntries = registrations(await discover("registrations"));
      const output = await discover("common-dir");
      if (output[output.length - 1] !== 10) throw new Error("Incomplete Git common directory");
      const cap = remainingTimeout();
      if (cap <= 0) throw new InspectionTimeoutError("Discovery exceeded monotonic deadline");
      const [discoveredCommon, discoveredCwd] = await outsideBatch(
        "paths",
        [utf8.decode(output.subarray(0, -1)), options.cwd],
        cap,
      );
      if (discoveredCommon === null || discoveredCommon === undefined)
        throw new Error("Could not resolve Git common directory");
      if (discoveredCwd === null || discoveredCwd === undefined)
        throw new Error("Could not resolve working directory");
      entries = discoveredEntries;
      common = discoveredCommon;
      cwd = discoveredCwd;
    });
  }

  const repoScope = repoWitnessScope(common);
  let mountTable: Table | undefined = options.mountTable;
  let processScanObservedAt = monotonic();
  let scanPromise: ReturnType<LinuxProcessMountProvider["scanBatchWithSnapshot"]> | undefined;
  let activeContexts: Context[] = [];
  let effectiveOptions: Options | undefined;
  const processes: Context["processes"] = async (candidates, allow) => {
    scanPromise ??= processMount.scanBatchWithSnapshot(candidates, allow, {
      deadlineMs,
      ...(options.containersConfig === undefined
        ? {}
        : { containersConfig: options.containersConfig }),
    });
    const scanned = await scanPromise;
    processScanObservedAt = scanned.observedAt;
    if (options.mountTable === undefined) {
      mountTable = scanned.mountTable;
      if (mountTable !== undefined) {
        if (effectiveOptions !== undefined) effectiveOptions.mountTable = mountTable;
        for (const ctx of activeContexts) ctx.mountTable = mountTable;
      }
    }
    if (process.platform === "linux" && mountTable === undefined) {
      return {
        paths: [],
        complete: false,
        partial: true,
        failure: "Unreadable or invalid /proc/self/mountinfo",
      };
    }
    return scanned.view;
  };

  let result!: EligibilityResult;
  await witness.wrapHelper<void>(repoScope, async () => {
    const effective: Options = emptyOptions(options.repo, cwd);
    effective.ignored = options.ignored;
    effective.proof = options.proof;
    effective.evidenceProofCli = options.evidenceProofCli;
    effective.ownership = options.ownership;
    effective.processAllowlist = options.processAllowlist;
    effective.now = options.now;
    effective.forge = options.forge;
    effective.branchPublication = options.branchPublication;
    effective.remoteLookup = options.remoteLookup;
    effective.remoteReachability = options.remoteReachability;
    effective.trustedRemotes = options.trustedRemotes;
    effective.lookupTimeoutMs = options.lookupTimeoutMs;
    effective.identityLookup = options.identityLookup;
    effective.releasedAt = options.releasedAt;
    effective.processes = options.processes;
    effective.detached = options.detached;
    effective.allowDetachedWithoutPolicy = options.allowDetachedWithoutPolicy;
    effective.defaultBranch = options.defaultBranch;
    effective.refs = options.refs;
    effective.patterns = options.patterns;
    effective.minIdleHours = options.minIdleHours;
    effective.walkBudgetMs = options.walkBudgetMs;
    effective.monotonic = options.monotonic;
    effective.stallWitness = options.stallWitness;
    effective.journalDir = options.journalDir;
    effective.lockDir = options.lockDir;
    effective.recoveryCommand = options.recoveryCommand;
    effective.journalDirCheck = options.journalDirCheck;
    effective.admissionProbe = options.admissionProbe;
    effective.journalLstat = options.journalLstat;
    effective.automatic = options.automatic;
    effective.autoRetireEnabled = options.autoRetireEnabled;
    effective.optOutLabels = options.optOutLabels;
    effective.singlePathRetry = options.singlePathRetry;
    effective.mountTable = mountTable;
    effective.processMount = undefined;
    effective.treeLstat = options.treeLstat;
    effective.excludedSubtrees = options.excludedSubtrees;
    effective.deadlineMs = deadlineMs;
    effective.containersConfig = options.containersConfig;
    const elapsedMs = () => Math.max(0, monotonic() - passStart);
    const budgetMs = () => Math.max(0, deadlineMs - passStart);
    let timeoutStage: TimeoutStage | undefined;
    let repoConfigTimedOutAt: number | undefined;
    let repoConfigBudget: number | undefined;
    let repoConfig: RepoWorktreeConfigResult | undefined;
    try {
      repoConfig = await loadRepoWorktreeConfig(
        {
          repo,
          common,
          git,
          gitInput,
          defaultBranch: options.defaultBranch,
          trustedRemotes: options.trustedRemotes,
        },
        options.onRepoConfigInvalid,
      );
    } catch (error) {
      if (
        !(error instanceof InspectionTimeoutError) &&
        !(options.onRepoConfigInvalid === "keep" && error instanceof StalledWitnessError)
      )
        throw error;
      timeoutStage = "repo-config";
      repoConfigTimedOutAt = elapsedMs();
      repoConfigBudget = budgetMs();
    }
    const merged = mergeRepoWorktreeConfig(
      options,
      repoConfig?.status === "ok" ? repoConfig.config : undefined,
    );
    const livePin = repoConfigPin(repoConfig);
    const expected = options.expectedRepoConfig;
    const configChanged =
      expected !== undefined &&
      (expected.ref !== livePin.ref || expected.blobOid !== livePin.blobOid);
    const configFix =
      repoConfig?.status === "invalid" ? repoConfigFix(repoConfig.remote) : undefined;
    const repoConfigWarning =
      repoConfig?.status === "invalid"
        ? { code: "repo-config-invalid", message: repoConfig.detail + ". " + configFix }
        : merged.warning;
    effectiveOptions = effective;
    if (program === undefined || !(await validPolicy(effective, git, common)))
      effective.defaultBranch = undefined;
    const effectiveRetry = policyRetry(effective);
    effective.ignored = merged.ignored;
    effective.branchPublication = merged.branchPublication;
    const rawEntries = entries.map((entry) => entry.raw);
    const selectedIdentityIndices = selectIdentityIndices(entries, options);
    const classifyOptions: ClassifyOptions | undefined =
      selectedIdentityIndices === undefined && options.capturePeerGitBaseline !== true
        ? undefined
        : {
            ...(selectedIdentityIndices === undefined
              ? {}
              : { selectedIndices: selectedIdentityIndices }),
            ...(options.capturePeerGitBaseline === true ? { capturePeerGit: true } : {}),
          };
    const identityBatches = identityBatchCount(rawEntries, common, classifyOptions);
    const identityBudgetMs = identitySupervisorBudgetMs(rawEntries, common, classifyOptions);
    if (explicitDeadline === undefined) {
      deadlineMs =
        passStart +
        adaptivePassBudgetMs({
          identityBatches,
          identityBudgetMs,
          activeCount: 0,
          hasForge: false,
          uniqueAttachedBranches: 0,
          trustedRemoteCount: 0,
        });
      effective.deadlineMs = deadlineMs;
    }
    const lookup = (data: string[]) => {
      const cap = Math.max(0, Math.floor(deadlineMs - monotonic()));
      if (cap <= 0)
        throw new InspectionTimeoutError("Eligibility pass exceeded monotonic deadline");
      return lookupIdentities(data, program ?? null, cap);
    };
    const identityBudgetSnapshot = budgetMs();
    const { targets, shared, identities, peerGitEntries, adminFingerprints } =
      await resolveIdentities(
        entries,
        common,
        gitRepo,
        program === undefined ? lookup : (options.identityLookup ?? lookup),
        classifyOptions,
      );
    const identityDiagnostic = identities.some((id) => id.timedOut === true)
      ? formatTimeoutDiagnostic("identity-batch", elapsedMs(), identityBudgetSnapshot)
      : undefined;
    if (
      timeoutStage === undefined &&
      explicitDeadline !== undefined &&
      monotonic() >= explicitDeadline
    )
      timeoutStage = "identity-batch";

    const verifiedExcluded = verifyValidationSubtrees(
      options.validationChildren,
      entries,
      targets,
      identities,
      common,
      options.detached,
    );
    if (verifiedExcluded.size > 0) effective.excludedSubtrees = verifiedExcluded;

    const registeredPaths = [
      ...entries.filter((e) => e.pathValid).map((e) => e.path),
      ...targets.filter((t) => t !== undefined),
    ];

    const ownershipOptions: Options = emptyOptions(options.repo, cwd);
    ownershipOptions.refs = options.refs;
    ownershipOptions.patterns = options.patterns;
    ownershipOptions.ownership = options.ownership;
    ownershipOptions.now = options.now;
    ownershipOptions.releasedAt = options.releasedAt;
    ownershipOptions.forge = options.forge;
    ownershipOptions.lookupTimeoutMs = options.lookupTimeoutMs;
    const ownership = await ownershipPass(
      ownershipOptions,
      entries.find((entry) => entry.head)?.head.length ?? 0,
      witness,
      repoScope,
    );
    const ownershipTimedOut = explicitDeadline !== undefined && monotonic() >= explicitDeadline;
    if (ownershipTimedOut && timeoutStage === undefined) {
      timeoutStage =
        ownership.budget?.hasPendingPrs === true ? "ownership-pr-lookup" : "ownership-adapter";
    }

    const contexts = entries.map((entry, index): Context => {
      return {
        admin: undefined,
        treeConfig: undefined,
        ownership,
        processes,
        entry,
        options: effective,
        common,
        git: scopedGit(git, entry.path, targets[index], remainingTimeout),
        program,
        target: targets[index],
        sharedTarget: shared[index] === true,
        candidate: identities[index]?.candidate,
        identityTimedOut: identities[index]?.timedOut === true,
        identityNext: identities[index]?.next ?? gitRepo + " worktree list --porcelain",
        registeredPaths,
        gitRepo,
        retry: effectiveRetry,
        processScanAllowsSecondary: undefined,
        forgeObservation: undefined,
        processScanObservedAt: undefined,
        mountTable,
        containerInspection: options.containersConfig === "none" ? "skipped-by-config" : undefined,
        evidenceFiles: undefined,
        ignoredEntries: undefined,
        prunedDisposable: undefined,
        sparseSkipWorktree: undefined,
      };
    });
    activeContexts =
      options.detached === true
        ? contexts.filter(({ entry }) => isDetachedLinked(entry))
        : contexts;

    // Keep discovery, shared-target checks, registration indices and the peer
    // Git baseline global. Run gates only for the requested scope.
    if (options.previewFilter !== undefined)
      activeContexts = activeContexts.filter(options.previewFilter);
    if (options.selectedTarget !== undefined)
      activeContexts = activeContexts.filter((c) => c.target === options.selectedTarget);
    if (options.selectedTargets !== undefined) {
      const targetsSet = options.selectedTargets;
      activeContexts = activeContexts.filter(
        (c) => c.target !== undefined && targetsSet.has(c.target),
      );
    }
    if (options.selectedRegistration !== undefined)
      activeContexts = activeContexts.filter((c) => c.entry.raw === options.selectedRegistration);
    if (options.selectedRegistrations !== undefined) {
      const regsSet = options.selectedRegistrations;
      activeContexts = activeContexts.filter((c) => regsSet.has(c.entry.raw));
    }
    if (explicitDeadline === undefined) {
      const attachedBranches = new Set<string>();
      for (const context of activeContexts) {
        if (context.entry.branch !== null) attachedBranches.add(context.entry.branch);
      }
      const ownBudget = ownership.budget;
      const ownershipMode =
        ownBudget?.mode === "command" || ownBudget?.mode === "file" || ownBudget?.mode === "none"
          ? ownBudget.mode
          : undefined;
      deadlineMs =
        passStart +
        adaptivePassBudgetMs({
          identityBatches,
          identityBudgetMs,
          ownershipMode,
          ownershipTimeoutMs: ownBudget?.timeoutMs,
          ownershipHasPendingPrs: ownBudget?.hasPendingPrs,
          ownershipPendingPrCount: ownBudget?.pendingPrCount,
          activeCount: activeContexts.length,
          walkBudgetMs: options.walkBudgetMs,
          proofTimeoutMs: options.proof?.timeoutMs,
          hasForge: options.forge !== undefined,
          forgeHasBatchLookup: options.forge?.lookupBranches !== undefined,
          uniqueAttachedBranches: attachedBranches.size,
          trustedRemoteCount: options.trustedRemotes?.size ?? 0,
          remoteReachability: options.remoteReachability,
          branchPublication: effective.branchPublication,
          lookupTimeoutMs: options.lookupTimeoutMs,
        });
      effective.deadlineMs = deadlineMs;
    }
    let gateExpiredStage: TimeoutStage | undefined;
    let gateExpiredElapsed: number | undefined;
    let gateExpiredBudget: number | undefined;
    let decisions: Map<Context, EligibilityDecision>;
    if (repoConfig !== undefined && (configFix !== undefined || configChanged)) {
      decisions = new Map<Context, EligibilityDecision>();
      for (const context of activeContexts) {
        decisions.set(context, {
          verdict: "keep",
          reason: configFix === undefined ? "checkout-changed" : "unverified-policy",
          next: configFix ?? gitRepo + " worktree list --porcelain",
        });
      }
    } else if (repoConfig === undefined || ownershipTimedOut || monotonic() >= deadlineMs) {
      decisions = new Map<Context, EligibilityDecision>();
      const timeoutNext = hasUserinfo(effectiveRetry) ? "swarmready help worktree" : effectiveRetry;
      const stage: TimeoutStage =
        repoConfig === undefined
          ? "repo-config"
          : (timeoutStage ??
            (identityDiagnostic !== undefined
              ? "identity-batch"
              : ownership.budget?.hasPendingPrs === true
                ? "ownership-pr-lookup"
                : ownership.budget?.mode === "command" || ownership.budget?.mode === "file"
                  ? "ownership-adapter"
                  : "identity-batch"));
      const diagnostic =
        repoConfig === undefined &&
        repoConfigTimedOutAt !== undefined &&
        repoConfigBudget !== undefined
          ? formatTimeoutDiagnostic("repo-config", repoConfigTimedOutAt, repoConfigBudget)
          : formatTimeoutDiagnostic(stage, elapsedMs(), budgetMs());
      for (const context of activeContexts) {
        decisions.set(context, {
          verdict: "keep",
          reason: "inspection-timeout",
          next: timeoutNext,
          diagnostic,
        });
      }
    } else {
      try {
        decisions = await gateVerdicts(activeContexts, {
          passStart,
          deadlineMs,
          monotonic,
          identityDiagnostic,
          onDeadlineExceeded: (stage, elapsed, budget) => {
            if (gateExpiredStage === undefined) {
              gateExpiredStage = stage;
              gateExpiredElapsed = elapsed;
              gateExpiredBudget = budget;
            }
          },
        });
      } catch (error) {
        const timedOut = error instanceof StalledWitnessError;
        const reason = timedOut ? "inspection-timeout" : "inspection-incomplete";
        const errNext = hasUserinfo(effectiveRetry) ? "swarmready help worktree" : effectiveRetry;
        const diagnostic = timedOut
          ? formatTimeoutDiagnostic(
              gateExpiredStage ?? "gate-40-git-identity",
              elapsedMs(),
              budgetMs(),
            )
          : undefined;
        decisions = new Map<Context, EligibilityDecision>();
        for (const context of activeContexts) {
          decisions.set(context, {
            verdict: "keep",
            reason,
            next: errNext,
            ...(diagnostic === undefined ? {} : { diagnostic }),
          });
        }
      }
    }

    // On Linux, if checkout-process was bypassed by a test harness preload and
    // no scan ran yet, still read a live mountinfo snapshot so Step 6 has a real
    // baseline (failing closed if /proc/self/mountinfo is unreadable).
    if (
      !ownershipTimedOut &&
      scanPromise === undefined &&
      process.platform === "linux" &&
      mountTable === undefined
    ) {
      try {
        mountTable = processMount.readMountSnapshot();
        effective.mountTable = mountTable;
        for (const ctx of activeContexts) ctx.mountTable = mountTable;
      } catch {
        // Leave mountTable undefined so the fail-closed check below keeps passing candidates.
      }
    }

    // On Linux, if no mountinfo snapshot could be captured, fail closed on any passing candidate.
    if (process.platform === "linux" && mountTable === undefined) {
      for (const context of activeContexts) {
        if (decisions.get(context)?.verdict === "pass") {
          const retryNext = options.singlePathRetry?.(context) ?? context.retry;
          decisions.set(context, {
            verdict: "keep",
            reason: "unknown-checkout-process",
            next: hasUserinfo(retryNext) ? "swarmready help worktree" : retryNext,
          });
        }
      }
    }

    // If local monotonic deadline expired during gate evaluation, downgrade any
    // pass to inspection-timeout -> R.
    if (monotonic() >= deadlineMs) {
      const downgradeDiag = formatTimeoutDiagnostic(
        gateExpiredStage ?? "gate-40-git-identity",
        gateExpiredElapsed ?? elapsedMs(),
        gateExpiredBudget ?? budgetMs(),
      );
      for (const context of activeContexts) {
        if (decisions.get(context)?.verdict === "pass") {
          const retryNext = options.singlePathRetry?.(context) ?? context.retry;
          decisions.set(context, {
            verdict: "keep",
            reason: "inspection-timeout",
            next: hasUserinfo(retryNext) ? "swarmready help worktree" : retryNext,
            diagnostic: downgradeDiag,
          });
        }
      }
    }

    let peerGitBaseline: PeerGitBaseline | undefined;
    if (
      options.capturePeerGitBaseline === true &&
      activeContexts.some((context) => decisions.get(context)?.verdict === "pass")
    ) {
      const cap = remainingTimeout();
      if (cap <= 0) {
        const peerDiag = formatTimeoutDiagnostic(
          "step5-peer-git-snapshot",
          elapsedMs(),
          budgetMs(),
        );
        for (const context of activeContexts) {
          if (decisions.get(context)?.verdict === "pass") {
            const retryNext = options.singlePathRetry?.(context) ?? context.retry;
            decisions.set(context, {
              verdict: "keep",
              reason: "inspection-timeout",
              next: hasUserinfo(retryNext) ? "swarmready help worktree" : retryNext,
              diagnostic: peerDiag,
            });
          }
        }
      } else {
        const rawPaths = entries.map((entry) => latin1PathBytes(entry.raw));
        const native = process.argv[0] === "scriptc";
        const canReusePeerEntries =
          peerGitEntries !== undefined &&
          peerGitEntries.length === rawPaths.length &&
          (!native || !peerGitEntries.some((item) => item.status === "error"));
        const peerEntries = canReusePeerEntries
          ? peerGitEntries
          : await peerGitSnapshot(rawPaths, cap);
        const verifiedFingerprints =
          canReusePeerEntries &&
          adminFingerprints !== undefined &&
          adminFingerprints.length === rawPaths.length
            ? adminFingerprints
            : undefined;
        peerGitBaseline = {
          rawPaths,
          entries: peerEntries,
          ...(verifiedFingerprints === undefined
            ? {}
            : { adminFingerprints: verifiedFingerprints }),
        };
      }
    }

    // Keep registration indices stable for journal matching and direct keep rows.
    const candidates: CandidateEligibility[] = contexts.map((context) => {
      context.processScanObservedAt = processScanObservedAt;
      const decision = decisions.get(context) ?? {
        verdict: "keep",
        reason:
          options.detached === true && !isDetachedLinked(context.entry)
            ? "checkout-changed"
            : "inspection-incomplete",
        next: hasUserinfo(effectiveRetry) ? "swarmready help worktree" : effectiveRetry,
      };
      return {
        entry: context.entry,
        target: context.target,
        admin: context.admin ?? context.candidate?.admin,
        context,
        decision,
      };
    });

    result = {
      common,
      cwd,
      entries,
      ownership,
      mountTable,
      processScanObservedAt,
      deadlineMs,
      ...(peerGitBaseline === undefined ? {} : { peerGitBaseline }),
      candidates,
      repoConfig,
      repoConfigWarning,
    };
  });
  return result;
}
