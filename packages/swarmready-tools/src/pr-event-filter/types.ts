export type PrEventUntil = "checks" | "merged";

export type PrEventInputMode = "live" | "stdin";

export type PrEventOutcome =
  | "merged"
  | "closed"
  | "checks_failed"
  | "changes_requested"
  | "review_submitted"
  | "conflict"
  | "head-changed"
  | "ejected"
  | "ready"
  | "timeout"
  | "eof";

export interface PrTarget {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly url: string;
}

export interface PrEventFilterOptions {
  readonly mode: PrEventInputMode;
  readonly pr?: PrTarget | undefined;
  readonly until: PrEventUntil;
  readonly head?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly timeoutRaw?: string | undefined;
}

export type CheckBucket = "passed" | "failed" | "pending" | "skipped";

export interface PrCheckItem {
  readonly kind: "check_run" | "status_context";
  readonly name: string;
  readonly status?: string | null | undefined;
  readonly conclusion?: string | null | undefined;
  readonly state?: string | null | undefined;
  readonly workflow?: string | null | undefined;
  readonly event?: string | null | undefined;
  readonly startedAt?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
  readonly targetUrl?: string | null | undefined;
  readonly createdAt?: string | null | undefined;
}

export interface MergeQueueEvent {
  readonly kind: "added" | "removed" | "commit";
  readonly reason?: string | null | undefined;
  readonly createdAt?: string | null | undefined;
}

export interface PrReviewItem {
  readonly id: string;
  readonly state: string;
  readonly submittedAt?: string | null | undefined;
}

export interface PrSnapshot {
  readonly state: string;
  readonly isDraft: boolean;
  readonly headRefOid: string;
  readonly mergeable: string | null;
  readonly mergeStateStatus: string | null;
  readonly reviewDecision: string | null;
  readonly reviews?: readonly PrReviewItem[] | undefined;
  readonly inMergeQueue: boolean;
  readonly rollupState: string | null;
  readonly checks: readonly PrCheckItem[];
  readonly checksTruncated: boolean;
  readonly mergeQueueEvents: readonly MergeQueueEvent[];
}

export interface CheckSummary {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly pending: number;
  readonly skipped: number;
  readonly failed_names?: readonly string[] | undefined;
}

export interface PrEventPayload {
  readonly outcome: PrEventOutcome;
  readonly mode: PrEventInputMode;
  readonly pr: string | null;
  readonly until: PrEventUntil;
  readonly head: string | null;
  readonly previous_head?: string | undefined;
  readonly checks: CheckSummary;
  readonly reason: string;
  readonly events_seen: number;
  readonly reads: number;
  readonly elapsed_ms: number;
  readonly action?: string | undefined;
}

export interface ClassificationDecision {
  readonly outcome: Exclude<PrEventOutcome, "timeout" | "eof">;
  readonly reason: string;
  readonly checks: CheckSummary;
  readonly head?: string | null | undefined;
  readonly prUrl?: string | null | undefined;
}

export type StdinEventClassification =
  | { readonly kind: "decision"; readonly decision: ClassificationDecision }
  | {
      readonly kind: "hydrate";
      readonly eventType: string;
      readonly reviewState?: string | null | undefined;
      readonly head: string | null;
    }
  | {
      readonly kind: "needs_pr";
      readonly eventType: string;
      readonly prUrl: string | null;
    }
  | { readonly kind: "mismatch" }
  | { readonly kind: "ignore"; readonly head: string | null };

export interface EventStreamCallbacks {
  onStdoutLine(line: string): void;
  onStderrLine(line: string): void;
  onExit(code: number | null, signal: NodeJS.Signals | null): void;
  onError(errorCode: string | undefined, errorMessage: string): void;
}

export interface EventStreamHandle {
  terminate(graceMs?: number): Promise<void>;
}

export type EventStreamStarter = (
  args: readonly string[],
  callbacks: EventStreamCallbacks,
) => EventStreamHandle;

export interface StdinStreamCallbacks {
  onLine(line: string): void;
  onEnd(): void;
  onError(errorMessage: string, errorCode?: string): void;
}

export interface StdinStreamHandle {
  stop(): void;
}

export type StdinStreamStarter = (callbacks: StdinStreamCallbacks) => StdinStreamHandle;

export type PrStateReader = (target: PrTarget, signal?: AbortSignal) => Promise<PrSnapshot>;

export interface TimerHandle {
  cancel(): void;
}

export type TimerStarter = (callback: () => void, ms: number) => TimerHandle;

export type SignalRegistrar = (
  signal: "SIGINT" | "SIGTERM" | "SIGHUP",
  listener: () => void,
) => () => void;

export interface PrEventFilterDeps {
  readonly startEventStream?: EventStreamStarter | undefined;
  readonly startStdinStream?: StdinStreamStarter | undefined;
  readonly readPrState?: PrStateReader | undefined;
  readonly now?: (() => number) | undefined;
  readonly setTimer?: TimerStarter | undefined;
  readonly registerSignal?: SignalRegistrar | undefined;
  readonly terminateGraceMs?: number | undefined;
}
