import assert from "node:assert/strict";
import { test } from "node:test";

import { ToolError } from "../shared/output.ts";
import {
  classifyCheckItem,
  classifyCloudEvent,
  classifyPrState,
  detectMergeQueueEjection,
  eliminateDuplicateChecks,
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

void test("F1: deduplicates superseded check runs by (name, workflow, event) using startedAt", () => {
  const failureFirst: PrCheckItem[] = [
    {
      kind: "check_run",
      name: "unit",
      workflow: "CI",
      event: "pull_request",
      status: "COMPLETED",
      conclusion: "FAILURE",
      startedAt: "2026-12-29T10:00:00Z",
      completedAt: "2026-12-29T10:02:00Z",
    },
    {
      kind: "check_run",
      name: "unit",
      workflow: "CI",
      event: "pull_request",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      startedAt: "2026-12-29T10:05:00Z",
      completedAt: "2026-12-29T10:07:00Z",
    },
  ];
  assert.equal(eliminateDuplicateChecks(failureFirst).length, 1);
  assert.equal(eliminateDuplicateChecks(failureFirst)[0]?.conclusion, "SUCCESS");

  // Even if GitHub's raw rollupState still says FAILURE, deduped passing checks must NOT emit checks_failed.
  const decision = classifyPrState(makeSnapshot({ rollupState: "FAILURE", checks: failureFirst }), {
    until: "checks",
  });
  assert.equal(decision?.outcome, "ready");
  assert.equal(decision.checks.failed, 0);
  assert.equal(decision.checks.passed, 1);

  // Reverse array order (newer SUCCESS first, older FAILURE second) still keeps newer SUCCESS.
  const successFirst = [failureFirst[1] as PrCheckItem, failureFirst[0] as PrCheckItem];
  const decisionReverse = classifyPrState(
    makeSnapshot({ rollupState: "FAILURE", checks: successFirst }),
    { until: "checks" },
  );
  assert.equal(decisionReverse?.outcome, "ready");

  // Distinct workflow names are NOT collapsed together.
  const distinctWorkflows: PrCheckItem[] = [
    {
      kind: "check_run",
      name: "unit",
      workflow: "CI",
      event: "pull_request",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      startedAt: "2026-12-29T10:05:00Z",
    },
    {
      kind: "check_run",
      name: "unit",
      workflow: "Nightly",
      event: "pull_request",
      status: "COMPLETED",
      conclusion: "FAILURE",
      startedAt: "2026-12-29T10:01:00Z",
    },
  ];
  assert.equal(
    classifyPrState(makeSnapshot({ checks: distinctWorkflows }), { until: "checks" })?.outcome,
    "checks_failed",
  );

  // Final F3: undated QUEUED/pending check MUST beat an older completed SUCCESS (in either order)
  // and keep waiting under --until checks rather than false-passing as ready.
  const datedSuccess: PrCheckItem = {
    kind: "check_run",
    name: "unit",
    workflow: "CI",
    event: "pull_request",
    status: "COMPLETED",
    conclusion: "SUCCESS",
    startedAt: "2026-12-29T10:00:00Z",
    completedAt: "2026-12-29T10:02:00Z",
  };
  const undatedQueued: PrCheckItem = {
    kind: "check_run",
    name: "unit",
    workflow: "CI",
    event: "pull_request",
    status: "QUEUED",
    conclusion: null,
    startedAt: null,
    completedAt: null,
  };
  for (const order of [
    [datedSuccess, undatedQueued],
    [undatedQueued, datedSuccess],
  ]) {
    assert.equal(
      classifyPrState(makeSnapshot({ rollupState: "PENDING", checks: order }), { until: "checks" }),
      null,
    );
  }

  // Delta F3: undated completed SUCCESS MUST NOT override a dated FAILURE (in either order).
  const datedFailure: PrCheckItem = {
    kind: "check_run",
    name: "unit",
    workflow: "CI",
    event: "pull_request",
    status: "COMPLETED",
    conclusion: "FAILURE",
    startedAt: "2026-12-29T10:00:00Z",
    completedAt: "2026-12-29T10:02:00Z",
  };
  const undatedSuccess: PrCheckItem = {
    kind: "check_run",
    name: "unit",
    workflow: "CI",
    event: "pull_request",
    status: "COMPLETED",
    conclusion: "SUCCESS",
    startedAt: null,
    completedAt: null,
  };
  for (const order of [
    [datedFailure, undatedSuccess],
    [undatedSuccess, datedFailure],
  ]) {
    assert.equal(
      classifyPrState(makeSnapshot({ rollupState: "FAILURE", checks: order }), { until: "checks" })
        ?.outcome,
      "checks_failed",
    );
  }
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

void test("classifyPrState detects every terminal/actionable outcome including F14 review on approved PR", () => {
  assert.equal(
    classifyPrState(makeSnapshot({ state: "MERGED" }), { until: "merged" })?.outcome,
    "merged",
  );
  // Final F1: PR merged at commit B while expectedHead is commit A MUST emit head-changed (NOT merged).
  assert.equal(
    classifyPrState(
      makeSnapshot({ state: "MERGED", headRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }),
      { until: "merged", expectedHead: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    )?.outcome,
    "head-changed",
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
  // R2-1: thin review.submitted resolves via snapshot.reviews (APPROVED under --until merged keeps waiting;
  // new COMMENTED review on already-APPROVED PR emits review_submitted; CHANGES_REQUESTED emits changes_requested).
  assert.equal(
    classifyPrState(
      makeSnapshot({
        reviewDecision: "APPROVED",
        reviews: [{ id: "r1", state: "APPROVED", submittedAt: "2026-12-29T10:00:00Z" }],
      }),
      {
        until: "merged",
        reviewSubmittedEvent: true,
        reviewEventState: null,
        seenReviewIds: new Set(),
      },
    ),
    null,
  );
  assert.equal(
    classifyPrState(
      makeSnapshot({
        reviewDecision: "APPROVED",
        reviews: [
          { id: "r1", state: "APPROVED", submittedAt: "2026-12-29T10:00:00Z" },
          { id: "r2", state: "COMMENTED", submittedAt: "2026-12-29T10:05:00Z" },
        ],
      }),
      {
        until: "merged",
        reviewSubmittedEvent: true,
        reviewEventState: null,
        seenReviewIds: new Set(["r1"]),
      },
    )?.outcome,
    "review_submitted",
  );
  assert.equal(
    classifyPrState(
      makeSnapshot({
        reviewDecision: null,
        reviews: [
          { id: "r1", state: "APPROVED", submittedAt: "2026-12-29T10:00:00Z" },
          { id: "r2", state: "CHANGES_REQUESTED", submittedAt: "2026-12-29T10:05:00Z" },
        ],
      }),
      {
        until: "merged",
        reviewSubmittedEvent: true,
        reviewEventState: null,
        seenReviewIds: new Set(["r1"]),
      },
    )?.outcome,
    "changes_requested",
  );
  // R3-2: among newly arrived unseen reviews in the same read, prefer CHANGES_REQUESTED > COMMENTED > APPROVED
  // so a COMMENTED review right before an APPROVED review is not dropped under --until merged.
  assert.equal(
    classifyPrState(
      makeSnapshot({
        reviewDecision: "APPROVED",
        reviews: [
          { id: "r1", state: "COMMENTED", submittedAt: "2026-12-29T10:00:00Z" },
          { id: "r2", state: "APPROVED", submittedAt: "2026-12-29T10:01:00Z" },
        ],
      }),
      {
        until: "merged",
        reviewSubmittedEvent: true,
        reviewEventState: null,
        seenReviewIds: new Set(),
      },
    )?.outcome,
    "review_submitted",
  );
  assert.equal(
    classifyPrState(
      makeSnapshot({
        reviewDecision: "APPROVED",
        reviews: [
          { id: "r1", state: "CHANGES_REQUESTED", submittedAt: "2026-12-29T10:00:00Z" },
          { id: "r2", state: "COMMENTED", submittedAt: "2026-12-29T10:01:00Z" },
          { id: "r3", state: "APPROVED", submittedAt: "2026-12-29T10:02:00Z" },
        ],
      }),
      {
        until: "merged",
        reviewSubmittedEvent: true,
        reviewEventState: null,
        seenReviewIds: new Set(),
      },
    )?.outcome,
    "changes_requested",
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

void test("F2: zero checks under --until checks keep waiting instead of emitting ready", () => {
  assert.equal(classifyPrState(makeSnapshot(), { until: "merged" }), null);

  // Zero checks (null or empty rollup) MUST wait under --until checks.
  assert.equal(
    classifyPrState(makeSnapshot({ checks: [], rollupState: null }), { until: "checks" }),
    null,
  );
  assert.equal(
    classifyPrState(makeSnapshot({ checks: [], rollupState: "SUCCESS" }), { until: "checks" }),
    null,
  );
  assert.equal(
    classifyPrState(makeSnapshot({ checks: [], rollupState: "PENDING" }), { until: "checks" }),
    null,
  );
  assert.equal(
    classifyPrState(makeSnapshot({ checks: [], rollupState: "FAILURE" }), { until: "checks" })
      ?.outcome,
    "checks_failed",
  );

  // Non-empty skipped/neutral-only checks DO complete cleanly -> ready.
  const skippedOnly = makeSnapshot({
    rollupState: "SUCCESS",
    checks: [
      { kind: "check_run", name: "release", status: "COMPLETED", conclusion: "SKIPPED" },
      { kind: "check_run", name: "advisory", status: "COMPLETED", conclusion: "NEUTRAL" },
    ],
  });
  assert.equal(classifyPrState(skippedOnly, { until: "checks" })?.outcome, "ready");

  // Truncated contexts fall back to rollupState.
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

void test("F3/F4/F5: classifyCloudEvent enforces PR match, rejects thin events without --pr, and never emits ready from single check_suite", () => {
  const ctxMerged = { until: "merged" as const, canHydrate: false };
  const ctxChecksOffline = { until: "checks" as const, canHydrate: false };
  const ctxChecksHydrate = {
    until: "checks" as const,
    expectedPr: target,
    canHydrate: true,
  };

  // F3: single check_suite success without --pr does NOT emit ready.
  assert.equal(
    classifyCloudEvent(
      {
        type: "com.github.pull_request.check_suite.status.changed.v1",
        data: { conclusion: "success" },
      },
      ctxChecksOffline,
    ).kind,
    "ignore",
  );
  // With --pr hydration, single check_suite success hydrates full PR check rollup.
  assert.equal(
    classifyCloudEvent(
      {
        type: "com.github.pull_request.check_suite.status.changed.v1",
        data: { conclusion: "success" },
      },
      ctxChecksHydrate,
    ).kind,
    "hydrate",
  );

  // F4: mismatched PR URL or api_url returns mismatch.
  assert.equal(
    classifyCloudEvent(
      {
        type: "com.github.pull_request.state.changed.v1",
        data: { merged: true, html_url: "https://github.com/octocat/hello-world/pull/999" },
      },
      ctxChecksHydrate,
    ).kind,
    "mismatch",
  );
  assert.equal(
    classifyCloudEvent(
      {
        type: "com.github.pull_request.state.changed.v1",
        data: {
          merged: true,
          api_url: "https://api.github.com/repos/octocat/hello-world/pulls/999",
        },
      },
      ctxChecksHydrate,
    ).kind,
    "mismatch",
  );
  // R2-4: webhook check_suite.pull_requests[] and check_run.pull_requests[] mismatch attribution
  assert.equal(
    classifyCloudEvent(
      {
        event: "check_suite",
        repository: { full_name: "octocat/hello-world" },
        check_suite: {
          status: "completed",
          conclusion: "failure",
          pull_requests: [{ number: 999 }],
        },
      },
      ctxChecksHydrate,
    ).kind,
    "mismatch",
  );
  assert.equal(
    classifyCloudEvent(
      {
        event: "check_run",
        check_run: {
          name: "ci",
          status: "completed",
          conclusion: "failure",
          pull_requests: [{ number: 999 }],
        },
      },
      ctxChecksHydrate,
    ).kind,
    "mismatch",
  );
  // R2-4: matching failed check_suite hydrates from --pr so F1 deduplication runs
  assert.equal(
    classifyCloudEvent(
      {
        event: "check_suite",
        repository: { full_name: "octocat/hello-world" },
        check_suite: {
          status: "completed",
          conclusion: "failure",
          pull_requests: [{ number: 42 }],
        },
      },
      ctxChecksHydrate,
    ).kind,
    "hydrate",
  );

  // Final F1: stdin merged event at commit B while expectedHead is commit A emits head-changed (NOT merged).
  const mergedWrongHead = classifyCloudEvent(
    {
      type: "com.github.pull_request.state.changed.v1",
      data: {
        merged: true,
        head_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        html_url: target.url,
      },
    },
    {
      until: "merged",
      expectedHead: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      expectedPr: target,
      canHydrate: true,
    },
  );
  assert.equal(mergedWrongHead.kind, "decision");
  assert.equal(mergedWrongHead.decision.outcome, "head-changed");

  // Final F2: pull_request.number without URL/full_name rejects wrong PR; unattributed merged hydrates.
  assert.equal(
    classifyCloudEvent({ pull_request: { number: 2, merged: true } }, ctxChecksHydrate).kind,
    "mismatch",
  );
  assert.equal(
    classifyCloudEvent(
      { type: "com.github.pull_request.state.changed.v1", data: { merged: true } },
      ctxChecksHydrate,
    ).kind,
    "hydrate",
  );

  // Case-insensitive match on owner/repo succeeds.
  const matched = classifyCloudEvent(
    {
      type: "com.github.pull_request.state.changed.v1",
      data: { merged: true, html_url: "https://github.com/OCTOCAT/Hello-World/pull/42" },
    },
    ctxChecksHydrate,
  );
  assert.equal(matched.kind, "decision");
  assert.equal(matched.decision.outcome, "merged");

  // F5: thin CloudEvents without inline state return needs_pr when canHydrate is false.
  assert.equal(
    classifyCloudEvent(
      {
        type: "com.github.pull_request.state.changed.v1",
        data: { api_url: "https://api.github.com/repos/octocat/hello-world/pulls/42" },
      },
      ctxMerged,
    ).kind,
    "needs_pr",
  );
  assert.equal(
    classifyCloudEvent(
      {
        type: "com.github.pull_request.review.submitted.v1",
        data: { api_url: "https://api.github.com/repos/octocat/hello-world/pulls/42/reviews/1" },
      },
      ctxMerged,
    ).kind,
    "needs_pr",
  );

  // Non-actionable comment suppressed; inline failure/conflict/review work offline.
  assert.equal(
    classifyCloudEvent(
      { type: "com.github.pull_request.comment.created.v1", data: { body: "hello" } },
      ctxMerged,
    ).kind,
    "ignore",
  );
  const failed = classifyCloudEvent(
    {
      type: "com.github.pull_request.check_suite.status.changed.v1",
      data: { conclusion: "failure", name: "ci" },
    },
    ctxMerged,
  );
  assert.equal(failed.kind, "decision");
  assert.equal(failed.decision.outcome, "checks_failed");
});

void test("F13: detectMergeQueueEjection does not report ejected when removed reason is merged", () => {
  // PR momentarily reads state=OPEN, inMergeQueue=false, while timeline already shows reason="merged".
  assert.equal(
    detectMergeQueueEjection(
      makeSnapshot({
        state: "OPEN",
        inMergeQueue: false,
        mergeQueueEvents: [{ kind: "added" }, { kind: "removed", reason: "merged" }],
      }),
      true,
    ),
    null,
  );
  // Stale ejection cleared by subsequent commit.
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
  // Transition out of merge queue with no merged removal event reports ejected.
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

void test("parseGraphqlPrResponse and parseGraphqlChecksPage decode workflow/startedAt metadata", () => {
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
          reviews: {
            nodes: [{ id: "PRR_1", state: "APPROVED", submittedAt: "2026-12-29T10:00:00Z" }],
          },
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
                          startedAt: "2026-12-29T10:00:00Z",
                          completedAt: "2026-12-29T10:01:00Z",
                          checkSuite: {
                            workflowRun: { event: "pull_request", workflow: { name: "Validate" } },
                          },
                        },
                        {
                          __typename: "StatusContext",
                          context: "external/lint",
                          state: "SUCCESS",
                          targetUrl: "https://ci.example.com/1",
                          createdAt: "2026-12-29T10:00:30Z",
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
  assert.equal(parsed.snapshot.reviews?.length, 1);
  assert.equal(parsed.snapshot.reviews[0]?.id, "PRR_1");
  assert.equal(parsed.snapshot.reviews[0].state, "APPROVED");
  assert.equal(parsed.snapshot.checks[0]?.workflow, "Validate");
  assert.equal(parsed.snapshot.checks[0].event, "pull_request");
  assert.equal(parsed.snapshot.checks[0].startedAt, "2026-12-29T10:00:00Z");
  assert.equal(parsed.snapshot.checks[1]?.targetUrl, "https://ci.example.com/1");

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
                            startedAt: "2026-12-29T10:02:00Z",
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
