import { sanitizeLegacyLine, ToolError } from "../shared/output.ts";
import { execProgram, spawnLineProcess } from "../shared/process.ts";
import type {
  EventStreamStarter,
  MergeQueueEvent,
  PrCheckItem,
  PrReviewItem,
  PrSnapshot,
  PrStateReader,
  PrTarget,
} from "./types.ts";

const GRAPHQL_TIMEOUT_MS = 30_000;
const MAX_CHECK_PAGES = 5;
const MAX_ERROR_DETAIL_CHARS = 200;

export const PR_STATE_QUERY = `
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state
      isDraft
      headRefOid
      mergeable
      mergeStateStatus
      reviewDecision
      reviews(last: 5) {
        nodes {
          id
          state
          submittedAt
        }
      }
      mergeQueueEntry {
        state
      }
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              state
              contexts(first: 100) {
                pageInfo {
                  hasNextPage
                  endCursor
                }
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    startedAt
                    completedAt
                    checkSuite {
                      workflowRun {
                        event
                        workflow {
                          name
                        }
                      }
                    }
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                    createdAt
                  }
                }
              }
            }
          }
        }
      }
      timelineItems(
        last: 20,
        itemTypes: [
          ADDED_TO_MERGE_QUEUE_EVENT,
          REMOVED_FROM_MERGE_QUEUE_EVENT,
          HEAD_REF_FORCE_PUSHED_EVENT,
          PULL_REQUEST_COMMIT
        ]
      ) {
        nodes {
          __typename
          ... on AddedToMergeQueueEvent {
            createdAt
          }
          ... on RemovedFromMergeQueueEvent {
            createdAt
            reason
          }
          ... on HeadRefForcePushedEvent {
            createdAt
          }
        }
      }
    }
  }
}
`;

export const PR_CHECKS_PAGE_QUERY = `
query($owner: String!, $repo: String!, $number: Int!, $cursor: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100, after: $cursor) {
                pageInfo {
                  hasNextPage
                  endCursor
                }
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    startedAt
                    completedAt
                    checkSuite {
                      workflowRun {
                        event
                        workflow {
                          name
                        }
                      }
                    }
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                    createdAt
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
`;

export function sanitizeDetail(raw: string): string {
  const clean = sanitizeLegacyLine(raw).replaceAll(/\s+/gu, " ").trim();
  if (clean.length <= MAX_ERROR_DETAIL_CHARS) return clean;
  return clean.slice(0, MAX_ERROR_DETAIL_CHARS - 1) + "…";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseCheckNodes(nodes: unknown): PrCheckItem[] {
  if (!Array.isArray(nodes)) return [];
  const items: PrCheckItem[] = [];
  for (const raw of nodes) {
    const entry = asRecord(raw);
    if (entry === undefined) continue;
    const typename = asString(entry.__typename);
    if (typename === "CheckRun") {
      const checkSuite = asRecord(entry.checkSuite);
      const workflowRun = checkSuite === undefined ? undefined : asRecord(checkSuite.workflowRun);
      const workflow = workflowRun === undefined ? undefined : asRecord(workflowRun.workflow);
      items.push({
        kind: "check_run",
        name: asString(entry.name) ?? "unnamed-check",
        status: asString(entry.status),
        conclusion: asString(entry.conclusion),
        startedAt: asString(entry.startedAt),
        completedAt: asString(entry.completedAt),
        workflow: workflow === undefined ? null : asString(workflow.name),
        event: workflowRun === undefined ? null : asString(workflowRun.event),
      });
    } else if (typename === "StatusContext") {
      items.push({
        kind: "status_context",
        name: asString(entry.context) ?? "unnamed-status",
        state: asString(entry.state),
        targetUrl: asString(entry.targetUrl),
        createdAt: asString(entry.createdAt),
      });
    }
  }
  return items;
}

function parseReviewNodes(nodes: unknown): PrReviewItem[] {
  if (!Array.isArray(nodes)) return [];
  const items: PrReviewItem[] = [];
  for (const raw of nodes) {
    const entry = asRecord(raw);
    if (entry === undefined) continue;
    const id = asString(entry.id);
    const state = asString(entry.state);
    if (id === null || state === null) continue;
    items.push({
      id,
      state,
      submittedAt: asString(entry.submittedAt),
    });
  }
  return items;
}

function parseTimelineNodes(nodes: unknown): MergeQueueEvent[] {
  if (!Array.isArray(nodes)) return [];
  const events: MergeQueueEvent[] = [];
  for (const raw of nodes) {
    const entry = asRecord(raw);
    if (entry === undefined) continue;
    const typename = asString(entry.__typename);
    if (typename === "AddedToMergeQueueEvent") {
      events.push({ kind: "added", createdAt: asString(entry.createdAt) });
    } else if (typename === "RemovedFromMergeQueueEvent" || typename === "DequeuedEvent") {
      events.push({
        kind: "removed",
        reason: asString(entry.reason),
        createdAt: asString(entry.createdAt),
      });
    } else if (typename === "PullRequestCommit" || typename === "HeadRefForcePushedEvent") {
      events.push({ kind: "commit", createdAt: asString(entry.createdAt) });
    }
  }
  return events;
}

function extractFirstGraphqlError(payload: Record<string, unknown>): string | undefined {
  const errors = payload.errors;
  if (!Array.isArray(errors) || errors.length === 0) return undefined;
  const first = asRecord(errors[0]);
  const msg = first === undefined ? undefined : asString(first.message);
  return msg === null || msg === undefined || msg === "" ? undefined : sanitizeDetail(msg);
}

export interface ParsedPrPage {
  readonly snapshot: PrSnapshot;
  readonly commitOid: string | null;
  readonly nextCursor: string | null;
}

export function parseGraphqlPrResponse(rawJson: string, target: PrTarget): ParsedPrPage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new ToolError(
      "PR_EVENT_FILTER_READ_FAILED",
      "GitHub API returned invalid JSON while reading pull request state.",
      `action: gh auth status && gh pr view ${target.url}`,
    );
  }
  const root = asRecord(parsed);
  const data = root === undefined ? undefined : asRecord(root.data);
  const repository = data === undefined ? undefined : asRecord(data.repository);
  const pr = repository === undefined ? undefined : asRecord(repository.pullRequest);
  if (pr === undefined) {
    const gqlError = root === undefined ? undefined : extractFirstGraphqlError(root);
    const detail = gqlError !== undefined ? `: ${gqlError}` : "";
    throw new ToolError(
      "PR_EVENT_FILTER_NOT_FOUND",
      `Pull request was not found or is inaccessible${detail}.`,
      `action: gh pr view ${target.url}`,
    );
  }

  const state = asString(pr.state);
  const headRefOid = asString(pr.headRefOid);
  if (state === null || headRefOid === null || headRefOid === "") {
    throw new ToolError(
      "PR_EVENT_FILTER_READ_FAILED",
      "GitHub API response is missing required pull request state fields.",
      `action: gh pr view ${target.url}`,
    );
  }

  const commits = asRecord(pr.commits);
  const commitNodes = Array.isArray(commits?.nodes) ? commits.nodes : [];
  const lastCommitNode =
    commitNodes.length > 0 ? asRecord(commitNodes[commitNodes.length - 1]) : undefined;
  const commit = lastCommitNode === undefined ? undefined : asRecord(lastCommitNode.commit);
  const rollup = commit === undefined ? undefined : asRecord(commit.statusCheckRollup);
  const contexts = rollup === undefined ? undefined : asRecord(rollup.contexts);
  const pageInfo = contexts === undefined ? undefined : asRecord(contexts.pageInfo);
  const hasNextPage = pageInfo?.hasNextPage === true;
  const endCursor = hasNextPage ? asString(pageInfo.endCursor) : null;

  const timeline = asRecord(pr.timelineItems);
  const reviews = asRecord(pr.reviews);

  return {
    snapshot: {
      state,
      isDraft: pr.isDraft === true,
      headRefOid,
      mergeable: asString(pr.mergeable),
      mergeStateStatus: asString(pr.mergeStateStatus),
      reviewDecision: asString(pr.reviewDecision),
      reviews: parseReviewNodes(reviews?.nodes),
      inMergeQueue: pr.mergeQueueEntry !== null && pr.mergeQueueEntry !== undefined,
      rollupState: rollup === undefined ? null : asString(rollup.state),
      checks: parseCheckNodes(contexts?.nodes),
      checksTruncated: hasNextPage,
      mergeQueueEvents: parseTimelineNodes(timeline?.nodes),
    },
    commitOid: commit === undefined ? null : asString(commit.oid),
    nextCursor: endCursor,
  };
}

export function parseGraphqlChecksPage(rawJson: string): {
  readonly oid: string | null;
  readonly checks: readonly PrCheckItem[];
  readonly hasNextPage: boolean;
  readonly nextCursor: string | null;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { oid: null, checks: [], hasNextPage: true, nextCursor: null };
  }
  const root = asRecord(parsed);
  const data = root === undefined ? undefined : asRecord(root.data);
  const repository = data === undefined ? undefined : asRecord(data.repository);
  const pr = repository === undefined ? undefined : asRecord(repository.pullRequest);
  const commits = pr === undefined ? undefined : asRecord(pr.commits);
  const commitNodes = Array.isArray(commits?.nodes) ? commits.nodes : [];
  const lastCommitNode =
    commitNodes.length > 0 ? asRecord(commitNodes[commitNodes.length - 1]) : undefined;
  const commit = lastCommitNode === undefined ? undefined : asRecord(lastCommitNode.commit);
  const rollup = commit === undefined ? undefined : asRecord(commit.statusCheckRollup);
  const contexts = rollup === undefined ? undefined : asRecord(rollup.contexts);
  const pageInfo = contexts === undefined ? undefined : asRecord(contexts.pageInfo);
  const hasNextPage = pageInfo?.hasNextPage === true;
  return {
    oid: commit === undefined ? null : asString(commit.oid),
    checks: parseCheckNodes(contexts?.nodes),
    hasNextPage,
    nextCursor: hasNextPage ? asString(pageInfo.endCursor) : null,
  };
}

export type GhExec = (
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<{
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly errorCode: string | undefined;
  readonly errorMessage: string | undefined;
}>;

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export function createGhPrStateReader(
  execGh: GhExec = (args, timeoutMs, signal) =>
    execProgram("gh", args, timeoutMs, 4 * 1024 * 1024, signal),
): PrStateReader {
  return async (target: PrTarget, signal?: AbortSignal): Promise<PrSnapshot> => {
    // Use `-f` (raw string) for owner and repo so numeric/boolean-like names (e.g. `1234`, `true`)
    // are never coerced by gh's `-F` typed parser; use `-F` only for the integer PR number.
    const firstResult = await execGh(
      [
        "api",
        "graphql",
        "--hostname",
        "github.com",
        "-f",
        `owner=${target.owner}`,
        "-f",
        `repo=${target.repo}`,
        "-F",
        `number=${target.number}`,
        "-f",
        `query=${PR_STATE_QUERY}`,
      ],
      GRAPHQL_TIMEOUT_MS,
      signal,
    );
    if (firstResult.errorCode === "ABORT_ERR" || isAborted(signal)) {
      throw new ToolError(
        "PR_EVENT_FILTER_ABORTED",
        "Pull request state read was aborted.",
        `action: gh pr view ${target.url}`,
      );
    }
    if (firstResult.errorCode === "ENOENT") {
      throw new ToolError(
        "PR_EVENT_FILTER_GH_UNAVAILABLE",
        "GitHub CLI (gh) was not found on PATH.",
        "action: Install gh (>= 2.108.0) and run gh auth login, or pipe CloudEvents JSONL into swarmready pr-event-filter --stdin",
      );
    }
    if (firstResult.status !== 0) {
      const detail = sanitizeDetail(
        firstResult.stderr !== ""
          ? firstResult.stderr
          : (firstResult.errorMessage ?? "unknown error"),
      );
      throw new ToolError(
        "PR_EVENT_FILTER_READ_FAILED",
        `Failed to read pull request state: ${detail}.`,
        `action: gh auth status && gh pr view ${target.url}`,
      );
    }

    const firstPage = parseGraphqlPrResponse(firstResult.stdout, target);
    if (!firstPage.snapshot.checksTruncated || firstPage.nextCursor === null) {
      return firstPage.snapshot;
    }

    const expectedOid = (firstPage.commitOid ?? firstPage.snapshot.headRefOid).toLowerCase();
    const allChecks: PrCheckItem[] = [...firstPage.snapshot.checks];
    let cursor: string | null = firstPage.nextCursor;
    let truncated = true;
    let pageInvalid = false;

    for (let page = 1; page < MAX_CHECK_PAGES && cursor !== null; page += 1) {
      if (isAborted(signal)) {
        throw new ToolError(
          "PR_EVENT_FILTER_ABORTED",
          "Pull request state read was aborted.",
          `action: gh pr view ${target.url}`,
        );
      }
      const pageResult = await execGh(
        [
          "api",
          "graphql",
          "--hostname",
          "github.com",
          "-f",
          `owner=${target.owner}`,
          "-f",
          `repo=${target.repo}`,
          "-F",
          `number=${target.number}`,
          "-f",
          `cursor=${cursor}`,
          "-f",
          `query=${PR_CHECKS_PAGE_QUERY}`,
        ],
        GRAPHQL_TIMEOUT_MS,
        signal,
      );
      if (pageResult.errorCode === "ABORT_ERR" || isAborted(signal)) {
        throw new ToolError(
          "PR_EVENT_FILTER_ABORTED",
          "Pull request state read was aborted.",
          `action: gh pr view ${target.url}`,
        );
      }
      if (pageResult.status !== 0) {
        pageInvalid = true;
        break;
      }
      const next = parseGraphqlChecksPage(pageResult.stdout);
      // Verify the head commit did not change mid-pagination and that a promised page is not empty.
      if (
        next.oid === null ||
        next.oid.toLowerCase() !== expectedOid ||
        (next.checks.length === 0 && !next.hasNextPage)
      ) {
        pageInvalid = true;
        break;
      }
      for (const item of next.checks) allChecks.push(item);
      truncated = next.hasNextPage;
      cursor = next.nextCursor;
      if (!truncated) break;
    }

    if (pageInvalid) {
      return {
        ...firstPage.snapshot,
        checks: firstPage.snapshot.checks,
        checksTruncated: true,
      };
    }

    return {
      ...firstPage.snapshot,
      checks: allChecks,
      checksTruncated: truncated,
    };
  };
}

export function createGhEventStreamStarter(): EventStreamStarter {
  return (args, callbacks) => spawnLineProcess("gh", args, callbacks);
}
