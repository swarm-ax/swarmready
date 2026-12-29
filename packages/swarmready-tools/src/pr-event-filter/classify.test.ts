import assert from "node:assert/strict";
import { test } from "node:test";

import { ToolError } from "../shared/output.ts";
import {
  classifyCheckItem,
  classifyCloudEvent,
  classifyPrState,
  detectMergeQueueEjection,
  isAttachOrReconnectStatusLine,
  outcomeToToolResult,
  summarizeChecks,
} from "./classify.ts";
import { parseGraphqlChecksPage, parseGraphqlPrResponse } from "./gh.ts";
import type { PrCheckItem, PrSnapshot, PrTarget } from "./types.ts";

const target: PrTarget = {
  owner: "octocat",
  repo: "hello-world",
  number: 42,
  url: "https://github.com/octocat/hello-world/pull/42",
};

function makeSnapshot(overrides: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    state: "OPEN",
    isDraft: false,
    headRefOid: "03fc1a6402db3246bae14324b0db9daeef7855ac",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: null,
    inMergeQueue: false,
    rollupState: "SUCCESS",
    checks: [{ kind: "check_run", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
    checksTruncated: false,
    mergeQueueEvents: [],
    ...overrides,
  };
}

void test("isAttachOrReconnectStatusLine matches attach/reconnect lines and ignores noise/errors", () => {
  assert.equal(isAttachOrReconnectStatusLine("Listening for events."), true);
  assert.equal(
    isAttachOrReconnectStatusLine("Listening for events on https://github.com/o/r/pull/1"),
    true,
  );
  assert.equal(isAttachOrReconnectStatusLine("Reconnected to event stream."), true);
  assert.equal(isAttachOrReconnectStatusLine("Stream attached."), true);
  assert.equal(isAttachOrReconnectStatusLine("Event stream disconnected, reconnecting..."), false);
  assert.equal(isAttachOrReconnectStatusLine("Reconnecting to event stream..."), false);
  assert.equal(isAttachOrReconnectStatusLine("error: failed while listening for events"), false);
  assert.equal(isAttachOrReconnectStatusLine("HTTP 401 unauthorized"), false);
  assert.equal(isAttachOrReconnectStatusLine("   "), false);
});

void test("classifyCheckItem and summarizeChecks handle CheckRun and StatusContext states accurately", () => {
  const checks: PrCheckItem[] = [
    { kind: "check_run", name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
    { kind: "check_run", name: "docs", status: "COMPLETED", conclusion: "SKIPPED" },
    { kind: "check_run", name: "advisory", status: "COMPLETED", conclusion: "NEUTRAL" },
    { kind: "check_run", name: "old-run", status: "COMPLETED", conclusion: "STALE" },
    { kind: "check_run", name: "unit", status: "COMPLETED", conclusion: "FAILURE" },
    { kind: "check_run", name: "build", status: "COMPLETED", conclusion: "TIMED_OUT" },
    { kind: "check_run", name: "deploy", status: "COMPLETED", conclusion: "CANCELLED" },
    { kind: "check_run", name: "gate", status: "COMPLETED", conclusion: "ACTION_REQUIRED" },
    { kind: "check_run", name: "boot", status: "COMPLETED", conclusion: "STARTUP_FAILURE" },
    { kind: "check_run", name: "still-running", status: "IN_PROGRESS", conclusion: null },
    { kind: "check_run", name: "queued", status: "QUEUED", conclusion: "FAILURE" },
    { kind: "status_context", name: "ci/pass", state: "SUCCESS" },
    { kind: "status_context", name: "ci/wait", state: "PENDING" },
    { kind: "status_context", name: "ci/expected", state: "EXPECTED" },
    { kind: "status_context", name: "ci/error", state: "ERROR" },
  ];

  assert.equal(
    classifyCheckItem({
      kind: "check_run",
      name: "queued",
      status: "QUEUED",
      conclusion: "FAILURE",
    }),
    "pending",
  );
  assert.equal(
    classifyCheckItem({
      kind: "check_run",
      name: "docs",
      status: "COMPLETED",
      conclusion: "SKIPPED",
    }),
    "skipped",
  );
  assert.equal(
    classifyCheckItem({
      kind: "check_run",
      name: "advisory",
      status: "COMPLETED",
      conclusion: "NEUTRAL",
    }),
    "skipped",
  );

  const summary = summarizeChecks(checks);
  assert.deepEqual(summary, {
    total: 15,
    passed: 2,
    failed: 6,
    pending: 4,
    skipped: 3,
    failed_names: ["unit", "build", "deploy", "gate", "boot", "ci/error"],
  });
});

void test("classifyPrState detects every terminal and actionable outcome", () => {
  assert.equal(
    classifyPrState(makeSnapshot({ state: "MERGED" }), { until: "merged" })?.outcome,
    "merged",
  );
  assert.equal(
    classifyPrState(makeSnapshot({ state: "CLOSED" }), { until: "merged" })?.outcome,
    "closed",
  );
  assert.equal(
    classifyPrState(makeSnapshot(), { until: "merged", expectedHead: "1111111" })?.outcome,
    "head-changed",
  );
  assert.equal(
    classifyPrState(makeSnapshot({ mergeable: "CONFLICTING" }), { until: "merged" })?.outcome,
    "conflict",
  );
  assert.equal(
    classifyPrState(makeSnapshot({ mergeable: "UNKNOWN", mergeStateStatus: "DIRTY" }), {
      until: "merged",
    })?.outcome,
    "conflict",
  );
  assert.equal(
    classifyPrState(makeSnapshot({ reviewDecision: "CHANGES_REQUESTED" }), { until: "merged" })
      ?.outcome,
    "changes_requested",
  );
  assert.equal(
    classifyPrState(makeSnapshot({ reviewDecision: null }), {
      until: "merged",
      reviewSubmittedEvent: true,
    })?.outcome,
    "review_submitted",
  );
  // Approved review under --until merged does not wake early as review_submitted.
  assert.equal(
    classifyPrState(makeSnapshot({ reviewDecision: "APPROVED" }), {
      until: "merged",
      reviewSubmittedEvent: true,
    }),
    null,
  );
  assert.equal(
    classifyPrState(
      makeSnapshot({
        mergeQueueEvents: [{ kind: "added" }, { kind: "removed", reason: "CHECKS_FAILED" }],
      }),
      { until: "merged" },
    )?.outcome,
    "ejected",
  );
  assert.equal(
    classifyPrState(
      makeSnapshot({
        checks: [
          { kind: "check_run", name: "test", status: "COMPLETED", conclusion: "FAILURE" },
          { kind: "check_run", name: "lint", status: "IN_PROGRESS", conclusion: null },
        ],
      }),
      { until: "merged" },
    )?.outcome,
    "checks_failed",
  );
  assert.equal(classifyPrState(makeSnapshot(), { until: "checks" })?.outcome, "ready");
});

void test("classifyPrState suppresses intermediate transitions and handles rollup edge cases", () => {
  assert.equal(classifyPrState(makeSnapshot(), { until: "merged" }), null);

  const noChecks = makeSnapshot({ checks: [], rollupState: null });
  assert.equal(classifyPrState(noChecks, { until: "checks" })?.outcome, "ready");
  assert.equal(classifyPrState(noChecks, { until: "merged" }), null);

  assert.equal(
    classifyPrState(makeSnapshot({ checks: [], rollupState: "PENDING" }), { until: "checks" }),
    null,
  );
  assert.equal(
    classifyPrState(makeSnapshot({ checks: [], rollupState: "EXPECTED" }), { until: "checks" }),
    null,
  );
  assert.equal(
    classifyPrState(makeSnapshot({ checks: [], rollupState: "FAILURE" }), { until: "checks" })
      ?.outcome,
    "checks_failed",
  );

  const skippedOnly = makeSnapshot({
    rollupState: "SUCCESS",
    checks: [
      { kind: "check_run", name: "release", status: "COMPLETED", conclusion: "SKIPPED" },
      { kind: "check_run", name: "advisory", status: "COMPLETED", conclusion: "NEUTRAL" },
    ],
  });
  assert.equal(classifyPrState(skippedOnly, { until: "checks" })?.outcome, "ready");

  assert.equal(
    classifyPrState(
      makeSnapshot({
        checksTruncated: true,
        rollupState: "PENDING",
        checks: [{ kind: "check_run", name: "lint", status: "COMPLETED", conclusion: "SUCCESS" }],
      }),
      { until: "checks" },
    ),
    null,
  );
  assert.equal(
    classifyPrState(
      makeSnapshot({
        checksTruncated: true,
        rollupState: "FAILURE",
        checks: [{ kind: "check_run", name: "lint", status: "COMPLETED", conclusion: "SUCCESS" }],
      }),
      { until: "checks" },
    )?.outcome,
    "checks_failed",
  );
});

void test("classifyCloudEvent handles CloudEvent and webhook shapes and suppresses intermediate events", () => {
  const ctxMerged = { until: "merged" as const, canHydrate: false };
  const ctxChecks = { until: "checks" as const, canHydrate: false };

  // Intermediate events suppressed
  assert.equal(
    classifyCloudEvent(
      { type: "com.github.pull_request.comment.created.v1", data: { body: "hello" } },
      ctxMerged,
    ).kind,
    "ignore",
  );
  assert.equal(
    classifyCloudEvent(
      {
        type: "com.github.pull_request.check_suite.status.changed.v1",
        data: { status: "in_progress", conclusion: null },
      },
      ctxChecks,
    ).kind,
    "ignore",
  );
  assert.equal(
    classifyCloudEvent(
      {
        type: "com.github.pull_request.check_suite.status.changed.v1",
        data: { conclusion: "success" },
      },
      ctxMerged,
    ).kind,
    "ignore",
  );

  // Terminal/actionable CloudEvents
  const merged = classifyCloudEvent(
    { type: "com.github.pull_request.state.changed.v1", data: { merged: true } },
    ctxMerged,
  );
  assert.equal(merged.kind, "decision");
  assert.equal(merged.decision.outcome, "merged");

  const closed = classifyCloudEvent(
    { type: "com.github.pull_request.state.changed.v1", data: { state: "closed", merged: false } },
    ctxMerged,
  );
  assert.equal(closed.kind, "decision");
  assert.equal(closed.decision.outcome, "closed");

  const failed = classifyCloudEvent(
    {
      type: "com.github.pull_request.check_suite.status.changed.v1",
      data: { conclusion: "failure", name: "ci" },
    },
    ctxMerged,
  );
  assert.equal(failed.kind, "decision");
  assert.equal(failed.decision.outcome, "checks_failed");

  const ready = classifyCloudEvent(
    {
      type: "com.github.pull_request.check_suite.status.changed.v1",
      data: { conclusion: "success" },
    },
    ctxChecks,
  );
  assert.equal(ready.kind, "decision");
  assert.equal(ready.decision.outcome, "ready");

  const changesRequested = classifyCloudEvent(
    {
      type: "com.github.pull_request.review.submitted.v1",
      data: { state: "changes_requested" },
    },
    ctxMerged,
  );
  assert.equal(changesRequested.kind, "decision");
  assert.equal(changesRequested.decision.outcome, "changes_requested");

  const reviewSubmitted = classifyCloudEvent(
    {
      type: "com.github.pull_request.review.submitted.v1",
      data: { state: "commented" },
    },
    ctxMerged,
  );
  assert.equal(reviewSubmitted.kind, "decision");
  assert.equal(reviewSubmitted.decision.outcome, "review_submitted");

  const conflict = classifyCloudEvent(
    { type: "com.github.pull_request.merge_conflict.v1", data: {} },
    ctxMerged,
  );
  assert.equal(conflict.kind, "decision");
  assert.equal(conflict.decision.outcome, "conflict");

  const ejected = classifyCloudEvent(
    {
      type: "com.github.pull_request.state.changed.v1",
      data: { action: "dequeued", reason: "CHECKS_FAILED" },
    },
    ctxMerged,
  );
  assert.equal(ejected.kind, "decision");
  assert.equal(ejected.decision.outcome, "ejected");

  const headChanged = classifyCloudEvent(
    {
      type: "com.github.pull_request.head.changed.v1",
      data: { after: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
    },
    { until: "merged", expectedHead: "aaaaaaa", canHydrate: false },
  );
  assert.equal(headChanged.kind, "decision");
  assert.equal(headChanged.decision.outcome, "head-changed");
});

void test("detectMergeQueueEjection ignores stale ejections after new commits or re-queue", () => {
  assert.equal(
    detectMergeQueueEjection(
      makeSnapshot({
        mergeQueueEvents: [
          { kind: "added" },
          { kind: "removed", reason: "CHECKS_FAILED" },
          { kind: "commit" },
        ],
      }),
      false,
    ),
    null,
  );
  assert.equal(
    detectMergeQueueEjection(
      makeSnapshot({
        inMergeQueue: false,
        mergeQueueEvents: [],
      }),
      true,
    ),
    "removed-from-merge-queue",
  );
});

void test("parseGraphqlPrResponse and parseGraphqlChecksPage decode GraphQL payloads and reject errors", () => {
  const raw = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          state: "OPEN",
          isDraft: false,
          headRefOid: "03fc1a6402db3246bae14324b0db9daeef7855ac",
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          reviewDecision: "APPROVED",
          mergeQueueEntry: { state: "QUEUED" },
          commits: {
            nodes: [
              {
                commit: {
                  oid: "03fc1a6402db3246bae14324b0db9daeef7855ac",
                  statusCheckRollup: {
                    state: "SUCCESS",
                    contexts: {
                      pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
                      nodes: [
                        {
                          __typename: "CheckRun",
                          name: "ci",
                          status: "COMPLETED",
                          conclusion: "SUCCESS",
                        },
                        {
                          __typename: "StatusContext",
                          context: "external/lint",
                          state: "SUCCESS",
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
          timelineItems: {
            nodes: [
              { __typename: "PullRequestCommit" },
              { __typename: "AddedToMergeQueueEvent", createdAt: "2026-01-01T00:00:00Z" },
            ],
          },
        },
      },
    },
  });

  const parsed = parseGraphqlPrResponse(raw, target);
  assert.equal(parsed.nextCursor, "cursor-1");
  assert.equal(parsed.snapshot.inMergeQueue, true);
  assert.equal(parsed.snapshot.checksTruncated, true);
  assert.equal(parsed.snapshot.checks.length, 2);

  const page2 = parseGraphqlChecksPage(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "extra",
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
  );
  assert.equal(page2.hasNextPage, false);
  assert.equal(page2.checks.length, 1);

  assert.throws(
    () =>
      parseGraphqlPrResponse(
        JSON.stringify({
          data: { repository: { pullRequest: null } },
          errors: [{ message: "Could not resolve to a PullRequest" }],
        }),
        target,
      ),
    (error: unknown) =>
      error instanceof ToolError &&
      error.code === "PR_EVENT_FILTER_NOT_FOUND" &&
      error.nextAction.startsWith("action: "),
  );
});

void test("outcomeToToolResult emits exact action: line on stderr for actionable outcomes", () => {
  const merged = outcomeToToolResult({
    outcome: "merged",
    mode: "live",
    pr: target.url,
    until: "merged",
    head: "03fc1a6402db3246bae14324b0db9daeef7855ac",
    checks: { total: 2, passed: 2, failed: 0, pending: 0, skipped: 0 },
    reason: "Pull request merged.",
    events_seen: 1,
    reads: 2,
    elapsed_ms: 50,
  });
  assert.equal(merged.error, null);
  assert.equal(merged.stderr.length, 0);
  assert.match(
    merged.human ?? "",
    /^merged https:\/\/github\.com\/octocat\/hello-world\/pull\/42 /u,
  );

  const failed = outcomeToToolResult({
    outcome: "checks_failed",
    mode: "live",
    pr: target.url,
    until: "merged",
    head: "03fc1a6402db3246bae14324b0db9daeef7855ac",
    checks: { total: 2, passed: 1, failed: 1, pending: 0, skipped: 0, failed_names: ["unit"] },
    reason: "1 check failed: unit.",
    events_seen: 1,
    reads: 2,
    elapsed_ms: 50,
    action: `gh pr checks ${target.url}`,
  });
  assert.ok(failed.error instanceof ToolError);
  assert.equal(failed.error.code, "PR_EVENT_FILTER_CHECKS_FAILED");
  assert.equal(failed.error.nextAction, `action: gh pr checks ${target.url}`);
  assert.deepEqual(failed.stderr, [
    "PR_EVENT_FILTER_CHECKS_FAILED 1 check failed: unit.",
    `action: gh pr checks ${target.url}`,
  ]);
  assert.equal(failed.exitCode, 1);
});
