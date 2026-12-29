import { ToolError } from "../shared/output.ts";
import { createLineDecoder } from "../shared/process.ts";
import {
  actionForOutcome,
  classifyCloudEvent,
  classifyPrState,
  EMPTY_CHECKS,
  summarizeChecks,
} from "./classify.ts";
import { createGhPrStateReader, sanitizeDetail } from "./gh.ts";
import type {
  ClassificationDecision,
  PrEventFilterDeps,
  PrEventFilterOptions,
  PrEventPayload,
  PrSnapshot,
  SignalRegistrar,
  StdinStreamHandle,
  StdinStreamStarter,
  TimerHandle,
  TimerStarter,
} from "./types.ts";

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

export function createProcessStdinStarter(): StdinStreamStarter {
  return (callbacks): StdinStreamHandle => {
    const decoder = createLineDecoder((line) => callbacks.onLine(line));
    let closed = false;
    function cleanup(): void {
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
    }
    function onData(chunk: Buffer): void {
      if (closed) return;
      decoder.push(chunk);
    }
    function onEnd(): void {
      if (closed) return;
      closed = true;
      decoder.flush();
      cleanup();
      callbacks.onEnd();
    }
    function onError(error: Error): void {
      if (closed) return;
      closed = true;
      cleanup();
      callbacks.onError(error.message !== "" ? error.message : String(error));
    }
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onError);
    process.stdin.resume();
    return {
      stop(): void {
        if (closed) return;
        closed = true;
        cleanup();
        process.stdin.pause();
      },
    };
  };
}

export function filterStdinEvents(
  options: PrEventFilterOptions,
  deps: PrEventFilterDeps = {},
): Promise<PrEventPayload> {
  const startStdinStream = deps.startStdinStream ?? createProcessStdinStarter();
  const readPrState = deps.readPrState ?? createGhPrStateReader();
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? defaultTimer;
  const registerSignal = deps.registerSignal ?? defaultSignalRegistrar;
  const startedAt = now();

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
      lastHead: string | null;
      lastPrUrl: string | null;
      lastSnapshot: PrSnapshot | undefined;
      timeoutTimer: TimerHandle | undefined;
      stdinHandle: StdinStreamHandle | undefined;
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
      lastHead: null,
      lastPrUrl: options.pr?.url ?? null,
      lastSnapshot: undefined,
      timeoutTimer: undefined,
      stdinHandle: undefined,
      unregSigint: undefined,
      unregSigterm: undefined,
    };

    function isSettled(): boolean {
      return state.settled;
    }

    function hasQueuedRead(): boolean {
      return state.readQueued;
    }

    function elapsedMs(): number {
      return Math.max(0, Math.round(now() - startedAt));
    }

    function cleanup(): void {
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
      if (state.stdinHandle !== undefined) {
        const handle = state.stdinHandle;
        state.stdinHandle = undefined;
        handle.stop();
      }
    }

    function finishResolve(payload: PrEventPayload): void {
      if (isSettled()) return;
      state.settled = true;
      cleanup();
      resolve(payload);
    }

    function finishReject(error: unknown): void {
      if (isSettled()) return;
      state.settled = true;
      cleanup();
      reject(error instanceof Error ? error : new Error(String(error)));
    }

    function emitDecision(decision: ClassificationDecision, headOverride?: string | null): void {
      const prUrl = decision.prUrl ?? state.lastPrUrl;
      const head = headOverride ?? decision.head ?? state.lastHead;
      const action = actionForOutcome(decision.outcome, prUrl, "stdin", options.until, head);
      finishResolve({
        outcome: decision.outcome,
        mode: "stdin",
        pr: prUrl,
        until: options.until,
        head,
        ...(decision.outcome === "head-changed" && options.head !== undefined
          ? { previous_head: options.head }
          : {}),
        checks: decision.checks,
        reason: decision.reason,
        events_seen: state.eventsSeen,
        reads: state.reads,
        elapsed_ms: elapsedMs(),
        ...(action === undefined ? {} : { action }),
      });
    }

    function finishTimeout(): void {
      const head = state.lastSnapshot?.headRefOid ?? state.lastHead;
      const checks =
        state.lastSnapshot !== undefined
          ? summarizeChecks(state.lastSnapshot.checks)
          : EMPTY_CHECKS;
      const label =
        options.timeoutRaw ??
        (options.timeoutMs !== undefined ? `${options.timeoutMs}ms` : undefined);
      const reason =
        label !== undefined
          ? `Timed out after ${label} reading PR events from stdin (${options.until}).`
          : `Timed out reading PR events from stdin (${options.until}).`;
      const action = actionForOutcome("timeout", state.lastPrUrl, "stdin", options.until, head);
      finishResolve({
        outcome: "timeout",
        mode: "stdin",
        pr: state.lastPrUrl,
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

    function finishEof(): void {
      const head = state.lastSnapshot?.headRefOid ?? state.lastHead;
      const checks =
        state.lastSnapshot !== undefined
          ? summarizeChecks(state.lastSnapshot.checks)
          : EMPTY_CHECKS;
      const action = actionForOutcome("eof", state.lastPrUrl, "stdin", options.until, head);
      finishResolve({
        outcome: "eof",
        mode: "stdin",
        pr: state.lastPrUrl,
        until: options.until,
        head,
        checks,
        reason: `Event stream ended after ${state.eventsSeen} event(s) with no terminal or actionable PR state.`,
        events_seen: state.eventsSeen,
        reads: state.reads,
        elapsed_ms: elapsedMs(),
        ...(action === undefined ? {} : { action }),
      });
    }

    function drainHydration(): Promise<void> {
      const prTarget = options.pr;
      if (prTarget === undefined || state.readInFlight || isSettled()) {
        return state.activeDrain ?? Promise.resolve();
      }
      state.readInFlight = true;
      const run = (async () => {
        try {
          while (!isSettled()) {
            state.readQueued = false;
            const sawReview = state.queuedReviewEvent;
            state.queuedReviewEvent = false;
            state.reads += 1;
            const snapshot = await readPrState(prTarget);
            if (isSettled()) return;
            state.lastSnapshot = snapshot;
            state.lastHead = snapshot.headRefOid;
            const decision = classifyPrState(snapshot, {
              until: options.until,
              expectedHead: options.head,
              wasInMergeQueue: state.wasInMergeQueue,
              reviewSubmittedEvent: sawReview,
            });
            if (snapshot.inMergeQueue) state.wasInMergeQueue = true;
            if (decision !== null) {
              emitDecision(decision, snapshot.headRefOid);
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

    function scheduleHydration(reviewSubmitted: boolean): void {
      if (isSettled() || options.pr === undefined) return;
      if (reviewSubmitted) state.queuedReviewEvent = true;
      if (state.readInFlight) {
        state.readQueued = true;
        return;
      }
      void drainHydration();
    }

    function handleSignal(signal: "SIGINT" | "SIGTERM"): void {
      const action =
        state.lastPrUrl !== null
          ? `action: gh pr view ${state.lastPrUrl}`
          : "action: swarmready pr-event-filter --stdin";
      finishReject(
        new ToolError(
          "PR_EVENT_FILTER_INTERRUPTED",
          `Interrupted by ${signal} while reading PR events from stdin.`,
          action,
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

    const handle = startStdinStream({
      onLine(line: string): void {
        if (isSettled()) return;
        const trimmed = line.trim();
        if (trimmed === "") return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          finishReject(
            new ToolError(
              "PR_EVENT_FILTER_INVALID_EVENT",
              "Invalid JSON line on stdin.",
              "action: Pipe newline-delimited JSON (JSONL) CloudEvents into swarmready pr-event-filter --stdin",
            ),
          );
          return;
        }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          finishReject(
            new ToolError(
              "PR_EVENT_FILTER_INVALID_EVENT",
              "Expected each stdin JSONL line to be a JSON object.",
              "action: Pipe newline-delimited JSON (JSONL) CloudEvents into swarmready pr-event-filter --stdin",
            ),
          );
          return;
        }
        state.eventsSeen += 1;
        const result = classifyCloudEvent(parsed as Record<string, unknown>, {
          until: options.until,
          expectedHead: options.head,
          canHydrate: options.pr !== undefined,
        });
        if (result.kind === "decision") {
          if (result.decision.head !== undefined && result.decision.head !== null) {
            state.lastHead = result.decision.head;
          }
          if (result.decision.prUrl !== undefined && result.decision.prUrl !== null) {
            state.lastPrUrl = result.decision.prUrl;
          }
          emitDecision(result.decision);
        } else if (result.kind === "hydrate") {
          if (result.head !== null) state.lastHead = result.head;
          scheduleHydration(
            result.eventType === "com.github.pull_request.review.submitted.v1" ||
              result.eventType === "pull_request_review",
          );
        } else if (result.head !== null) {
          state.lastHead = result.head;
        }
      },
      onEnd(): void {
        if (isSettled()) return;
        const pending = state.activeDrain ?? Promise.resolve();
        void pending.then(() => {
          if (isSettled()) return;
          finishEof();
        });
      },
      onError(errorMessage: string): void {
        if (isSettled()) return;
        finishReject(
          new ToolError(
            "PR_EVENT_FILTER_STDIN_FAILED",
            `Failed reading stdin stream: ${sanitizeDetail(errorMessage)}.`,
            "action: Pipe newline-delimited JSON (JSONL) CloudEvents into swarmready pr-event-filter --stdin",
          ),
        );
      },
    });
    if (isSettled()) {
      handle.stop();
    } else {
      state.stdinHandle = handle;
    }
  });
}
