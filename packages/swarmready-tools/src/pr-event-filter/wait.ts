import { ToolError } from "../shared/output.ts";
import { buildListenArgs } from "./args.ts";
import {
  actionForOutcome,
  classifyPrState,
  EMPTY_CHECKS,
  isAttachOrReconnectStatusLine,
  summarizeChecks,
} from "./classify.ts";
import { createGhEventStreamStarter, createGhPrStateReader, sanitizeDetail } from "./gh.ts";
import type {
  ClassificationDecision,
  EventStreamHandle,
  PrEventFilterDeps,
  PrEventFilterOptions,
  PrEventPayload,
  PrSnapshot,
  PrTarget,
  SignalRegistrar,
  TimerHandle,
  TimerStarter,
} from "./types.ts";

const GH_EVENT_TIMEOUT_EXIT_CODE = 8;
const MAX_STDERR_TAIL = 8;
const DEFAULT_TERMINATE_GRACE_MS = 500;

const defaultTimer: TimerStarter = (callback, ms): TimerHandle => {
  const handle = setTimeout(callback, ms);
  return {
    cancel(): void {
      clearTimeout(handle);
    },
  };
};

const defaultSignalRegistrar: SignalRegistrar = (signal, listener) => {
  process.on(signal, listener);
  return () => {
    process.off(signal, listener);
  };
};

function isReviewSubmittedCloudEvent(line: string): boolean {
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    const type = typeof record.type === "string" ? record.type.toLowerCase() : "";
    return type === "com.github.pull_request.review.submitted.v1";
  } catch {
    return false;
  }
}

function listenerFailureError(
  pr: PrTarget,
  code: number | null,
  signal: NodeJS.Signals | null,
  stderrTail: readonly string[],
  errorCode: string | undefined,
  errorMessage: string | undefined,
): ToolError {
  if (errorCode === "ENOENT") {
    return new ToolError(
      "PR_EVENT_FILTER_GH_UNAVAILABLE",
      "GitHub CLI (gh) was not found on PATH.",
      "action: Install gh (>= 2.108.0 with gh event listen) and run gh auth login, or pipe CloudEvents JSONL into swarmready pr-event-filter --stdin",
    );
  }
  const tail = stderrTail.length > 0 ? stderrTail.join(" | ") : (errorMessage ?? "");
  const sanitized = sanitizeDetail(tail);
  if (/unknown command\s+"?event"?/iu.test(sanitized)) {
    return new ToolError(
      "PR_EVENT_FILTER_UNSUPPORTED_STREAM",
      `Installed gh CLI does not support gh event listen (${sanitized}).`,
      "action: Upgrade gh to >= 2.108.0 (with gh event listen) or pipe CloudEvents JSONL into swarmready pr-event-filter --stdin",
    );
  }
  if (
    /only available for pull requests on|enterprise|not supported|unsupported/iu.test(sanitized)
  ) {
    return new ToolError(
      "PR_EVENT_FILTER_UNSUPPORTED_STREAM",
      `gh event listen is unsupported for this host or repository (${sanitized}).`,
      `action: Pipe CloudEvents JSONL into swarmready pr-event-filter --stdin or inspect directly with gh pr view ${pr.url}`,
    );
  }
  const statusDesc =
    errorMessage !== undefined && code === null
      ? sanitizeDetail(errorMessage)
      : signal !== null
        ? `signal ${signal}`
        : code === 0
          ? "exit 0 before a terminal PR state was reached"
          : `exit ${code ?? "unknown"}`;
  const detail = sanitized !== "" ? `: ${sanitized}` : "";
  return new ToolError(
    "PR_EVENT_FILTER_LISTENER_FAILED",
    `gh event listen stopped unexpectedly (${statusDesc})${detail}.`,
    `action: gh auth status && swarmready pr-event-filter --pr ${pr.url}`,
  );
}

export function waitForPrEvents(
  options: PrEventFilterOptions,
  deps: PrEventFilterDeps = {},
): Promise<PrEventPayload> {
  if (options.pr === undefined) {
    return Promise.reject(
      new ToolError(
        "PR_EVENT_FILTER_USAGE",
        "Missing required --pr option for live event listening.",
        "action: swarmready pr-event-filter --pr https://github.com/<owner>/<repo>/pull/<number>",
      ),
    );
  }
  const pr: PrTarget = options.pr;
  const startEventStream = deps.startEventStream ?? createGhEventStreamStarter();
  const readPrState = deps.readPrState ?? createGhPrStateReader();
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? defaultTimer;
  const registerSignal = deps.registerSignal ?? defaultSignalRegistrar;
  const terminateGraceMs = deps.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS;

  const startedAt = now();
  const listenArgs = buildListenArgs(pr, options.timeoutRaw);

  return new Promise<PrEventPayload>((resolve, reject) => {
    const state: {
      settled: boolean;
      readInFlight: boolean;
      readQueued: boolean;
      queuedReviewEvent: boolean;
      activeDrain: Promise<void> | undefined;
      eventsSeen: number;
      reads: number;
      wasInMergeQueue: boolean;
      lastSnapshot: PrSnapshot | undefined;
      timeoutTimer: TimerHandle | undefined;
      streamHandle: EventStreamHandle | undefined;
      unregSigint: (() => void) | undefined;
      unregSigterm: (() => void) | undefined;
    } = {
      settled: false,
      readInFlight: false,
      readQueued: false,
      queuedReviewEvent: false,
      activeDrain: undefined,
      eventsSeen: 0,
      reads: 0,
      wasInMergeQueue: false,
      lastSnapshot: undefined,
      timeoutTimer: undefined,
      streamHandle: undefined,
      unregSigint: undefined,
      unregSigterm: undefined,
    };
    const stderrTail: string[] = [];

    function isSettled(): boolean {
      return state.settled;
    }

    function hasQueuedRead(): boolean {
      return state.readQueued;
    }

    function elapsedMs(): number {
      return Math.max(0, Math.round(now() - startedAt));
    }

    async function cleanup(): Promise<void> {
      if (state.timeoutTimer !== undefined) {
        state.timeoutTimer.cancel();
        state.timeoutTimer = undefined;
      }
      if (state.unregSigint !== undefined) {
        state.unregSigint();
        state.unregSigint = undefined;
      }
      if (state.unregSigterm !== undefined) {
        state.unregSigterm();
        state.unregSigterm = undefined;
      }
      if (state.streamHandle !== undefined) {
        const handle = state.streamHandle;
        state.streamHandle = undefined;
        await handle.terminate(terminateGraceMs);
      }
    }

    function finishResolve(payload: PrEventPayload): void {
      if (isSettled()) return;
      state.settled = true;
      void cleanup().then(
        () => resolve(payload),
        () => resolve(payload),
      );
    }

    function finishReject(error: unknown): void {
      if (isSettled()) return;
      state.settled = true;
      void cleanup().then(
        () => reject(error instanceof Error ? error : new Error(String(error))),
        () => reject(error instanceof Error ? error : new Error(String(error))),
      );
    }

    function buildDecisionPayload(
      decision: ClassificationDecision,
      snapshot: PrSnapshot,
    ): PrEventPayload {
      const action = actionForOutcome(
        decision.outcome,
        pr.url,
        "live",
        options.until,
        snapshot.headRefOid,
      );
      return {
        outcome: decision.outcome,
        mode: "live",
        pr: pr.url,
        until: options.until,
        head: snapshot.headRefOid,
        ...(decision.outcome === "head-changed" && options.head !== undefined
          ? { previous_head: options.head }
          : {}),
        checks: decision.checks,
        reason: decision.reason,
        events_seen: state.eventsSeen,
        reads: state.reads,
        elapsed_ms: elapsedMs(),
        ...(action === undefined ? {} : { action }),
      };
    }

    function finishTimeout(): void {
      const head = state.lastSnapshot?.headRefOid ?? null;
      const checks =
        state.lastSnapshot !== undefined
          ? summarizeChecks(state.lastSnapshot.checks)
          : EMPTY_CHECKS;
      const timeoutLabel =
        options.timeoutRaw ??
        (options.timeoutMs !== undefined ? `${options.timeoutMs}ms` : undefined);
      const reason =
        timeoutLabel !== undefined
          ? `Timed out after ${timeoutLabel} waiting for PR state (${options.until}).`
          : `Timed out waiting for PR state (${options.until}).`;
      const action = actionForOutcome("timeout", pr.url, "live", options.until, head);
      finishResolve({
        outcome: "timeout",
        mode: "live",
        pr: pr.url,
        until: options.until,
        head,
        checks,
        reason,
        events_seen: state.eventsSeen,
        reads: state.reads,
        elapsed_ms: elapsedMs(),
        ...(action === undefined ? {} : { action }),
      });
    }

    function drainReads(): Promise<void> {
      if (state.readInFlight || isSettled()) return state.activeDrain ?? Promise.resolve();
      state.readInFlight = true;
      const run = (async () => {
        try {
          while (!isSettled()) {
            state.readQueued = false;
            const sawReview = state.queuedReviewEvent;
            state.queuedReviewEvent = false;
            state.reads += 1;
            const snapshot = await readPrState(pr);
            if (isSettled()) return;
            state.lastSnapshot = snapshot;
            const decision = classifyPrState(snapshot, {
              until: options.until,
              expectedHead: options.head,
              wasInMergeQueue: state.wasInMergeQueue,
              reviewSubmittedEvent: sawReview,
            });
            if (snapshot.inMergeQueue) state.wasInMergeQueue = true;
            if (decision !== null) {
              finishResolve(buildDecisionPayload(decision, snapshot));
              return;
            }
            if (!hasQueuedRead()) break;
          }
        } catch (error) {
          finishReject(error);
        } finally {
          state.readInFlight = false;
          state.activeDrain = undefined;
        }
      })();
      state.activeDrain = run;
      return run;
    }

    function scheduleRead(reviewSubmitted = false): void {
      if (isSettled()) return;
      if (reviewSubmitted) state.queuedReviewEvent = true;
      if (state.readInFlight) {
        state.readQueued = true;
        return;
      }
      void drainReads();
    }

    function handleSignal(signal: "SIGINT" | "SIGTERM"): void {
      finishReject(
        new ToolError(
          "PR_EVENT_FILTER_INTERRUPTED",
          `Interrupted by ${signal} while waiting for ${pr.url}.`,
          `action: gh pr view ${pr.url}`,
        ),
      );
    }

    state.unregSigint = registerSignal("SIGINT", () => handleSignal("SIGINT"));
    state.unregSigterm = registerSignal("SIGTERM", () => handleSignal("SIGTERM"));

    if (options.timeoutMs !== undefined) {
      state.timeoutTimer = setTimer(() => {
        finishTimeout();
      }, options.timeoutMs);
    }

    const handle = startEventStream(listenArgs, {
      onStdoutLine(line: string): void {
        if (isSettled() || line.trim() === "") return;
        state.eventsSeen += 1;
        scheduleRead(isReviewSubmittedCloudEvent(line));
      },
      onStderrLine(line: string): void {
        if (isSettled()) return;
        const clean = sanitizeDetail(line);
        if (clean !== "") {
          stderrTail.push(clean);
          if (stderrTail.length > MAX_STDERR_TAIL) stderrTail.shift();
        }
        if (isAttachOrReconnectStatusLine(line)) {
          scheduleRead();
        }
      },
      onError(errorCode: string | undefined, errorMessage: string): void {
        if (isSettled()) return;
        finishReject(listenerFailureError(pr, null, null, stderrTail, errorCode, errorMessage));
      },
      onExit(code: number | null, signal: NodeJS.Signals | null): void {
        if (isSettled()) return;
        const pending = state.activeDrain ?? Promise.resolve();
        void pending.then(() => {
          if (isSettled()) return;
          if (code === GH_EVENT_TIMEOUT_EXIT_CODE) {
            finishTimeout();
            return;
          }
          finishReject(listenerFailureError(pr, code, signal, stderrTail, undefined, undefined));
        });
      },
    });
    if (isSettled()) {
      void handle.terminate(terminateGraceMs);
    } else {
      state.streamHandle = handle;
    }
  });
}
