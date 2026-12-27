import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { classifyFailure, parseSignatures } from "./classifier.ts";
import type { FailureClass, FailureSignature, JobStep } from "./classifier.ts";

interface Run {
  readonly id: number;
  readonly workflow_id: number;
  readonly run_number: number;
  readonly created_at: string;
  readonly run_attempt: number;
  readonly status: string;
  readonly conclusion: string | null;
  readonly path: string;
  readonly event: string;
  readonly head_branch: string | null;
  readonly head_sha: string;
  readonly head_repository: { readonly full_name: string } | null;
  readonly pull_requests?: readonly { readonly number: number }[];
}

interface PullRequest {
  readonly state: string;
  readonly head: {
    readonly ref: string;
    readonly sha: string;
    readonly repo: { readonly full_name: string } | null;
  };
}

interface Job {
  readonly id: number;
  readonly steps?: readonly JobStep[];
  readonly status: string;
  readonly conclusion: string | null;
}

interface Issue {
  readonly body: string | null;
  readonly pull_request?: object;
}

interface RecoveryOptions {
  readonly runId: number;
  readonly repository: string;
  readonly defaultBranch: string;
  readonly workflowPaths: readonly string[];
  readonly signatures?: readonly FailureSignature[];
  readonly retryClasses?: readonly FailureClass[];
}

type Request = (path: string, data?: object) => Promise<Response>;
type DownloadLog = (jobId: number, maxBytes: number) => Promise<Uint8Array | null>;

const pageSize = 100;
const sampleBytes = 16 * 1024 * 1024;
const issueLimit = 10;
const transientClasses = ["infrastructure", "environment", "intermittent-test"] as const;

async function readJson<T>(request: Request, path: string): Promise<T> {
  const response = await request(path);
  return (await response.json()) as T;
}

async function failedJobs(request: Request, run: string): Promise<Job[] | null> {
  const jobs = new Map<number, Job>();
  for (let page = 1; ; page++) {
    const { jobs: batch, total_count: totalCount } = await readJson<{
      jobs: Job[];
      total_count: number;
    }>(request, `${run}/attempts/1/jobs?per_page=${pageSize}&page=${page}`);
    for (const job of batch) {
      if (!Number.isSafeInteger(job.id) || job.status !== "completed" || jobs.has(job.id))
        return null;
      jobs.set(job.id, job);
    }
    if (jobs.size === totalCount) break;
    if (batch.length < pageSize || jobs.size > totalCount) return null;
  }
  return [...jobs.values()].filter(
    ({ conclusion }) => conclusion === "failure" || conclusion === "timed_out",
  );
}

async function collectLogs(
  request: Request,
  run: string,
  download: DownloadLog,
): Promise<{ logs: string[]; jobSteps: (readonly JobStep[])[] } | null> {
  const jobs = await failedJobs(request, run);
  if (jobs === null) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const logs = [];
  const jobSteps: (readonly JobStep[])[] = [];
  let remaining = sampleBytes;
  for (const job of jobs) {
    if (!Array.isArray(job.steps) || job.steps.length === 0) return null;
    try {
      const bytes = await download(job.id, remaining);
      if (bytes === null || bytes.length > remaining) return null;
      remaining -= bytes.length;
      logs.push(decoder.decode(bytes));
      jobSteps.push(job.steps);
    } catch {
      return null;
    }
  }
  return { logs, jobSteps };
}

async function reportTests(
  request: Request,
  testIds: readonly string[],
  runId: number,
): Promise<void> {
  const reports = new Map(
    testIds.slice(0, issueLimit).map((id) => {
      const hash = createHash("sha256").update(id).digest("hex");
      return [`<!-- swarmready-ci-test:${hash} -->`, id];
    }),
  );
  for (let page = 1; reports.size > 0; page++) {
    const issues = await readJson<Issue[]>(
      request,
      `/issues?state=open&per_page=${pageSize}&page=${page}`,
    );
    for (const issue of issues) {
      if (issue.pull_request !== undefined) continue;
      const lines = issue.body?.split(/\r?\n/u) ?? [];
      for (const marker of reports.keys()) {
        if (lines.includes(marker)) reports.delete(marker);
      }
    }
    if (issues.length < pageSize) break;
  }
  for (const [marker, id] of Array.from(reports)) {
    await request("/issues", {
      title: `Flaky test: ${id}`,
      body: `${marker}\n\nThe test runner reported intermittent behavior for \`${id}\` in Actions run ${runId}. Check that run's test output for details.`,
    });
  }
}

function isFirstFailure(run: Run, options: RecoveryOptions): boolean {
  return (
    run.id === options.runId &&
    run.run_attempt === 1 &&
    run.status === "completed" &&
    run.conclusion === "failure" &&
    // Runs from forks carry attacker-controlled logs; never spend write access on them.
    run.head_repository?.full_name === options.repository &&
    options.workflowPaths.includes(run.path)
  );
}

const commitSha = /^[0-9a-f]{40}$/u;

async function headSkipReason(run: Run, branch: string, request: Request): Promise<string | null> {
  if (run.event === "pull_request") {
    const pr = run.pull_requests?.length === 1 ? run.pull_requests[0]?.number : undefined;
    if (pr === undefined || !Number.isSafeInteger(pr) || pr < 1) {
      return "the run has no unique pull request association";
    }
    const { state, head } = await readJson<PullRequest>(request, `/pulls/${pr}`);
    if (state !== "open") return `PR #${pr} is closed`;
    if (
      head.ref !== branch ||
      head.repo?.full_name !== run.head_repository?.full_name ||
      !commitSha.test(head.sha)
    ) {
      return `the head of PR #${pr} could not be verified`;
    }
    return head.sha === run.head_sha ? null : `PR #${pr} now has head ${head.sha}`;
  }
  if (run.event === "push" || run.event === "merge_group") {
    const { commit } = await readJson<{ commit: { sha: string } }>(
      request,
      `/branches/${encodeURIComponent(branch)}`,
    );
    if (!commitSha.test(commit.sha)) return "the current branch head could not be verified";
    return commit.sha === run.head_sha ? null : `the branch now has head ${commit.sha}`;
  }
  if (run.event === "schedule" || run.event === "workflow_dispatch") return null;
  return "the run was triggered by an unsupported event";
}

async function freshnessSkipReason(run: Run, request: Request): Promise<string | null> {
  const branch = run.head_branch;
  if (
    typeof branch !== "string" ||
    branch === "" ||
    !commitSha.test(run.head_sha) ||
    !Number.isSafeInteger(run.workflow_id) ||
    run.workflow_id < 1 ||
    !Number.isSafeInteger(run.run_number) ||
    run.run_number < 1 ||
    !Number.isFinite(Date.parse(run.created_at))
  ) {
    return "the run has incomplete head or workflow metadata";
  }
  try {
    const headReason = await headSkipReason(run, branch, request);
    if (headReason !== null) return headReason;

    // Include runs created in the same second and use the workflow's monotonic run number.
    const query = new URLSearchParams({
      branch,
      created: `>=${run.created_at}`,
      per_page: String(pageSize),
    });
    let sawCurrent = false;
    // GitHub caps filtered workflow run listings at 1,000 results.
    for (let page = 1; page <= 10; page++) {
      const { workflow_runs: batch, total_count: totalCount } = await readJson<{
        workflow_runs: Run[];
        total_count: number;
      }>(request, `/actions/workflows/${run.workflow_id}/runs?${query}&page=${page}`);
      for (const candidate of batch) {
        if (
          candidate.head_branch !== branch ||
          candidate.head_repository?.full_name !== run.head_repository?.full_name
        )
          continue;
        if (candidate.id === run.id) sawCurrent = true;
        if (candidate.run_number > run.run_number && Number.isSafeInteger(candidate.id)) {
          return `newer workflow run ${candidate.id} exists on the same head branch`;
        }
      }
      if (batch.length + (page - 1) * pageSize === totalCount && totalCount < 1000 && sawCurrent) {
        return null;
      }
      if (batch.length < pageSize) break;
    }
  } catch {
    return "the current head or newer workflow runs could not be verified";
  }
  return "the workflow run listing was incomplete";
}

export async function recover(
  options: RecoveryOptions,
  request: Request,
  download: DownloadLog,
  summarize: (line: string) => void,
): Promise<void> {
  const path = `/actions/runs/${options.runId}`;
  const run = await readJson<Run>(request, path);
  if (!isFirstFailure(run, options)) return;

  const sample = await collectLogs(request, path, download);
  const result = classifyFailure(
    sample === null ? { complete: false, logs: [] } : { complete: true, ...sample },
    options.signatures,
  );
  if (
    result.classification === "functional-defect" ||
    !(options.retryClasses ?? transientClasses).includes(result.classification)
  ) {
    summarize(result.summary);
    return;
  }

  const current = await readJson<Run>(request, path);
  if (!isFirstFailure(current, options)) {
    summarize(result.summary);
    return;
  }
  const skipReason = await freshnessSkipReason(current, request);
  if (skipReason !== null) {
    summarize(`Skipped CI recovery for run ${current.id}: ${skipReason}.`);
    return;
  }
  summarize(result.summary);
  await request(`${path}/rerun-failed-jobs`, {});
  if (
    result.classification === "intermittent-test" &&
    current.event === "push" &&
    current.head_branch === options.defaultBranch &&
    current.head_repository?.full_name === options.repository
  ) {
    await reportTests(request, result.testIds, options.runId);
  }
}

async function readBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  if (response.body === null) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) return null;
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

async function main(): Promise<void> {
  const {
    GITHUB_API_URL,
    GITHUB_EVENT_PATH,
    GITHUB_REPOSITORY,
    GH_TOKEN,
    SWARMREADY_CI_WORKFLOW_PATHS,
    SWARMREADY_CI_RETRY_CLASSES,
  } = process.env;
  if (
    GITHUB_API_URL === undefined ||
    GITHUB_API_URL === "" ||
    GITHUB_EVENT_PATH === undefined ||
    GITHUB_EVENT_PATH === "" ||
    GITHUB_REPOSITORY === undefined ||
    GITHUB_REPOSITORY === "" ||
    GH_TOKEN === undefined ||
    GH_TOKEN === "" ||
    SWARMREADY_CI_WORKFLOW_PATHS === undefined ||
    SWARMREADY_CI_WORKFLOW_PATHS === ""
  ) {
    throw new Error(
      "Run the recovery adapter from the CI recovery workflow template with its environment configured.",
    );
  }
  const event = JSON.parse(await readFile(GITHUB_EVENT_PATH, "utf8")) as {
    action: string;
    repository: { default_branch: string };
    workflow_run: Run;
  };
  if (
    event.action !== "completed" ||
    event.workflow_run.run_attempt !== 1 ||
    event.workflow_run.conclusion !== "failure"
  )
    return;
  if (!Number.isSafeInteger(event.workflow_run.id) || event.workflow_run.id < 1) {
    throw new Error("Use a workflow_run completion event with a valid run ID.");
  }
  const request: Request = async (path, data) => {
    const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}${path}`, {
      method: data === undefined ? "GET" : "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${GH_TOKEN}`,
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok && !(path.endsWith("/logs") && response.status === 302)) {
      await response.body?.cancel();
      throw new Error(
        `GitHub API returned HTTP ${response.status}. Check run access and the template permissions.`,
      );
    }
    return response;
  };
  const download: DownloadLog = async (jobId, maxBytes) => {
    const response = await request(`/actions/jobs/${jobId}/logs`);
    if (response.status === 200) return readBytes(response, maxBytes);
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (location === null || new URL(location).protocol !== "https:") return null;
    const log = await fetch(location, { redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (log.status === 200) return readBytes(log, maxBytes);
    await log.body?.cancel();
    return null;
  };
  const signaturePath = process.argv[2];
  const signatures =
    signaturePath === undefined
      ? []
      : parseSignatures(JSON.parse(await readFile(signaturePath, "utf8")) as unknown);
  const configuredClasses = SWARMREADY_CI_RETRY_CLASSES?.split(",").map((name) => name.trim());
  const retryClasses =
    configuredClasses === undefined
      ? transientClasses
      : transientClasses.filter((name) => configuredClasses.includes(name));
  if (configuredClasses !== undefined && new Set(configuredClasses).size !== retryClasses.length) {
    throw new Error(
      "Set SWARMREADY_CI_RETRY_CLASSES to a comma-separated list of supported transient classes.",
    );
  }
  await recover(
    {
      runId: event.workflow_run.id,
      repository: GITHUB_REPOSITORY,
      defaultBranch: event.repository.default_branch,
      workflowPaths: SWARMREADY_CI_WORKFLOW_PATHS.split(",").map((path) => path.trim()),
      signatures,
      retryClasses,
    },
    request,
    download,
    console.log,
  );
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    console.error(
      `${String(error).replaceAll(/\s+/gu, " ")} Run from the trusted recovery workflow or check its job log.`,
    );
    process.exitCode = 1;
  });
}
