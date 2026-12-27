// Public types of @swarm-ax/swarmready-tools/ci-recovery. build.ts copies this
// file into dist/ci-recovery/index.d.ts, so keep it free of imports.
export type FailureClass =
  | "infrastructure"
  | "environment"
  | "intermittent-test"
  | "functional-defect";

export interface FailureSignature {
  readonly id: string;
  readonly classification: FailureClass;
  readonly pattern: RegExp;
}

export interface FailureSample {
  readonly complete: boolean;
  readonly logs: readonly (string | null)[];
  readonly jobSteps?: readonly (readonly (JobStep | null)[])[];
}

export interface JobStep {
  readonly name: string;
  readonly number: number;
  readonly status: string;
  readonly conclusion: string | null;
  readonly started_at: string | null;
  readonly completed_at: string | null;
}

export interface FailureResult {
  readonly classification: FailureClass;
  readonly complete: boolean;
  readonly signatures: readonly string[];
  readonly testIds: readonly string[];
  readonly summary: string;
}

export type ContentionTrigger =
  | "cpuSome"
  | "cpuFull"
  | "memoryFull"
  | "throttledPeriods"
  | "stealRatio";
export type ContentionThresholds = Readonly<
  Record<ContentionTrigger | "maxFiles" | "minCoverage", number>
>;

// Times are milliseconds on the same clock as the failures. Null means unavailable.
interface ContentionMetrics {
  readonly startedAt: number;
  readonly measured: boolean;
  readonly cpuSome: number | null;
  readonly cpuFull: number | null;
  readonly memoryFull: number | null;
  readonly throttledPeriods: number | null;
  readonly throttledUsec: number | null;
  readonly stealRatio: number | null;
}
export interface ContentionSample extends ContentionMetrics {
  readonly endedAt: number;
}
export interface ContentionWindow extends ContentionMetrics {
  readonly finishedAt: number;
  readonly coverage: number;
  readonly signalCoverage: Readonly<Record<ContentionTrigger, number>>;
}
export interface ContentionSamplerOptions {
  readonly intervalMs?: number;
  readonly maxSamples?: number;
  readonly platform?: string;
  readonly procRoot?: string;
  readonly cgroupRoot?: string;
  readonly now?: () => number;
  readonly readFile?: (path: string) => string | null;
  readonly schedule?: (tick: () => void, intervalMs: number) => () => void;
}
export interface ContentionSampler {
  start(): void;
  sampleNow(): ContentionSample | null;
  stop(): readonly ContentionSample[];
  samples(): readonly ContentionSample[];
}
export type TimeoutClassification =
  | "functional"
  | "environment"
  | "contention-cpu"
  | "contention-memory"
  | "contention-mixed"
  | "performance"
  | "unmeasured";
export type TimeoutProcessExit = "completed" | "crashed" | "oom" | "aborted";
export interface TimeoutTestFailure {
  readonly file: string;
  readonly testName: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly errorName: string | null;
  readonly errorCode: string | null;
  readonly message: string;
  readonly timedOutByRunner: boolean;
}
export interface TimeoutClassificationInput {
  readonly processExit: TimeoutProcessExit;
  readonly failures: readonly TimeoutTestFailure[];
  readonly samples: readonly ContentionSample[];
}
export interface TimeoutFailureAnalysis {
  readonly file: string;
  readonly testName: string;
  readonly classification: TimeoutClassification;
  readonly triggers: readonly ContentionTrigger[];
  readonly window: ContentionWindow;
}
export interface TimeoutClassificationResult {
  readonly classification: TimeoutClassification;
  readonly recoverable: boolean;
  readonly reason: string;
  readonly failingFiles: readonly string[];
  readonly triggers: readonly ContentionTrigger[];
  readonly failures: readonly TimeoutFailureAnalysis[];
  readonly summary: string;
}

export type FlakyRecoveryClassification =
  | Extract<TimeoutClassification, "contention-cpu" | "contention-memory" | "contention-mixed">
  | "intermittent-test";
export interface FlakyRecoveryEntry {
  readonly file: string;
  readonly classification: FlakyRecoveryClassification;
  readonly triggers: readonly ContentionTrigger[];
  readonly tests: readonly string[];
  readonly isolatedDurationMs: number | null;
  readonly performanceMarginWarning: boolean;
}
export interface FlakyRecoveryArtifact {
  readonly schema: 1;
  readonly entries: readonly FlakyRecoveryEntry[];
}
export type FlakyRecoveryArtifactResult =
  | { readonly ok: true; readonly artifact: FlakyRecoveryArtifact; readonly reason: null }
  | { readonly ok: false; readonly artifact: null; readonly reason: string };
