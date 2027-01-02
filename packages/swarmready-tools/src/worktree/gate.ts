import type { EvidenceProofCliSpec } from "./evidence-proof-cli.ts";
import type { ProofPolicy, VerifiedSetRun } from "./export-proof.ts";
import type { Forge } from "./forge.ts";
import type { GitProgram } from "./git-program.ts";
import type { GitInspection, RemoteLookup } from "./git.ts";
import type { Candidate, Lookup } from "./identity-batch.ts";
import type { IgnoredPolicy } from "./ignored-policy.ts";
import type { Registration } from "./registrations.ts";

export interface TreeStat {
  readonly isDir: boolean;
  readonly uid: number;
  readonly mode: number;
  readonly mtimeMs: number;
}

export interface ProcessMountSnapshotter {
  scanBatchWithSnapshot(
    candidates: readonly {
      readonly target: string | undefined;
      readonly admin?: string | undefined;
    }[],
    allowlist?: string[],
  ): Promise<{
    readonly view: import("./observation.ts").View;
    readonly observedAt: number;
    readonly mountTable: import("./mounts.ts").Table | undefined;
  }>;
}

export const defaultMinIdleHours = 24;

export type BranchPublicationMode = "exact-pr" | "remote-reachable";

export interface OriginPublicationState {
  readonly mode: "local-tracking" | "trusted-remote";
  readonly defaultRef: string | undefined;
  readonly localRefs: ReadonlyMap<string, string>;
  readonly mappedRefs: ReadonlySet<string>;
  readonly advertised: ReadonlyMap<string, string> | undefined;
  readonly retry: string | undefined;
}

export interface AncestryBatchResult {
  readonly ok: boolean;
  readonly timedOut: boolean;
  readonly checkedHeads: ReadonlySet<string>;
  readonly notAncestors: ReadonlySet<string> | undefined;
}

export interface AncestryCache {
  readonly group: readonly Context[];
  readonly byTip: Map<string, Promise<AncestryBatchResult>>;
}

export interface OriginPublicationEntry {
  readonly key: string;
  readonly remoteLookup: RemoteLookup | undefined;
  readonly state: Promise<OriginPublicationState>;
  readonly ancestry: AncestryCache;
}

export interface Options {
  ignored?: IgnoredPolicy | undefined;
  proof?: ProofPolicy | undefined;
  evidenceProofCli?: EvidenceProofCliSpec | undefined;
  ownership?: string | undefined;
  processAllowlist?: string[] | undefined;
  now?: (() => number) | undefined;
  forge?: Forge | undefined;
  branchPublication?: BranchPublicationMode | undefined;
  remoteLookup?: RemoteLookup | undefined;
  remoteReachability?: "trusted-remote" | "local-tracking" | undefined;
  trustedRemotes?: Map<string, string> | undefined;
  lookupTimeoutMs?: number | undefined;
  identityLookup?: Lookup | undefined;
  releasedAt?: number | undefined;
  processes?: (() => string[] | import("./observation.ts").View) | undefined;
  repo: string;
  cwd: string;
  inventoryPath?: string | undefined;
  detached?: boolean | undefined;
  allowDetachedWithoutPolicy?: boolean | undefined;
  defaultBranch?: string | undefined;
  refs: string[];
  patterns: string[];
  minIdleHours?: number | undefined;
  walkBudgetMs?: number | undefined;
  monotonic?: (() => number) | undefined;
  stallWitness?: import("./platform.ts").StallWitnessProvider | undefined;
  journalDir?: string | undefined;
  lockDir?: string | undefined;
  recoveryCommand?: string | undefined;
  journalDirCheck?: import("./lock-dir.ts").DirectoryCheckOptions | undefined;
  admissionProbe?:
    | ((
        keys: readonly import("./platform.ts").AdmissionKey[],
      ) => Promise<import("./admission.ts").AdmissionProbeResult>)
    | undefined;
  journalLstat?:
    | ((paths: readonly Buffer[]) => Promise<readonly import("./git.ts").PathStatResult[]>)
    | undefined;
  // Step 3 / 5 retire eligibility options (B4, F3, F4, F15).
  automatic?: boolean | undefined;
  autoRetireEnabled?: boolean | undefined;
  optOutLabels?: readonly string[] | undefined;
  singlePathRetry?: ((context: Context) => string) | undefined;
  mountTable?: import("./mounts.ts").Table | undefined;
  processMount?: ProcessMountSnapshotter | undefined;
  treeLstat?: ((path: string) => TreeStat) | undefined;
  excludedSubtrees?: ReadonlyMap<string, readonly string[]> | undefined;
  deadlineMs?: number | undefined;
  containersConfig?: "default" | "none" | undefined;
  onOutside?: ((op: string, count: number) => void) | undefined;
}

export function emptyOptions(repo: string, cwd: string): Options {
  return {
    ignored: undefined,
    proof: undefined,
    evidenceProofCli: undefined,
    ownership: undefined,
    processAllowlist: undefined,
    now: undefined,
    forge: undefined,
    branchPublication: undefined,
    remoteLookup: undefined,
    remoteReachability: undefined,
    trustedRemotes: undefined,
    lookupTimeoutMs: 15000,
    identityLookup: undefined,
    releasedAt: undefined,
    processes: undefined,
    repo,
    cwd,
    inventoryPath: undefined,
    detached: undefined,
    allowDetachedWithoutPolicy: undefined,
    defaultBranch: undefined,
    refs: [],
    patterns: [],
    minIdleHours: undefined,
    walkBudgetMs: undefined,
    monotonic: undefined,
    stallWitness: undefined,
    journalDir: undefined,
    lockDir: undefined,
    recoveryCommand: undefined,
    journalDirCheck: undefined,
    admissionProbe: undefined,
    journalLstat: undefined,
    automatic: undefined,
    autoRetireEnabled: undefined,
    optOutLabels: undefined,
    singlePathRetry: undefined,
    mountTable: undefined,
    processMount: undefined,
    treeLstat: undefined,
    excludedSubtrees: undefined,
    deadlineMs: undefined,
    containersConfig: undefined,
    onOutside: undefined,
  };
}

export function createOptions(base: Options): Options {
  return {
    ignored: base.ignored,
    proof: base.proof,
    evidenceProofCli: base.evidenceProofCli,
    ownership: base.ownership,
    processAllowlist: base.processAllowlist,
    now: base.now,
    forge: base.forge,
    branchPublication: base.branchPublication,
    remoteLookup: base.remoteLookup,
    remoteReachability: base.remoteReachability,
    trustedRemotes: base.trustedRemotes,
    lookupTimeoutMs: base.lookupTimeoutMs,
    identityLookup: base.identityLookup,
    releasedAt: base.releasedAt,
    processes: base.processes,
    repo: base.repo,
    cwd: base.cwd,
    inventoryPath: base.inventoryPath,
    detached: base.detached,
    allowDetachedWithoutPolicy: base.allowDetachedWithoutPolicy,
    defaultBranch: base.defaultBranch,
    refs: base.refs,
    patterns: base.patterns,
    minIdleHours: base.minIdleHours,
    walkBudgetMs: base.walkBudgetMs,
    monotonic: base.monotonic,
    stallWitness: base.stallWitness,
    journalDir: base.journalDir,
    lockDir: base.lockDir,
    recoveryCommand: base.recoveryCommand,
    journalDirCheck: base.journalDirCheck,
    admissionProbe: base.admissionProbe,
    journalLstat: base.journalLstat,
    automatic: base.automatic,
    autoRetireEnabled: base.autoRetireEnabled,
    optOutLabels: base.optOutLabels,
    singlePathRetry: base.singlePathRetry,
    mountTable: base.mountTable,
    processMount: base.processMount,
    treeLstat: base.treeLstat,
    excludedSubtrees: base.excludedSubtrees,
    deadlineMs: base.deadlineMs,
    containersConfig: base.containersConfig,
    onOutside: base.onOutside,
  };
}
export interface EvidenceFileSummary {
  readonly relPath: string;
  readonly size: number;
  readonly sha256?: string;
  readonly proofRef?: string;
}
export interface IgnoredEntrySummary {
  readonly path: string;
  readonly kind: string;
  readonly size: number;
  readonly classification: string;
  readonly proofRef?: string;
}
export interface PrunedDisposableSummary {
  readonly prefix: string;
  readonly rule: string;
  readonly dev: string;
  readonly ino: string;
}
export interface Context {
  admin?: string | undefined;
  pins?: import("./journal.ts").CheckoutPins | undefined;
  treeConfig?: import("./tree-config.ts").TreeConfig | undefined;
  ownership: import("./ownership.ts").Ownership;
  processes: ReturnType<typeof import("./observation.ts").processObservation>;
  entry: Registration;
  options: Options;
  common: string;
  git: GitInspection;
  program: GitProgram | undefined;
  target: string | undefined;
  sharedTarget: boolean;
  candidate: Candidate | undefined;
  identityNext: string;
  identityTimedOut?: boolean;
  registeredPaths: string[];
  gitRepo: string;
  retry: string;
  processScanAllowsSecondary?: boolean | undefined;
  forgeObservation?:
    | {
        readonly observedAt: number;
        readonly expiresAt: number;
        readonly maxAgeMs: number;
      }
    | undefined;
  processScanObservedAt?: number | undefined;
  mountTable?: import("./mounts.ts").Table | undefined;
  containerInspection?: "skipped-by-config" | undefined;
  evidenceSetProof?:
    | { readonly setDigest: string; readonly runs: readonly VerifiedSetRun[] }
    | undefined;
  evidenceFiles?: EvidenceFileSummary[] | undefined;
  ignoredEntries?: IgnoredEntrySummary[] | undefined;
  prunedDisposable?: PrunedDisposableSummary[] | undefined;
  sparseSkipWorktree?: string[] | undefined;
}
export interface Gate {
  order: number;
  reasons: string[];
  check(context: Context, pass: Pass): Failure | undefined | Promise<Failure | undefined>;
}
export interface BranchLookupEntry {
  readonly forge: Forge;
  readonly resolveUpstream: boolean;
  readonly results: Promise<ReadonlyMap<string, import("./forge.ts").Observation>>;
}

export interface Pass {
  storage?: Map<string, Promise<string>>;
  verified?: Promise<Map<Context, import("./identity.ts").VerifyOutcome>>;
  candidates: Context[];
  remoteResults?: Promise<Map<Context, Failure>>;
  githubOrigins?: Map<string, Promise<string | undefined>>;
  originPublication?: OriginPublicationEntry[];
  branchLookups?: BranchLookupEntry[];
  sharedTreeConfig?: Map<string, Promise<import("./tree-config.ts").SharedTreeConfigResult>>;
}
export interface Failure {
  reason: string;
  next: string;
}
