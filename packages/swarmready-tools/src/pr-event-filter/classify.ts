import { hasUserinfo } from "../shared/evidence-set.ts";
import { exitStatus, sanitizeLegacyLine, ToolError, ToolResult } from "../shared/output.ts";
import { headMatches, nextTimeoutDuration } from "./args.ts";
import type {
  CheckBucket,
  CheckSummary,
  ClassificationDecision,
  PrCheckItem,
  PrEventFilterOptions,
  PrEventOutcome,
  PrEventPayload,
  PrEventUntil,
  PrReviewItem,
  PrSnapshot,
  PrTarget,
  StdinEventClassification,
} from "./types.ts";

export const EMPTY_CHECKS: CheckSummary = {
  total: 0,
  passed: 0,
  failed: 0,
  pending: 0,
  skipped: 0,
};

const EXAMPLE_PR_URL = "https://github.com/OWNER/REPO/pull/123";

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

function checkTimestampMs(item: PrCheckItem): number | null {
  const raw =
    item.kind === "check_run"
      ? (item.startedAt ?? item.completedAt ?? null)
      : (item.createdAt ?? null);
  if (raw === null || raw === "") return null;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? null : parsed;
}

// Keep only the latest run per (name, workflow, event) for CheckRuns and per context name for
// StatusContexts, matching `gh pr checks` (`eliminateDuplicates`). When either run lacks a
// timestamp, prefer an active/pending run over a completed run, and among completed runs prefer
// failure or dated entries over undated successes so an undated SUCCESS never masks a FAILURE.
export function eliminateDuplicateChecks(checks: readonly PrCheckItem[]): PrCheckItem[] {
  const latest = new Map<
    string,
    { item: PrCheckItem; ts: number | null; pending: boolean; failed: boolean }
  >();
  for (const item of checks) {
    const key =
      item.kind === "check_run"
        ? `check_run\0${item.name}\0${item.workflow ?? ""}\0${item.event ?? ""}`
        : `status_context\0${item.name}`;
    const ts = checkTimestampMs(item);
    const bucket = classifyCheckItem(item);
    const pending = bucket === "pending";
    const failed = bucket === "failed";
    const existing = latest.get(key);
    if (existing === undefined) {
      latest.set(key, { item, ts, pending, failed });
      continue;
    }
    if (ts !== null && existing.ts !== null) {
      if (ts >= existing.ts) latest.set(key, { item, ts, pending, failed });
    } else if (pending !== existing.pending) {
      if (pending) latest.set(key, { item, ts, pending, failed });
    } else if (failed !== existing.failed) {
      if (failed) latest.set(key, { item, ts, pending, failed });
    } else if (ts !== null && existing.ts === null) {
      latest.set(key, { item, ts, pending, failed });
    } else if (ts === null && existing.ts === null) {
      latest.set(key, { item, ts, pending, failed });
    }
  }
  const result: PrCheckItem[] = [];
  for (const entry of latest.values()) result.push(entry.item);
  return result;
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
  const deduped = eliminateDuplicateChecks(checks);
  let passed = 0;
  let failed = 0;
  let pending = 0;
  let skipped = 0;
  const failedNames: string[] = [];

  for (const item of deduped) {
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
    total: deduped.length,
    passed,
    failed,
    pending,
    skipped,
    ...(failedNames.length > 0 ? { failed_names: failedNames } : {}),
  };
}

// Inspect merge-queue timeline events in chronological order.
// A later commit push, re-queue, or removal with reason "merged" clears ejection so neither stale
// ejections nor a momentary OPEN/merged race trigger a false `ejected` outcome.
export function detectMergeQueueEjection(
  snapshot: PrSnapshot,
  wasInMergeQueue: boolean,
): string | null {
  if (snapshot.state.toUpperCase() !== "OPEN" || snapshot.inMergeQueue) return null;

  let activeEjection: string | null = null;
  let removedAsMerged = false;
  for (const event of snapshot.mergeQueueEvents) {
    if (event.kind === "added" || event.kind === "commit") {
      activeEjection = null;
      removedAsMerged = false;
    } else {
      const reason = (event.reason ?? "").trim();
      if (reason.toLowerCase() === "merged") {
        activeEjection = null;
        removedAsMerged = true;
      } else {
        activeEjection = reason !== "" ? sanitizeLabel(reason) : "removed-from-merge-queue";
        removedAsMerged = false;
      }
    }
  }
  if (activeEjection !== null) return activeEjection;
  if (removedAsMerged) return null;
  if (wasInMergeQueue) return "removed-from-merge-queue";
  return null;
}

function reviewTimestampMs(review: PrReviewItem): number {
  const raw = review.submittedAt ?? null;
  if (raw === null || raw === "") return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

function reviewActionPriority(state: string): number {
  const upper = state.toUpperCase();
  if (upper === "CHANGES_REQUESTED") return 3;
  if (upper === "COMMENTED") return 2;
  if (upper === "APPROVED") return 1;
  return 0;
}

function pickLatestReview(
  reviews: readonly PrReviewItem[],
  seenReviewIds?: ReadonlySet<string>,
): { readonly review: PrReviewItem; readonly isNew: boolean } | undefined {
  const submitted = reviews.filter((review) => review.state.toUpperCase() !== "PENDING");
  if (submitted.length === 0) return undefined;

  let bestNew: PrReviewItem | undefined;
  let bestNewPrio = -1;
  let bestNewTs = Number.NEGATIVE_INFINITY;
  let latestAny: PrReviewItem | undefined;
  let latestAnyTs = Number.NEGATIVE_INFINITY;

  for (const review of submitted) {
    const ts = reviewTimestampMs(review);
    if (latestAny === undefined || ts >= latestAnyTs) {
      latestAny = review;
      latestAnyTs = ts;
    }
    if (seenReviewIds !== undefined && !seenReviewIds.has(review.id)) {
      const prio = reviewActionPriority(review.state);
      if (
        bestNew === undefined ||
        prio > bestNewPrio ||
        (prio === bestNewPrio && ts >= bestNewTs)
      ) {
        bestNew = review;
        bestNewPrio = prio;
        bestNewTs = ts;
      }
    }
  }
  if (bestNew !== undefined) return { review: bestNew, isNew: true };
  if (latestAny !== undefined) return { review: latestAny, isNew: false };
  return undefined;
}

export interface ClassifyContext {
  readonly until: PrEventUntil;
  readonly expectedHead?: string | undefined;
  readonly wasInMergeQueue?: boolean | undefined;
  readonly reviewSubmittedEvent?: boolean | undefined;
  readonly reviewEventState?: string | null | undefined;
  readonly seenReviewIds?: ReadonlySet<string> | undefined;
}

// Return a terminal/actionable classification, or null when the PR is still in an
// intermediate non-actionable state and waiting should continue.
export function classifyPrState(
  snapshot: PrSnapshot,
  context: ClassifyContext,
): ClassificationDecision | null {
  const checks = summarizeChecks(snapshot.checks);
  const state = snapshot.state.toUpperCase();

  // Check expected head BEFORE emitting `merged`: a PR merged at commit B while watching commit A
  // must report `head-changed` rather than false-passing as `merged`.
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
  if (state === "MERGED") {
    return { outcome: "merged", reason: "Pull request merged.", checks };
  }
  if (state === "CLOSED") {
    return { outcome: "closed", reason: "Pull request closed without merging.", checks };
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

  // Only fall back to raw `rollupState` when check nodes are absent or truncated past pagination,
  // because GitHub's `rollupState` can still reflect a superseded failed attempt after a rerun.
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
    const hasUndatedCheck = snapshot.checks.some((item) => checkTimestampMs(item) === null);
    const hasPending =
      checks.pending > 0 ||
      snapshot.checksTruncated ||
      (hasUndatedCheck && PENDING_STATUS_STATES.has(rollupState));
    // Zero reported checks and truncated/mixed-commit pages keep waiting (bounded by --timeout)
    // rather than emitting `ready` on incomplete data.
    if (checks.total > 0 && !hasPending) {
      const reason =
        checks.passed > 0
          ? `All ${checks.total} checks completed without failure (${checks.passed} passed, ${checks.skipped} skipped/neutral).`
          : `All ${checks.total} checks completed without failure (${checks.skipped} skipped/neutral).`;
      return { outcome: "ready", reason, checks };
    }
  }

  // Resolve thin `review.submitted` CloudEvents (which carry only `data.api_url` and no `state`)
  // using the latest review from `snapshot.reviews` (preferring newly observed review IDs):
  // - CHANGES_REQUESTED -> `changes_requested`
  // - APPROVED under `--until merged` -> keep waiting (returns null)
  // - COMMENTED -> `review_submitted` (even if `reviewDecision` is already APPROVED)
  if (context.reviewSubmittedEvent === true) {
    const picked = pickLatestReview(snapshot.reviews ?? [], context.seenReviewIds);
    const resolvedState =
      picked !== undefined
        ? picked.review.state.toUpperCase()
        : (context.reviewEventState ?? "").toUpperCase();

    if (resolvedState === "CHANGES_REQUESTED") {
      return { outcome: "changes_requested", reason: "Reviewer requested changes.", checks };
    }
    if (resolvedState === "APPROVED") {
      if (context.until === "merged") return null;
      return {
        outcome: "review_submitted",
        reason: "Pull request review submitted (approved).",
        checks,
      };
    }
    if (resolvedState === "DISMISSED") {
      return null;
    }
    if (resolvedState === "COMMENTED") {
      return {
        outcome: "review_submitted",
        reason: "Pull request review submitted (commented).",
        checks,
      };
    }
    // Fallback when neither `snapshot.reviews` nor the CloudEvent provided a review state.
    if (context.until === "merged" && reviewDecision === "APPROVED") return null;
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

interface EventPrRef {
  readonly owner: string | null;
  readonly repo: string | null;
  readonly number: number;
  readonly url: string | null;
}

function parseEventPrUrl(value: unknown): EventPrRef | null {
  const text = asString(value);
  if (text === null || hasUserinfo(text)) return null;
  const web =
    /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/([1-9]\d*)(?:\/|$)/u.exec(
      text,
    );
  if (web !== null) {
    const owner = web[1] ?? "";
    const repo = web[2] ?? "";
    const number = Number(web[3]);
    if (Number.isSafeInteger(number) && number > 0) {
      return { owner, repo, number, url: `https://github.com/${owner}/${repo}/pull/${number}` };
    }
  }
  const api =
    /^https:\/\/api\.github\.com\/repos\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/(?:pulls|issues)\/([1-9]\d*)(?:\/|$)/u.exec(
      text,
    );
  if (api !== null) {
    const owner = api[1] ?? "";
    const repo = api[2] ?? "";
    const number = Number(api[3]);
    if (Number.isSafeInteger(number) && number > 0) {
      return { owner, repo, number, url: `https://github.com/${owner}/${repo}/pull/${number}` };
    }
  }
  return null;
}

function extractRepoOwnerName(
  raw: Record<string, unknown>,
  data: Record<string, unknown>,
): { readonly owner: string; readonly repo: string } | null {
  const repoObj = asRecord(data.repository) ?? asRecord(raw.repository);
  const fullName = asString(repoObj?.full_name);
  if (fullName === null) return null;
  const parts = fullName.split("/");
  if (parts.length !== 2 || parts[0] === "" || parts[1] === "") return null;
  return { owner: parts[0] ?? "", repo: parts[1] ?? "" };
}

function collectPullRequestListRefs(
  list: unknown,
  repoPair: { readonly owner: string; readonly repo: string } | null,
  out: EventPrRef[],
): void {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    const entry = asRecord(item);
    if (entry === undefined) continue;
    const fromUrl = parseEventPrUrl(entry.html_url) ?? parseEventPrUrl(entry.url);
    if (fromUrl !== null) {
      out.push(fromUrl);
      continue;
    }
    const num = typeof entry.number === "number" ? entry.number : Number.NaN;
    if (Number.isSafeInteger(num) && num > 0) {
      out.push({
        owner: repoPair?.owner ?? null,
        repo: repoPair?.repo ?? null,
        number: num,
        url:
          repoPair !== null
            ? `https://github.com/${repoPair.owner}/${repoPair.repo}/pull/${num}`
            : null,
      });
    }
  }
}

function extractEventPrRefs(
  raw: Record<string, unknown>,
  data: Record<string, unknown>,
  prObj: Record<string, unknown> | undefined,
  checkSuiteObj: Record<string, unknown> | undefined,
  checkRunObj: Record<string, unknown> | undefined,
): EventPrRef[] {
  const refs: EventPrRef[] = [];
  for (const candidate of [
    data.pr_url,
    data.html_url,
    prObj?.html_url,
    raw.subject,
    data.api_url,
    data.pull_request_url,
  ]) {
    const parsed = parseEventPrUrl(candidate);
    if (parsed !== null) refs.push(parsed);
  }

  const repoPair = extractRepoOwnerName(raw, data);
  const prNumRaw = prObj?.number ?? data.number;
  const prNum = typeof prNumRaw === "number" ? prNumRaw : Number.NaN;
  if (Number.isSafeInteger(prNum) && prNum > 0) {
    refs.push({
      owner: repoPair?.owner ?? null,
      repo: repoPair?.repo ?? null,
      number: prNum,
      url:
        repoPair !== null
          ? `https://github.com/${repoPair.owner}/${repoPair.repo}/pull/${prNum}`
          : null,
    });
  }

  collectPullRequestListRefs(checkSuiteObj?.pull_requests, repoPair, refs);
  collectPullRequestListRefs(checkRunObj?.pull_requests, repoPair, refs);
  collectPullRequestListRefs(data.pull_requests, repoPair, refs);
  return refs;
}

function matchesPrTarget(ref: EventPrRef, target: PrTarget): boolean {
  if (ref.number !== target.number) return false;
  if (ref.owner !== null && ref.owner.toLowerCase() !== target.owner.toLowerCase()) return false;
  if (ref.repo !== null && ref.repo.toLowerCase() !== target.repo.toLowerCase()) return false;
  return true;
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
  readonly expectedPr?: PrTarget | undefined;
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

  const eventPrRefs = extractEventPrRefs(raw, data, prObj, checkSuiteObj, checkRunObj);
  const matchedExpectedPr =
    context.expectedPr !== undefined &&
    eventPrRefs.some((ref) => matchesPrTarget(ref, context.expectedPr as PrTarget));
  if (context.expectedPr !== undefined && eventPrRefs.length > 0 && !matchedExpectedPr) {
    return { kind: "mismatch" };
  }

  const rawHead = extractHeadSha(data, prObj, checkSuiteObj, checkRunObj);
  // When `--pr` is configured, only trust an event's head SHA for head comparison or pinning
  // when the event explicitly names that PR (matching URL or pull_requests[]). An event naming
  // no PR (e.g. check_suite with `pull_requests: []`) must not cause false `head-changed` or pin.
  const head = context.expectedPr === undefined || matchedExpectedPr ? rawHead : null;
  const prUrl =
    (context.expectedPr !== undefined
      ? eventPrRefs.find((ref) => matchesPrTarget(ref, context.expectedPr as PrTarget))?.url
      : eventPrRefs.find((ref) => ref.url !== null)?.url) ?? null;

  const action = (asString(data.action) ?? asString(raw.action) ?? "").toLowerCase();
  const prState = (asString(data.state) ?? asString(prObj?.state) ?? "").toLowerCase();
  const merged =
    data.merged === true || prObj?.merged === true || prState === "merged" || action === "merged";

  // 1. Explicit head mismatch BEFORE emitting `merged`: a PR merged at commit B while watching
  // commit A must report `head-changed` rather than false-passing as `merged`.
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

  // 2. Terminal PR state: merged / closed.
  // When `--pr` is configured and the event carries no verifiable PR attribution, hydrate from
  // `--pr` instead of trusting an unattributed terminal event.
  const isClosedEvent =
    (eventType === "com.github.pull_request.state.changed.v1" ||
      eventType === "pull_request" ||
      eventType === "") &&
    (prState === "closed" || action === "closed");
  if (merged || isClosedEvent) {
    if (context.expectedPr !== undefined && !matchedExpectedPr && context.canHydrate) {
      return { kind: "hydrate", eventType, head: null };
    }
    if (merged) {
      if (context.expectedHead !== undefined && head === null) {
        if (context.canHydrate) return { kind: "hydrate", eventType, head: null };
        return {
          kind: "needs_pr",
          eventType: eventType !== "" ? eventType : "pull_request",
          prUrl,
        };
      }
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
    if (head === null) {
      if (context.canHydrate) return { kind: "hydrate", eventType, head };
      if (context.expectedHead !== undefined) {
        return { kind: "needs_pr", eventType, prUrl };
      }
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
    if (reviewState === "") {
      if (context.canHydrate) return { kind: "hydrate", eventType, reviewState: null, head };
      return { kind: "needs_pr", eventType, prUrl };
    }
    if (context.until === "merged" && reviewState === "APPROVED") {
      return { kind: "ignore", head };
    }
    return {
      kind: "decision",
      decision: {
        outcome: "review_submitted",
        reason: `Pull request review submitted (${reviewState.toLowerCase()}).`,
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
      // When `--pr` is configured, hydrate live checks so superseded/retried failures are
      // deduplicated consistently with live mode before emitting `checks_failed`.
      if (context.canHydrate) {
        return { kind: "hydrate", eventType, head };
      }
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
      // A single passing check_suite event cannot confirm all suites on a PR; only hydrate
      // full PR checks when `--until checks` and `--pr` are both provided.
      if (context.until === "checks" && context.canHydrate) {
        return { kind: "hydrate", eventType, head };
      }
      return { kind: "ignore", head };
    }
    if (context.canHydrate) {
      return { kind: "hydrate", eventType, head };
    }
    return { kind: "needs_pr", eventType, prUrl };
  }

  // 8. Thin state.changed event without inline state fields: hydrate with --pr or fail explicitly
  if (eventType === "com.github.pull_request.state.changed.v1" && prState === "" && action === "") {
    if (context.canHydrate) return { kind: "hydrate", eventType, head };
    return { kind: "needs_pr", eventType, prUrl };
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

export function formatRetryCommand(
  options: PrEventFilterOptions,
  overrides: {
    readonly prUrl?: string | null | undefined;
    readonly head?: string | null | undefined;
    readonly timeoutRaw?: string | undefined;
    readonly forceLive?: boolean | undefined;
  } = {},
): string {
  const parts = ["swarmready", "pr-event-filter"];
  const useStdin = options.mode === "stdin" && overrides.forceLive !== true;
  if (useStdin) parts.push("--stdin");
  const prUrl = overrides.prUrl ?? options.pr?.url ?? null;
  if (prUrl !== null) {
    parts.push("--pr", prUrl);
  } else if (!useStdin) {
    parts.push("--pr", EXAMPLE_PR_URL);
  }
  parts.push("--until", options.until);
  const head = overrides.head !== undefined ? overrides.head : options.head;
  if (head !== undefined && head !== null && head !== "") {
    parts.push("--head", head);
  }
  const timeoutRaw = overrides.timeoutRaw ?? options.timeoutRaw;
  if (timeoutRaw !== undefined) {
    parts.push("--timeout", timeoutRaw);
  }
  return parts.join(" ");
}

export function actionForOutcome(
  outcome: PrEventOutcome,
  options: PrEventFilterOptions,
  prUrl: string | null,
  head: string | null,
  pinnedHead?: string,
): string | undefined {
  const target = prUrl ?? EXAMPLE_PR_URL;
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
        ? formatRetryCommand(options, { prUrl, head })
        : `gh pr view ${target} --json headRefOid,commits`;
    case "closed":
      return `gh pr view ${target}`;
    case "timeout":
      return formatRetryCommand(options, {
        prUrl,
        head: options.head ?? pinnedHead ?? head,
        timeoutRaw: nextTimeoutDuration(options.timeoutMs),
      });
    case "eof":
      return formatRetryCommand(options, {
        prUrl: prUrl ?? EXAMPLE_PR_URL,
        head: options.head ?? pinnedHead ?? head,
        forceLive: true,
      });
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
  const rawAction = payload.action ?? `gh pr view ${payload.pr ?? EXAMPLE_PR_URL}`;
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
