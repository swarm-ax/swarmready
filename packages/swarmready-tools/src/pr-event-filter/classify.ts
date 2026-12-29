import { hasUserinfo } from "../shared/evidence-set.ts";
import { exitStatus, sanitizeLegacyLine, ToolError, ToolResult } from "../shared/output.ts";
import { headMatches } from "./args.ts";
import type {
  CheckBucket,
  CheckSummary,
  ClassificationDecision,
  PrCheckItem,
  PrEventInputMode,
  PrEventOutcome,
  PrEventPayload,
  PrEventUntil,
  PrSnapshot,
  StdinEventClassification,
} from "./types.ts";

export const EMPTY_CHECKS: CheckSummary = {
  total: 0,
  passed: 0,
  failed: 0,
  pending: 0,
  skipped: 0,
};

const FAILING_CONCLUSIONS = new Set([
  "FAILURE",
  "CANCELLED",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);

const SKIPPED_CONCLUSIONS = new Set(["SKIPPED", "NEUTRAL", "STALE"]);
const PASSING_OR_BENIGN_CONCLUSIONS = new Set(["SUCCESS", "SKIPPED", "NEUTRAL", "STALE"]);

const FAILING_STATUS_STATES = new Set(["FAILURE", "ERROR"]);
const PENDING_STATUS_STATES = new Set(["PENDING", "EXPECTED"]);
const PENDING_RUN_STATUSES = new Set(["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED"]);
const MAX_FAILED_NAMES = 10;
const MAX_NAME_CHARS = 80;

// gh event listen writes a status line to stderr every time the stream attaches
// or reconnects (e.g. "Listening for events."). Match attach/reconnect completion
// while ignoring disconnects, in-progress reconnect notices, and error lines.
const ATTACH_STATUS_PATTERN = /\b(?:listening(?:\s+for\s+events)?|reconnected|attached)\b/iu;
const NON_ATTACH_STATUS_PATTERN =
  /\b(?:reconnecting|disconnected|error|failed|denied|unauthorized|forbidden|timeout|timed out)\b/iu;

export function isAttachOrReconnectStatusLine(line: string): boolean {
  const cleaned = sanitizeLegacyLine(line).trim();
  if (cleaned === "") return false;
  return ATTACH_STATUS_PATTERN.test(cleaned) && !NON_ATTACH_STATUS_PATTERN.test(cleaned);
}

function sanitizeLabel(name: string): string {
  const clean = sanitizeLegacyLine(name).replaceAll(/\s+/gu, " ").trim();
  const text = clean === "" ? "unnamed" : clean;
  return text.length > MAX_NAME_CHARS ? text.slice(0, MAX_NAME_CHARS - 1) + "…" : text;
}

export function classifyCheckItem(item: PrCheckItem): CheckBucket {
  if (item.kind === "check_run") {
    const status = (item.status ?? "").toUpperCase();
    if (status !== "COMPLETED") return "pending";
    const conclusion = (item.conclusion ?? "").toUpperCase();
    if (conclusion === "SUCCESS") return "passed";
    if (FAILING_CONCLUSIONS.has(conclusion)) return "failed";
    if (SKIPPED_CONCLUSIONS.has(conclusion)) return "skipped";
    return "pending";
  }
  const state = (item.state ?? "").toUpperCase();
  if (state === "SUCCESS") return "passed";
  if (FAILING_STATUS_STATES.has(state)) return "failed";
  if (PENDING_STATUS_STATES.has(state)) return "pending";
  return "pending";
}

export function summarizeChecks(checks: readonly PrCheckItem[]): CheckSummary {
  let passed = 0;
  let failed = 0;
  let pending = 0;
  let skipped = 0;
  const failedNames: string[] = [];

  for (const item of checks) {
    const bucket = classifyCheckItem(item);
    if (bucket === "passed") passed += 1;
    else if (bucket === "failed") {
      failed += 1;
      if (failedNames.length < MAX_FAILED_NAMES) {
        failedNames.push(sanitizeLabel(item.name));
      }
    } else if (bucket === "pending") pending += 1;
    else skipped += 1;
  }

  return {
    total: checks.length,
    passed,
    failed,
    pending,
    skipped,
    ...(failedNames.length > 0 ? { failed_names: failedNames } : {}),
  };
}

// Inspect merge-queue timeline events in chronological order.
// A later commit push or re-queue clears an earlier ejection so stale ejections never fire.
export function detectMergeQueueEjection(
  snapshot: PrSnapshot,
  wasInMergeQueue: boolean,
): string | null {
  if (snapshot.state.toUpperCase() !== "OPEN" || snapshot.inMergeQueue) return null;

  let activeEjection: string | null = null;
  for (const event of snapshot.mergeQueueEvents) {
    if (event.kind === "added" || event.kind === "commit") {
      activeEjection = null;
    } else {
      const reason = (event.reason ?? "").trim();
      if (reason.toLowerCase() === "merged") {
        activeEjection = null;
      } else {
        activeEjection = reason !== "" ? sanitizeLabel(reason) : "removed-from-merge-queue";
      }
    }
  }
  if (activeEjection !== null) return activeEjection;
  if (wasInMergeQueue) return "removed-from-merge-queue";
  return null;
}

export interface ClassifyContext {
  readonly until: PrEventUntil;
  readonly expectedHead?: string | undefined;
  readonly wasInMergeQueue?: boolean | undefined;
  readonly reviewSubmittedEvent?: boolean | undefined;
}

// Return a terminal/actionable classification, or null when the PR is still in an
// intermediate non-actionable state and waiting should continue.
export function classifyPrState(
  snapshot: PrSnapshot,
  context: ClassifyContext,
): ClassificationDecision | null {
  const checks = summarizeChecks(snapshot.checks);
  const state = snapshot.state.toUpperCase();

  if (state === "MERGED") {
    return { outcome: "merged", reason: "Pull request merged.", checks };
  }
  if (state === "CLOSED") {
    return { outcome: "closed", reason: "Pull request closed without merging.", checks };
  }
  if (
    context.expectedHead !== undefined &&
    !headMatches(context.expectedHead, snapshot.headRefOid)
  ) {
    const shortNew = snapshot.headRefOid.slice(0, 12);
    const shortOld = context.expectedHead.slice(0, 12);
    return {
      outcome: "head-changed",
      reason: `Pull request head changed from ${shortOld} to ${shortNew}.`,
      checks,
    };
  }

  const mergeable = (snapshot.mergeable ?? "").toUpperCase();
  const mergeState = (snapshot.mergeStateStatus ?? "").toUpperCase();
  if (mergeable === "CONFLICTING" || mergeState === "DIRTY") {
    return { outcome: "conflict", reason: "Pull request has a merge conflict.", checks };
  }

  const reviewDecision = (snapshot.reviewDecision ?? "").toUpperCase();
  if (reviewDecision === "CHANGES_REQUESTED") {
    return { outcome: "changes_requested", reason: "Reviewer requested changes.", checks };
  }

  const ejection = detectMergeQueueEjection(snapshot, context.wasInMergeQueue === true);
  if (ejection !== null) {
    return {
      outcome: "ejected",
      reason: `Pull request ejected from merge queue (${ejection}).`,
      checks,
    };
  }

  const rollupState = (snapshot.rollupState ?? "").toUpperCase();
  const rollupFailed =
    checks.failed > 0 ||
    ((checks.total === 0 || snapshot.checksTruncated) && FAILING_STATUS_STATES.has(rollupState));
  if (rollupFailed) {
    const names = checks.failed_names ?? [];
    const suffix = names.length > 0 ? `: ${names.join(", ")}` : "";
    const label = checks.failed === 1 ? "1 check failed" : `${checks.failed} checks failed`;
    return {
      outcome: "checks_failed",
      reason:
        checks.failed > 0 ? `${label}${suffix}.` : `Status check rollup reported ${rollupState}.`,
      checks,
    };
  }

  if (context.until === "checks") {
    const hasPending =
      checks.pending > 0 ||
      ((checks.total === 0 || snapshot.checksTruncated) && PENDING_STATUS_STATES.has(rollupState));
    if (!hasPending) {
      const reason =
        checks.total === 0
          ? "No checks reported; pull request has no failing or pending checks."
          : checks.passed > 0
            ? `All ${checks.total} checks completed without failure (${checks.passed} passed, ${checks.skipped} skipped/neutral).`
            : `All ${checks.total} checks completed without failure (${checks.skipped} skipped/neutral).`;
      return { outcome: "ready", reason, checks };
    }
  }

  // A review.submitted event that did not set CHANGES_REQUESTED or APPROVED (e.g. COMMENTED review)
  // is actionable feedback that callers must inspect.
  if (context.reviewSubmittedEvent === true && reviewDecision !== "APPROVED") {
    return {
      outcome: "review_submitted",
      reason: "Pull request review submitted.",
      checks,
    };
  }

  return null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function safePrUrl(value: unknown): string | null {
  const text = asString(value);
  if (text === null || hasUserinfo(text)) return null;
  const match = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/[1-9]\d*/u.exec(
    text,
  );
  return match === null ? null : match[0];
}

function extractHeadSha(
  data: Record<string, unknown>,
  prObj: Record<string, unknown> | undefined,
  checkSuiteObj: Record<string, unknown> | undefined,
  checkRunObj: Record<string, unknown> | undefined,
): string | null {
  const dataHead = asRecord(data.head);
  const prHead = asRecord(prObj?.head);
  return (
    asString(data.head_sha) ??
    asString(data.after) ??
    asString(data.headRefOid) ??
    asString(dataHead?.sha) ??
    asString(prHead?.sha) ??
    asString(checkSuiteObj?.head_sha) ??
    asString(checkRunObj?.head_sha) ??
    asString(data.sha)
  );
}

export interface StdinClassifyContext {
  readonly until: PrEventUntil;
  readonly expectedHead?: string | undefined;
  readonly canHydrate: boolean;
}

// Classify a single parsed JSON CloudEvent or GitHub webhook event line in stdin JSONL mode.
export function classifyCloudEvent(
  raw: Record<string, unknown>,
  context: StdinClassifyContext,
): StdinEventClassification {
  const eventType = (asString(raw.type) ?? asString(raw.event) ?? "").toLowerCase();
  const data = asRecord(raw.data) ?? raw;
  const prObj = asRecord(data.pull_request) ?? asRecord(raw.pull_request);
  const reviewObj = asRecord(data.review) ?? asRecord(raw.review);
  const checkSuiteObj = asRecord(data.check_suite) ?? asRecord(raw.check_suite);
  const checkRunObj = asRecord(data.check_run) ?? asRecord(raw.check_run);

  const head = extractHeadSha(data, prObj, checkSuiteObj, checkRunObj);
  const prUrl =
    safePrUrl(data.pr_url) ??
    safePrUrl(data.html_url) ??
    safePrUrl(prObj?.html_url) ??
    safePrUrl(raw.subject);

  const action = (asString(data.action) ?? asString(raw.action) ?? "").toLowerCase();
  const prState = (asString(data.state) ?? asString(prObj?.state) ?? "").toLowerCase();
  const merged =
    data.merged === true || prObj?.merged === true || prState === "merged" || action === "merged";

  // 1. Terminal PR state: merged / closed
  if (merged) {
    return {
      kind: "decision",
      decision: {
        outcome: "merged",
        reason: "Pull request merged.",
        checks: EMPTY_CHECKS,
        head,
        prUrl,
      },
    };
  }
  if (
    (eventType === "com.github.pull_request.state.changed.v1" ||
      eventType === "pull_request" ||
      eventType === "") &&
    (prState === "closed" || action === "closed")
  ) {
    return {
      kind: "decision",
      decision: {
        outcome: "closed",
        reason: "Pull request closed without merging.",
        checks: EMPTY_CHECKS,
        head,
        prUrl,
      },
    };
  }

  // 2. Explicit head mismatch on any event carrying a head SHA
  if (
    context.expectedHead !== undefined &&
    head !== null &&
    !headMatches(context.expectedHead, head)
  ) {
    return {
      kind: "decision",
      decision: {
        outcome: "head-changed",
        reason: `Pull request head changed from ${context.expectedHead.slice(0, 12)} to ${head.slice(0, 12)}.`,
        checks: EMPTY_CHECKS,
        head,
        prUrl,
      },
    };
  }

  // 3. Merge conflict
  const mergeableStr = (asString(data.mergeable) ?? asString(prObj?.mergeable) ?? "").toUpperCase();
  const mergeStateStr = (
    asString(data.mergeStateStatus) ??
    asString(data.mergeable_state) ??
    asString(prObj?.mergeable_state) ??
    ""
  ).toUpperCase();
  if (
    eventType === "com.github.pull_request.merge_conflict.v1" ||
    data.mergeable === false ||
    prObj?.mergeable === false ||
    mergeableStr === "CONFLICTING" ||
    mergeStateStr === "DIRTY"
  ) {
    return {
      kind: "decision",
      decision: {
        outcome: "conflict",
        reason: "Pull request has a merge conflict.",
        checks: EMPTY_CHECKS,
        head,
        prUrl,
      },
    };
  }

  // 4. Head changed event
  if (
    eventType === "com.github.pull_request.head.changed.v1" ||
    (eventType === "pull_request" && action === "synchronize")
  ) {
    if (
      context.expectedHead !== undefined &&
      head !== null &&
      headMatches(context.expectedHead, head)
    ) {
      return { kind: "ignore", head };
    }
    if (head === null && context.canHydrate) {
      return { kind: "hydrate", eventType, head };
    }
    const reason =
      head !== null && context.expectedHead !== undefined
        ? `Pull request head changed from ${context.expectedHead.slice(0, 12)} to ${head.slice(0, 12)}.`
        : head !== null
          ? `Pull request head changed to ${head.slice(0, 12)}.`
          : "Pull request head branch changed.";
    return {
      kind: "decision",
      decision: {
        outcome: "head-changed",
        reason,
        checks: EMPTY_CHECKS,
        head,
        prUrl,
      },
    };
  }

  // 5. Merge queue ejection
  const mqEntry = asRecord(data.merge_queue_entry);
  const mqReason = (asString(data.reason) ?? asString(mqEntry?.reason) ?? "").trim();
  const isEjectionEvent =
    eventType.includes("dequeued") ||
    eventType.includes("removed_from_merge_queue") ||
    action === "dequeued" ||
    action === "removed_from_merge_queue" ||
    data.removed_from_merge_queue === true ||
    asString(mqEntry?.state)?.toUpperCase() === "UNMERGEABLE";
  if (isEjectionEvent && mqReason.toLowerCase() !== "merged") {
    const label = mqReason !== "" ? sanitizeLabel(mqReason) : "removed-from-merge-queue";
    return {
      kind: "decision",
      decision: {
        outcome: "ejected",
        reason: `Pull request ejected from merge queue (${label}).`,
        checks: EMPTY_CHECKS,
        head,
        prUrl,
      },
    };
  }

  // 6. Review submitted / changes requested
  const reviewDecision = (asString(data.reviewDecision) ?? "").toUpperCase();
  if (reviewDecision === "CHANGES_REQUESTED") {
    return {
      kind: "decision",
      decision: {
        outcome: "changes_requested",
        reason: "Reviewer requested changes.",
        checks: EMPTY_CHECKS,
        head,
        prUrl,
      },
    };
  }
  if (
    eventType === "com.github.pull_request.review.submitted.v1" ||
    (eventType === "pull_request_review" && (action === "" || action === "submitted"))
  ) {
    const reviewState = (
      asString(reviewObj?.state) ??
      asString(data.review_state) ??
      asString(data.state) ??
      ""
    ).toUpperCase();
    if (reviewState === "CHANGES_REQUESTED") {
      return {
        kind: "decision",
        decision: {
          outcome: "changes_requested",
          reason: "Reviewer requested changes.",
          checks: EMPTY_CHECKS,
          head,
          prUrl,
        },
      };
    }
    if (reviewState === "" && context.canHydrate) {
      return { kind: "hydrate", eventType, head };
    }
    const detail = reviewState !== "" ? ` (${reviewState.toLowerCase()})` : "";
    return {
      kind: "decision",
      decision: {
        outcome: "review_submitted",
        reason: `Pull request review submitted${detail}.`,
        checks: EMPTY_CHECKS,
        head,
        prUrl,
      },
    };
  }

  // 7. Check suite / check run / commit status
  if (
    eventType === "com.github.pull_request.check_suite.status.changed.v1" ||
    eventType === "check_suite" ||
    eventType === "check_run" ||
    eventType === "status"
  ) {
    const status = (
      asString(checkSuiteObj?.status) ??
      asString(checkRunObj?.status) ??
      asString(data.status) ??
      ""
    ).toUpperCase();
    const conclusion = (
      asString(checkSuiteObj?.conclusion) ??
      asString(checkRunObj?.conclusion) ??
      asString(data.conclusion) ??
      ""
    ).toUpperCase();
    const commitState = eventType === "status" ? (asString(data.state) ?? "").toUpperCase() : "";
    const checkName = sanitizeLabel(
      asString(checkRunObj?.name) ?? asString(data.name) ?? asString(data.context) ?? "check-suite",
    );

    if (PENDING_RUN_STATUSES.has(status) || PENDING_STATUS_STATES.has(commitState)) {
      return { kind: "ignore", head };
    }
    if (FAILING_CONCLUSIONS.has(conclusion) || FAILING_STATUS_STATES.has(commitState)) {
      return {
        kind: "decision",
        decision: {
          outcome: "checks_failed",
          reason: `1 check failed: ${checkName}.`,
          checks: {
            total: 1,
            passed: 0,
            failed: 1,
            pending: 0,
            skipped: 0,
            failed_names: [checkName],
          },
          head,
          prUrl,
        },
      };
    }
    if (PASSING_OR_BENIGN_CONCLUSIONS.has(conclusion) || commitState === "SUCCESS") {
      if (context.until === "checks") {
        if (context.canHydrate) {
          return { kind: "hydrate", eventType, head };
        }
        const skipped = SKIPPED_CONCLUSIONS.has(conclusion) ? 1 : 0;
        const passed = skipped === 0 ? 1 : 0;
        return {
          kind: "decision",
          decision: {
            outcome: "ready",
            reason:
              passed === 1
                ? "Check suite completed without failure."
                : `Check suite completed (${conclusion.toLowerCase()}).`,
            checks: { total: 1, passed, failed: 0, pending: 0, skipped },
            head,
            prUrl,
          },
        };
      }
      return { kind: "ignore", head };
    }
    if (context.canHydrate) {
      return { kind: "hydrate", eventType, head };
    }
    return { kind: "ignore", head };
  }

  // 8. Thin state.changed event without inline state fields can hydrate if --pr was given
  if (eventType === "com.github.pull_request.state.changed.v1" && context.canHydrate) {
    return { kind: "hydrate", eventType, head };
  }

  // 9. Suppress intermediate/non-actionable events (comment.created, draft, labels, etc.)
  return { kind: "ignore", head };
}

const OUTCOME_ERROR_CODE: Readonly<Record<Exclude<PrEventOutcome, "merged" | "ready">, string>> = {
  closed: "PR_EVENT_FILTER_CLOSED",
  checks_failed: "PR_EVENT_FILTER_CHECKS_FAILED",
  changes_requested: "PR_EVENT_FILTER_CHANGES_REQUESTED",
  review_submitted: "PR_EVENT_FILTER_REVIEW_SUBMITTED",
  conflict: "PR_EVENT_FILTER_CONFLICT",
  "head-changed": "PR_EVENT_FILTER_HEAD_CHANGED",
  ejected: "PR_EVENT_FILTER_EJECTED",
  timeout: "PR_EVENT_FILTER_TIMEOUT",
  eof: "PR_EVENT_FILTER_EOF",
};

export function actionForOutcome(
  outcome: PrEventOutcome,
  prUrl: string | null,
  mode: PrEventInputMode,
  until: PrEventUntil,
  head: string | null,
): string | undefined {
  const target = prUrl ?? "<pr-url>";
  switch (outcome) {
    case "merged":
    case "ready":
      return undefined;
    case "checks_failed":
      return `gh pr checks ${target}`;
    case "conflict":
      return `Resolve merge conflicts against the PR base branch and push (inspect base with gh pr view ${target} --json baseRefName,mergeStateStatus)`;
    case "changes_requested":
      return `gh pr view ${target} --comments`;
    case "review_submitted":
      return `gh pr view ${target} --comments`;
    case "ejected":
      return `gh pr view ${target} && gh pr checks ${target}`;
    case "head-changed":
      return prUrl !== null && head !== null && head !== ""
        ? `swarmready pr-event-filter --pr ${prUrl} --head ${head} --until ${until}`
        : `gh pr view ${target} --json headRefOid,commits`;
    case "closed":
      return `gh pr view ${target}`;
    case "timeout":
      return mode === "live" && prUrl !== null
        ? `swarmready pr-event-filter --pr ${prUrl} --until ${until} --timeout <longer-duration>`
        : `swarmready pr-event-filter --stdin --until ${until} --timeout <longer-duration>`;
    case "eof":
      return prUrl !== null
        ? `swarmready pr-event-filter --pr ${prUrl} --until ${until}`
        : `swarmready pr-event-filter --pr https://github.com/<owner>/<repo>/pull/<number> --until ${until}`;
  }
}

export function formatActionLine(action: string): string {
  const trimmed = action.trim();
  return /^action:/iu.test(trimmed) ? trimmed : `action: ${trimmed}`;
}

export function formatHumanSuccess(payload: PrEventPayload): string {
  const head = payload.head === null ? "unknown" : payload.head.slice(0, 12);
  const { passed, skipped, total } = payload.checks;
  const target = payload.pr ?? "stdin";
  return [
    payload.outcome,
    target,
    `head=${head}`,
    `checks=${passed + skipped}/${total}`,
    `reads=${payload.reads}`,
    `events=${payload.events_seen}`,
    `elapsed_ms=${payload.elapsed_ms}`,
  ].join(" ");
}

export function outcomeToToolResult(payload: PrEventPayload): ToolResult {
  if (payload.outcome === "merged" || payload.outcome === "ready") {
    return new ToolResult(payload, formatHumanSuccess(payload), null);
  }
  const code = OUTCOME_ERROR_CODE[payload.outcome];
  const rawAction = payload.action ?? `gh pr view ${payload.pr ?? "<pr-url>"}`;
  const actionLine = formatActionLine(rawAction);
  return new ToolResult(payload, null, new ToolError(code, payload.reason, actionLine), [], {
    stderr: [`${code} ${payload.reason}`, actionLine],
    exitCode: exitStatus(code),
  });
}

export function errorToToolResult(error: ToolError): ToolResult {
  const actionLine = formatActionLine(error.nextAction);
  const normalized = new ToolError(error.code, error.message, actionLine);
  return new ToolResult(null, null, normalized, [], {
    stderr: [`${error.code} ${error.message}`, actionLine],
    exitCode: exitStatus(error.code),
  });
}
