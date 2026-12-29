import assert from "node:assert/strict";
import { test } from "node:test";

import { resultEnvelope } from "../shared/output.ts";
import { runPrEventFilter } from "../tools/pr-event-filter.ts";
import { parsePrEventFilterArgs } from "./args.ts";
import { filterStdinEvents } from "./stdin.ts";
import type {
  PrEventFilterDeps,
  PrSnapshot,
  SignalRegistrar,
  StdinStreamCallbacks,
  StdinStreamHandle,
  TimerHandle,
  TimerStarter,
} from "./types.ts";

const PR_URL = "https://github.com/octocat/hello-world/pull/55";
const HEAD_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

interface FakeStdin {
  stopped: number;
  emitLine(line: string): void;
  emitEnd(): void;
  emitError(message: string): void;
}

function createStdinHarness(readPrState?: (target: { url: string }) => Promise<PrSnapshot>): {
  readonly deps: PrEventFilterDeps;
  readonly streams: FakeStdin[];
  readonly pendingTimers: { callback: () => void; ms: number; cancelled: boolean }[];
  readonly readCount: () => number;
  fireFirstTimer(): void;
} {
  let clock = 500;
  let reads = 0;
  const streams: FakeStdin[] = [];
  const pendingTimers: { callback: () => void; ms: number; cancelled: boolean }[] = [];

  const setTimer: TimerStarter = (callback, ms): TimerHandle => {
    const entry = { callback, ms, cancelled: false };
    pendingTimers.push(entry);
    return {
      cancel(): void {
        entry.cancelled = true;
      },
    };
  };

  const registerSignal: SignalRegistrar = () => () => {};

  const deps: PrEventFilterDeps = {
    startStdinStream(callbacks: StdinStreamCallbacks): StdinStreamHandle {
      const stream: FakeStdin = {
        stopped: 0,
        emitLine(line: string): void {
          callbacks.onLine(line);
        },
        emitEnd(): void {
          callbacks.onEnd();
        },
        emitError(message: string): void {
          callbacks.onError(message);
        },
      };
      streams.push(stream);
      return {
        stop(): void {
          stream.stopped += 1;
        },
      };
    },
    readPrState:
      readPrState === undefined
        ? () => {
            reads += 1;
            return Promise.reject(new Error("unexpected gh read in pure stdin mode"));
          }
        : (target) => {
            reads += 1;
            return readPrState(target);
          },
    now: () => {
      clock += 10;
      return clock;
    },
    setTimer,
    registerSignal,
  };

  return {
    deps,
    streams,
    pendingTimers,
    readCount: () => reads,
    fireFirstTimer(): void {
      const first = pendingTimers[0];
      assert.ok(first !== undefined && !first.cancelled);
      first.callback();
    },
  };
}

void test("stdin mode filters JSONL CloudEvents with zero gh calls and stops on first terminal event", async () => {
  const harness = createStdinHarness();
  const pending = filterStdinEvents(parsePrEventFilterArgs(["--stdin"]), harness.deps);
  const stream = harness.streams[0];
  assert.ok(stream !== undefined);

  // Intermediate events suppressed
  stream.emitLine("");
  stream.emitLine(
    JSON.stringify({
      type: "com.github.pull_request.comment.created.v1",
      data: { body: "normal comment", html_url: PR_URL },
    }),
  );
  stream.emitLine(
    JSON.stringify({
      type: "com.github.pull_request.check_suite.status.changed.v1",
      data: { status: "completed", conclusion: "success", head_sha: HEAD_A },
    }),
  );
  // Terminal event arrives -> immediate exit without waiting for EOF
  stream.emitLine(
    JSON.stringify({
      type: "com.github.pull_request.state.changed.v1",
      data: { merged: true, head_sha: HEAD_A, html_url: PR_URL },
    }),
  );

  const result = await pending;
  assert.equal(result.outcome, "merged");
  assert.equal(result.mode, "stdin");
  assert.equal(result.pr, PR_URL);
  assert.equal(result.head, HEAD_A);
  assert.equal(result.events_seen, 3);
  assert.equal(result.reads, 0);
  assert.equal(harness.readCount(), 0);
  assert.equal(stream.stopped, 1);
});

void test("stdin mode emits eof with action: line when stream ends without actionable event", async () => {
  const harness = createStdinHarness();
  const pending = runPrEventFilter(["--input", "-"], harness.deps);
  const stream = harness.streams[0];
  assert.ok(stream !== undefined);

  stream.emitLine(
    JSON.stringify({ type: "com.github.pull_request.comment.created.v1", data: { body: "ping" } }),
  );
  stream.emitEnd();

  const toolResult = await pending;
  const env = resultEnvelope("swarmready pr-event-filter", toolResult);
  const data = env.data as { outcome: string; action: string; events_seen: number };

  assert.equal(env.ok, false);
  assert.equal(data.outcome, "eof");
  assert.equal(data.events_seen, 1);
  assert.ok(data.action.length > 0);
  assert.equal(env.error?.code, "PR_EVENT_FILTER_EOF");
  assert.match(env.error.nextAction, /^action: /u);
  assert.ok(toolResult.stderr.some((line) => line.startsWith("action: ")));
});

void test("stdin mode enforces --timeout and handles malformed JSONL with action: line", async () => {
  const hTimeout = createStdinHarness();
  const pTimeout = filterStdinEvents(
    parsePrEventFilterArgs(["--stdin", "--timeout", "10s"]),
    hTimeout.deps,
  );
  assert.equal(hTimeout.pendingTimers[0]?.ms, 10_000);
  hTimeout.fireFirstTimer();
  const rTimeout = await pTimeout;
  assert.equal(rTimeout.outcome, "timeout");
  assert.equal(rTimeout.mode, "stdin");
  assert.equal(hTimeout.streams[0]?.stopped, 1);

  const hBadJson = createStdinHarness();
  const pBadJson = runPrEventFilter(["--stdin"], hBadJson.deps);
  hBadJson.streams[0]?.emitLine("{not-json");
  const badResult = await pBadJson;
  const badEnv = resultEnvelope("swarmready pr-event-filter", badResult);
  assert.equal(badEnv.ok, false);
  assert.equal(badEnv.error?.code, "PR_EVENT_FILTER_INVALID_EVENT");
  assert.match(badEnv.error.nextAction, /^action: /u);
  assert.ok(badResult.stderr.some((line) => line.startsWith("action: ")));
});

void test("stdin mode supports optional --pr hydration on thin CloudEvents", async () => {
  const harness = createStdinHarness(() =>
    Promise.resolve({
      state: "OPEN",
      isDraft: false,
      headRefOid: HEAD_B,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      reviewDecision: "CHANGES_REQUESTED",
      inMergeQueue: false,
      rollupState: "SUCCESS",
      checks: [{ kind: "check_run", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
      checksTruncated: false,
      mergeQueueEvents: [],
    }),
  );

  const pending = filterStdinEvents(
    parsePrEventFilterArgs(["--stdin", "--pr", PR_URL]),
    harness.deps,
  );
  const stream = harness.streams[0];
  assert.ok(stream !== undefined);

  // Thin CloudEvent without inline state triggers hydration because --pr was given.
  stream.emitLine(
    JSON.stringify({
      type: "com.github.pull_request.review.submitted.v1",
      data: { api_url: "https://api.github.com/repos/octocat/hello-world/pulls/55/reviews/1" },
    }),
  );

  const result = await pending;
  assert.equal(result.outcome, "changes_requested");
  assert.equal(result.reads, 1);
  assert.equal(result.head, HEAD_B);
  assert.equal(harness.readCount(), 1);
});
