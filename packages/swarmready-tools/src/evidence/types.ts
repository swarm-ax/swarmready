export interface EvidenceManifestV2 {
  version: 2;
  runId: string;
  originHostId: string;
  repo: string;
  producer: string;
  class: "durable";
  createdAt: string;
  actor: ActorMetadata;
  source: {
    worktree: string | null;
    branch: string | null;
    headSha: string | null;
    initialChangeRequest: string | null;
  };
  retention: { policy: "default"; maxBytesOverride: number | null };
  sensitivityOverride: { approved: boolean; reason: string | null };
  dedupMode: "hardlink" | "copy-fallback";
  summary: { fileCount: number; logicalBytes: number };
  files: Array<
    {
      path: string;
      bytes: number;
      sha256: string;
      sourcePath: string | null;
    } & ({ kind: "file" } | { kind: "link"; target: string })
  >;
  extensions: Record<string, unknown>;
  /** Present on imported runs: the source digest and the actual publish time. */
  import?: { sourceDigest: string; importedAt: string };
}
export interface ActorMetadata {
  agentRunId?: string | undefined;
  sessionId?: string | undefined;
  harness?: string | undefined;
  role?: string | undefined;
}
export interface DurableRunOptions {
  worktree?: string;
  repo?: string;
  producer: string;
  actor?: ActorMetadata;
  changeRequest?: string;
  pr?: number;
  idempotencyKey?: string;
  maxBytes?: number;
  pin?: { ref: string; reason: string; days?: number | null };
  commitOnError?: boolean;
  extensions?: Record<string, unknown>;
  signal?: AbortSignal;
}

/** A policy decision. The writer supplies the recovery action on refusal. */
export interface SensitivityRefusal {
  ok: false;
  version: 1;
  file: string;
  ruleId: string;
  /** Recovery guidance to append to the default. Approval flags are filtered. */
  alternative: string;
}
export type Inspection = void | { ok: true } | SensitivityRefusal;

export interface SensitivityPolicy {
  /** Inspect the stored key, relative to the put base or the producer directory. */
  inspectPath(storedPath: string): Inspection;
  /** Inspect the absolute real source path of a put input. */
  inspectSourcePath?(sourcePath: string): Inspection;
  inspector(storedPath: string): { update(chunk: Uint8Array): Inspection; finish(): Inspection };
}

export interface SensitivityConfig {
  blockedHostnames: string[];
  blockedDatabaseNames: string[];
  blockedContentPatterns: string[];
  blockedPathGlobs: string[];
}

export interface StoreConfig {
  root?: string | null;
  defaultHost?: string;
  /** Environment variables read in order when the caller omits an actor field. */
  actorEnv?: { agentRunId?: string[]; sessionId?: string[] };
  policy?: SensitivityPolicy;
  sensitivityPolicy?: SensitivityPolicy;
  sensitivity?: Partial<SensitivityConfig>;
  schemaVersion?: 1;
  ephemeralRoot?: string;
  quarantineRefusals?: boolean;
  changeRequestResolver?: ChangeRequestResolver | Partial<ResolverConfig>;
  verifyOnReuse?: boolean;
  retention?: Partial<RetentionConfig>;
  quotas?: Partial<QuotaConfig>;
  repos?: Record<string, RepoConfig>;
  /**
   * Fold pending markers when a write probes more than this many (default 256),
   * examining at most this many records per queue.
   */
  pendingMarkerThreshold?: number;
}

export interface PinRecord {
  version: 1;
  pinId: string;
  runIds: string[];
  ref: string;
  reason: string;
  createdBy: string | null;
  createdAt: string;
  expiresAt: string | null;
}

export interface EvidenceWarning {
  path?: string;
  nextAction?: string;
  code: string;
  message: string;
}
export interface CommittedRun {
  overCap?: boolean;
  runId: string;
  directory: string;
  manifest: EvidenceManifestV2;
  warnings: EvidenceWarning[];
}
export type PutOptions = DurableRunOptions & {
  base?: string;
  approveSensitive?: boolean;
  approvalReason?: string;
};
export type Producer<T> = (session: {
  dir: string;
  addExtension: (k: string, v: unknown) => void;
}) => Promise<T>;

export interface RepoEvidenceStore {
  prune(options: PruneOptions): Promise<PruneReport>;
  reconcile(options: ReconcileOptions): Promise<ReconcileReport>;
  readonly repo: string;
  verifyRef(ref: EvidenceRef): Promise<RefResult>;
  findRefs(filter: RefFilter): Promise<EvidenceRef[]>;
  linkChangeRequest(options: LinkOptions): Promise<LinkResult>;
  pin(options: PinOptions): Promise<PinRecord>;
  unpin(pinId: string, options?: { idempotencyKey?: string }): Promise<UnpinResult>;
  query(filter: RunFilter): Promise<PagedRunSummaries>;
  verifyRun(runId: string, options?: VerifyRunOptions): Promise<RunVerificationResult>;
  verify(runId: string): Promise<VerifyResult>;
  extract(runId: string, destDir: string): Promise<void>;
  size(options?: SizeOptions): Promise<StoreSizeReport>;
  withDurableRun<T>(
    options: DurableRunOptions,
    produce: Producer<T>,
  ): Promise<CommittedRun & { result: T }>;
  putFiles(options: PutOptions, paths: string[]): Promise<CommittedRun>;
  /** Plan, or with `apply: true` publish, one run per entry from existing evidence. */
  import(options: ImportOptions): Promise<ImportReport>;
  /** Where each imported source stands, read from the durable import index. */
  findImports(sourceDigests: readonly string[]): Promise<ImportStatus[]>;
}

export interface ImportEntry {
  /** Lowercase hex SHA-256 of the source record: the entry's idempotency key. */
  sourceDigest: string;
  /** The source's own recorded creation time, ISO 8601 with `Z` or an offset. */
  createdAt: string;
  producer: string;
  /** Directory inside the import root that `files` and relative link targets resolve from. */
  base?: string;
  /** Files or directories relative to `base`, stored at their base-relative paths. */
  files?: string[];
  /** Stored at `path` with the bytes of `target`, a regular file inside the import root. */
  links?: Array<{ path: string; target: string }>;
  changeRequest?: string;
  extensions?: Record<string, unknown>;
}

export interface ImportOptions {
  /** Every input and link target must resolve inside this directory. */
  root: string;
  /**
   * One ImportEntry per source record. Typed as unknown because entries often
   * come from parsed JSON: each one is checked, and a malformed one is rejected alone.
   */
  entries: readonly unknown[];
  /** Write the runs. Without it, report the plan only. */
  apply?: boolean;
  actor?: ActorMetadata;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface ImportPlanEntry {
  index: number;
  sourceDigest: string;
  /**
   * `skip-duplicate`: the source's run is in the store. `skip-pruned`: it was
   * imported and retention has since pruned it, so it is never imported again.
   */
  action: "import" | "skip-duplicate" | "skip-pruned" | "reject";
  /** For an import, the bounded creation time the run keeps. */
  createdAt?: string;
  /** For an import, the scheduled expiry at plan time, or null when indefinite. */
  expiresAt?: string | null;
  /** True when the run is past retention and the next prune can remove it. */
  prunable?: boolean;
  /** The run this import published, or the run that already holds the source. */
  runId?: string;
  /** For a skip, whether that run is still in the store. */
  present?: boolean;
  /** For `skip-pruned`, when prune removed the run, if the index recorded it. */
  prunedAt?: string;
  code?: string;
  reason?: string;
  nextAction?: string;
}

export interface ImportStatus {
  digest: string;
  /** The run that imported this source, or null when it was never imported. */
  runId: string | null;
  /** True while that run is in the store. */
  present: boolean;
  /** When prune removed the run, once it has. */
  prunedAt?: string;
}

export interface ImportReport {
  repo: string;
  applied: boolean;
  /** Runs published by this call. */
  changes: number;
  entries: ImportPlanEntry[];
  warnings: EvidenceWarning[];
}

export interface EvidenceStore {
  metrics(scope: { all: true } | { repo: string } | { worktree: string }): Promise<MetricsReport>;
  prune(options: PruneOptions & { all: true }): Promise<{ repos: PruneReport[] }>;
  reconcile(options: ReconcileOptions & { all: true }): Promise<{ repos: ReconcileReport[] }>;
  size(options: SizeOptions & { all: true }): Promise<HostSizeReport>;
  findRefs(filter: RefFilter): Promise<EvidenceRef[]>;
  /** Bind a repo by canonical key, `owner/repo` shorthand, or a checkout. */
  openRepo(selector: string | { worktree: string }): RepoEvidenceStore;
}
export interface RunSummary {
  runId: string;
  producer: string;
  agentRunId?: string;
  createdAt: string;
  logicalBytes: number;
  fileCount: number;
}

export interface LinkOptions {
  changeRequest: string;
  state?: Exclude<ChangeRequestStatus, "unknown">;
  branch?: string;
  worktree?: string;
  runIds?: string[];
  idempotencyKey?: string;
}

export interface LinkResult {
  linkedRunIds: string[];
}

export interface PinOptions {
  runIds: string[];
  ref: string;
  reason: string;
  days?: number | null;
  createdBy?: string;
  idempotencyKey?: string;
}

export interface UnpinResult {
  pinId: string;
}

export interface RunFilter {
  changeRequest?: string;
  branch?: string;
  worktree?: string;
  commit?: string;
  producer?: string;
  agentRunId?: string;
  pinned?: boolean;
  since?: string;
  limit?: number;
  cursor?: string;
}

export interface PagedRunSummaries {
  runs: RunSummary[];
  nextCursor: string | null;
}

export interface VerifyResult {
  runId: string;
  valid: boolean;
  checkedFiles: number;
  issues: Array<{ path: string; reason: "missing" | "digest" | "mode" | "invalid" }>;
}

export interface SizeOptions {
  byProducer?: boolean;
  byAgent?: boolean;
  since?: string;
  refresh?: boolean;
}

export interface StoreSizeReport {
  repo: string;
  asOf: string | null;
  runs: number;
  physicalBytes: number;
  logicalBytes: number;
  incomingBytes: number;
  pinnedBytes: number;
  overCap: boolean;
  byProducer?: Record<string, { runs: number; logicalBytes: number; evictions: number }>;
  byAgent?: Record<string, { runs: number; logicalBytes: number }>;
}

export interface HostSizeReport {
  repos: StoreSizeReport[];
  totals: Pick<
    StoreSizeReport,
    "runs" | "physicalBytes" | "logicalBytes" | "incomingBytes" | "pinnedBytes" | "overCap"
  >;
}

export type ChangeRequestStatus = "open" | "merged" | "closed" | "unknown";

export interface ChangeRequestState {
  state: ChangeRequestStatus;
  updatedAt?: string;
  mergedAt?: string;
  closedAt?: string;
}

export interface RetentionConfig {
  mergedDays: number;
  closedDays: number;
  openInactiveDays: number;
  unlinkedDays: number;
  minWorktreeGoneDays: number;
  incomingStaleMinutes: number;
  quarantineHours: number;
  defaultPinDays: number;
  receiptDays: number;
}

export type RepoEvidenceHandle = RepoEvidenceStore;
export interface EvidenceRef {
  version: 1;
  repo: string;
  runId: string;
  path: string;
  sha256: string;
  headSha?: string;
}
export interface RefFilter {
  worktree: string;
  path: string;
  headSha?: string;
  sha256?: string;
}
export interface Retention {
  pins: Pick<PinRecord, "pinId" | "expiresAt">[];
  changeRequest: ChangeRequestStatus | null;
  earliestPruneAt: string | null;
}
export type RefResult =
  | { ok: true; ref: EvidenceRef; bytes: number; retention: Retention }
  | {
      ok: false;
      ref: EvidenceRef;
      reason:
        | "repo-mismatch"
        | "run-not-found"
        | "path-not-found"
        | "digest"
        | "head-mismatch"
        | "invalid";
    };

export type ChangeRequestResolver = (
  refs: ReadonlyArray<{ repo: string; id: string }>,
) => Promise<ReadonlyMap<string, ChangeRequestState>>;
export interface MaintenanceIssue {
  nextAction?: string;
  path: string;
  code: string;
  message: string;
}

export interface PruneOptions {
  apply?: boolean;
  now?: Date;
  resolver?: ChangeRequestResolver | Partial<ResolverConfig>;
  maxWorkMs?: number;
  idempotencyKey?: string;
}

export interface PruneReport {
  repo: string;
  applied: boolean;
  removedRuns: number;
  removedBlobs: number;
  removedStages: number;
  removedQuarantineEntries: number;
  removedPins: number;
  removedReceipts: number;
  reclaimedLogicalBytes: number;
  reclaimedPhysicalBytes: number;
  hasMore: boolean;
  issues: MaintenanceIssue[];
}

export interface ReconcileOptions {
  apply: boolean;
  maxWorkMs?: number;
}

export interface ReconcileReport {
  removedStages: number;
  removedBlobs: number;
  repo: string;
  applied: boolean;
  repairedPointers: number;
  removedPointers: number;
  repairedReceipts: number;
  recoveredJournalEntries: number;
  refreshedStatus: boolean;
  hasMore: boolean;
  issues: MaintenanceIssue[];
}
export interface ResolverConfig {
  mode: "offline" | "command";
  command: string[] | null;
  timeoutMs: number;
  batchSize: number;
}
export type MetricLabels =
  | { repo: string }
  | { repo: string; producer: string }
  | { repo: string; state: "valid" | "invalid" }
  | { repo: string; reason: "ttl" | "repo_high" | "host_high" | "disk_headroom" };

export interface MetricsReport {
  samples: Array<{ name: string; type: "counter" | "gauge"; labels: MetricLabels; value: number }>;
}

export interface QuotaConfig {
  strategy: "host-derived" | "explicit";
  hostLowBytes: number | null;
  hostSoftBytes: number | null;
  hostHighBytes: number | null;
  repoLowBytes: number | null;
  repoSoftBytes: number | null;
  repoHighBytes: number | null;
  repoPinnedWarnBytes: number | null;
  diskHeadroomBytes: number | null;
  maxRunBytes: number;
  maxRunCeilingBytes: number;
}

export interface RepoConfig {
  sensitivity?: Partial<SensitivityConfig>;
  quotas?: Partial<
    Pick<
      QuotaConfig,
      | "repoLowBytes"
      | "repoSoftBytes"
      | "repoHighBytes"
      | "repoPinnedWarnBytes"
      | "maxRunBytes"
      | "maxRunCeilingBytes"
    >
  >;
  retention?: Partial<RetentionConfig>;
  changeRequestResolver?: Partial<ResolverConfig>;
}

export type EvidenceCliOptions = { commandName?: string } & (
  | { store: EvidenceStore; config?: never }
  | { store?: never; config?: StoreConfig }
);

export interface EvidenceCliResult {
  envelope: {
    schema: 1;
    ok: boolean;
    command: string;
    data: unknown;
    warnings: Array<{ code: string; message: string }>;
    error: { code: string; message: string; nextAction: string } | null;
  };
  exitCode: 0 | 1 | 2;
}

export interface IsolateEvidenceEnvOptions {
  /** Existing directory to isolate into. When omitted, a fresh temp directory is created and removed by `cleanup()`. */
  dir?: string;
  /** Apply the variables to `process.env` immediately (default `true`). `cleanup()` restores prior values. */
  apply?: boolean;
}

export interface IsolatedEvidenceEnv {
  /** Base temporary directory containing the isolated store, state, and config directories. */
  dir: string;
  /** Isolated store root inside `dir`. */
  root: string;
  /** Environment variables confining store root, boundary, XDG state, and XDG config to `dir`. */
  env: {
    AGENT_EVIDENCE_ROOT: string;
    AGENT_EVIDENCE_ROOT_WITHIN: string;
    XDG_STATE_HOME: string;
    XDG_CONFIG_HOME: string;
    AGENT_EVIDENCE_CONFIG: string;
  };
  /** Restore prior `process.env` values (if applied) and remove the temp dir (if created by this helper). */
  cleanup(): void;
}

export interface VerifyRunOptions {
  /** @internal Poll a synchronous deadline before checking the signal. */
  readonly pollDeadline?: () => void;
  /** Verify required store index, change-request, and import pointers (default: true). */
  readonly checkLinks?: boolean;
  /** Re-screen stored paths, sourcePaths, and file bytes with the store's active SensitivityPolicy (default: true). */
  readonly checkSensitivity?: boolean;
  /** Reject runs with manifest.sensitivityOverride.approved === true unless true (default: false). */
  readonly allowSensitivityOverride?: boolean;
  /** Reject any stray/unlisted files or non-regular entries inside runs/<runId>/files/ (default: true). */
  readonly checkExtraFiles?: boolean;
  /** Require at least one valid change-request link pointer on this run (default: false). */
  readonly requireChangeRequestLink?: boolean;
  /** Maximum total logical bytes to read/hash/screen (default: 256 * 1024 * 1024). */
  readonly maxBytes?: number;
  /** Maximum manifest entries / walked store entries to inspect (default: 10_000). */
  readonly maxEntries?: number;
  /** Optional cancellation signal checked between directories, files, and 64 KiB read chunks. */
  readonly signal?: AbortSignal;
}

export type RunVerificationIssueReason =
  | "repo-mismatch"
  | "run-not-found"
  | "invalid-manifest"
  | "missing"
  | "digest"
  | "mode"
  | "invalid"
  | "extra-file"
  | "link-missing"
  | "link-invalid"
  | "sensitivity"
  | "sensitivity-override"
  | "limit-exceeded"
  | "aborted";

export interface RunVerificationIssue {
  readonly path: string;
  readonly reason: RunVerificationIssueReason;
}

export interface VerifiedRunMember {
  readonly path: string;
  readonly sourcePath: string | null;
  readonly bytes: number;
  readonly sha256: string;
  readonly kind: "file" | "link";
  readonly target?: string | undefined;
}

export type RunVerificationResult =
  | {
      readonly ok: true;
      readonly version: 1;
      readonly repo: string;
      readonly runId: string;
      readonly producer: string;
      readonly source: {
        readonly worktree: string | null;
        readonly branch: string | null;
        readonly headSha: string | null;
        readonly initialChangeRequest: string | null;
      };
      readonly summary: {
        readonly fileCount: number;
        readonly logicalBytes: number;
      };
      readonly setDigest: string;
      readonly sourceSetDigest: string | null;
      readonly members: readonly VerifiedRunMember[];
      readonly retention: Retention;
      readonly linksVerified: boolean;
      readonly sensitivityVerified: boolean;
      readonly sensitivityOverrideApproved: boolean;
    }
  | {
      readonly ok: false;
      readonly version: 1;
      readonly repo: string;
      readonly runId: string;
      readonly issues: readonly RunVerificationIssue[];
    };
