import assert from "node:assert/strict";
import { test } from "node:test";

import { resultEnvelope, ToolError } from "../shared/output.ts";
import { runPrEventFilter } from "../tools/pr-event-filter.ts";
import { parsePrEventFilterArgs } from "./args.ts";
import { classifyPrState } from "./classify.ts";
import { createGhPrStateReader } from "./gh.ts";
import type {
  EventStreamCallbacks,
  EventStreamHandle,
  PrEventFilterDeps,
  PrSnapshot,
  SignalRegistrar,
  TimerHandle,
  TimerStarter,
} from "./types.ts";
import { waitForPrEvents } from "./wait.ts";

const PR_URL = "https://github.com/octocat/hello-world/pull/99";
const HEAD_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function snapshot(overrides: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    state: "OPEN",
    isDraft: false,
    headRefOid: HEAD_A,
    mergeable: "MERGEABLE",
    mergeStateStatus: "BLOCKED",
    reviewDecision: null,
    inMergeQueue: false,
    rollupState: "PENDING",
    checks: [{ kind: "check_run", name: "ci", status: "IN_PROGRESS", conclusion: null }],
    checksTruncated: false,
    mergeQueueEvents: [],
    ...overrides,
  };
}

interface FakeStream {
  readonly args: readonly string[];
  terminated: number;
  emitStdout(line: string): void;
  emitStderr(line: string): void;
  emitExit(code: number | null, signal?: NodeJS.Signals | null): void;
  emitError(code: string | undefined, message: string): void;
}

interface Harness {
  readonly deps: PrEventFilterDeps;
  readonly streams: FakeStream[];
  readonly activeSignals: Map<string, Set<() => void>>;
  readonly pendingTimers: { callback: () => void; ms: number; cancelled: boolean }[];
  advanceNow(ms: number): void;
  fireSignal(signal: "SIGINT" | "SIGTERM" | "SIGHUP"): void;
  fireFirstTimer(): void;
}

function createHarness(
  readPrState: (target: { url: string }, signal?: AbortSignal) => Promise<PrSnapshot>,
): Harness {
  let clock = 1_000;
  const streams: FakeStream[] = [];
  const activeSignals = new Map<string, Set<() => void>>();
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

  const registerSignal: SignalRegistrar = (signal, listener) => {
    let set = activeSignals.get(signal);
    if (set === undefined) {
      set = new Set();
      activeSignals.set(signal, set);
    }
    set.add(listener);
    return () => {
      activeSignals.get(signal)?.delete(listener);
    };
  };

  const deps: PrEventFilterDeps = {
    startEventStream(args: readonly string[], callbacks: EventStreamCallbacks): EventStreamHandle {
      const stream: FakeStream = {
        args,
        terminated: 0,
        emitStdout(line: string): void {
          callbacks.onStdoutLine(line);
        },
        emitStderr(line: string): void {
          callbacks.onStderrLine(line);
        },
        emitExit(code: number | null, signal: NodeJS.Signals | null = null): void {
          callbacks.onExit(code, signal);
        },
        emitError(code: string | undefined, message: string): void {
          callbacks.onError(code, message);
        },
      };
      streams.push(stream);
      return {
        terminate(): Promise<void> {
          stream.terminated += 1;
          return Promise.resolve();
        },
      };
    },
    readPrState,
    now: () => clock,
    setTimer,
    registerSignal,
    terminateGraceMs: 0,
  };

  return {
    deps,
    streams,
    activeSignals,
    pendingTimers,
    advanceNow(ms: number): void {
      clock += ms;
    },
    fireSignal(signal: "SIGINT" | "SIGTERM" | "SIGHUP"): void {
      for (const listener of Array.from(activeSignals.get(signal) ?? [])) listener();
    },
    fireFirstTimer(): void {
      const first = pendingTimers[0];
      assert.ok(first !== undefined && !first.cancelled);
      first.callback();
    },
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
}

void test("attach status line triggers initial state read even with zero stdout events", async () => {
  let reads = 0;
  const harness = createHarness(() => {
    reads += 1;
    return Promise.resolve(snapshot({ state: "MERGED" }));
  });

  const pending = waitForPrEvents(parsePrEventFilterArgs(["--pr", PR_URL]), harness.deps);
  assert.equal(harness.streams.length, 1);
  assert.equal(reads, 0);

  harness.advanceNow(25);
  harness.streams[0]?.emitStderr("Listening for events.");
  const result = await pending;

  assert.equal(result.outcome, "merged");
  assert.equal(result.mode, "live");
  assert.equal(result.reads, 1);
  assert.equal(result.events_seen, 0);
  assert.equal(result.elapsed_ms, 25);
  assert.equal(harness.streams[0]?.terminated, 1);
  assert.equal(harness.activeSignals.get("SIGINT")?.size ?? 0, 0);
  assert.equal(harness.activeSignals.get("SIGTERM")?.size ?? 0, 0);
});

void test("reconnect status line triggers re-read while unrelated stderr noise does not", async () => {
  const responses: PrSnapshot[] = [
    snapshot({ rollupState: "PENDING" }),
    snapshot({ state: "MERGED" }),
  ];
  let readIndex = 0;
  const harness = createHarness(() => {
    const next = responses[readIndex++];
    assert.ok(next !== undefined);
    return Promise.resolve(next);
  });

  const pending = waitForPrEvents(parsePrEventFilterArgs(["--pr", PR_URL]), harness.deps);
  const stream = harness.streams[0];
  assert.ok(stream !== undefined);

  stream.emitStderr("Listening for events.");
  await flushMicrotasks();
  assert.equal(readIndex, 1);

  stream.emitStderr("Event stream disconnected, reconnecting...");
  stream.emitStderr("warning: transient connection reset");
  await flushMicrotasks();
  assert.equal(readIndex, 1);

  stream.emitStderr("Reconnected to event stream.");
  const result = await pending;
  assert.equal(result.outcome, "merged");
  assert.equal(result.reads, 2);
  assert.equal(result.events_seen, 0);
  assert.equal(stream.terminated, 1);
});

void test("concurrent event burst coalesces into one queued follow-up read with single emission", async () => {
  const deferreds: { resolve: (value: PrSnapshot) => void }[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  const harness = createHarness(() => {
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    return new Promise<PrSnapshot>((resolve) => {
      deferreds.push({
        resolve(value: PrSnapshot): void {
          inFlight -= 1;
          resolve(value);
        },
      });
    });
  });

  const pending = waitForPrEvents(parsePrEventFilterArgs(["--pr", PR_URL]), harness.deps);
  const stream = harness.streams[0];
  assert.ok(stream !== undefined);

  stream.emitStderr("Listening for events.");
  assert.equal(deferreds.length, 1);
  for (let i = 0; i < 5; i += 1) {
    stream.emitStdout(
      JSON.stringify({ type: "com.github.pull_request.comment.created.v1", id: String(i) }),
    );
  }
  assert.equal(deferreds.length, 1);

  deferreds[0]?.resolve(snapshot({ rollupState: "PENDING" }));
  await flushMicrotasks();
  assert.equal(deferreds.length, 2);
  assert.equal(maxConcurrent, 1);

  stream.emitStdout(JSON.stringify({ type: "com.github.pull_request.state.changed.v1" }));
  deferreds[1]?.resolve(snapshot({ state: "MERGED" }));
  const result = await pending;

  assert.equal(result.outcome, "merged");
  assert.equal(result.reads, 2);
  assert.equal(result.events_seen, 6);
  assert.equal(deferreds.length, 2);
  assert.equal(stream.terminated, 1);
});

void test("suppresses intermediate transitions until every terminal or actionable outcome", async () => {
  const cases: readonly {
    label: string;
    args: readonly string[];
    eventLine: string;
    sequence: readonly PrSnapshot[];
    expectedOutcome: string;
    expectedCode: string | null;
  }[] = [
    {
      label: "closed",
      args: ["--pr", PR_URL],
      eventLine: JSON.stringify({ type: "com.github.pull_request.state.changed.v1" }),
      sequence: [snapshot(), snapshot({ state: "CLOSED" })],
      expectedOutcome: "closed",
      expectedCode: "PR_EVENT_FILTER_CLOSED",
    },
    {
      label: "checks_failed",
      args: ["--pr", PR_URL],
      eventLine: JSON.stringify({ type: "com.github.pull_request.check_suite.status.changed.v1" }),
      sequence: [
        snapshot(),
        snapshot({
          rollupState: "FAILURE",
          checks: [
            { kind: "check_run", name: "tests", status: "COMPLETED", conclusion: "FAILURE" },
          ],
        }),
      ],
      expectedOutcome: "checks_failed",
      expectedCode: "PR_EVENT_FILTER_CHECKS_FAILED",
    },
    {
      label: "ejected via queue transition",
      args: ["--pr", PR_URL],
      eventLine: JSON.stringify({ type: "com.github.pull_request.state.changed.v1" }),
      sequence: [
        snapshot({
          inMergeQueue: true,
          rollupState: "SUCCESS",
          checks: [{ kind: "check_run", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
        }),
        snapshot({
          inMergeQueue: false,
          rollupState: "SUCCESS",
          checks: [{ kind: "check_run", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
        }),
      ],
      expectedOutcome: "ejected",
      expectedCode: "PR_EVENT_FILTER_EJECTED",
    },
    {
      label: "changes_requested",
      args: ["--pr", PR_URL],
      eventLine: JSON.stringify({ type: "com.github.pull_request.review.submitted.v1" }),
      sequence: [snapshot(), snapshot({ reviewDecision: "CHANGES_REQUESTED" })],
      expectedOutcome: "changes_requested",
      expectedCode: "PR_EVENT_FILTER_CHANGES_REQUESTED",
    },
    {
      label: "R2-1: thin review_submitted with new COMMENTED review on already-approved PR",
      args: ["--pr", PR_URL],
      eventLine: JSON.stringify({
        type: "com.github.pull_request.review.submitted.v1",
        data: { api_url: "https://api.github.com/repos/octocat/hello-world/pulls/99/reviews/2" },
      }),
      sequence: [
        snapshot({
          reviewDecision: "APPROVED",
          reviews: [{ id: "r1", state: "APPROVED", submittedAt: "2026-12-29T10:00:00Z" }],
        }),
        snapshot({
          reviewDecision: "APPROVED",
          reviews: [
            { id: "r1", state: "APPROVED", submittedAt: "2026-12-29T10:00:00Z" },
            { id: "r2", state: "COMMENTED", submittedAt: "2026-12-29T10:05:00Z" },
          ],
        }),
      ],
      expectedOutcome: "review_submitted",
      expectedCode: "PR_EVENT_FILTER_REVIEW_SUBMITTED",
    },
    {
      label: "conflict",
      args: ["--pr", PR_URL],
      eventLine: JSON.stringify({ type: "com.github.pull_request.merge_conflict.v1" }),
      sequence: [snapshot({ mergeable: "UNKNOWN" }), snapshot({ mergeable: "CONFLICTING" })],
      expectedOutcome: "conflict",
      expectedCode: "PR_EVENT_FILTER_CONFLICT",
    },
    {
      label: "head-changed with explicit --head",
      args: ["--pr", PR_URL, "--head", HEAD_A],
      eventLine: JSON.stringify({ type: "com.github.pull_request.head.changed.v1" }),
      sequence: [snapshot({ headRefOid: HEAD_A }), snapshot({ headRefOid: HEAD_B })],
      expectedOutcome: "head-changed",
      expectedCode: "PR_EVENT_FILTER_HEAD_CHANGED",
    },
    {
      label: "F11: head-changed pins initial observed head when --head is omitted",
      args: ["--pr", PR_URL],
      eventLine: JSON.stringify({ type: "com.github.pull_request.head.changed.v1" }),
      sequence: [snapshot({ headRefOid: HEAD_A }), snapshot({ headRefOid: HEAD_B })],
      expectedOutcome: "head-changed",
      expectedCode: "PR_EVENT_FILTER_HEAD_CHANGED",
    },
    {
      label: "ready under --until checks",
      args: ["--pr", PR_URL, "--until", "checks"],
      eventLine: JSON.stringify({ type: "com.github.pull_request.check_suite.status.changed.v1" }),
      sequence: [
        snapshot({ rollupState: "PENDING" }),
        snapshot({
          rollupState: "SUCCESS",
          checks: [{ kind: "check_run", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
        }),
      ],
      expectedOutcome: "ready",
      expectedCode: null,
    },
    {
      label: "passing checks suppressed under --until merged until merged",
      args: ["--pr", PR_URL, "--until", "merged"],
      eventLine: JSON.stringify({ type: "com.github.pull_request.state.changed.v1" }),
      sequence: [
        snapshot({
          rollupState: "SUCCESS",
          checks: [{ kind: "check_run", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
        }),
        snapshot({ state: "MERGED" }),
      ],
      expectedOutcome: "merged",
      expectedCode: null,
    },
  ];

  for (const entry of cases) {
    let idx = 0;
    const harness = createHarness(() => {
      const next = entry.sequence[idx++];
      assert.ok(next !== undefined, entry.label);
      return Promise.resolve(next);
    });
    const pending = runPrEventFilter(entry.args, harness.deps);
    const stream = harness.streams[0];
    assert.ok(stream !== undefined);

    stream.emitStderr("Listening for events.");
    await flushMicrotasks();
    stream.emitStdout(entry.eventLine);
    const toolResult = await pending;
    const env = resultEnvelope("swarmready pr-event-filter", toolResult);
    const data = env.data as { outcome: string; previous_head?: string; action?: string };

    assert.equal(data.outcome, entry.expectedOutcome, entry.label);
    if (entry.expectedCode === null) {
      assert.equal(env.ok, true, entry.label);
      assert.equal(env.error, null, entry.label);
    } else {
      assert.equal(env.ok, false, entry.label);
      assert.equal(env.error?.code, entry.expectedCode, entry.label);
      assert.ok(typeof data.action === "string" && data.action.length > 0, entry.label);
      assert.match(env.error.nextAction, /^action: /u, entry.label);
      assert.ok(!/[<>]/u.test(env.error.nextAction), entry.label);
      assert.ok(
        toolResult.stderr.some((line) => line.startsWith("action: ")),
        entry.label,
      );
    }
    if (entry.expectedOutcome === "head-changed") {
      assert.equal(data.previous_head, HEAD_A);
    }
    assert.equal(stream.terminated, 1, entry.label);
  }
});

void test("F6 & F10: timeout aborts stalled in-flight reader and preserves all active flags with concrete duration", async () => {
  let observedSignal: AbortSignal | undefined;
  const harness = createHarness((_target, signal) => {
    observedSignal = signal;
    // Stall indefinitely unless aborted via AbortSignal.
    return new Promise<PrSnapshot>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  });

  const pending = waitForPrEvents(
    parsePrEventFilterArgs([
      "--pr",
      PR_URL,
      "--until",
      "checks",
      "--head",
      HEAD_A.slice(0, 10),
      "--timeout",
      "15s",
    ]),
    harness.deps,
  );
  harness.streams[0]?.emitStderr("Listening for events.");
  assert.ok(observedSignal !== undefined);
  assert.equal(observedSignal.aborted, false);

  harness.advanceNow(15_000);
  harness.fireFirstTimer();
  const result = await pending;

  assert.equal(observedSignal.aborted, true);
  assert.equal(result.outcome, "timeout");
  assert.equal(harness.streams[0]?.terminated, 1);
  // F10: retry action preserves --pr, --until, --head and doubles timeout to concrete 30s (no <> placeholders).
  assert.equal(
    result.action,
    `swarmready pr-event-filter --pr ${PR_URL} --until checks --head ${HEAD_A.slice(0, 10)} --timeout 30s`,
  );
});

void test("maps gh event listen exit code 8 and processes final event before exit 8", async () => {
  const h1 = createHarness(() => Promise.resolve(snapshot()));
  const p1 = waitForPrEvents(parsePrEventFilterArgs(["--pr", PR_URL, "--timeout", "30s"]), h1.deps);
  h1.streams[0]?.emitStderr("Listening for events.");
  await flushMicrotasks();
  h1.advanceNow(30_000);
  h1.streams[0]?.emitExit(8);
  const r1 = await p1;
  assert.equal(r1.outcome, "timeout");
  assert.equal(r1.reads, 1);
  assert.equal(r1.head, HEAD_A);
  assert.equal(h1.pendingTimers[0]?.cancelled, true);

  let resolveRead: ((value: PrSnapshot) => void) | undefined;
  const h2 = createHarness(
    () =>
      new Promise<PrSnapshot>((resolve) => {
        resolveRead = resolve;
      }),
  );
  const p2 = waitForPrEvents(parsePrEventFilterArgs(["--pr", PR_URL, "--timeout", "10s"]), h2.deps);
  h2.streams[0]?.emitStdout(JSON.stringify({ type: "com.github.pull_request.state.changed.v1" }));
  h2.streams[0]?.emitExit(8);
  assert.ok(resolveRead !== undefined);
  resolveRead(snapshot({ state: "MERGED" }));
  const r2 = await p2;
  assert.equal(r2.outcome, "merged");
});

void test("F10: unexpected listener exit preserves all flags in action: line and sanitizes credentials", async () => {
  const h1 = createHarness(() => Promise.resolve(snapshot()));
  const p1 = waitForPrEvents(
    parsePrEventFilterArgs([
      "--pr",
      PR_URL,
      "--until",
      "checks",
      "--head",
      HEAD_A.slice(0, 8),
      "--timeout",
      "5m",
    ]),
    h1.deps,
  );
  h1.streams[0]?.emitStderr(
    "fatal: " + ["https://user:topsecret", "github.com/octocat/hello-world"].join("@") + " failed",
  );
  h1.streams[0]?.emitExit(1);
  await assert.rejects(p1, (error: unknown) => {
    assert.ok(error instanceof ToolError);
    assert.equal(error.code, "PR_EVENT_FILTER_LISTENER_FAILED");
    assert.ok(!error.message.includes("topsecret"));
    assert.ok(error.message.includes("<redacted-url>"));
    assert.equal(
      error.nextAction,
      `action: gh auth status && swarmready pr-event-filter --pr ${PR_URL} --until checks --head ${HEAD_A.slice(0, 8)} --timeout 5m`,
    );
    return true;
  });
  assert.equal(h1.streams[0]?.terminated, 1);

  const h2 = createHarness(() => Promise.resolve(snapshot()));
  const p2 = waitForPrEvents(parsePrEventFilterArgs(["--pr", PR_URL]), h2.deps);
  h2.streams[0]?.emitError("ENOENT", "spawn gh ENOENT");
  await assert.rejects(
    p2,
    (error: unknown) =>
      error instanceof ToolError &&
      error.code === "PR_EVENT_FILTER_GH_UNAVAILABLE" &&
      error.nextAction.startsWith("action: "),
  );

  const h3 = createHarness(() => Promise.resolve(snapshot()));
  const p3 = waitForPrEvents(parsePrEventFilterArgs(["--pr", PR_URL]), h3.deps);
  h3.streams[0]?.emitStderr('unknown command "event" for "gh"');
  h3.streams[0]?.emitExit(1);
  await assert.rejects(
    p3,
    (error: unknown) =>
      error instanceof ToolError &&
      error.code === "PR_EVENT_FILTER_UNSUPPORTED_STREAM" &&
      error.nextAction.startsWith("action: "),
  );

  const h4 = createHarness(() => Promise.resolve(snapshot()));
  const p4 = waitForPrEvents(parsePrEventFilterArgs(["--pr", PR_URL]), h4.deps);
  h4.fireSignal("SIGINT");
  await assert.rejects(
    p4,
    (error: unknown) =>
      error instanceof ToolError &&
      error.code === "PR_EVENT_FILTER_INTERRUPTED" &&
      error.nextAction.startsWith("action: "),
  );
  assert.equal(h4.streams[0]?.terminated, 1);
  assert.equal(h4.activeSignals.get("SIGINT")?.size ?? 0, 0);
  assert.equal(h4.activeSignals.get("SIGTERM")?.size ?? 0, 0);
  assert.equal(h4.activeSignals.get("SIGHUP")?.size ?? 0, 0);

  // R2-6: SIGHUP tears down listener and unregisters all signal handlers
  const h5 = createHarness(() => Promise.resolve(snapshot()));
  const p5 = waitForPrEvents(parsePrEventFilterArgs(["--pr", PR_URL]), h5.deps);
  h5.fireSignal("SIGHUP");
  await assert.rejects(
    p5,
    (error: unknown) =>
      error instanceof ToolError &&
      error.code === "PR_EVENT_FILTER_INTERRUPTED" &&
      error.message.includes("SIGHUP"),
  );
  assert.equal(h5.streams[0]?.terminated, 1);
  assert.equal(h5.activeSignals.get("SIGINT")?.size ?? 0, 0);
  assert.equal(h5.activeSignals.get("SIGTERM")?.size ?? 0, 0);
  assert.equal(h5.activeSignals.get("SIGHUP")?.size ?? 0, 0);
});

void test("R2-1 & R2-7: thin APPROVED review keeps waiting under --until merged, and timeout includes pinned --head", async () => {
  const responses: PrSnapshot[] = [
    snapshot({ reviewDecision: null, reviews: [] }),
    snapshot({
      reviewDecision: "APPROVED",
      reviews: [{ id: "r1", state: "APPROVED", submittedAt: "2026-12-29T10:00:00Z" }],
    }),
    snapshot({
      state: "MERGED",
      reviewDecision: "APPROVED",
      reviews: [{ id: "r1", state: "APPROVED", submittedAt: "2026-12-29T10:00:00Z" }],
    }),
  ];
  let idx = 0;
  const h1 = createHarness(() => {
    const next = responses[idx++];
    assert.ok(next !== undefined);
    return Promise.resolve(next);
  });
  const p1 = waitForPrEvents(parsePrEventFilterArgs(["--pr", PR_URL]), h1.deps);
  const s1 = h1.streams[0];
  assert.ok(s1 !== undefined);

  s1.emitStderr("Listening for events.");
  await flushMicrotasks();
  // Thin review.submitted event (no `state` field) with APPROVED latest review keeps waiting.
  s1.emitStdout(
    JSON.stringify({
      type: "com.github.pull_request.review.submitted.v1",
      data: { api_url: "https://api.github.com/repos/octocat/hello-world/pulls/99/reviews/1" },
    }),
  );
  await flushMicrotasks();
  assert.equal(idx, 2);
  assert.equal(s1.terminated, 0);

  s1.emitStdout(JSON.stringify({ type: "com.github.pull_request.state.changed.v1" }));
  const r1 = await p1;
  assert.equal(r1.outcome, "merged");
  assert.equal(r1.reads, 3);

  // R2-7: timeout retry action includes pinned --head even when caller omitted --head.
  const h2 = createHarness(() => Promise.resolve(snapshot({ headRefOid: HEAD_A })));
  const p2 = waitForPrEvents(parsePrEventFilterArgs(["--pr", PR_URL, "--timeout", "10m"]), h2.deps);
  h2.streams[0]?.emitStderr("Listening for events.");
  await flushMicrotasks();
  h2.fireFirstTimer();
  const r2 = await p2;
  assert.equal(r2.outcome, "timeout");
  assert.equal(
    r2.action,
    `swarmready pr-event-filter --pr ${PR_URL} --until merged --head ${HEAD_A} --timeout 20m`,
  );
});

void test("F9: createGhPrStateReader uses -f (raw string) for owner/repo and -F only for number", async () => {
  const calls: (readonly string[])[] = [];
  const reader = createGhPrStateReader((args) => {
    calls.push(args);
    if (calls.length === 1) {
      return Promise.resolve({
        status: 0,
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                state: "OPEN",
                isDraft: false,
                headRefOid: HEAD_A,
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                reviewDecision: null,
                mergeQueueEntry: null,
                commits: {
                  nodes: [
                    {
                      commit: {
                        oid: HEAD_A,
                        statusCheckRollup: {
                          state: "SUCCESS",
                          contexts: {
                            pageInfo: { hasNextPage: true, endCursor: "page-2" },
                            nodes: [
                              {
                                __typename: "CheckRun",
                                name: "check-1",
                                status: "COMPLETED",
                                conclusion: "SUCCESS",
                              },
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
                timelineItems: { nodes: [] },
              },
            },
          },
        }),
        stderr: "",
        errorCode: undefined,
        errorMessage: undefined,
      });
    }
    return Promise.resolve({
      status: 0,
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: HEAD_A,
                      statusCheckRollup: {
                        contexts: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              __typename: "CheckRun",
                              name: "check-2",
                              status: "COMPLETED",
                              conclusion: "SKIPPED",
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      }),
      stderr: "",
      errorCode: undefined,
      errorMessage: undefined,
    });
  });

  const numericTarget = {
    owner: "true",
    repo: "12345",
    number: 99,
    url: "https://github.com/true/12345/pull/99",
  };
  const result = await reader(numericTarget);
  assert.equal(calls.length, 2);
  assert.equal(result.checksTruncated, false);
  assert.equal(result.checks.length, 2);

  for (const call of calls) {
    const ownerIdx = call.indexOf("owner=true");
    const repoIdx = call.indexOf("repo=12345");
    const numIdx = call.indexOf("number=99");
    assert.ok(ownerIdx > 0 && call[ownerIdx - 1] === "-f");
    assert.ok(repoIdx > 0 && call[repoIdx - 1] === "-f");
    assert.ok(numIdx > 0 && call[numIdx - 1] === "-F");
  }
});

void test("Final F4: pagination rejects mid-read commit change or empty page and never emits ready", async () => {
  function page1Json(rollupState: string): string {
    return JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            state: "OPEN",
            isDraft: false,
            headRefOid: HEAD_A,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewDecision: null,
            reviews: { nodes: [] },
            mergeQueueEntry: null,
            commits: {
              nodes: [
                {
                  commit: {
                    oid: HEAD_A,
                    statusCheckRollup: {
                      state: rollupState,
                      contexts: {
                        pageInfo: { hasNextPage: true, endCursor: "page-2" },
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "check-1",
                            status: "COMPLETED",
                            conclusion: "SUCCESS",
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
            timelineItems: { nodes: [] },
          },
        },
      },
    });
  }

  const target = { owner: "octocat", repo: "hello-world", number: 99, url: PR_URL };

  // Case 1: Page 1 has passing check on commit A + rollup FAILURE; Page 2 returns commit B -> checksTruncated: true -> checks_failed (NOT ready)
  let call1 = 0;
  const readerMismatch = createGhPrStateReader(() => {
    call1 += 1;
    if (call1 === 1) {
      return Promise.resolve({
        status: 0,
        stdout: page1Json("FAILURE"),
        stderr: "",
        errorCode: undefined,
        errorMessage: undefined,
      });
    }
    return Promise.resolve({
      status: 0,
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: HEAD_B,
                      statusCheckRollup: {
                        contexts: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              __typename: "CheckRun",
                              name: "check-2",
                              status: "COMPLETED",
                              conclusion: "SUCCESS",
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      }),
      stderr: "",
      errorCode: undefined,
      errorMessage: undefined,
    });
  });
  const snap1 = await readerMismatch(target);
  assert.equal(snap1.checksTruncated, true);
  assert.equal(snap1.checks.length, 1);
  assert.equal(classifyPrState(snap1, { until: "checks" })?.outcome, "checks_failed");

  // Case 2: Page 1 has passing check on commit A + rollup SUCCESS; Page 2 returns empty page -> checksTruncated: true -> keeps waiting (NOT ready)
  let call2 = 0;
  const readerEmpty = createGhPrStateReader(() => {
    call2 += 1;
    if (call2 === 1) {
      return Promise.resolve({
        status: 0,
        stdout: page1Json("SUCCESS"),
        stderr: "",
        errorCode: undefined,
        errorMessage: undefined,
      });
    }
    return Promise.resolve({
      status: 0,
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: HEAD_A,
                      statusCheckRollup: {
                        contexts: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      }),
      stderr: "",
      errorCode: undefined,
      errorMessage: undefined,
    });
  });
  const snap2 = await readerEmpty(target);
  assert.equal(snap2.checksTruncated, true);
  assert.equal(classifyPrState(snap2, { until: "checks" }), null);

  // Case 3 (Delta F4): Page 2 returns empty nodes with hasNextPage: true -> breaks immediately as truncated (2 calls, never ready)
  let call3 = 0;
  const readerEmptyHasNext = createGhPrStateReader(() => {
    call3 += 1;
    if (call3 === 1) {
      return Promise.resolve({
        status: 0,
        stdout: page1Json("SUCCESS"),
        stderr: "",
        errorCode: undefined,
        errorMessage: undefined,
      });
    }
    return Promise.resolve({
      status: 0,
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: HEAD_A,
                      statusCheckRollup: {
                        contexts: {
                          pageInfo: { hasNextPage: true, endCursor: "page-3" },
                          nodes: [],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      }),
      stderr: "",
      errorCode: undefined,
      errorMessage: undefined,
    });
  });
  const snap3 = await readerEmptyHasNext(target);
  assert.equal(call3, 2);
  assert.equal(snap3.checksTruncated, true);
  assert.equal(classifyPrState(snap3, { until: "checks" }), null);
});
