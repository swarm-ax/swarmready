import { mkdirSync, rmdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { shellQuote, ToolError, type Warning } from "../shared/output.ts";
import {
  adminAdmissionKey,
  admitBatch,
  AdmissionUnavailableError,
  compareAdmissionKeys,
  defaultAdmitBudgetMs,
  pathAdmissionKey,
  type AdmissionGroup,
  type AdmittedGroup,
  type RetireAdmissionProvider,
} from "./admission.ts";
import { publishAdvisoryCache } from "./advisory.ts";
import { executeManualEvidenceDiscard } from "./discard.ts";
import {
  evaluateEligibility,
  type CandidateEligibility,
  type EligibilityOptions,
  type EligibilityResult,
} from "./eligibility.ts";
import {
  evidenceProofRetry,
  hasEvidenceProofCli,
  parseEvidenceProofFlag,
  resolveEvidenceProofPolicy,
  validateEvidenceProofCli,
  type EvidenceProofCliSpec,
} from "./evidence-proof-cli.ts";
import { github } from "./forge.ts";
import {
  createOptions,
  defaultMinIdleHours,
  emptyOptions,
  type Context,
  type Options,
} from "./gate.ts";
import { gitProgram, requireProgram, withGitSelection } from "./git-program.ts";
import {
  discoverGit,
  inspectGit,
  inspectGitInput,
  InspectionTimeoutError,
  inspectionTimeout,
  outsideBatch,
  outsideCanonicalTarget,
  type DiscoveryQuery,
  type GitInspection,
  type PathStatResult,
} from "./git.ts";
import {
  identitySupervisorBudgetMs,
  lookupIdentities,
  resolveIdentities,
  type Identity,
} from "./identity-batch.ts";
import { emptyIgnoredPolicy, ignoredOption, ignoredRetry } from "./ignored-policy.ts";
import {
  checkIndex,
  formatTimeoutComment,
  formatTimeoutDiagnostic,
  type TimeoutStage,
} from "./inventory.ts";
import {
  builtInRecoveryCommand,
  defaultJournalDir,
  utf8PathBytes,
  type CheckoutPins,
  type DispatchRecord,
} from "./journal.ts";
import {
  currentUid,
  defaultLockDir,
  defaultWitnessDir,
  type DirectoryCheckOptions,
} from "./lock-dir.ts";
import { loadRetireProject, releaseRegistered } from "./missing-admin-release.ts";
import { recoveryHint, removeSealedCandidate } from "./missing-admin-retire.ts";
import type { LinuxProcessEvidence } from "./mounts.ts";
import type { LinuxProcessVisibility } from "./observation.ts";
import {
  missingSeam,
  platformSeams,
  type AdmissionHold,
  type AdmissionKey,
  type CreateAdmission,
  type PlatformSeams,
  type StallWitnessProvider,
} from "./platform.ts";
import type { SnapshotProvider } from "./process-mount.ts";
import {
  captureCheckoutPins,
  checkExplicitOrphanJournal,
  displayIdForRecord,
  reconcileJournalUnderAdmission,
  scanOrphanJournal,
  type AdmissionProbeFn,
} from "./recovery.ts";
import { isDetachedLinked, registrations, type Registration } from "./registrations.ts";
import {
  defaultReleaseBudgetMs,
  executeResourceRelease,
  type ClosePlan,
  type ValidationChildPlan,
} from "./release.ts";
import { hasUserinfo } from "./remote-url.ts";
import { defaultPostBudgetMs, removeCandidate } from "./remove.ts";
import {
  loadRepoWorktreeConfig,
  repoConfigMissingWarning,
  repoConfigPin,
  type RepoConfigPin,
} from "./repo-config.ts";
import type { RetireEnvironment, RetireResult } from "./retire.ts";
import {
  defaultCommitBudgetMs,
  defaultSealBudgetMs,
  revalidateCandidates,
} from "./revalidation.ts";
import {
  effectiveSealBudgetMs,
  hashIndexSnapshot,
  linuxVisibilityConsentNext,
  sealCandidate,
  type Step7LaunchPayload,
} from "./seal.ts";
import {
  discoverWitnessScope,
  pathWitnessScope,
  repoWitnessScope,
  StalledWitnessError,
} from "./stall-witness.ts";
import { defaultUserConfigPath, readUserRetireConfig } from "./user-config.ts";
import { withoutWitnessContext } from "./witness-context.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const defaultDiscoverBudgetMs = 5000;

const incompleteAdvisoryReasons = new Set([
  "unknown-checkout-process",
  "inspection-timeout",
  "inspection-incomplete",
  "admission-timeout",
  "stat-timeout",
  "invalid-journal",
  "batch-halted",
]);

function hasIncompleteRows(rows: readonly RetireRow[]): boolean {
  return rows.some((row) => incompleteAdvisoryReasons.has(row.reason));
}

function orphanScanHasErrors(scan: Awaited<ReturnType<typeof scanOrphanJournal>>): boolean {
  return (
    scan.degraded ||
    scan.findings.some(
      (f) =>
        f.kind === "stat-timeout" || f.kind === "invalid-journal" || f.kind === "admin-unverified",
    )
  );
}

export interface RetireRow {
  readonly id?: string;
  readonly path?: string;
  readonly branch?: string | null;
  readonly head?: string;
  readonly ownership?: Context["ownership"]["mode"];
  readonly verdict: "keep" | "retired" | "already-retired" | "retire";
  readonly reason: string;
  readonly message?: string;
  readonly next: string;
  readonly diagnostic?: string;
  readonly mutated?: boolean;
  readonly container_inspection?: "skipped-by-config";
  readonly process_visibility?: "same-uid-visible";
  readonly process_evidence?:
    | readonly import("./darwin.ts").DarwinReport[]
    | LinuxProcessEvidence
    | null;
  readonly exclusions?: string;
}

export function formatRetireRowHuman(row: RetireRow): string {
  const timeoutComment = formatTimeoutComment(row.reason, row.diagnostic);
  return [
    row.verdict,
    ...(row.id === undefined ? [] : [row.id]),
    row.reason,
    ...(row.ownership === undefined ? [] : ["ownership=" + row.ownership]),
    ...(row.container_inspection === undefined
      ? []
      : ["container_inspection=" + row.container_inspection]),
    ...(row.message === undefined || row.message === "" ? [] : [row.message]),
    ...(row.process_visibility === undefined
      ? []
      : [
          "process_visibility=" + row.process_visibility,
          "process_evidence=" + JSON.stringify(row.process_evidence ?? null),
          row.exclusions,
        ]),
    ...(row.diagnostic === undefined || timeoutComment !== undefined
      ? []
      : ["diagnostic=" + row.diagnostic]),
    row.next,
    ...(timeoutComment === undefined ? [] : [timeoutComment]),
  ].join(" ");
}

function buildKeepRow(
  id: string,
  path: string,
  branch: string | null,
  head: string,
  ownership: Context["ownership"]["mode"],
  reason: string,
  next: string,
  diagnostic: string | undefined,
  mutated: boolean | undefined,
  containerInspection: "skipped-by-config" | undefined,
): RetireRow {
  return {
    id,
    path,
    branch,
    head,
    ownership,
    verdict: "keep",
    reason,
    next,
    ...(diagnostic === undefined ? {} : { diagnostic }),
    ...(mutated === undefined ? {} : { mutated }),
    ...(containerInspection === undefined ? {} : { container_inspection: containerInspection }),
  };
}

export interface DiscardConfirmation {
  readonly relPath: string;
  readonly sha256: string;
}

export interface ParsedRetireArgs {
  readonly options: Options;
  readonly paths: readonly string[];
  readonly apply: boolean;
  readonly project?: ReturnType<typeof loadRetireProject>;
  readonly preserveVolumes?: boolean;
  readonly branch: string | undefined;
  readonly mode: "advise" | "auto";
  readonly processVisibility: LinuxProcessVisibility;
  readonly userConfigPath: string | undefined;
  readonly discardEvidence: readonly DiscardConfirmation[];
  readonly commitTimeoutMs: number;
}

export interface CandidateReleaseConfig {
  readonly recordDir?: string;
  readonly recordInspectCommand?: string;
  readonly plan?: ClosePlan;
  readonly expectedPlanSha256?: string;
  readonly verifyLiveOwnership?: () => Promise<boolean>;
  readonly onStepStart?: (stepId: string) => void;
}

export interface RetireRuntimeOverrides {
  readonly seams?: PlatformSeams;
  readonly forge?: Options["forge"];
  readonly remoteLookup?: Options["remoteLookup"];
  readonly processes?: Options["processes"];
  readonly processMount?: SnapshotProvider;
  readonly admission?: RetireAdmissionProvider;
  readonly stallWitness?: StallWitnessProvider;
  readonly runner?: GitInspection;
  readonly identityLookup?: Options["identityLookup"];
  readonly now?: () => number;
  readonly monotonic?: () => number;
  readonly admitBudgetMs?: number;
  readonly passBudgetMs?: number;
  readonly finalBudgetMs?: number;
  readonly releaseBudgetMs?: number;
  readonly sealBudgetMs?: number;
  readonly commitBudgetMs?: number;
  readonly postBudgetMs?: number;
  readonly journalDir?: string;
  readonly journalDirCheck?: DirectoryCheckOptions;
  readonly lockDir?: string;
  readonly lockDirCheck?: DirectoryCheckOptions;
  readonly advisoryDir?: string;
  readonly quarantineDir?: string;
  readonly preferenceCommand?: string;
  readonly resourceRetryCommand?: string;
  readonly recoveryCommand?: string;
  readonly autoRetireEnabled?: boolean;
  readonly optOutLabels?: readonly string[];
  readonly validationChildren?: ReadonlyMap<string, readonly string[]>;
  readonly releaseByTarget?: ReadonlyMap<string, CandidateReleaseConfig>;
  readonly groupAlive?: (pgid: number) => boolean;
  readonly graceMs?: number;
  readonly lstatPath?: (path: string) => PathStatResult;
  readonly onAfterRelease?: (info: {
    readonly pass: 1 | 2;
    readonly releasedAt: number;
    readonly targets: readonly string[];
  }) => void | Promise<void>;
  readonly onBeforeSeal?: (info: {
    readonly candidateIndex: number;
    readonly target: string;
    readonly admin: string;
  }) => void | Promise<void>;
  readonly onBeforeRemove?: (info: {
    readonly candidateIndex: number;
    readonly target: string;
    readonly admin: string;
    readonly payload: Step7LaunchPayload;
    readonly dispatchRecord: DispatchRecord;
  }) => void | Promise<void>;
  readonly onRemoveEvent?: (event: string) => void | Promise<void>;
  readonly onSealEvent?: (event: string) => void;
}

function listNext(repo: string): string {
  const cmd = "git -C " + shellQuote(repo) + " worktree list --porcelain";
  return hasUserinfo(cmd) ? "swarmready help worktree" : cmd;
}

function safeNext(cmd: string): string {
  return hasUserinfo(cmd) ? "swarmready help worktree" : cmd;
}

function usage(): never {
  throw new ToolError(
    "WORKTREE_USAGE",
    "Invalid worktree command or option.",
    "Run swarmready help worktree.",
  );
}

// Parse all retire CLI options. Rejects malformed or mutually exclusive
// combinations with WORKTREE_USAGE (exit 2), while keeping --discard-evidence
// combinations with selectors or automatic mode structured so Step 1.2
// returns discard-rejected -> E per WL-evidence-discard.
export function parseRetireArgs(
  args: readonly string[],
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): ParsedRetireArgs {
  const options: Options = emptyOptions(cwd, cwd);
  const evidenceProof: EvidenceProofCliSpec = {};
  const paths: string[] = [];
  const discardEvidence: DiscardConfirmation[] = [];
  let apply = false;
  let configPath: string | undefined;
  let preserveVolumes = false;
  let branch: string | undefined;
  let mode: "advise" | "auto" = "advise";
  let modeSeen = false;
  let processVisibility: ParsedRetireArgs["processVisibility"] | undefined;
  let repoSeen = false;
  let userConfigPath: string | undefined;
  let commitTimeoutMs = defaultCommitBudgetMs;
  let commitTimeoutSeen = false;
  let repository: string | undefined;
  let maxAge = 60000;
  let maxAgeSeen = false;
  let lookupTimeoutSeen = false;
  let minIdleSeen = false;
  let walkBudgetSeen = false;
  let defaultBranchSeen = false;

  for (let i = 0; i < args.length;) {
    const flag = args[i];
    if (flag === undefined || !flag.startsWith("--") || flag === "--") usage();
    if (flag === "--preserve-volumes") {
      if (preserveVolumes) usage();
      preserveVolumes = true;
      i++;
      continue;
    }
    if (flag === "--detached") {
      if (options.detached === true) usage();
      options.detached = true;
      i++;
      continue;
    }
    if (flag === "--apply") {
      if (apply) usage();
      apply = true;
      i += 1;
      continue;
    }
    const value = args[i + 1];
    if (flag === "--process-visibility") {
      if (processVisibility !== undefined || (value !== "strict" && value !== "same-uid-visible"))
        throw new ToolError(
          "WORKTREE_USAGE",
          "Invalid or repeated --process-visibility option.",
          platform === "darwin" || platform === "linux"
            ? "Pass --process-visibility same-uid-visible or --process-visibility strict once."
            : "Pass --process-visibility strict once or omit it.",
        );
      if (value === "same-uid-visible" && platform !== "darwin" && platform !== "linux")
        throw new ToolError(
          "WORKTREE_USAGE",
          "--process-visibility same-uid-visible requires Linux or macOS.",
          "Use --process-visibility strict.",
        );
      processVisibility = value;
      i += 2;
      continue;
    }
    if (
      value === undefined ||
      (value === "" && flag !== "--ignored-disposable") ||
      value.startsWith("--")
    )
      usage();
    if (flag !== "--trusted-remote" && hasUserinfo(value)) usage();
    i += 2;

    if (flag === "--config") {
      if (
        configPath !== undefined ||
        value.startsWith("-") ||
        !value.trim() ||
        /[\p{Cc}\p{Cs}]/u.test(value)
      )
        usage();
      configPath = resolve(cwd, value);
    } else if (flag === "--repo-dir") {
      if (repoSeen) usage();
      repoSeen = true;
      options.repo = resolve(cwd, value);
    } else if (flag === "--path") {
      paths.push(resolve(cwd, value));
    } else if (flag === "--branch") {
      if (branch !== undefined || value.trim() === "" || /[\r\n\0]/u.test(value)) usage();
      branch = value;
    } else if (flag === "--mode") {
      if (modeSeen || (value !== "advise" && value !== "auto")) usage();
      modeSeen = true;
      mode = value;
    } else if (flag === "--user-config") {
      if (userConfigPath !== undefined || /[\r\n\0]/u.test(value)) usage();
      userConfigPath = resolve(cwd, value);
    } else if (flag === "--discard-evidence") {
      const eq = value.lastIndexOf("=");
      if (eq <= 0) {
        discardEvidence.push({ relPath: value, sha256: "" });
      } else {
        discardEvidence.push({ relPath: value.slice(0, eq), sha256: value.slice(eq + 1) });
      }
    } else if (flag === "--commit-timeout-ms") {
      if (commitTimeoutSeen || !/^[1-9]\d*$/u.test(value) || Number(value) > 2147483647) usage();
      commitTimeoutSeen = true;
      commitTimeoutMs = Number(value);
    } else if (flag === "--process-allowlist") {
      if (options.processAllowlist !== undefined) usage();
      options.processAllowlist = value === "none" ? [] : value.split(",");
      if (options.processAllowlist.includes(""))
        throw new ToolError(
          "WORKTREE_USAGE",
          "Empty name in --process-allowlist.",
          "Pass comma-separated names or --process-allowlist none.",
        );
    } else if (flag === "--ownership") {
      if (options.ownership !== undefined) usage();
      options.ownership = value === "none" ? value : resolve(cwd, value);
    } else if (flag === "--default-branch") {
      if (defaultBranchSeen) usage();
      defaultBranchSeen = true;
      options.defaultBranch = value;
    } else if (flag === "--protected-ref") {
      options.refs.push(value);
    } else if (flag === "--protected-pattern") {
      options.patterns.push(value);
    } else if (flag === "--github-repo") {
      if (!/^[\w-]+\/[\w.-]+$/u.test(value) || repository !== undefined) usage();
      repository = value;
    } else if (flag === "--branch-publication") {
      if (
        options.branchPublication !== undefined ||
        (value !== "exact-pr" && value !== "remote-reachable")
      )
        usage();
      options.branchPublication = value;
    } else if (flag === "--remote-reachability") {
      if (
        options.remoteReachability !== undefined ||
        (value !== "trusted-remote" && value !== "local-tracking")
      )
        usage();
      options.remoteReachability = value;
    } else if (flag === "--trusted-remote") {
      const split = value.indexOf("=");
      const name = value.slice(0, split);
      const url = value.slice(split + 1);
      options.trustedRemotes ??= new Map();
      if (
        split < 1 ||
        !url ||
        !/^\w[\w.-]*$/u.test(name) ||
        /[\r\n]/u.test(url) ||
        options.trustedRemotes.has(name)
      )
        usage();
      if (hasUserinfo(url))
        throw new ToolError(
          "WORKTREE_USAGE",
          "Remote " + name + " contains user information.",
          "Pass a URL without user information and configure a credential helper.",
        );
      options.trustedRemotes.set(name, url);
    } else if (flag === "--forge-max-age-ms") {
      if (maxAgeSeen || !/^[1-9]\d*$/u.test(value) || Number(value) > 2147483647) usage();
      maxAgeSeen = true;
      maxAge = Number(value);
    } else if (flag === "--lookup-timeout-ms") {
      if (lookupTimeoutSeen || !/^[1-9]\d*$/u.test(value) || Number(value) > 2147483647) usage();
      lookupTimeoutSeen = true;
      options.lookupTimeoutMs = Number(value);
    } else if (flag === "--min-idle-hours") {
      if (minIdleSeen || !/^\d+(?:\.\d+)?$/u.test(value) || !Number.isFinite(Number(value)))
        usage();
      minIdleSeen = true;
      options.minIdleHours = Number(value);
    } else if (flag === "--walk-budget-ms") {
      if (walkBudgetSeen || !/^\d+(?:\.\d+)?$/u.test(value) || !Number.isFinite(Number(value)))
        usage();
      walkBudgetSeen = true;
      options.walkBudgetMs = Number(value);
    } else if (parseEvidenceProofFlag(evidenceProof, flag, value, cwd)) {
      // Handled by parseEvidenceProofFlag.
    } else if (!ignoredOption((options.ignored ??= emptyIgnoredPolicy()), flag, value)) {
      usage();
    }
  }

  if (options.remoteReachability === "local-tracking" && options.trustedRemotes !== undefined)
    usage();
  // Selector grammar validation (F35b: invalid flag combinations exit 2).
  // Preserve --discard-evidence combinations with conflicting selectors so Step 1.2
  // emits discard-rejected -> E per WL-evidence-discard.
  if (discardEvidence.length === 0) {
    if (apply && paths.length === 0 && branch === undefined) usage();
    if (branch !== undefined && paths.length > 0) usage();
    if (options.detached === true && (branch !== undefined || paths.length > 0 || apply)) usage();
  }

  if (repository !== undefined)
    options.forge = github(repository, options.lookupTimeoutMs ?? 15000, maxAge);

  if (preserveVolumes && configPath === undefined) usage();
  const project = configPath === undefined ? undefined : loadRetireProject(configPath);
  if (hasEvidenceProofCli(evidenceProof)) options.evidenceProofCli = evidenceProof;
  validateEvidenceProofCli(options.evidenceProofCli, project?.config.retire?.evidence);
  return {
    ...(project === undefined ? {} : { project, preserveVolumes }),
    options,
    paths,
    apply,
    branch,
    mode,
    processVisibility: processVisibility ?? "strict",
    userConfigPath,
    discardEvidence,
    commitTimeoutMs,
  };
}

function safetyFlagArgs(
  options: Options,
  userConfigPath: string | undefined,
  commitTimeoutMs: number,
): string[] {
  const parts: string[] = [];
  if (options.defaultBranch !== undefined)
    parts.push("--default-branch", shellQuote(options.defaultBranch));
  for (const ref of options.refs) parts.push("--protected-ref", shellQuote(ref));
  for (const pattern of options.patterns) parts.push("--protected-pattern", shellQuote(pattern));
  if (options.minIdleHours !== undefined)
    parts.push("--min-idle-hours", String(options.minIdleHours));
  if (options.walkBudgetMs !== undefined)
    parts.push("--walk-budget-ms", String(options.walkBudgetMs));
  parts.push(...ignoredRetry(options.ignored));
  parts.push(...evidenceProofRetry(options.evidenceProofCli));
  if (options.remoteReachability !== undefined)
    parts.push("--remote-reachability", options.remoteReachability);
  if (options.branchPublication !== undefined)
    parts.push("--branch-publication", options.branchPublication);
  for (const [name, url] of Array.from(options.trustedRemotes ?? new Map<string, string>()))
    parts.push("--trusted-remote", shellQuote(name + "=" + url));
  if (options.forge !== undefined)
    parts.push(
      "--github-repo",
      shellQuote(options.forge.repository),
      "--forge-max-age-ms",
      String(options.forge.maxAgeMs),
    );
  if (options.lookupTimeoutMs !== undefined && options.lookupTimeoutMs !== 15000)
    parts.push("--lookup-timeout-ms", String(options.lookupTimeoutMs));
  if (options.ownership !== undefined) parts.push("--ownership", shellQuote(options.ownership));
  if (options.processAllowlist !== undefined)
    parts.push(
      "--process-allowlist",
      options.processAllowlist.length ? shellQuote(options.processAllowlist.join(",")) : "none",
    );
  if (userConfigPath !== undefined) parts.push("--user-config", shellQuote(userConfigPath));
  if (commitTimeoutMs !== defaultCommitBudgetMs)
    parts.push("--commit-timeout-ms", String(commitTimeoutMs));
  return parts;
}

function visibilityArgs(parsed: ParsedRetireArgs): string[] {
  return parsed.processVisibility === "same-uid-visible"
    ? ["--process-visibility", parsed.processVisibility]
    : [];
}

function projectArgs(parsed: ParsedRetireArgs): string[] {
  return parsed.project === undefined
    ? []
    : [
        "--config",
        shellQuote(parsed.project.path),
        ...(parsed.preserveVolumes === true ? ["--preserve-volumes"] : []),
      ];
}

// Command shorthand R: explicit single-path retry with zero placeholders,
// no --mode auto, no --branch, no --discard-evidence.
export function buildSinglePathRetry(
  parsed: ParsedRetireArgs,
  options: Options,
  targetPath: string,
  userConfigPath: string | undefined,
  commitTimeoutMs: number,
): string {
  const cmd = [
    "swarmready worktree retire --repo-dir",
    shellQuote(options.repo),
    "--apply",
    "--path",
    shellQuote(targetPath),
    ...visibilityArgs(parsed),
    ...projectArgs(parsed),
    ...safetyFlagArgs(options, userConfigPath, commitTimeoutMs),
    "--json",
  ].join(" ");
  return safeNext(cmd);
}

// WL-bulk-preview: exact scoped --apply command for previewed eligible targets.
export function buildBulkApplyCommand(
  parsed: ParsedRetireArgs,
  options: Options,
  eligibleTargets: readonly string[],
  userConfigPath: string | undefined,
  commitTimeoutMs: number,
): string {
  const cmd = [
    "swarmready worktree retire --repo-dir",
    shellQuote(options.repo),
    "--apply",
    ...(parsed.branch === undefined
      ? eligibleTargets.flatMap((p) => ["--path", shellQuote(p)])
      : ["--branch", shellQuote(parsed.branch)]),
    ...visibilityArgs(parsed),
    ...projectArgs(parsed),
    ...safetyFlagArgs(options, userConfigPath, commitTimeoutMs),
    "--json",
  ].join(" ");
  return safeNext(cmd);
}

// Create a member-scoped admission view over a multi-member group hold (used for
// validation children so each member's mutator receives ONLY its own [pathFd, adminFd]
// and child completion does not release the parent's admission).
function memberAdmissionView(
  admission: RetireAdmissionProvider,
  groupHold: AdmissionHold,
  pathKey: AdmissionKey,
  adminKey: AdmissionKey,
  releaseUnderlying: boolean,
): RetireAdmissionProvider {
  const allFds = admission.mutatorFds(groupHold);
  const allPaths = admission.lockPaths(groupHold);
  const memberFds: number[] = [];
  const memberPaths: string[] = [];
  for (let i = 0; i < groupHold.keys.length; i++) {
    const key = groupHold.keys[i];
    if (key === undefined) continue;
    if (compareAdmissionKeys(key, pathKey) === 0 || compareAdmissionKeys(key, adminKey) === 0) {
      const fd = allFds[i];
      const p = allPaths[i];
      if (fd !== undefined) memberFds.push(fd);
      if (p !== undefined) memberPaths.push(p);
    }
  }
  return {
    lockDir: admission.lockDir,
    diagnoseDirectory: (dir) => admission.diagnoseDirectory(dir),
    verifyDirectory: (dir) => admission.verifyDirectory(dir),
    acquire: (keys, mode, deadline) => admission.acquire(keys, mode, deadline),
    verifyHeld: () => admission.verifyHeld(groupHold),
    mutatorFds: () => memberFds,
    lockPaths: () => memberPaths,
    release: () => (releaseUnderlying ? admission.release(groupHold) : Promise.resolve()),
    gc: (dir) => admission.gc(dir),
  };
}

class BatchHaltedSignal extends Error {
  constructor() {
    super("Batch halted");
    this.name = "BatchHaltedSignal";
  }
}

interface CandidateItem {
  readonly id: string;
  readonly entry?: Registration;
  readonly target: string;
  readonly admin: string | undefined;
  readonly registered: boolean;
  readonly step1Pins?: CheckoutPins;
  readonly orphanRecord?: DispatchRecord;
  readonly children: readonly CandidateItem[];
}

export interface ExecuteRetireOptions {
  readonly parsed: ParsedRetireArgs;
  readonly json: boolean;
  readonly env: RetireEnvironment;
  readonly overrides?: RetireRuntimeOverrides;
}

export function selectRetireSeams(
  platform: NodeJS.Platform,
  repo: string,
  injected?: PlatformSeams,
):
  | { readonly supported: false; readonly result: RetireResult }
  | {
      readonly supported: true;
      readonly admission: Extract<PlatformSeams["admission"], { supported: true }>;
      readonly processMount: Extract<PlatformSeams["processMount"], { supported: true }>;
      readonly stallWitness: Extract<PlatformSeams["stallWitness"], { supported: true }>;
    } {
  const native = platformSeams(platform);
  const seams = injected ?? native;
  const { admission, processMount, stallWitness } = seams;
  const unavailable =
    missingSeam(native) ?? (seams.platform !== platform ? "platform-unsupported" : undefined);
  if (
    unavailable === undefined &&
    admission.supported &&
    processMount.supported &&
    stallWitness.supported
  )
    return { supported: true, admission, processMount, stallWitness };
  const reason = unavailable ?? missingSeam(seams) ?? "retire-unavailable";
  const result: RetireResult = {
    rows: [
      {
        verdict: "keep",
        reason,
        message:
          platform === "darwin"
            ? "macOS retirement is disabled, including evidence discard and missing-admin cleanup. Use inventory to inspect the checkout."
            : platform !== "linux"
              ? "worktree retire runs only on Linux; this is " + platform + "."
              : "worktree retire lacks a required platform provider.",
        next: /\p{Cc}/u.test(repo)
          ? "swarmready help worktree"
          : safeNext("swarmready worktree inventory --repo-dir " + shellQuote(repo) + " --json"),
      },
    ],
    warnings: [],
  };
  return { supported: false, result };
}

// Full W6 Steps 1-7 worktree retirement orchestration.
export async function executeRetire(execOptions: ExecuteRetireOptions): Promise<RetireResult> {
  const { parsed, env } = execOptions;
  const overrides = execOptions.overrides ?? {};
  const seams = selectRetireSeams(env.platform, parsed.options.repo, overrides.seams);
  if (!seams.supported) return seams.result;
  const darwin = env.platform === "darwin";
  const linuxScoped = env.platform === "linux" && parsed.processVisibility === "same-uid-visible";
  const isAutomatic = parsed.mode === "auto" || (parsed.apply && parsed.branch !== undefined);
  const reports: import("./darwin.ts").DarwinReport[] = [];
  const unsupported = (message: string): RetireResult => ({
    rows: [
      {
        verdict: "keep",
        reason: "platform-unsupported",
        message,
        next: listNext(parsed.options.repo),
      },
    ],
    warnings: [],
  });
  if (
    darwin &&
    (parsed.processVisibility !== "same-uid-visible" ||
      parsed.paths.length !== 1 ||
      !parsed.apply ||
      parsed.discardEvidence.length ||
      parsed.mode === "auto" ||
      parsed.branch !== undefined)
  )
    return unsupported(
      "Native macOS arm64 retirement requires --apply with one explicit --path and --process-visibility same-uid-visible. Automatic, bulk, discard and missing-admin operations are unavailable.",
    );
  if (darwin && parsed.project?.config.retire?.releaseHook !== undefined)
    return unsupported(
      "Native macOS retirement cannot run project release hooks. Keep the checkout and inspect its resources.",
    );
  const now = overrides.now ?? Date.now;
  const monotonic = overrides.monotonic ?? (() => performance.now());
  const processEnv = env.env ?? process.env;
  const warnings: Warning[] = [];

  const options: Options = createOptions(parsed.options);
  options.cwd = env.cwd;
  options.now = now;
  options.monotonic = monotonic;
  if (overrides.forge !== undefined) options.forge = overrides.forge;
  if (overrides.remoteLookup !== undefined) options.remoteLookup = overrides.remoteLookup;
  if (overrides.processes !== undefined) options.processes = overrides.processes;
  if (overrides.identityLookup !== undefined) options.identityLookup = overrides.identityLookup;
  const resolvedJournalDir = overrides.journalDir ?? defaultJournalDir(processEnv);
  if (resolvedJournalDir !== undefined) options.journalDir = resolvedJournalDir;
  if (overrides.journalDirCheck !== undefined) options.journalDirCheck = overrides.journalDirCheck;
  if (darwin) options.journalDirCheck = { darwinAdmission: true };
  const resolvedLockDir = overrides.lockDir ?? defaultLockDir(processEnv);
  if (resolvedLockDir !== undefined) options.lockDir = resolvedLockDir;
  if (overrides.recoveryCommand !== undefined) options.recoveryCommand = overrides.recoveryCommand;

  const admissionProbe: AdmissionProbeFn =
    options.admissionProbe ??
    ((keys) =>
      seams.admission.probe(keys, {
        env: processEnv,
        ...(options.lockDir === undefined ? {} : { lockDir: options.lockDir }),
        ...(options.journalDirCheck === undefined ? {} : { dirCheck: options.journalDirCheck }),
      }));

  const commitBudgetMs = overrides.commitBudgetMs ?? parsed.commitTimeoutMs;
  const postBudgetMs = overrides.postBudgetMs ?? defaultPostBudgetMs;
  const sealBudgetMs = overrides.sealBudgetMs ?? defaultSealBudgetMs;
  const passBudgetMs = overrides.passBudgetMs;
  const finalBudgetMs = overrides.finalBudgetMs;
  const releaseBudgetMs = overrides.releaseBudgetMs ?? defaultReleaseBudgetMs;
  const admitBudgetMs = overrides.admitBudgetMs ?? defaultAdmitBudgetMs;
  options.proof ??= resolveEvidenceProofPolicy(
    options.evidenceProofCli,
    parsed.project?.config.retire?.evidence,
    { now, neededHorizonMs: sealBudgetMs + commitBudgetMs },
  );

  const listCmd = listNext(options.repo);
  const exportCmd = safeNext(options.ignored?.exportCommand ?? "swarmready help worktree");
  const prefCmd = safeNext(overrides.preferenceCommand ?? "swarmready help worktree");
  const resourceRetryCmd = safeNext(overrides.resourceRetryCommand ?? "swarmready help worktree");
  const singlePathRetry = (targetPath: string) =>
    buildSinglePathRetry(parsed, options, targetPath, parsed.userConfigPath, commitBudgetMs);

  // Step 1.2: Automatic trigger switch (non-downgradeable by repo config or env).
  const isUnfiltered = !parsed.apply && parsed.paths.length === 0 && parsed.branch === undefined;
  const isPreview = !parsed.apply && !isAutomatic;

  // Manual discard sidebar guard: require manual apply on exactly one path.
  if (parsed.discardEvidence.length > 0) {
    if (isAutomatic || options.detached === true || !parsed.apply || parsed.paths.length !== 1) {
      return {
        rows: [
          {
            verdict: "keep",
            reason: "discard-rejected",
            message:
              "Manual evidence discard requires --apply with one --path and no --mode auto, --branch or --detached.",
            next: exportCmd,
          },
        ],
        warnings,
      };
    }
  }

  const effectiveUserConfigPath = parsed.userConfigPath ?? defaultUserConfigPath(processEnv);

  // Step 1.3: Live user preference (outside repo/checkout).
  const readPref = (excludedRoots: readonly string[]) =>
    readUserRetireConfig({
      ...(effectiveUserConfigPath === undefined ? {} : { configPath: effectiveUserConfigPath }),
      env: processEnv,
      preferenceCommand: prefCmd,
      excludedRoots,
    });

  const initialPref = await readPref([options.repo, ...(linuxScoped ? parsed.paths : [])]);
  if (initialPref.status === "disabled") {
    return {
      rows: [
        {
          verdict: "keep",
          reason: initialPref.reason,
          message: "Retirement is disabled by user preference.",
          next: safeNext(initialPref.next),
        },
      ],
      warnings,
    };
  }
  if (initialPref.status === "unknown") {
    return {
      rows: [
        {
          verdict: "keep",
          reason: initialPref.reason,
          message: initialPref.detail,
          next: safeNext(initialPref.next),
        },
      ],
      warnings,
    };
  }

  if (darwin && initialPref.darwinProcessVisibility !== "same-uid-visible")
    return unsupported(
      'Set darwinProcessVisibility to "same-uid-visible" in the trusted owner configuration.',
    );
  if (linuxScoped && initialPref.linuxProcessVisibility !== "same-uid-visible")
    throw new ToolError(
      "WORKTREE_USAGE",
      "Linux same-uid-visible retirement requires consent in trusted user configuration.",
      linuxVisibilityConsentNext,
    );
  const effectiveAutoEnabled = overrides.autoRetireEnabled ?? initialPref.autoRetireEnabled;
  const effectiveOptOutLabels = overrides.optOutLabels ?? initialPref.optOutLabels;
  const containersConfig = initialPref.containers;

  const witnessDir = defaultWitnessDir(options.lockDir, processEnv);
  const witness: StallWitnessProvider =
    overrides.stallWitness ??
    seams.stallWitness.create({
      witnessDir: witnessDir ?? "",
      ...(overrides.lockDirCheck === undefined ? {} : { dirCheck: overrides.lockDirCheck }),
    });
  const provider: SnapshotProvider =
    overrides.processMount ??
    seams.processMount.create({
      reportDarwin: ({ table: _table, anchors: _anchors, ...evidence }) => {
        reports.push(evidence);
      },
      ...(options.processes === undefined ? {} : { processSource: options.processes }),
      witness,
      monotonic,
      containersConfig,
    });

  const linuxEvidenceByTarget = new Map<string, LinuxProcessEvidence>();
  const stampProcessVisibility = (result: RetireResult): RetireResult => {
    if (!linuxScoped && !darwin) return result;
    return {
      ...(!linuxScoped || result.configuredPreview === undefined
        ? {}
        : { configuredPreview: result.configuredPreview }),
      rows: result.rows.map((row): RetireRow => ({
        ...(row.id === undefined ? {} : { id: row.id }),
        ...(row.path === undefined ? {} : { path: row.path }),
        ...(row.branch === undefined ? {} : { branch: row.branch }),
        ...(row.head === undefined ? {} : { head: row.head }),
        ...(row.ownership === undefined ? {} : { ownership: row.ownership }),
        verdict: row.verdict,
        reason: row.reason,
        ...(row.message === undefined ? {} : { message: row.message }),
        next: row.next,
        ...(row.diagnostic === undefined ? {} : { diagnostic: row.diagnostic }),
        ...(row.mutated === undefined ? {} : { mutated: row.mutated }),
        ...(row.container_inspection === undefined
          ? {}
          : { container_inspection: row.container_inspection }),
        process_visibility: "same-uid-visible",
        process_evidence: darwin
          ? reports
          : row.path === undefined
            ? null
            : (linuxEvidenceByTarget.get(row.path) ?? null),
        exclusions: darwin
          ? "SIP/TCC may hide identities and FD paths. Excludes other UIDs, denied identities and FD paths, mmap-only use, thread cwd and Mach fileports."
          : "Linux same-uid-visible excludes other-UID processes (including root and other local users) and pre-pivot inherited FDs in mount-disjoint child PID namespaces. Same-UID host processes, host mounts, NFS/SMB exports, and configured container runtime mounts remain enforced.",
      })),
      warnings: result.warnings,
    };
  };

  const createProcessMount = (common: string): SnapshotProvider => ({
    diffDetailed: (before, after, targets, mode) =>
      provider.diffDetailed(before, after, targets, mode),
    diffMountSnapshot: (before, after, paths) => provider.diffMountSnapshot(before, after, paths),
    ...(provider.readAnchored
      ? { readAnchored: provider.readAnchored, launchWitness: witness }
      : {}),
    readMountSnapshot: () => provider.readMountSnapshot(),
    checkNestedMounts: (table, target, admin) => provider.checkNestedMounts(table, target, admin),
    scanBatch: (targets, deadline) => provider.scanBatch(targets, deadline),
    hasMountExceptions:
      !darwin &&
      (initialPref.containerMountAllowlist?.length ?? 0) > 0 &&
      containersConfig !== "none",
    async scanBatchWithSnapshot(candidates, allowlist, scanOptions) {
      // Never expand permissions mid-run. Re-read the trusted file for each
      // supervised pass, including seal, discard and missing-admin verification.
      const rules = initialPref.containerMountAllowlist;
      // Bind the validated visibility to this provider for every retirement pass.
      const processVisibility: LinuxProcessVisibility = linuxScoped ? "same-uid-visible" : "strict";
      let effectiveScan = linuxScoped
        ? {
            deadlineMs: scanOptions?.deadlineMs,
            containersConfig: scanOptions?.containersConfig ?? containersConfig,
            ...(scanOptions?.containerMountAllowlist === undefined
              ? {}
              : { containerMountAllowlist: scanOptions.containerMountAllowlist }),
            processVisibility,
          }
        : scanOptions;
      if (rules !== undefined && rules.length > 0 && containersConfig !== "none") {
        const live = await readPref([
          options.repo,
          common,
          ...candidates.flatMap((c) =>
            [c.target, c.admin].filter((p): p is string => p !== undefined),
          ),
        ]);
        const unchanged =
          live.status === "ok" &&
          JSON.stringify(live.containerMountAllowlist) === JSON.stringify(rules);
        effectiveScan = {
          deadlineMs: scanOptions?.deadlineMs,
          containersConfig: scanOptions?.containersConfig ?? containersConfig,
          containerMountAllowlist: unchanged ? rules : [],
          processVisibility:
            live.status === "ok" && live.linuxProcessVisibility === "same-uid-visible"
              ? processVisibility
              : "strict",
        };
      }
      const result = await provider.scanBatchWithSnapshot(candidates, allowlist, effectiveScan);
      const message = result.view.containerWarning;
      const code = "container-mounts-not-inspected";
      if (
        (scanOptions?.containersConfig ?? containersConfig) !== "none" &&
        message !== undefined &&
        !warnings.some((warning) => warning.code === code)
      )
        warnings.push({ code, message });
      if (!linuxScoped) return result;
      for (const { target } of candidates) {
        if (target !== undefined) linuxEvidenceByTarget.delete(target);
      }
      const match = result.view.match;
      if (match === undefined) return result;
      return {
        observedAt: result.observedAt,
        mountTable: result.mountTable,
        view: {
          paths: result.view.paths,
          complete: result.view.complete,
          ...(result.view.partial === undefined ? {} : { partial: result.view.partial }),
          ...(result.view.partialReason === undefined
            ? {}
            : { partialReason: result.view.partialReason }),
          ...(result.view.failure === undefined ? {} : { failure: result.view.failure }),
          ...(message === undefined ? {} : { containerWarning: message }),
          match(target, allow, admin) {
            const verdict = match(target, allow, admin);
            if (verdict.linuxProcessEvidence !== undefined)
              linuxEvidenceByTarget.set(target, verdict.linuxProcessEvidence);
            return verdict;
          },
        },
      };
    },
  });

  const selectionContext: RetireSelectionContext = {
    parsed,
    overrides,
    options,
    now,
    monotonic,
    processEnv,
    warnings,
    commitBudgetMs,
    postBudgetMs,
    sealBudgetMs,
    passBudgetMs,
    finalBudgetMs,
    releaseBudgetMs,
    admitBudgetMs,
    listCmd,
    exportCmd,
    prefCmd,
    resourceRetryCmd,
    singlePathRetry,
    isAutomatic,
    isUnfiltered,
    isPreview,
    readPref,
    effectiveUserConfigPath,
    effectiveAutoEnabled,
    effectiveOptOutLabels,
    containersConfig,
    darwin,
    linuxScoped,
    witness,
    admissionProbe,
    createAdmission: seams.admission.create,
    createProcessMount,
  };

  // Step 1.4: Single top-level withGitSelection scope for Steps 1.5 -> 7.
  const selectionStart = monotonic();
  try {
    let result!: RetireResult;
    await witness.wrapHelper<void>(pathWitnessScope(processEnv.PATH ?? ""), async () => {
      result = await withGitSelection<RetireResult>(() => retireInsideSelection(selectionContext));
    });
    return stampProcessVisibility(result);
  } catch (error) {
    if (error instanceof StalledWitnessError) {
      const reason =
        error.witnessPath !== undefined ? "inspection-timeout" : "admission-unavailable";
      const diagnostic = error.diagnostic.trim();
      const message =
        diagnostic === "" || error.message.includes(diagnostic)
          ? error.message
          : error.message + " " + diagnostic;
      if (diagnostic === "") {
        if (reason === "inspection-timeout") {
          return stampProcessVisibility({
            rows: [
              {
                verdict: "keep",
                reason,
                message,
                next: listCmd,
                diagnostic: formatTimeoutDiagnostic(
                  "discovery",
                  monotonic() - selectionStart,
                  defaultDiscoverBudgetMs,
                ),
              },
            ],
            warnings,
          });
        }
        return stampProcessVisibility({
          rows: [{ verdict: "keep", reason, message, next: listCmd }],
          warnings,
        });
      }
      return stampProcessVisibility({
        rows: [{ verdict: "keep", reason, message, next: listCmd, diagnostic }],
        warnings,
      });
    }
    if (error instanceof ToolError) {
      if (error.code === "WORKTREE_CONFIG") throw error;
      return stampProcessVisibility({
        rows: [
          {
            verdict: "keep",
            reason: "discovery-failed",
            message: error.message,
            next: listCmd,
          },
        ],
        warnings,
      });
    }
    throw error;
  }
}

interface RetireSelectionContext {
  readonly parsed: ParsedRetireArgs;
  readonly overrides: RetireRuntimeOverrides;
  readonly options: Options;
  readonly now: () => number;
  readonly monotonic: () => number;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly warnings: Warning[];
  readonly commitBudgetMs: number;
  readonly postBudgetMs: number;
  readonly sealBudgetMs: number;
  readonly passBudgetMs: number | undefined;
  readonly finalBudgetMs: number | undefined;
  readonly releaseBudgetMs: number;
  readonly admitBudgetMs: number;
  readonly listCmd: string;
  readonly exportCmd: string;
  readonly prefCmd: string;
  readonly resourceRetryCmd: string;
  readonly singlePathRetry: (targetPath: string) => string;
  readonly isAutomatic: boolean;
  readonly isUnfiltered: boolean;
  readonly isPreview: boolean;
  readonly readPref: (excludedRoots: readonly string[]) => ReturnType<typeof readUserRetireConfig>;
  readonly effectiveUserConfigPath: string | undefined;
  readonly effectiveAutoEnabled: boolean | undefined;
  readonly effectiveOptOutLabels: readonly string[];
  readonly containersConfig: "default" | "none";
  readonly darwin: boolean;
  readonly linuxScoped: boolean;
  readonly witness: StallWitnessProvider;
  readonly admissionProbe: AdmissionProbeFn;
  readonly createAdmission: CreateAdmission;
  readonly createProcessMount: (common: string) => SnapshotProvider;
}

async function retireInsideSelection(ctx: RetireSelectionContext): Promise<RetireResult> {
  return withoutWitnessContext(() => retireSelectedBody(ctx));
}

async function retireSelectedBody(ctx: RetireSelectionContext): Promise<RetireResult> {
  const {
    parsed,
    overrides,
    options,
    now,
    monotonic,
    processEnv,
    warnings,
    commitBudgetMs,
    postBudgetMs,
    sealBudgetMs,
    passBudgetMs,
    finalBudgetMs,
    releaseBudgetMs,
    admitBudgetMs,
    listCmd,
    exportCmd,
    prefCmd,
    resourceRetryCmd,
    singlePathRetry,
    isAutomatic,
    isUnfiltered,
    isPreview,
    readPref,
    effectiveUserConfigPath,
    effectiveAutoEnabled,
    effectiveOptOutLabels,
    containersConfig,
    darwin,
    linuxScoped,
    witness,
    admissionProbe,
    createAdmission,
    createProcessMount,
  } = ctx;
  const program = gitProgram();
  const discoverStart = monotonic();
  const discoverDeadline = discoverStart + defaultDiscoverBudgetMs;
  const discoverRemaining = () =>
    Math.min(inspectionTimeout, Math.max(0, Math.floor(discoverDeadline - monotonic())));

  if (program === undefined && overrides.runner === undefined) {
    return {
      rows: [
        {
          verdict: "keep",
          reason: "discovery-failed",
          message: "Git executable could not be confirmed from an absolute PATH entry.",
          next: listCmd,
        },
      ],
      warnings,
    };
  }

  const discover = (query: DiscoveryQuery) =>
    discoverGit(program, options.repo, options.cwd, query, overrides.runner);
  const gitRepo = "git -C " + shellQuote(options.repo);

  // Step 1.5: Discovery (registrations, common dir, cwd).
  let entries!: Registration[];
  let common!: string;
  let cwd!: string;
  try {
    await witness.wrapHelper<void>(discoverWitnessScope(options.repo), async () => {
      const discoveredEntries = registrations(await discover("registrations"));
      if (discoverRemaining() <= 0)
        throw new InspectionTimeoutError("Discovery exceeded monotonic deadline");
      const commonOut = await discover("common-dir");
      if (commonOut[commonOut.length - 1] !== 10)
        throw new Error("Incomplete Git common directory");
      const cap = discoverRemaining();
      if (cap <= 0) throw new InspectionTimeoutError("Discovery exceeded monotonic deadline");
      const [discoveredCommon, discoveredCwd] = await outsideBatch(
        "paths",
        [utf8.decode(commonOut.subarray(0, -1)), options.cwd],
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
  } catch (error) {
    if (error instanceof StalledWitnessError) throw error;
    if (error instanceof InspectionTimeoutError) {
      return {
        rows: [
          {
            verdict: "keep",
            reason: "inspection-timeout",
            message: "Git registration discovery exceeded deadline.",
            next: listCmd,
            diagnostic: formatTimeoutDiagnostic(
              "discovery",
              monotonic() - discoverStart,
              defaultDiscoverBudgetMs,
            ),
          },
        ],
        warnings,
      };
    }
    return {
      rows: [
        {
          verdict: "keep",
          reason: "discovery-failed",
          message:
            "Could not read Git registrations: " +
            (error instanceof Error ? error.message : String(error)),
          next: listCmd,
        },
      ],
      warnings,
    };
  }

  // Re-verify user config is not inside common dir.
  const processMount = createProcessMount(common);
  const commonPref = await readPref([options.repo, common]);
  if (commonPref.status === "disabled") {
    return {
      rows: [
        {
          verdict: "keep",
          reason: commonPref.reason,
          message: "Retirement is disabled by user preference.",
          next: safeNext(commonPref.next),
        },
      ],
      warnings,
    };
  }
  if (commonPref.status === "unknown") {
    return {
      rows: [
        {
          verdict: "keep",
          reason: commonPref.reason,
          message: commonPref.detail,
          next: safeNext(commonPref.next),
        },
      ],
      warnings,
    };
  }

  if (linuxScoped && commonPref.linuxProcessVisibility !== "same-uid-visible")
    return {
      rows: [{ verdict: "keep", reason: "unverified-policy", next: linuxVisibilityConsentNext }],
      warnings,
    };

  const recordRepoConfigWarnings = (result: EligibilityResult, unknownIgnored = false) => {
    const { repoConfig, repoConfigWarning } = result;
    const warning =
      unknownIgnored &&
      repoConfig !== undefined &&
      repoConfig.status !== "ok" &&
      repoConfig.status !== "invalid"
        ? repoConfigMissingWarning(repoConfig)
        : repoConfigWarning;
    if (warning !== undefined && !warnings.some(({ code }) => code === warning.code))
      warnings.push(warning);
  };
  const commonBytes = utf8PathBytes(common);
  const buildRevalOptions = (
    releasedAt: number,
    expectedPinsByTarget: ReadonlyMap<string, CheckoutPins>,
    expectedRepoConfig: RepoConfigPin,
  ): Parameters<typeof revalidateCandidates>[0] => ({
    ignored: options.ignored,
    proof: options.proof,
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
    processes: options.processes,
    repo: options.repo,
    cwd,
    detached: options.detached,
    allowDetachedWithoutPolicy: true,
    defaultBranch: options.defaultBranch,
    refs: options.refs,
    patterns: options.patterns,
    minIdleHours: options.minIdleHours,
    walkBudgetMs: options.walkBudgetMs,
    monotonic: options.monotonic,
    stallWitness: witness,
    journalDir: options.journalDir,
    lockDir: options.lockDir,
    recoveryCommand: options.recoveryCommand,
    journalDirCheck: options.journalDirCheck,
    admissionProbe: options.admissionProbe,
    journalLstat: options.journalLstat,
    automatic: isAutomatic,
    autoRetireEnabled: effectiveAutoEnabled,
    optOutLabels: effectiveOptOutLabels,
    singlePathRetry: (ctx) => singlePathRetry(ctx.target ?? ctx.entry.path),
    processMount,
    treeLstat: options.treeLstat,
    excludedSubtrees: options.excludedSubtrees,
    deadlineMs: undefined,
    containersConfig,
    passBudgetMs: finalBudgetMs,
    selectedTargets:
      expectedPinsByTarget.size > 0 ? new Set(expectedPinsByTarget.keys()) : undefined,
    validationChildren: undefined,
    runner: overrides.runner,
    releasedAt,
    expectedPinsByTarget,
    expectedRepoConfig,
    sealBudgetMs,
    commitBudgetMs,
  });

  const buildEvalOptions = (
    budgetMs: number | undefined,
    withValidationChildren: boolean,
    scope: {
      readonly onRepoConfigInvalid?: "keep";
      readonly expectedRepoConfig?: RepoConfigPin;
      readonly preDiscovered?: EligibilityOptions["preDiscovered"];
      readonly previewFilter?: EligibilityOptions["previewFilter"];
      readonly selectedTarget?: string | undefined;
      readonly selectedTargets?: ReadonlySet<string> | undefined;
      readonly selectedRegistration?: string | undefined;
      readonly selectedRegistrations?: ReadonlySet<string> | undefined;
      readonly identityScopePaths?: ReadonlySet<string> | undefined;
      readonly identityScopeBranch?: string | undefined;
    } = {},
  ): EligibilityOptions => ({
    ignored: options.ignored,
    proof: options.proof,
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
    cwd,
    detached: options.detached,
    allowDetachedWithoutPolicy: true,
    defaultBranch: options.defaultBranch,
    refs: options.refs,
    patterns: options.patterns,
    minIdleHours: options.minIdleHours,
    walkBudgetMs: options.walkBudgetMs,
    monotonic: options.monotonic,
    stallWitness: witness,
    journalDir: options.journalDir,
    lockDir: options.lockDir,
    recoveryCommand: options.recoveryCommand,
    journalDirCheck: options.journalDirCheck,
    admissionProbe: options.admissionProbe,
    journalLstat: options.journalLstat,
    automatic: isAutomatic,
    autoRetireEnabled: effectiveAutoEnabled,
    optOutLabels: effectiveOptOutLabels,
    singlePathRetry: (ctx) => singlePathRetry(ctx.target ?? ctx.entry.path),
    mountTable: undefined,
    processMount,
    treeLstat: options.treeLstat,
    excludedSubtrees: options.excludedSubtrees,
    deadlineMs: undefined,
    containersConfig,
    passBudgetMs: budgetMs,
    validationChildren: withValidationChildren ? overrides.validationChildren : undefined,
    capturePeerGitBaseline: undefined,
    runner: overrides.runner,
    onRepoConfigInvalid: scope.onRepoConfigInvalid,
    expectedRepoConfig: scope.expectedRepoConfig,
    preDiscovered: scope.preDiscovered,
    previewFilter: scope.previewFilter,
    selectedTarget: scope.selectedTarget,
    selectedTargets: scope.selectedTargets,
    selectedRegistration: scope.selectedRegistration,
    selectedRegistrations: scope.selectedRegistrations,
    identityScopePaths: scope.identityScopePaths,
    identityScopeBranch: scope.identityScopeBranch,
  });

  const publishAdvisoryIfUnfiltered = (eligibleDetachedPaths: readonly Buffer[]) => {
    if (!isUnfiltered) return;
    const pub = publishAdvisoryCache({
      commonBytes,
      eligiblePaths: eligibleDetachedPaths,
      minIdleHours: options.minIdleHours ?? defaultMinIdleHours,
      completeUnfilteredRun: true,
      ...(overrides.advisoryDir === undefined ? {} : { stateDir: overrides.advisoryDir }),
      env: processEnv,
      nowMs: now(),
    });
    if (!pub.ok) {
      warnings.push({
        code: pub.reason,
        message: pub.detail + " " + pub.next,
      });
    }
  };

  const canonicalPath = async (reqPath: string) => {
    const reqBytes = utf8PathBytes(reqPath);
    let canonicalReq = reqPath;
    try {
      const canonRes = await outsideCanonicalTarget(reqBytes);
      if (canonRes.ok) canonicalReq = canonRes.canonical.toString("utf8");
    } catch {
      // Keep lexical resolved path for matching/orphan check.
    }
    return canonicalReq;
  };
  const explicitOrphan = (reqPath: string) =>
    checkExplicitOrphanJournal({
      ...(parsed.processVisibility === "same-uid-visible" ? { singlePathRetry } : {}),
      repo: options.repo,
      commonBytes,
      rawTargetBytes: utf8PathBytes(reqPath),
      ...(options.journalDir === undefined ? {} : { journalDir: options.journalDir }),
      ...(options.recoveryCommand === undefined ? {} : { configuredH: options.recoveryCommand }),
      ...(options.journalDirCheck === undefined ? {} : { dirCheck: options.journalDirCheck }),
      witness,
    });

  const orphanRow = (
    canonicalReq: string,
    orphan: Exclude<
      Awaited<ReturnType<typeof explicitOrphan>>,
      { outcome: "admit-for-reconciliation" }
    >,
  ): RetireRow => ({
    path: canonicalReq,
    verdict: orphan.verdict,
    reason: orphan.reason,
    ...("detail" in orphan ? { message: orphan.detail } : {}),
    next: safeNext(
      orphan.reason === "registration-missing"
        ? (recoveryHint(common, canonicalReq, options.journalDir) ?? orphan.next)
        : orphan.next,
    ),
  });

  const lookup = (data: string[]) => lookupIdentities(data, program ?? null);
  const selectStep1Indices = (scopePaths: readonly string[]): Set<number> | undefined => {
    const hasPaths = scopePaths.length > 0;
    const hasBranch = !hasPaths && parsed.branch !== undefined;
    const hasDetached = !hasPaths && !hasBranch && options.detached === true;
    if (!hasPaths && !hasBranch && !hasDetached) return undefined;
    const pathSet = new Set<string>(scopePaths);
    const childTargets = new Set<string>();
    if (overrides.validationChildren !== undefined) {
      for (const children of overrides.validationChildren.values()) {
        for (const child of children) childTargets.add(child);
      }
    }
    const selected = new Set<number>();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry === undefined) continue;
      if (hasPaths) {
        if (entry.pathValid && (pathSet.has(entry.path) || childTargets.has(entry.path)))
          selected.add(i);
      } else if (hasBranch) {
        if (entry.branch === parsed.branch || (entry.pathValid && childTargets.has(entry.path)))
          selected.add(i);
      } else if (hasDetached && isDetachedLinked(entry)) {
        selected.add(i);
      }
    }
    return selected;
  };
  const resolveEntries = (selectedIndices?: ReadonlySet<number>) =>
    resolveIdentities(
      entries,
      common,
      gitRepo,
      program === undefined ? lookup : (options.identityLookup ?? lookup),
      selectedIndices === undefined ? undefined : { selectedIndices },
    );

  // Step 1.3b: Automatic mode global switch pre-check before admission/forge.
  // If global switch is explicitly false or unset, keep matched candidates
  // with zero forge calls, zero release calls, and zero removals.
  if (isAutomatic && effectiveAutoEnabled !== true) {
    const paths = await Promise.all(parsed.paths.map(canonicalPath));
    const { targets } = await resolveEntries(selectStep1Indices([...parsed.paths, ...paths]));
    const matchedIndices = selectMatchedIndices(
      entries,
      targets,
      paths,
      parsed.branch,
      cwd,
      options.detached,
    );
    const reason =
      effectiveAutoEnabled === false ? "automatic-retirement-opt-out" : "unverified-policy";
    const rows: RetireRow[] =
      matchedIndices.length === 0
        ? [
            {
              verdict: "keep",
              reason,
              next:
                reason === "unverified-policy"
                  ? "swarmready help worktree"
                  : safeNext(
                      "swarmready worktree retire --repo-dir " +
                        [shellQuote(options.repo), ...visibilityArgs(parsed), "--json"].join(" "),
                    ),
            },
          ]
        : matchedIndices.map((idx): RetireRow => {
            const entry = entries[idx] as Registration;
            const target = targets[idx] ?? entry.path;
            return {
              id: entry.id,
              path: target,
              branch: entry.branch,
              head: entry.head,
              verdict: "keep",
              reason,
              next:
                reason === "unverified-policy"
                  ? "swarmready help worktree"
                  : singlePathRetry(target),
            };
          });
    return { rows, warnings };
  }

  // --- WL-bulk-preview: preview selectors never authorize mutation ---
  if (isPreview || (!parsed.apply && parsed.project?.config.retire?.releaseHook !== undefined)) {
    const requested = await Promise.all(
      parsed.paths.map(async (raw) => ({ raw, canonical: await canonicalPath(raw) })),
    );
    const paths = new Set(requested.flatMap(({ raw, canonical }) => [raw, canonical]));
    const step3 = await evaluateEligibility(
      buildEvalOptions(passBudgetMs, true, {
        preDiscovered: { entries, common, cwd },
        previewFilter: ({ entry, target }) =>
          paths.size > 0
            ? (target !== undefined && paths.has(target)) ||
              (entry.pathValid && paths.has(entry.path))
            : parsed.branch === undefined || entry.branch === parsed.branch,
        identityScopePaths: paths.size > 0 ? paths : undefined,
        identityScopeBranch: paths.size === 0 ? parsed.branch : undefined,
      }),
    );

    const rows: RetireRow[] = step3.candidates.map((c): RetireRow => {
      if (c.decision.verdict === "pass") {
        return {
          id: c.entry.id,
          path: c.target ?? c.entry.path,
          branch: c.entry.branch,
          head: c.entry.head,
          ownership: step3.ownership.mode,
          verdict: "retire",
          reason: "eligible",
          next: listCmd,
          ...(c.context.containerInspection === undefined
            ? {}
            : { container_inspection: c.context.containerInspection }),
        };
      }
      return buildKeepRow(
        c.entry.id,
        c.target ?? c.entry.path,
        c.entry.branch,
        c.entry.head,
        step3.ownership.mode,
        c.decision.reason,
        safeNext(c.decision.next),
        c.decision.diagnostic,
        undefined,
        c.context.containerInspection,
      );
    });

    // Surface any B12 unresolved remove-dispatched orphan records BEFORE computing applyCmd.
    const orphanScan = await scanOrphanJournal({
      repo: options.repo,
      commonBytes,
      registered: step3.candidates.map((c, index) => ({
        index,
        entry: c.entry,
        ...(c.target === undefined ? {} : { canonicalTarget: c.target }),
        ...(c.admin === undefined ? {} : { canonicalAdmin: c.admin }),
      })),
      retry: safeNext(step3.candidates[0]?.context.retry ?? listCmd),
      env: processEnv,
      witness,
      ...(options.journalDir === undefined ? {} : { journalDir: options.journalDir }),
      ...(options.lockDir === undefined ? {} : { lockDir: options.lockDir }),
      ...(options.recoveryCommand === undefined ? {} : { configuredH: options.recoveryCommand }),
      ...(options.journalDirCheck === undefined ? {} : { dirCheck: options.journalDirCheck }),
      admissionProbe,
      ...(options.journalLstat === undefined ? {} : { lstatBatch: options.journalLstat }),
    });
    const overrideKeepRow = (existing: RetireRow, reason: string, next: string): RetireRow => ({
      ...(existing.id === undefined ? {} : { id: existing.id }),
      ...(existing.path === undefined ? {} : { path: existing.path }),
      ...(existing.branch === undefined ? {} : { branch: existing.branch }),
      ...(existing.head === undefined ? {} : { head: existing.head }),
      ...(existing.ownership === undefined ? {} : { ownership: existing.ownership }),
      verdict: "keep",
      reason,
      next,
      ...(existing.container_inspection === undefined
        ? {}
        : { container_inspection: existing.container_inspection }),
    });
    for (const finding of orphanScan.findings) {
      if (finding.kind === "recovery-required") {
        if (finding.registeredIndex !== undefined) {
          const existing = rows[finding.registeredIndex];
          if (existing !== undefined) {
            rows[finding.registeredIndex] = overrideKeepRow(
              existing,
              "recovery-required",
              safeNext(finding.next),
            );
          }
        } else {
          rows.push({
            id: displayIdForRecord(finding.record),
            path: finding.record.targetDisplay,
            branch: finding.record.branch,
            head: finding.record.headOid,
            ownership: step3.ownership.mode,
            verdict: "keep",
            reason: "recovery-required",
            next: safeNext(finding.next),
          });
        }
      } else if (finding.kind === "in-progress" || finding.kind === "stat-timeout") {
        if (finding.registeredIndex !== undefined) {
          const existing = rows[finding.registeredIndex];
          if (existing !== undefined) {
            rows[finding.registeredIndex] = overrideKeepRow(
              existing,
              finding.reason,
              safeNext(finding.next),
            );
          }
        } else {
          rows.push({
            id: displayIdForRecord(finding.record),
            path: finding.record.targetDisplay,
            branch: finding.record.branch,
            head: finding.record.headOid,
            ownership: step3.ownership.mode,
            verdict: "keep",
            reason: finding.reason,
            next: safeNext(finding.next),
          });
        }
      } else if (finding.kind === "admin-unverified") {
        const existing = rows[finding.registeredIndex];
        if (existing !== undefined && existing.verdict === "retire") {
          rows[finding.registeredIndex] = overrideKeepRow(
            existing,
            "inspection-incomplete",
            safeNext(finding.next),
          );
        }
      } else if (finding.kind === "branch-1-intact" || finding.kind === "superseded") {
        // Intact Branch 1 and superseded checkouts are reconciled cleanly in Step 2.5
        // and must not wedge as recovery-required.
      } else {
        rows.push({
          id: "journal~" + finding.targetHash.slice(0, 12),
          path: finding.journalPath,
          branch: null,
          head: "",
          ownership: step3.ownership.mode,
          verdict: "keep",
          reason: "recovery-required",
          next: safeNext(finding.next),
        });
      }
    }

    const registrations = step3.candidates.map((c) => c.entry);
    const targets = step3.candidates.map((c) => c.target);
    const selected = new Set<number>();
    if (parsed.paths.length === 0) {
      for (const index of selectMatchedIndices(
        registrations,
        targets,
        [],
        parsed.branch,
        cwd,
        options.detached,
      ))
        selected.add(index);
      if (parsed.branch !== undefined || options.detached === true) {
        const branch = options.detached === true ? null : parsed.branch;
        for (let index = registrations.length; index < rows.length; index++) {
          if (rows[index]?.branch === branch) selected.add(index);
        }
      }
    } else {
      for (const { raw: reqPath, canonical: path } of requested) {
        const indices = selectMatchedIndices(
          registrations,
          targets,
          [path, reqPath],
          undefined,
          cwd,
        );
        if (indices.length) {
          for (const index of indices) selected.add(index);
          continue;
        }
        const orphan = await explicitOrphan(reqPath);
        const existing = rows.findIndex(
          (row, index) =>
            index >= registrations.length && (row.path === path || row.path === reqPath),
        );
        if (existing >= 0) {
          selected.add(existing);
          continue;
        }
        selected.add(rows.length);
        if (orphan.outcome === "admit-for-reconciliation") {
          rows.push({
            path,
            verdict: "keep",
            reason: "recovery-required",
            next: safeNext(
              builtInRecoveryCommand({
                journalPath: orphan.journalPath,
                branch: "branch4",
                targetPath: path,
                ...(options.recoveryCommand === undefined
                  ? {}
                  : { configuredH: options.recoveryCommand }),
              }),
            ),
          });
        } else {
          rows.push(orphanRow(path, orphan));
        }
      }
    }
    const eligibleTargets = step3.candidates
      .filter(
        (c, index) =>
          selected.has(index) && rows[index]?.verdict === "retire" && c.target !== undefined,
      )
      .map((c) => c.target as string);
    const applyCmd = buildBulkApplyCommand(
      parsed,
      options,
      eligibleTargets,
      parsed.userConfigPath,
      commitBudgetMs,
    );
    for (let i = 0; i < step3.candidates.length; i++) {
      const c = step3.candidates[i];
      if (c === undefined || rows[i]?.verdict !== "retire") continue;
      rows[i] = {
        id: c.entry.id,
        path: c.target ?? c.entry.path,
        branch: c.entry.branch,
        head: c.entry.head,
        ownership: step3.ownership.mode,
        verdict: "retire",
        reason: "eligible",
        next: applyCmd,
        ...(c.context.containerInspection === undefined
          ? {}
          : { container_inspection: c.context.containerInspection }),
      };
    }

    const selectedRows =
      isUnfiltered && options.detached !== true
        ? rows
        : rows.filter((_, index) => selected.has(index));
    recordRepoConfigWarnings(
      step3,
      selectedRows.some(({ reason }) => reason === "unknown-ignored-limit"),
    );
    if (!orphanScanHasErrors(orphanScan) && !hasIncompleteRows(selectedRows)) {
      const eligibleDetached = step3.candidates
        .filter(
          (c, index) =>
            selected.has(index) &&
            rows[index]?.verdict === "retire" &&
            isDetachedLinked(c.entry) &&
            c.target !== undefined,
        )
        .map((c) => utf8PathBytes(c.target as string));
      publishAdvisoryIfUnfiltered(eligibleDetached);
    }
    return {
      rows: selectedRows,
      warnings,
      configuredPreview: !isUnfiltered && parsed.project?.config.retire?.releaseHook !== undefined,
    };
  }

  const requestedApply =
    parsed.paths.length > 0
      ? await Promise.all(
          parsed.paths.map(async (raw) => ({ raw, canonical: await canonicalPath(raw) })),
        )
      : [];
  const step1Selected = selectStep1Indices(
    requestedApply.flatMap(({ raw, canonical }) => [raw, canonical]),
  );
  const step1Start = monotonic();
  const { targets, identities } = await resolveEntries(step1Selected);
  const step1Elapsed = Math.max(0, monotonic() - step1Start);
  const step1Budget = identitySupervisorBudgetMs(
    entries.map((entry) => entry.raw),
    common,
    step1Selected === undefined ? undefined : { selectedIndices: step1Selected },
  );
  const finalRows: RetireRow[] = [];
  const admittedItems: CandidateItem[] = [];
  const directKeepIndices: number[] = [];

  // Select candidates by --path, --branch, --detached, or unfiltered (--mode auto).
  let activeOrphanScanIncomplete = false;
  if (requestedApply.length > 0) {
    const seenIndices = new Set<number>();
    for (const { raw: reqPath, canonical: canonicalReq } of requestedApply) {
      const idx = entries.findIndex(
        (entry, i) =>
          targets[i] === canonicalReq ||
          targets[i] === reqPath ||
          (entry.pathValid && (entry.path === canonicalReq || entry.path === reqPath)),
      );
      // Native macOS has no missing-admin cleanup or orphan reconciliation.
      if (
        darwin &&
        (idx < 0 ||
          (entries[idx]?.primary !== true &&
            identities[idx]?.timedOut !== true &&
            identities[idx]?.candidate?.admin === undefined))
      ) {
        finalRows.push({
          path: canonicalReq,
          verdict: "keep",
          reason: "platform-unsupported",
          message:
            "Native macOS retirement requires a registered checkout with a verified Git admin directory.",
          next: listCmd,
        });
        continue;
      }
      if (idx < 0) {
        // Step 1.5 B12: check orphan journal BEFORE returning registration-missing!
        const orphan = await explicitOrphan(reqPath);
        if (orphan.outcome === "admit-for-reconciliation") {
          admittedItems.push({
            id: displayIdForRecord(orphan.record),
            target: orphan.canonicalTargetBytes.toString("utf8"),
            admin: orphan.canonicalAdminBytes.toString("utf8"),
            registered: false,
            orphanRecord: orphan.record,
            children: [],
          });
        } else {
          finalRows.push(orphanRow(canonicalReq, orphan));
        }
        continue;
      }
      if (seenIndices.has(idx)) continue;
      seenIndices.add(idx);
      const entry = entries[idx] as Registration;
      const target = targets[idx];
      const admin = identities[idx]?.candidate?.admin;
      if (target === undefined || admin === undefined || entry.primary) {
        directKeepIndices.push(idx);
      } else {
        const item = await buildCandidateItem(
          entry,
          target,
          admin,
          entries,
          targets,
          identities,
          common,
          commonBytes,
          witness,
          singlePathRetry(target),
          overrides.validationChildren,
        );
        if ("earlyRow" in item) finalRows.push(item.earlyRow);
        else admittedItems.push(item.candidate);
      }
    }
  } else {
    const matchedIndices = selectMatchedIndices(
      entries,
      targets,
      [],
      parsed.branch,
      cwd,
      options.detached,
    );
    // Collect verified validation child targets so they are owned by their parent's group.
    const childOwnedTargets = new Set<string>();
    if (overrides.validationChildren !== undefined) {
      for (const [parentTarget, declaredChildren] of Array.from(overrides.validationChildren)) {
        if (options.detached === true && !matchedIndices.some((i) => targets[i] === parentTarget))
          continue;
        for (const childTarget of declaredChildren) {
          if (childTarget !== parentTarget && childTarget.startsWith(parentTarget + "/")) {
            const ci = entries.findIndex(
              (e, i) =>
                !e.primary &&
                (options.detached !== true || isDetachedLinked(e)) &&
                targets[i] === childTarget &&
                identities[i]?.candidate?.admin.startsWith(common + "/worktrees/") === true,
            );
            if (ci >= 0) childOwnedTargets.add(childTarget);
          }
        }
      }
    }

    for (const idx of matchedIndices) {
      const entry = entries[idx] as Registration;
      const target = targets[idx];
      const admin = identities[idx]?.candidate?.admin;
      if (target !== undefined && childOwnedTargets.has(target)) continue;
      if (target === undefined || admin === undefined || entry.primary) {
        directKeepIndices.push(idx);
      } else {
        const item = await buildCandidateItem(
          entry,
          target,
          admin,
          entries,
          targets,
          identities,
          common,
          commonBytes,
          witness,
          singlePathRetry(target),
          overrides.validationChildren,
          options.detached,
        );
        if ("earlyRow" in item) finalRows.push(item.earlyRow);
        else admittedItems.push(item.candidate);
      }
    }

    // Unfiltered --mode auto: also surface B12 orphan records.
    if (isUnfiltered) {
      const orphanScan = await scanOrphanJournal({
        repo: options.repo,
        commonBytes,
        registered: entries.map((entry, index) => ({
          index,
          entry,
          ...(targets[index] === undefined ? {} : { canonicalTarget: targets[index] }),
          ...(identities[index]?.candidate === undefined
            ? {}
            : { canonicalAdmin: identities[index].candidate.admin }),
        })),
        retry: listCmd,
        env: processEnv,
        witness,
        ...(options.journalDir === undefined ? {} : { journalDir: options.journalDir }),
        ...(options.lockDir === undefined ? {} : { lockDir: options.lockDir }),
        ...(options.recoveryCommand === undefined ? {} : { configuredH: options.recoveryCommand }),
        ...(options.journalDirCheck === undefined ? {} : { dirCheck: options.journalDirCheck }),
        admissionProbe,
        ...(options.journalLstat === undefined ? {} : { lstatBatch: options.journalLstat }),
      });
      if (orphanScanHasErrors(orphanScan)) activeOrphanScanIncomplete = true;
      for (const finding of orphanScan.findings) {
        if (options.detached === true && "record" in finding && finding.record.branch !== null)
          continue;
        if (finding.kind === "recovery-required" && finding.registeredIndex === undefined) {
          finalRows.push({
            id: displayIdForRecord(finding.record),
            path: finding.record.targetDisplay,
            branch: finding.record.branch,
            head: finding.record.headOid,
            verdict: "keep",
            reason: "recovery-required",
            next: safeNext(finding.next),
          });
        } else if (finding.kind === "invalid-journal") {
          finalRows.push({
            id: "journal~" + finding.targetHash.slice(0, 12),
            path: finding.journalPath,
            branch: null,
            head: "",
            verdict: "keep",
            reason: "recovery-required",
            next: safeNext(finding.next),
          });
        }
      }
    }
  }

  // Evaluate any primary/broken/unresolvable registrations via live Step 3
  // so WL-gate-agreement holds identically with inventory (zero mutation).
  const firstDirectKeep = directKeepIndices[0];
  if (firstDirectKeep !== undefined) {
    const scope =
      processMount.readAnchored === undefined ? undefined : entries[firstDirectKeep]?.raw;
    const selectedRegistrations =
      scope === undefined
        ? new Set(
            directKeepIndices
              .map((idx) => entries[idx]?.raw)
              .filter((raw): raw is string => raw !== undefined),
          )
        : undefined;
    const directEval = await evaluateEligibility(
      buildEvalOptions(
        passBudgetMs,
        true,
        scope === undefined ? { selectedRegistrations } : { selectedRegistration: scope },
      ),
    );
    recordRepoConfigWarnings(directEval);
    for (const idx of directKeepIndices) {
      const c =
        scope === undefined
          ? directEval.candidates[idx]
          : directEval.candidates.find(({ entry }) => entry.raw === scope);
      if (c === undefined) {
        const entry = entries[idx];
        if (scope !== undefined && entry !== undefined) {
          finalRows.push({
            id: entry.id,
            path: targets[idx] ?? entry.path,
            branch: entry.branch,
            head: entry.head,
            verdict: "keep",
            reason: "checkout-changed",
            next: safeNext(listCmd),
          });
        }
        continue;
      }
      const decision =
        c.decision.verdict === "keep"
          ? c.decision
          : identities[idx]?.timedOut === true
            ? {
                reason: "inspection-timeout",
                next: singlePathRetry(c.target ?? c.entry.path),
                diagnostic: formatTimeoutDiagnostic("identity-batch", step1Elapsed, step1Budget),
              }
            : { reason: "unreadable-git-identity", next: listCmd, diagnostic: undefined };
      recordRepoConfigWarnings(directEval, decision.reason === "unknown-ignored-limit");
      finalRows.push(
        buildKeepRow(
          c.entry.id,
          c.target ?? c.entry.path,
          c.entry.branch,
          c.entry.head,
          directEval.ownership.mode,
          decision.reason,
          safeNext(decision.next),
          decision.diagnostic,
          undefined,
          c.context.containerInspection,
        ),
      );
    }
  }

  // Track eligible detached targets that failed removal (for advisory cache retention).
  const retainedEligibleDetached: Buffer[] = [];
  const haltState = { halted: false };

  if (admittedItems.length > 0) {
    const configStart = monotonic();
    const configDeadline = configStart + defaultDiscoverBudgetMs;
    const git: GitInspection =
      overrides.runner ??
      ((path, args, ceiling) => {
        const cap = Math.min(inspectionTimeout, Math.floor(configDeadline - monotonic()));
        if (cap <= 0)
          throw new InspectionTimeoutError("Repository policy inspection exceeded deadline");
        return inspectGit(requireProgram(program), path, args, ceiling, cap);
      });
    const gitInput =
      overrides.runner !== undefined || program === undefined
        ? undefined
        : (path: string, args: string[], input: string | Buffer) => {
            const cap = Math.min(inspectionTimeout, Math.floor(configDeadline - monotonic()));
            if (cap <= 0)
              throw new InspectionTimeoutError("Repository policy inspection exceeded deadline");
            return inspectGitInput(requireProgram(program), path, args, input, undefined, cap);
          };
    try {
      await witness.wrapHelper(repoWitnessScope(common), () =>
        loadRepoWorktreeConfig({
          repo: options.repo,
          common,
          git,
          gitInput,
          defaultBranch: options.defaultBranch,
          trustedRemotes: options.trustedRemotes,
        }),
      );
    } catch (error) {
      if (!(error instanceof InspectionTimeoutError)) throw error;
      return {
        rows: [
          ...finalRows,
          {
            verdict: "keep",
            reason: "inspection-timeout",
            message: "Repository policy inspection exceeded deadline.",
            next: listCmd,
            diagnostic: formatTimeoutDiagnostic(
              "repo-config",
              monotonic() - configStart,
              defaultDiscoverBudgetMs,
            ),
          },
        ],
        warnings,
      };
    }
    const admission =
      overrides.admission ??
      createAdmission({
        ...(options.lockDir === undefined ? {} : { lockDir: options.lockDir }),
        ...(overrides.lockDirCheck === undefined ? {} : { dirCheck: overrides.lockDirCheck }),
        monotonic,
        now,
      });

    const groups: AdmissionGroup<CandidateItem>[] = admittedItems.map((item) => {
      const keys: AdmissionKey[] = [pathAdmissionKey(commonBytes, utf8PathBytes(item.target))];
      if (item.admin !== undefined)
        keys.push(adminAdmissionKey(commonBytes, utf8PathBytes(item.admin)));
      for (const child of item.children) {
        keys.push(pathAdmissionKey(commonBytes, utf8PathBytes(child.target)));
        if (child.admin !== undefined)
          keys.push(adminAdmissionKey(commonBytes, utf8PathBytes(child.admin)));
      }
      return { id: item.target, item, keys };
    });

    const handledGroupIds = new Set<string>();

    const runPass = async (
      passNum: 1 | 2,
      admitted: readonly AdmittedGroup<CandidateItem>[],
    ): Promise<void> => {
      const liveSurvivors: {
        readonly admittedGroup: AdmittedGroup<CandidateItem>;
        mutated: boolean;
        readonly children: CandidateItem[];
      }[] = [];

      // --- Step 2.5: Journal reconciliation under admission ---
      for (const admittedGroup of admitted) {
        const { group, hold } = admittedGroup;
        const { item } = group;
        handledGroupIds.add(group.id);
        if (haltState.halted) {
          await admission.release(hold);
          finalRows.push({
            id: item.id,
            path: item.target,
            branch: item.entry?.branch ?? item.orphanRecord?.branch ?? null,
            head: item.entry?.head ?? item.orphanRecord?.headOid ?? "",
            verdict: "keep",
            reason: "batch-halted",
            next: singlePathRetry(item.target),
          });
          continue;
        }

        const rec = await reconcileJournalUnderAdmission({
          ...(parsed.processVisibility === "same-uid-visible" ? { singlePathRetry } : {}),
          repo: options.repo,
          commonBytes,
          canonicalTargetBytes: utf8PathBytes(item.target),
          registered: item.registered,
          ...(item.admin === undefined ? {} : { liveAdminBytes: utf8PathBytes(item.admin) }),
          ...(item.step1Pins === undefined ? {} : { step1Pins: item.step1Pins }),
          admission,
          hold,
          ...(options.journalDir === undefined ? {} : { journalDir: options.journalDir }),
          ...(options.recoveryCommand === undefined
            ? {}
            : { configuredH: options.recoveryCommand }),
          ...(options.journalDirCheck === undefined ? {} : { dirCheck: options.journalDirCheck }),
          witness,
          resolvedAt: new Date(now()).toISOString(),
        });

        if (
          rec.outcome === "clear" ||
          rec.outcome === "aborted" ||
          (rec.outcome === "superseded" && rec.action === "continue-live")
        ) {
          let mutated = false;
          // --- Step 5 sidebar (preceding Step 3): Manual evidence discard ---
          if (
            parsed.discardEvidence.length > 0 &&
            item.admin !== undefined &&
            item.step1Pins !== undefined
          ) {
            const { dir: qDir, created: createdQDir } = resolveQuarantineDir(
              item.target,
              overrides.quarantineDir,
            );
            let discardFailed = false;
            for (const conf of parsed.discardEvidence) {
              const dRes = await executeManualEvidenceDiscard({
                common,
                target: item.target,
                admin: item.admin,
                pins: item.step1Pins,
                relPath: conf.relPath,
                expectedSha256: conf.sha256,
                mode: isAutomatic ? "auto" : "explicit",
                apply: parsed.apply,
                ...(parsed.branch === undefined ? {} : { branch: parsed.branch }),
                admission,
                hold,
                processMount,
                ...(options.processAllowlist === undefined
                  ? {}
                  : { processAllowlist: options.processAllowlist }),
                quarantineDir: qDir,
                ...(options.journalDir === undefined ? {} : { journalDir: options.journalDir }),
                ...(options.journalDirCheck === undefined
                  ? {}
                  : { journalDirCheck: options.journalDirCheck }),
                budgetMs: releaseBudgetMs,
                monotonic,
                now,
                exportCommand: exportCmd,
                recoveryCommand: builtInRecoveryCommand({
                  journalPath: options.journalDir ?? defaultJournalDir() ?? item.target,
                  branch: "branch4",
                  targetPath: item.target,
                  targetUtf8Valid: true,
                  ...(options.recoveryCommand === undefined
                    ? {}
                    : { configuredH: options.recoveryCommand }),
                }),
                retryCommand: singlePathRetry(item.target),
              });
              mutated = mutated || dRes.mutated;
              if (!dRes.ok) {
                await admission.release(hold);
                finalRows.push({
                  id: item.id,
                  path: item.target,
                  branch: item.entry?.branch ?? null,
                  head: item.entry?.head ?? "",
                  verdict: "keep",
                  reason: dRes.reason,
                  message: dRes.detail,
                  next: safeNext(dRes.next),
                  mutated,
                });
                discardFailed = true;
                break;
              }
            }
            if (createdQDir) {
              try {
                rmdirSync(qDir);
              } catch {
                // Leave quarantine dir if non-empty (e.g. discard-recovery-required).
              }
            }
            if (discardFailed) continue;
          }
          liveSurvivors.push({
            admittedGroup,
            mutated,
            children: [...item.children],
          });
          continue;
        }

        await admission.release(hold);
        if (rec.outcome === "completed" || rec.outcome === "already-retired") {
          finalRows.push({
            id: item.id,
            path: item.target,
            branch: item.entry?.branch ?? item.orphanRecord?.branch ?? null,
            head: item.entry?.head ?? item.orphanRecord?.headOid ?? "",
            verdict: "already-retired",
            reason: "already-retired",
            next: safeNext(rec.next),
          });
        } else {
          finalRows.push({
            id: item.id,
            path: item.target,
            branch: item.entry?.branch ?? item.orphanRecord?.branch ?? null,
            head: item.entry?.head ?? item.orphanRecord?.headOid ?? "",
            verdict: "keep",
            reason: rec.reason,
            ...("detail" in rec ? { message: rec.detail } : {}),
            next: safeNext(rec.next),
          });
          if (rec.outcome === "record-failed") haltState.halted = true;
        }
      }

      if (liveSurvivors.length === 0) {
        if (haltState.halted) throw new BatchHaltedSignal();
        return;
      }

      // --- Step 3: Live eligibility via shared gateVerdicts ---
      const selectedTargets = new Set<string>();
      for (const survivor of liveSurvivors) {
        selectedTargets.add(survivor.admittedGroup.group.item.target);
        for (const child of survivor.children) selectedTargets.add(child.target);
      }
      const step3 = await evaluateEligibility(
        buildEvalOptions(
          passBudgetMs,
          true,
          processMount.readAnchored
            ? {
                selectedTarget: liveSurvivors[0]?.admittedGroup.group.item.target,
                onRepoConfigInvalid: "keep",
              }
            : { selectedTargets, onRepoConfigInvalid: "keep" },
        ),
      );
      recordRepoConfigWarnings(step3);
      const expectedRepoConfig = repoConfigPin(step3.repoConfig);
      const byTargetStep3 = new Map<string, CandidateEligibility>();
      for (const c of step3.candidates) {
        if (c.target !== undefined && (options.detached !== true || isDetachedLinked(c.entry)))
          byTargetStep3.set(c.target, c);
      }

      const step4Candidates: {
        readonly admittedGroup: AdmittedGroup<CandidateItem>;
        mutated: boolean;
        readonly children: CandidateItem[];
        readonly step3Cand: CandidateEligibility;
      }[] = [];

      for (const survivor of liveSurvivors) {
        const { group, hold } = survivor.admittedGroup;
        const { item } = group;
        const cand = byTargetStep3.get(item.target);
        if (cand === undefined) {
          await admission.release(hold);
          finalRows.push({
            id: item.id,
            path: item.target,
            branch: item.entry?.branch ?? null,
            head: item.entry?.head ?? "",
            ownership: step3.ownership.mode,
            verdict: "keep",
            reason: "checkout-changed",
            next: listCmd,
            mutated: survivor.mutated,
          });
          continue;
        }
        if (cand.decision.verdict !== "pass") {
          recordRepoConfigWarnings(step3, cand.decision.reason === "unknown-ignored-limit");
          await admission.release(hold);
          finalRows.push(
            buildKeepRow(
              cand.entry.id,
              cand.target ?? cand.entry.path,
              cand.entry.branch,
              cand.entry.head,
              step3.ownership.mode,
              cand.decision.reason,
              safeNext(cand.decision.next),
              cand.decision.diagnostic,
              survivor.mutated,
              cand.context.containerInspection,
            ),
          );
          continue;
        }

        // If parent has validation children, EVERY child must also pass Step 3!
        let blockingChild: { reason: string; next: string; diagnostic?: string } | undefined;
        for (const child of survivor.children) {
          const childCand = byTargetStep3.get(child.target);
          if (childCand === undefined) {
            blockingChild = { reason: "checkout-changed", next: listCmd };
            break;
          }
          if (childCand.decision.verdict !== "pass") {
            const childDiag = childCand.decision.diagnostic;
            blockingChild =
              childDiag === undefined
                ? { reason: childCand.decision.reason, next: childCand.decision.next }
                : {
                    reason: childCand.decision.reason,
                    next: childCand.decision.next,
                    diagnostic: childDiag,
                  };
            break;
          }
        }
        if (blockingChild !== undefined) {
          recordRepoConfigWarnings(step3, blockingChild.reason === "unknown-ignored-limit");
          await admission.release(hold);
          finalRows.push(
            buildKeepRow(
              cand.entry.id,
              cand.target ?? cand.entry.path,
              cand.entry.branch,
              cand.entry.head,
              step3.ownership.mode,
              blockingChild.reason,
              safeNext(blockingChild.next),
              blockingChild.diagnostic,
              survivor.mutated,
              undefined,
            ),
          );
          continue;
        }

        step4Candidates.push({
          admittedGroup: survivor.admittedGroup,
          mutated: survivor.mutated,
          children: survivor.children,
          step3Cand: cand,
        });
      }

      if (step4Candidates.length === 0) {
        if (haltState.halted) throw new BatchHaltedSignal();
        return;
      }

      // --- Step 4: Live preference recheck, validation children, resource release ---
      const step5Candidates: typeof step4Candidates = [];

      for (const entry of step4Candidates) {
        const { group, hold } = entry.admittedGroup;
        const { item } = group;
        if (haltState.halted) {
          await admission.release(hold);
          finalRows.push({
            id: item.id,
            path: item.target,
            branch: item.entry?.branch ?? null,
            head: item.entry?.head ?? "",
            ownership: step3.ownership.mode,
            verdict: "keep",
            reason: "batch-halted",
            next: singlePathRetry(item.target),
            mutated: entry.mutated,
          });
          continue;
        }

        // Step 4.1: Re-read live user preference & verifyHeld (F9, F12).
        const step4Pref = await readPref([
          options.repo,
          common,
          item.target,
          ...(item.admin === undefined ? [] : [item.admin]),
        ]);
        if (step4Pref.status !== "ok") {
          await admission.release(hold);
          finalRows.push({
            id: item.id,
            path: item.target,
            branch: item.entry?.branch ?? null,
            head: item.entry?.head ?? "",
            ownership: step3.ownership.mode,
            verdict: "keep",
            reason: step4Pref.reason,
            next: safeNext(step4Pref.next),
            mutated: entry.mutated,
          });
          continue;
        }
        if (
          (darwin && step4Pref.darwinProcessVisibility !== "same-uid-visible") ||
          (linuxScoped && step4Pref.linuxProcessVisibility !== "same-uid-visible")
        ) {
          await admission.release(hold);
          finalRows.push({
            id: item.id,
            path: item.target,
            branch: item.entry?.branch ?? null,
            head: item.entry?.head ?? "",
            ownership: step3.ownership.mode,
            verdict: "keep",
            reason: "unverified-policy",
            next: linuxScoped ? linuxVisibilityConsentNext : prefCmd,
            mutated: entry.mutated,
          });
          continue;
        }
        if (isAutomatic) {
          if (step4Pref.autoRetireEnabled === false) {
            await admission.release(hold);
            finalRows.push({
              id: item.id,
              path: item.target,
              branch: item.entry?.branch ?? null,
              head: item.entry?.head ?? "",
              ownership: step3.ownership.mode,
              verdict: "keep",
              reason: "automatic-retirement-opt-out",
              next: singlePathRetry(item.target),
              mutated: entry.mutated,
            });
            continue;
          }
          if (step4Pref.autoRetireEnabled !== true) {
            await admission.release(hold);
            finalRows.push({
              id: item.id,
              path: item.target,
              branch: item.entry?.branch ?? null,
              head: item.entry?.head ?? "",
              ownership: step3.ownership.mode,
              verdict: "keep",
              reason: "unverified-policy",
              next: "swarmready help worktree",
              mutated: entry.mutated,
            });
            continue;
          }
        }
        if (!(await admission.verifyHeld(hold))) {
          await admission.release(hold);
          finalRows.push({
            id: item.id,
            path: item.target,
            branch: item.entry?.branch ?? null,
            head: item.entry?.head ?? "",
            ownership: step3.ownership.mode,
            verdict: "keep",
            reason: "admission-lost",
            next: singlePathRetry(item.target),
            mutated: entry.mutated,
          });
          continue;
        }

        const project = parsed.project;
        const releaseCfg = overrides.releaseByTarget?.get(item.target);
        const needsReleaseOrChildren =
          entry.children.length > 0 ||
          releaseCfg?.recordDir !== undefined ||
          releaseCfg?.plan !== undefined;

        // Step 4.1: the Step 3 snapshot can expire during a long batch or a lock
        // wait. Recheck it in memory here and again right before each mutation.
        let releaseOwnership = step3.ownership;
        let releaseContext = entry.step3Cand.context;
        const recheckOwnership = () =>
          releaseOwnership.inspect({
            entry: releaseContext.entry,
            target: releaseContext.target,
            admin: releaseContext.admin,
            pins: releaseContext.pins,
          });
        if (project?.config.retire?.releaseHook !== undefined || needsReleaseOrChildren) {
          const own = recheckOwnership();
          if (own.state !== "clear") {
            await admission.release(hold);
            finalRows.push({
              id: item.id,
              path: item.target,
              branch: item.entry?.branch ?? null,
              head: item.entry?.head ?? "",
              ownership: step3.ownership.mode,
              verdict: "keep",
              reason: own.state + "-orchestration-owner",
              next: safeNext(own.next),
              mutated: entry.mutated,
            });
            continue;
          }
        }

        if (project?.config.retire?.releaseHook !== undefined) {
          const next = singlePathRetry(item.target);
          const result =
            parsed.apply &&
            item.admin !== undefined &&
            item.entry !== undefined &&
            entry.children.length === 0
              ? await releaseRegistered(
                  project,
                  {
                    common,
                    target: item.target,
                    admin: item.admin,
                    admission,
                    hold,
                    recheckOwnership,
                    cwd: options.repo,
                    automatic: isAutomatic,
                    preferenceCommand: prefCmd,
                    ...(effectiveUserConfigPath === undefined
                      ? {}
                      : { userConfigPath: effectiveUserConfigPath }),
                    env: processEnv,
                    admitBudgetMs,
                    ...(options.journalDir === undefined ? {} : { journalDir: options.journalDir }),
                    ...(options.journalDirCheck === undefined
                      ? {}
                      : { journalDirCheck: options.journalDirCheck }),
                    releaseBudgetMs,
                    monotonic,
                    now,
                    retryCommand: next,
                    recoveryCommand: project.config.commands.inspectResource,
                    preserveVolumes:
                      parsed.preserveVolumes === true ||
                      project.config.retire.preserveVolumesDefault === true,
                  },
                  item.entry,
                  async () => registrations(await discover("registrations")),
                )
              : {
                  ok: false as const,
                  reason: "release-plan-invalid",
                  next,
                  mutated: false,
                  detail: undefined,
                  diagnostic: undefined,
                };
          entry.mutated ||= result.mutated;
          if (!result.ok) {
            await admission.release(hold);
            finalRows.push({
              id: item.id,
              path: item.target,
              branch: item.entry?.branch ?? null,
              head: item.entry?.head ?? "",
              ownership: step3.ownership.mode,
              verdict: "keep",
              reason: result.reason,
              ...(result.detail !== undefined ? { message: result.detail } : {}),
              next: safeNext(result.next),
              ...(result.diagnostic !== undefined ? { diagnostic: result.diagnostic } : {}),
              mutated: entry.mutated,
            });
            if ("batchHalted" in result && result.batchHalted) haltState.halted = true;
            continue;
          }
          step5Candidates.push(entry);
          continue;
        }
        if (needsReleaseOrChildren && item.admin !== undefined) {
          // Build validation child retirement plans (Steps 4 -> 5 -> 6 -> 7 per child).
          const childPlans: ValidationChildPlan[] = entry.children.map((child) => ({
            target: child.target,
            admin: child.admin as string,
            common,
            retireChild: async (): ReturnType<ValidationChildPlan["retireChild"]> => {
              const childAdmin = child.admin as string;
              const childView = memberAdmissionView(
                admission,
                hold,
                pathAdmissionKey(commonBytes, utf8PathBytes(child.target)),
                adminAdmissionKey(commonBytes, utf8PathBytes(childAdmin)),
                false,
              );
              const childReleasedAt = now();
              const childPins = new Map<string, CheckoutPins>();
              if (child.step1Pins !== undefined) childPins.set(child.target, child.step1Pins);
              const childReval = await revalidateCandidates(
                buildRevalOptions(childReleasedAt, childPins, expectedRepoConfig),
              );
              const childCand = childReval.candidates.find((c) => c.target === child.target);
              recordRepoConfigWarnings(
                childReval,
                childCand?.decision.verdict === "keep" &&
                  childCand.decision.reason === "unknown-ignored-limit",
              );
              if (childCand === undefined || childCand.decision.verdict !== "pass") {
                return {
                  ok: false,
                  reason:
                    childCand?.decision.verdict === "keep"
                      ? childCand.decision.reason
                      : "checkout-changed",
                  next: childCand?.decision.verdict === "keep" ? childCand.decision.next : listCmd,
                  mutated: false,
                };
              }
              if (
                childReval.mountTable === undefined ||
                childReval.peerGitBaseline === undefined ||
                child.step1Pins === undefined
              ) {
                return {
                  ok: false,
                  reason: "inspection-incomplete",
                  next: singlePathRetry(child.target),
                  mutated: false,
                };
              }
              const childStep5Digest = hashIndexSnapshot(childAdmin);
              const childSeal = await sealCandidate({
                candidateIndex: 0,
                repo: options.repo,
                common,
                candidate: childCand,
                pins: child.step1Pins,
                baselineMountTable: childReval.mountTable,
                processScanObservedAt: childReval.processScanObservedAt,
                peerGitBaseline: childReval.peerGitBaseline,
                releasedAt: childReleasedAt,
                admission: childView,
                hold,
                processMount,
                processVisibility: linuxScoped ? "same-uid-visible" : "strict",
                ...(options.processAllowlist === undefined
                  ? {}
                  : { processAllowlist: options.processAllowlist }),
                ...(childStep5Digest === undefined ? {} : { step5IndexDigest: childStep5Digest }),
                ...(options.journalDir === undefined ? {} : { journalDir: options.journalDir }),
                ...(options.journalDirCheck === undefined
                  ? {}
                  : { journalDirCheck: options.journalDirCheck }),
                ...(effectiveUserConfigPath === undefined
                  ? {}
                  : { userConfigPath: effectiveUserConfigPath }),
                preferenceCommand: prefCmd,
                automatic: isAutomatic,
                sealBudgetMs,
                commitBudgetMs,
                monotonic,
                now,
                retryCommand: singlePathRetry(child.target),
                recoveryCommand: builtInRecoveryCommand({
                  journalPath: options.journalDir ?? defaultJournalDir() ?? child.target,
                  branch: "branch4",
                  targetPath: child.target,
                  targetUtf8Valid: true,
                  ...(options.recoveryCommand === undefined
                    ? {}
                    : { configuredH: options.recoveryCommand }),
                }),
                exportCommand: exportCmd,
              });
              if (!childSeal.ok) {
                if (childSeal.batchHalted === true) haltState.halted = true;
                return {
                  ok: false,
                  reason: childSeal.reason,
                  next: childSeal.next,
                  mutated: false,
                };
              }
              const childRem = await removeCandidate({
                repo: options.repo,
                common,
                program: requireProgram(gitProgram()),
                payload: childSeal.payload,
                dispatchRecord: childSeal.dispatchRecord,
                baselineMountTable: childSeal.finalMountTable,
                processAllowlist: options.processAllowlist,
                admission: childView,
                hold,
                processMount,
                ...(options.journalDir === undefined ? {} : { journalDir: options.journalDir }),
                ...(options.journalDirCheck === undefined
                  ? {}
                  : { journalDirCheck: options.journalDirCheck }),
                commitBudgetMs,
                postBudgetMs,
                retryCommand: singlePathRetry(child.target),
                ...(options.recoveryCommand === undefined
                  ? {}
                  : { recoveryCommand: options.recoveryCommand }),
                listCommand: listCmd,
                now,
                monotonic,
                ...(overrides.groupAlive === undefined ? {} : { groupAlive: overrides.groupAlive }),
                ...(overrides.graceMs === undefined ? {} : { graceMs: overrides.graceMs }),
                ...(overrides.lstatPath === undefined ? {} : { lstatPath: overrides.lstatPath }),
              });
              if (!childRem.ok) {
                if (childRem.batchHalted === true) haltState.halted = true;
                return {
                  ok: false,
                  reason: childRem.reason,
                  next: childRem.next,
                  mutated: childRem.mutated,
                };
              }
              finalRows.push({
                id: child.id,
                path: child.target,
                branch: child.entry?.branch ?? null,
                head: child.entry?.head ?? "",
                ownership: childReval.ownership.mode,
                verdict: "retired",
                reason: "retired",
                next: safeNext(childRem.next),
                mutated: true,
              });
              return { ok: true };
            },
          }));

          const relRes = await executeResourceRelease({
            common,
            target: item.target,
            admin: item.admin,
            admission:
              entry.children.length > 0
                ? memberAdmissionView(
                    admission,
                    hold,
                    pathAdmissionKey(commonBytes, utf8PathBytes(item.target)),
                    adminAdmissionKey(commonBytes, utf8PathBytes(item.admin)),
                    false,
                  )
                : admission,
            hold,
            recheckOwnership,
            ...(options.journalDir === undefined ? {} : { journalDir: options.journalDir }),
            ...(options.journalDirCheck === undefined
              ? {}
              : { journalDirCheck: options.journalDirCheck }),
            ...(effectiveUserConfigPath === undefined
              ? {}
              : { userConfigPath: effectiveUserConfigPath }),
            preferenceCommand: prefCmd,
            automatic: isAutomatic,
            ...(releaseCfg?.recordDir === undefined ? {} : { recordDir: releaseCfg.recordDir }),
            ...(releaseCfg?.recordInspectCommand === undefined
              ? {}
              : { recordInspectCommand: releaseCfg.recordInspectCommand }),
            ...(releaseCfg?.plan === undefined ? {} : { plan: releaseCfg.plan }),
            ...(releaseCfg?.expectedPlanSha256 === undefined
              ? {}
              : { expectedPlanSha256: releaseCfg.expectedPlanSha256 }),
            ...(childPlans.length === 0
              ? {}
              : {
                  validationChildren: childPlans,
                  // After all validation children are deregistered, re-run Step 3 on
                  // the parent with ZERO excluded subtrees before releasing parent resources.
                  recheckParentAfterChildren: async () => {
                    const recheck = await evaluateEligibility(
                      buildEvalOptions(passBudgetMs, false, {
                        selectedTarget: item.target,
                        onRepoConfigInvalid: "keep",
                        expectedRepoConfig,
                      }),
                    );
                    const parentCand = recheck.candidates.find((c) => c.target === item.target);
                    recordRepoConfigWarnings(
                      recheck,
                      parentCand?.decision.verdict === "keep" &&
                        parentCand.decision.reason === "unknown-ignored-limit",
                    );
                    if (parentCand === undefined) {
                      return { ok: false, reason: "checkout-changed", next: listCmd };
                    }
                    if (parentCand.decision.verdict !== "pass") {
                      return {
                        ok: false,
                        reason: parentCand.decision.reason,
                        next: parentCand.decision.next,
                      };
                    }
                    // The children's retirement can outlive Step 3; this
                    // newer snapshot governs the parent's own release.
                    releaseOwnership = recheck.ownership;
                    releaseContext = parentCand.context;
                    return { ok: true };
                  },
                }),
            ...(releaseCfg?.verifyLiveOwnership === undefined
              ? {}
              : { verifyLiveOwnership: releaseCfg.verifyLiveOwnership }),
            ...(releaseCfg?.onStepStart === undefined
              ? {}
              : { onStepStart: releaseCfg.onStepStart }),
            releaseBudgetMs,
            admitBudgetMs,
            monotonic,
            now,
            ...(overrides.groupAlive === undefined ? {} : { groupAlive: overrides.groupAlive }),
            retryCommand: singlePathRetry(item.target),
            resourceRetryCommand: resourceRetryCmd,
            recoveryCommand: builtInRecoveryCommand({
              journalPath: options.journalDir ?? defaultJournalDir() ?? item.target,
              branch: "branch4",
              targetPath: item.target,
              targetUtf8Valid: true,
              ...(options.recoveryCommand === undefined
                ? {}
                : { configuredH: options.recoveryCommand }),
            }),
          });
          entry.mutated = entry.mutated || relRes.mutated;
          if (!relRes.ok) {
            await admission.release(hold);
            finalRows.push({
              id: item.id,
              path: item.target,
              branch: item.entry?.branch ?? null,
              head: item.entry?.head ?? "",
              ownership: step3.ownership.mode,
              verdict: "keep",
              reason: relRes.reason,
              ...(relRes.detail === undefined ? {} : { message: relRes.detail }),
              next: safeNext(relRes.next),
              ...(relRes.diagnostic === undefined ? {} : { diagnostic: relRes.diagnostic }),
              mutated: entry.mutated,
            });
            if (relRes.batchHalted === true) haltState.halted = true;
            continue;
          }
        }

        step5Candidates.push(entry);
      }

      if (step5Candidates.length === 0) {
        if (haltState.halted) throw new BatchHaltedSignal();
        return;
      }

      // --- Step 4.5: Pass release barrier ---
      const releasedAt = now();
      await overrides.onAfterRelease?.({
        pass: passNum,
        releasedAt,
        targets: step5Candidates.map((c) => c.admittedGroup.group.item.target),
      });

      // --- Step 5: Full post-release live revalidation ---
      const expectedPinsByTarget = new Map<string, CheckoutPins>();
      for (const entry of step5Candidates) {
        const { item } = entry.admittedGroup.group;
        if (item.step1Pins !== undefined) expectedPinsByTarget.set(item.target, item.step1Pins);
      }
      const reval = await revalidateCandidates(
        buildRevalOptions(releasedAt, expectedPinsByTarget, expectedRepoConfig),
      );
      recordRepoConfigWarnings(reval);
      const byTargetStep5 = new Map<string, CandidateEligibility>();
      for (const c of reval.candidates) {
        if (c.target !== undefined && (options.detached !== true || isDetachedLinked(c.entry)))
          byTargetStep5.set(c.target, c);
      }

      const step6Candidates: {
        readonly entry: (typeof step5Candidates)[number];
        readonly cand: CandidateEligibility;
        readonly step5IndexDigest: string | undefined;
      }[] = [];

      for (const entry of step5Candidates) {
        const { group, hold } = entry.admittedGroup;
        const { item } = group;
        const cand = byTargetStep5.get(item.target);
        if (cand === undefined) {
          await admission.release(hold);
          finalRows.push({
            id: item.id,
            path: item.target,
            branch: item.entry?.branch ?? null,
            head: item.entry?.head ?? "",
            ownership: reval.ownership.mode,
            verdict: "keep",
            reason: "checkout-changed",
            next: listCmd,
            mutated: entry.mutated,
          });
          continue;
        }
        if (cand.decision.verdict !== "pass") {
          recordRepoConfigWarnings(reval, cand.decision.reason === "unknown-ignored-limit");
          await admission.release(hold);
          finalRows.push(
            buildKeepRow(
              cand.entry.id,
              cand.target ?? cand.entry.path,
              cand.entry.branch,
              cand.entry.head,
              reval.ownership.mode,
              cand.decision.reason,
              safeNext(cand.decision.next),
              cand.decision.diagnostic,
              entry.mutated,
              cand.context.containerInspection,
            ),
          );
          continue;
        }
        step6Candidates.push({
          entry,
          cand,
          step5IndexDigest: item.admin === undefined ? undefined : hashIndexSnapshot(item.admin),
        });
      }

      // --- Steps 6 & 7: Per-candidate seal -> remove, verify & commit ---
      let activePeerGitBaseline = reval.peerGitBaseline;
      for (let i = 0; i < step6Candidates.length; i++) {
        const slot = step6Candidates[i];
        if (slot === undefined) continue;
        const { entry, cand, step5IndexDigest } = slot;
        const { group, hold } = entry.admittedGroup;
        const { item } = group;

        if (haltState.halted) {
          await admission.release(hold);
          finalRows.push({
            id: cand.entry.id,
            path: item.target,
            branch: cand.entry.branch,
            head: cand.entry.head,
            ownership: reval.ownership.mode,
            verdict: "keep",
            reason: "batch-halted",
            next: singlePathRetry(item.target),
            mutated: entry.mutated,
          });
          continue;
        }

        if (
          item.admin === undefined ||
          item.step1Pins === undefined ||
          reval.mountTable === undefined ||
          activePeerGitBaseline === undefined
        ) {
          await admission.release(hold);
          finalRows.push({
            id: cand.entry.id,
            path: item.target,
            branch: cand.entry.branch,
            head: cand.entry.head,
            ownership: reval.ownership.mode,
            verdict: "keep",
            reason: "inspection-incomplete",
            next: singlePathRetry(item.target),
            mutated: entry.mutated,
          });
          continue;
        }

        await overrides.onBeforeSeal?.({
          candidateIndex: i,
          target: item.target,
          admin: item.admin,
        });

        const memberAdmission =
          entry.children.length > 0
            ? memberAdmissionView(
                admission,
                hold,
                pathAdmissionKey(commonBytes, utf8PathBytes(item.target)),
                adminAdmissionKey(commonBytes, utf8PathBytes(item.admin)),
                true,
              )
            : admission;

        const recoveryCmd = builtInRecoveryCommand({
          journalPath: options.journalDir ?? defaultJournalDir() ?? item.target,
          branch: "branch4",
          targetPath: item.target,
          targetUtf8Valid: true,
          ...(options.recoveryCommand === undefined
            ? {}
            : { configuredH: options.recoveryCommand }),
        });

        const sealStart = monotonic();
        let sealStage: TimeoutStage = "step6.0-seal";
        const sealRes = await sealCandidate({
          candidateIndex: i,
          repo: options.repo,
          common,
          candidate: cand,
          pins: item.step1Pins,
          baselineMountTable: reval.mountTable,
          processScanObservedAt: reval.processScanObservedAt,
          peerGitBaseline: activePeerGitBaseline,
          releasedAt,
          admission: memberAdmission,
          hold,
          processMount,
          processVisibility: linuxScoped ? "same-uid-visible" : "strict",
          ...(options.processAllowlist === undefined
            ? {}
            : { processAllowlist: options.processAllowlist }),
          ...(step5IndexDigest === undefined ? {} : { step5IndexDigest }),
          ...(options.journalDir === undefined ? {} : { journalDir: options.journalDir }),
          ...(options.journalDirCheck === undefined
            ? {}
            : { journalDirCheck: options.journalDirCheck }),
          ...(effectiveUserConfigPath === undefined
            ? {}
            : { userConfigPath: effectiveUserConfigPath }),
          preferenceCommand: prefCmd,
          automatic: isAutomatic,
          sealBudgetMs,
          commitBudgetMs,
          monotonic,
          now,
          retryCommand: singlePathRetry(item.target),
          recoveryCommand: recoveryCmd,
          exportCommand: exportCmd,
          onEvent: (event) => {
            if (event.startsWith("helper:6.3-")) sealStage = "step6.3-peer-drift";
            overrides.onSealEvent?.(event);
          },
        });

        if (!sealRes.ok) {
          await admission.release(hold);
          const sealDiagnostic =
            sealRes.reason === "inspection-timeout"
              ? formatTimeoutDiagnostic(
                  sealRes.detail.includes("6.3") ? "step6.3-peer-drift" : sealStage,
                  monotonic() - sealStart,
                  effectiveSealBudgetMs(processMount.hasMountExceptions === true, sealBudgetMs),
                )
              : undefined;
          finalRows.push({
            id: cand.entry.id,
            path: item.target,
            branch: cand.entry.branch,
            head: cand.entry.head,
            ownership: reval.ownership.mode,
            verdict: "keep",
            reason: sealRes.reason,
            message: sealRes.detail,
            next: safeNext(sealRes.next),
            ...(sealDiagnostic === undefined ? {} : { diagnostic: sealDiagnostic }),
            mutated: entry.mutated,
          });
          if (sealRes.batchHalted === true) haltState.halted = true;
          continue;
        }
        if (sealRes.peerGitBaseline !== undefined) activePeerGitBaseline = sealRes.peerGitBaseline;

        await overrides.onBeforeRemove?.({
          candidateIndex: i,
          target: item.target,
          admin: item.admin,
          payload: sealRes.payload,
          dispatchRecord: sealRes.dispatchRecord,
        });

        // Step 7: Remove, verify & commit (zero logging/cache writes before spawn).
        const remRes = await removeSealedCandidate({
          sealed: sealRes,
          candidate: cand,
          verifyBudgetMs: sealBudgetMs,
          ...(effectiveUserConfigPath === undefined
            ? {}
            : { userConfigPath: effectiveUserConfigPath }),
          repo: options.repo,
          common,
          program: requireProgram(gitProgram()),
          payload: sealRes.payload,
          dispatchRecord: sealRes.dispatchRecord,
          baselineMountTable: sealRes.finalMountTable,
          processAllowlist: options.processAllowlist,
          admission: memberAdmission,
          hold,
          processMount,
          ...(options.journalDir === undefined ? {} : { journalDir: options.journalDir }),
          ...(options.journalDirCheck === undefined
            ? {}
            : { journalDirCheck: options.journalDirCheck }),
          commitBudgetMs,
          postBudgetMs,
          retryCommand: singlePathRetry(item.target),
          ...(options.recoveryCommand === undefined
            ? {}
            : { recoveryCommand: options.recoveryCommand }),
          listCommand: listCmd,
          now,
          monotonic,
          ...(overrides.groupAlive === undefined ? {} : { groupAlive: overrides.groupAlive }),
          ...(overrides.graceMs === undefined ? {} : { graceMs: overrides.graceMs }),
          ...(overrides.lstatPath === undefined ? {} : { lstatPath: overrides.lstatPath }),
          ...(overrides.onRemoveEvent === undefined ? {} : { onEvent: overrides.onRemoveEvent }),
        });

        if (remRes.ok) {
          finalRows.push({
            id: cand.entry.id,
            path: item.target,
            branch: cand.entry.branch,
            head: cand.entry.head,
            ownership: reval.ownership.mode,
            verdict: "retired",
            reason: "retired",
            next: safeNext(remRes.next),
            mutated: true,
            ...(cand.context.containerInspection === undefined
              ? {}
              : { container_inspection: cand.context.containerInspection }),
          });
        } else {
          // Advertise only a checkout known to remain intact: untouched, or B13 branch 1.
          // Other failures after mutation may have removed it.
          if (
            cand.entry.branch === null &&
            (!remRes.mutated || ("branch" in remRes && remRes.branch === 1))
          ) {
            retainedEligibleDetached.push(utf8PathBytes(item.target));
          }
          finalRows.push({
            id: cand.entry.id,
            path: item.target,
            branch: cand.entry.branch,
            head: cand.entry.head,
            ownership: reval.ownership.mode,
            verdict: "keep",
            reason: remRes.reason,
            message: remRes.detail,
            next: safeNext(remRes.next),
            mutated: entry.mutated || remRes.mutated,
          });
          if (remRes.batchHalted === true) haltState.halted = true;
        }
      }

      if (haltState.halted) throw new BatchHaltedSignal();
    };

    try {
      const batchResult = await admitBatch(admission, groups, {
        mode: "exclusive",
        admitBudgetMs,
        monotonic,
        onPass1: (admitted) => runPass(1, admitted),
        onPass2: (admitted) => runPass(2, admitted),
      });
      for (const timedOut of batchResult.timedOut) {
        const { item } = timedOut.group;
        handledGroupIds.add(timedOut.group.id);
        finalRows.push({
          id: item.id,
          path: item.target,
          branch: item.entry?.branch ?? item.orphanRecord?.branch ?? null,
          head: item.entry?.head ?? item.orphanRecord?.headOid ?? "",
          verdict: "keep",
          reason: "admission-timeout",
          next: singlePathRetry(item.target),
          diagnostic: timedOut.diagnostic,
        });
      }
    } catch (error) {
      if (error instanceof BatchHaltedSignal) {
        // Emit batch-halted -> R for any contended Pass 2 groups skipped after halt.
        for (const group of groups) {
          if (handledGroupIds.has(group.id)) continue;
          handledGroupIds.add(group.id);
          const { item } = group;
          finalRows.push({
            id: item.id,
            path: item.target,
            branch: item.entry?.branch ?? item.orphanRecord?.branch ?? null,
            head: item.entry?.head ?? item.orphanRecord?.headOid ?? "",
            verdict: "keep",
            reason: "batch-halted",
            next: singlePathRetry(item.target),
          });
        }
      } else if (error instanceof AdmissionUnavailableError) {
        return {
          rows: [
            {
              verdict: "keep",
              reason: "admission-unavailable",
              message: error.message,
              next: safeNext(error.next),
            },
          ],
          warnings,
        };
      } else {
        throw error;
      }
    }
  }

  // Step 7.4: Publish advisory cache ONLY on complete unfiltered runs without batch halt or incomplete rows.
  if (!haltState.halted && !activeOrphanScanIncomplete && !hasIncompleteRows(finalRows)) {
    publishAdvisoryIfUnfiltered(retainedEligibleDetached);
  }

  return { rows: finalRows, warnings };
}

function selectMatchedIndices(
  entries: readonly Registration[],
  targets: readonly (string | undefined)[],
  paths: readonly string[],
  branch: string | undefined,
  cwd: string,
  detached?: boolean,
): number[] {
  const result: number[] = [];
  if (detached === true) {
    for (const [index, entry] of entries.entries()) {
      if (isDetachedLinked(entry)) result.push(index);
    }
    return result;
  }
  if (paths.length > 0) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i] as Registration;
      const target = targets[i];
      if (
        paths.some((p) => {
          const resolved = resolve(cwd, p);
          return (
            target === resolved ||
            (entry.pathValid && (entry.path === resolved || entry.path === p))
          );
        })
      ) {
        result.push(i);
      }
    }
    return result;
  }
  if (branch !== undefined) {
    for (let i = 0; i < entries.length; i++) {
      if (entries[i]?.branch === branch) result.push(i);
    }
    return result;
  }
  for (let i = 0; i < entries.length; i++) result.push(i);
  return result;
}

async function buildCandidateItem(
  entry: Registration,
  target: string,
  admin: string,
  entries: readonly Registration[],
  targets: readonly (string | undefined)[],
  identities: readonly Identity[],
  common: string,
  commonBytes: Buffer,
  witness: StallWitnessProvider,
  retryNext: string,
  validationChildren?: ReadonlyMap<string, readonly string[]>,
  detached?: boolean,
): Promise<{ readonly candidate: CandidateItem } | { readonly earlyRow: RetireRow }> {
  const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin), {
    commonBytes,
    witness,
  });
  if (!pinRes.ok) {
    const earlyRow: RetireRow = {
      id: entry.id,
      path: target,
      branch: entry.branch,
      head: entry.head,
      verdict: "keep",
      reason: pinRes.reason === "missing-admin" ? "recovery-required" : pinRes.reason,
      next: retryNext,
    };
    return { earlyRow };
  }

  const children: CandidateItem[] = [];
  const declared = validationChildren?.get(target);
  if (declared !== undefined) {
    const expectedAdminParent = common + "/worktrees/";
    for (const childTarget of declared) {
      if (childTarget === target || !childTarget.startsWith(target + "/")) continue;
      const ci = entries.findIndex(
        (e, i) =>
          !e.primary &&
          (detached !== true || isDetachedLinked(e)) &&
          targets[i] === childTarget &&
          identities[i]?.candidate?.admin.startsWith(expectedAdminParent) === true,
      );
      if (ci < 0) continue;
      const childEntry = entries[ci] as Registration;
      const childAdmin = identities[ci]?.candidate?.admin as string;
      const childPins = await captureCheckoutPins(
        utf8PathBytes(childTarget),
        utf8PathBytes(childAdmin),
        { commonBytes, witness },
      );
      if (!childPins.ok) {
        const earlyRow: RetireRow = {
          id: entry.id,
          path: target,
          branch: entry.branch,
          head: entry.head,
          verdict: "keep",
          reason: childPins.reason === "missing-admin" ? "recovery-required" : childPins.reason,
          next: retryNext,
        };
        return { earlyRow };
      }
      children.push({
        id: childEntry.id,
        entry: childEntry,
        target: childTarget,
        admin: childAdmin,
        registered: true,
        step1Pins: childPins.pins,
        children: [],
      });
    }
  }

  return {
    candidate: {
      id: entry.id,
      entry,
      target,
      admin,
      registered: true,
      step1Pins: pinRes.pins,
      children,
    },
  };
}

function resolveQuarantineDir(
  target: string,
  configured: string | undefined,
): { readonly dir: string; readonly created: boolean } {
  if (configured !== undefined) return { dir: configured, created: false };
  const uid = currentUid() ?? 0;
  const fallback = join(dirname(target), ".swarmready-quarantine-" + String(uid));
  try {
    mkdirSync(fallback, { mode: 0o700 });
    return { dir: fallback, created: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return { dir: fallback, created: false };
    return { dir: fallback, created: false };
  }
}

// Linux entry point invoked by retire.ts after Step 1.1 passes.
export async function runRetire(
  args: readonly string[],
  json: boolean,
  env: RetireEnvironment,
  overrides?: RetireRuntimeOverrides,
): Promise<RetireResult> {
  checkIndex();
  const parsed = parseRetireArgs(args, env.cwd, env.platform);
  return executeRetire({ parsed, json, env, ...(overrides === undefined ? {} : { overrides }) });
}
