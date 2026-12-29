import assert from "node:assert/strict";
import { test } from "node:test";

import { resultEnvelope } from "../shared/output.ts";
import { createLineDecoder, MAX_STREAM_LINE_BYTES } from "../shared/process.ts";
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
  emitError(message: string, code?: string): void;
}

function createStdinHarness(
  readPrState?: (target: { url: string }, signal?: AbortSignal) => Promise<PrSnapshot>,
): {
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
        emitError(message: string, code?: string): void {
          callbacks.onError(message, code);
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
        : (target, signal) => {
            reads += 1;
            return readPrState(target, signal);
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

void test("F4: stdin mode ignores mismatched PR events when --pr is set", async () => {
  const harness = createStdinHarness();
  const pending = filterStdinEvents(
    parsePrEventFilterArgs(["--stdin", "--pr", "https://github.com/octocat/hello-world/pull/1"]),
    harness.deps,
  );
  const stream = harness.streams[0];
  assert.ok(stream !== undefined);

  // Mismatched PR #999 merged event MUST be ignored.
  stream.emitLine(
    JSON.stringify({
      type: "com.github.pull_request.state.changed.v1",
      data: { merged: true, html_url: "https://github.com/octocat/hello-world/pull/999" },
    }),
  );
  // Matching PR #1 closed event decides.
  stream.emitLine(
    JSON.stringify({
      type: "com.github.pull_request.state.changed.v1",
      data: {
        state: "closed",
        merged: false,
        html_url: "https://github.com/OCTOCAT/hello-world/pull/1",
      },
    }),
  );

  const result = await pending;
  assert.equal(result.outcome, "closed");
  assert.equal(result.events_seen, 1);
  assert.equal(harness.readCount(), 0);
});

void test("F5: stdin mode fails explicitly with action: line on thin CloudEvent without --pr", async () => {
  const harness = createStdinHarness();
  const pending = runPrEventFilter(["--stdin"], harness.deps);
  const stream = harness.streams[0];
  assert.ok(stream !== undefined);

  stream.emitLine(
    JSON.stringify({
      type: "com.github.pull_request.state.changed.v1",
      data: { api_url: "https://api.github.com/repos/octocat/hello-world/pulls/55" },
    }),
  );

  const toolResult = await pending;
  const env = resultEnvelope("swarmready pr-event-filter", toolResult);
  assert.equal(env.ok, false);
  assert.equal(env.error?.code, "PR_EVENT_FILTER_THIN_EVENT");
  assert.match(env.error.nextAction, /^action: swarmready pr-event-filter --stdin --pr /u);
  assert.ok(env.error.nextAction.includes("https://github.com/octocat/hello-world/pull/55"));
  assert.ok(toolResult.stderr.some((line) => line.startsWith("action: ")));
});

void test("stdin mode emits eof with concrete action: line when stream ends without actionable event", async () => {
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
  assert.ok(data.action.length > 0 && !/[<>]/u.test(data.action));
  assert.equal(env.error?.code, "PR_EVENT_FILTER_EOF");
  assert.match(env.error.nextAction, /^action: /u);
  assert.ok(toolResult.stderr.some((line) => line.startsWith("action: ")));
});

void test("F6 & F12: stdin mode aborts stalled hydration on timeout and reports oversized lines explicitly", async () => {
  let observedSignal: AbortSignal | undefined;
  const hTimeout = createStdinHarness((_target, signal) => {
    observedSignal = signal;
    return new Promise<PrSnapshot>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  });
  const pTimeout = filterStdinEvents(
    parsePrEventFilterArgs(["--stdin", "--pr", PR_URL, "--timeout", "10s"]),
    hTimeout.deps,
  );
  hTimeout.streams[0]?.emitLine(
    JSON.stringify({
      type: "com.github.pull_request.state.changed.v1",
      data: { api_url: "https://api.github.com/repos/octocat/hello-world/pulls/55" },
    }),
  );
  assert.ok(observedSignal !== undefined && !observedSignal.aborted);
  hTimeout.fireFirstTimer();
  const rTimeout = await pTimeout;
  assert.equal(observedSignal.aborted, true);
  assert.equal(rTimeout.outcome, "timeout");
  assert.equal(
    rTimeout.action,
    `swarmready pr-event-filter --stdin --pr ${PR_URL} --until merged --timeout 20s`,
  );

  // F12 & Final F5: createLineDecoder counts UTF-8 bytes (not UTF-16 chars) and reports overflow.
  let overflowLimit = 0;
  const lines: string[] = [];
  const decoder = createLineDecoder(
    (line) => lines.push(line),
    (limit) => {
      overflowLimit = limit;
    },
  );
  // 400,000 euro signs = 400,000 UTF-16 chars (< 1 MiB chars) but 1,200,000 UTF-8 bytes (> 1 MiB bytes).
  decoder.push("€".repeat(400_000) + "\n");
  assert.equal(overflowLimit, MAX_STREAM_LINE_BYTES);
  assert.equal(lines.length, 0);

  const hOversized = createStdinHarness();
  const pOversized = runPrEventFilter(["--stdin"], hOversized.deps);
  hOversized.streams[0]?.emitError(
    `Input line exceeded ${MAX_STREAM_LINE_BYTES}-byte buffer limit.`,
    "PR_EVENT_FILTER_LINE_TOO_LARGE",
  );
  const overRes = await pOversized;
  const overEnv = resultEnvelope("swarmready pr-event-filter", overRes);
  assert.equal(overEnv.ok, false);
  assert.equal(overEnv.error?.code, "PR_EVENT_FILTER_LINE_TOO_LARGE");
  assert.match(overEnv.error.nextAction, /^action: /u);
});

void test("stdin mode supports optional --pr hydration on thin CloudEvents and checks", async () => {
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

void test("R2-4: --stdin --pr ignores failed check_suite for another PR and hydrates matching failure for F1 dedup", async () => {
  const harness = createStdinHarness(() =>
    Promise.resolve({
      state: "OPEN",
      isDraft: false,
      headRefOid: HEAD_A,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      reviewDecision: null,
      reviews: [],
      inMergeQueue: false,
      rollupState: "FAILURE",
      checks: [
        {
          kind: "check_run",
          name: "unit",
          workflow: "CI",
          event: "pull_request",
          status: "COMPLETED",
          conclusion: "FAILURE",
          startedAt: "2026-12-29T10:00:00Z",
        },
        {
          kind: "check_run",
          name: "unit",
          workflow: "CI",
          event: "pull_request",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          startedAt: "2026-12-29T10:05:00Z",
        },
      ],
      checksTruncated: false,
      mergeQueueEvents: [],
    }),
  );

  const pending = filterStdinEvents(
    parsePrEventFilterArgs([
      "--stdin",
      "--pr",
      "https://github.com/octocat/hello-world/pull/1",
      "--until",
      "checks",
    ]),
    harness.deps,
  );
  const stream = harness.streams[0];
  assert.ok(stream !== undefined);

  // Failed check_suite listing only PR #999 MUST be ignored without hydrating.
  stream.emitLine(
    JSON.stringify({
      event: "check_suite",
      repository: { full_name: "octocat/hello-world" },
      check_suite: {
        status: "completed",
        conclusion: "failure",
        pull_requests: [{ number: 999 }],
      },
    }),
  );
  assert.equal(harness.readCount(), 0);

  // Matching failed check_suite for PR #1 hydrates and F1 deduplication sees newer SUCCESS -> ready!
  stream.emitLine(
    JSON.stringify({
      event: "check_suite",
      repository: { full_name: "octocat/hello-world" },
      check_suite: {
        status: "completed",
        conclusion: "failure",
        pull_requests: [{ number: 1 }],
      },
    }),
  );

  const result = await pending;
  assert.equal(result.outcome, "ready");
  assert.equal(result.reads, 1);
  assert.equal(result.events_seen, 1);
});

void test("R2-5: --stdin --pr without --head pins first observed head SHA and detects thin head.changed", async () => {
  const snapshots: PrSnapshot[] = [
    {
      state: "OPEN",
      isDraft: false,
      headRefOid: HEAD_A,
      mergeable: "MERGEABLE",
      mergeStateStatus: "BLOCKED",
      reviewDecision: null,
      reviews: [],
      inMergeQueue: false,
      rollupState: "PENDING",
      checks: [{ kind: "check_run", name: "ci", status: "IN_PROGRESS", conclusion: null }],
      checksTruncated: false,
      mergeQueueEvents: [],
    },
    {
      state: "OPEN",
      isDraft: false,
      headRefOid: HEAD_B,
      mergeable: "MERGEABLE",
      mergeStateStatus: "BLOCKED",
      reviewDecision: null,
      reviews: [],
      inMergeQueue: false,
      rollupState: "PENDING",
      checks: [{ kind: "check_run", name: "ci", status: "IN_PROGRESS", conclusion: null }],
      checksTruncated: false,
      mergeQueueEvents: [],
    },
  ];
  let idx = 0;
  const harness = createStdinHarness(() => {
    const next = snapshots[idx++];
    assert.ok(next !== undefined);
    return Promise.resolve(next);
  });

  const pending = filterStdinEvents(
    parsePrEventFilterArgs(["--stdin", "--pr", PR_URL]),
    harness.deps,
  );
  const stream = harness.streams[0];
  assert.ok(stream !== undefined);

  // First thin state event hydrates HEAD_A and pins it.
  stream.emitLine(
    JSON.stringify({
      type: "com.github.pull_request.state.changed.v1",
      data: { api_url: "https://api.github.com/repos/octocat/hello-world/pulls/55" },
    }),
  );
  await new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
  assert.equal(idx, 1);

  // Subsequent thin head.changed event hydrates HEAD_B -> head-changed with previous_head = HEAD_A.
  stream.emitLine(
    JSON.stringify({
      type: "com.github.pull_request.head.changed.v1",
      data: { api_url: "https://api.github.com/repos/octocat/hello-world/pulls/55" },
    }),
  );

  const result = await pending;
  assert.equal(result.outcome, "head-changed");
  assert.equal(result.head, HEAD_B);
  assert.equal(result.previous_head, HEAD_A);
  assert.equal(result.reads, 2);
});

void test("R3-1: --stdin --pr ignores unrelated commit check_suite with pull_requests: [] instead of emitting false head-changed", async () => {
  const targetPrUrl = "https://github.com/octocat/hello-world/pull/1";
  const unrelatedSha = "cccccccccccccccccccccccccccccccccccccccc";

  for (const args of [
    ["--stdin", "--pr", targetPrUrl, "--head", "aaaaaaaaaa"],
    ["--stdin", "--pr", targetPrUrl],
  ]) {
    const harness = createStdinHarness();
    const pending = filterStdinEvents(parsePrEventFilterArgs(args), harness.deps);
    const stream = harness.streams[0];
    assert.ok(stream !== undefined);

    // 1. Passing suite for PR 1
    stream.emitLine(
      JSON.stringify({
        event: "check_suite",
        repository: { full_name: "octocat/hello-world" },
        check_suite: {
          status: "completed",
          conclusion: "success",
          head_sha: HEAD_A,
          pull_requests: [{ number: 1 }],
        },
      }),
    );
    // 2. Passing suite for an unrelated commit with empty pull_requests: []
    stream.emitLine(
      JSON.stringify({
        event: "check_suite",
        repository: { full_name: "octocat/hello-world" },
        check_suite: {
          status: "completed",
          conclusion: "success",
          head_sha: unrelatedSha,
          pull_requests: [],
        },
      }),
    );
    // 3. Merge of PR 1 -> must emit merged (NOT head-changed)
    stream.emitLine(
      JSON.stringify({
        type: "com.github.pull_request.state.changed.v1",
        data: { merged: true, head_sha: HEAD_A, html_url: targetPrUrl },
      }),
    );

    const result = await pending;
    assert.equal(result.outcome, "merged", JSON.stringify(args));
    assert.equal(result.head, HEAD_A, JSON.stringify(args));
    assert.equal(harness.readCount(), 0, JSON.stringify(args));
  }
});

void test("Final F2 & F6: ignores pull_request.number mismatch, hydrates unattributed merged, and preserves pinnedHead on EOF", async () => {
  const targetPrUrl = "https://github.com/octocat/hello-world/pull/1";

  // F2: pull_request.number=2 ignored; unattributed merged hydrates from --pr and sees OPEN -> EOF.
  // F6: EOF retry action preserves pinnedHead learned during the run.
  const harness = createStdinHarness(() =>
    Promise.resolve({
      state: "OPEN",
      isDraft: false,
      headRefOid: HEAD_A,
      mergeable: "MERGEABLE",
      mergeStateStatus: "BLOCKED",
      reviewDecision: null,
      reviews: [],
      inMergeQueue: false,
      rollupState: "PENDING",
      checks: [{ kind: "check_run", name: "ci", status: "IN_PROGRESS", conclusion: null }],
      checksTruncated: false,
      mergeQueueEvents: [],
    }),
  );
  const pending = filterStdinEvents(
    parsePrEventFilterArgs(["--stdin", "--pr", targetPrUrl]),
    harness.deps,
  );
  const stream = harness.streams[0];
  assert.ok(stream !== undefined);

  // Wrong PR number without URL/full_name must be ignored with 0 reads.
  stream.emitLine(JSON.stringify({ pull_request: { number: 2, merged: true } }));
  assert.equal(harness.readCount(), 0);

  // Unattributed merged event must hydrate from --pr instead of trusting payload blindly.
  stream.emitLine(
    JSON.stringify({ type: "com.github.pull_request.state.changed.v1", data: { merged: true } }),
  );
  await new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
  assert.equal(harness.readCount(), 1);

  stream.emitEnd();
  const result = await pending;
  assert.equal(result.outcome, "eof");
  assert.equal(result.head, HEAD_A);
  assert.equal(
    result.action,
    `swarmready pr-event-filter --pr ${targetPrUrl} --until merged --head ${HEAD_A}`,
  );
});

void test("Delta F1: --stdin --pr --head hydrates merged event lacking head.sha before accepting merged", async () => {
  const targetPrUrl = "https://github.com/octocat/hello-world/pull/1";
  const harness = createStdinHarness(() =>
    Promise.resolve({
      state: "MERGED",
      isDraft: false,
      headRefOid: HEAD_B,
      mergeable: "UNKNOWN",
      mergeStateStatus: "UNKNOWN",
      reviewDecision: null,
      reviews: [],
      inMergeQueue: false,
      rollupState: "SUCCESS",
      checks: [{ kind: "check_run", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
      checksTruncated: false,
      mergeQueueEvents: [],
    }),
  );

  const pending = filterStdinEvents(
    parsePrEventFilterArgs(["--stdin", "--pr", targetPrUrl, "--head", "aaaaaaa"]),
    harness.deps,
  );
  harness.streams[0]?.emitLine(
    JSON.stringify({
      type: "com.github.pull_request.state.changed.v1",
      data: { merged: true, html_url: targetPrUrl },
    }),
  );

  const result = await pending;
  assert.equal(harness.readCount(), 1);
  assert.equal(result.outcome, "head-changed");
  assert.equal(result.head, HEAD_B);
  assert.equal(result.previous_head, "aaaaaaa");
});
