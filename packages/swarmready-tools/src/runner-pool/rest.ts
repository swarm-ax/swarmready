import { ToolError } from "../shared/output.ts";
import { parseRunnerPoolConfig } from "./config.ts";
import type {
  PoolReadFailureReason,
  PoolSnapshot,
  RepoReadFailure,
  RunnerPoolConfig,
} from "./types.ts";

export interface MeasureRunnerPoolOptions {
  selfRepo: string;
  token?: string;
  apiBaseUrl?: string;
  allowUnauthenticated?: boolean;
  excludeJobId?: number;
  excludeJobName?: string;
  excludeRunId?: number;
  excludeSelfSlot?: boolean;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
}

function apiRoot(value: string) {
  if (URL.canParse(value)) {
    const url = new URL(value);
    const local =
      url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    if (
      (url.protocol === "https:" || local) &&
      !url.username &&
      !url.password &&
      !url.href.includes("?") &&
      !url.href.includes("#")
    )
      return url.href.replace(/\/+$/u, "");
  }
  throw new ToolError(
    "RUNNER_POOL_USAGE",
    "Invalid API URL.",
    "action: Set apiBaseUrl to an HTTPS endpoint without credentials, query or fragment.",
  );
}

function httpReason({ status, headers }: Response): PoolReadFailureReason {
  if (
    status === 403 &&
    (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after"))
  )
    return "rate-limited";
  if (status === 401 || status === 403 || status === 404 || status === 429) return `http-${status}`;
  return status >= 500 ? "http-5xx" : "http-error";
}

type Row = { id: number; status?: string; name?: string };
async function readPage(response: Response, phase: "runs" | "jobs") {
  const reader = response.body?.getReader();
  if (!reader) return "invalid-json";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let complete = false;
  let bytes = 0;
  let text = "";
  try {
    let chunk = await reader.read();
    while (!chunk.done) {
      bytes += chunk.value.byteLength;
      if (bytes > 8 * 1024 * 1024) return "response-too-large";
      try {
        text += decoder.decode(chunk.value, { stream: true });
      } catch {
        return "invalid-json";
      }
      chunk = await reader.read();
    }
    complete = true;
  } finally {
    if (!complete) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  try {
    // Keep JSON.parse untyped so native decoding does not require both page schemas.
    const payload: unknown = JSON.parse(text + decoder.decode());
    if (payload === null || typeof payload !== "object" || Array.isArray(payload))
      return "invalid-json";
    const page = payload as { workflow_runs?: unknown; jobs?: unknown; total_count?: unknown };
    const rows = phase === "runs" ? page.workflow_runs : page.jobs;
    const total = page.total_count;
    if (
      !Array.isArray(rows) ||
      typeof total !== "number" ||
      !Number.isSafeInteger(total) ||
      total < rows.length ||
      (rows as Row[]).some(
        (row) =>
          !Number.isSafeInteger(row.id) ||
          row.id < 1 ||
          (phase === "jobs" && typeof row.status !== "string"),
      )
    )
      return "invalid-json";
    return { total, rows: rows as Row[] };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return "invalid-json";
    throw error;
  }
}

function isAsciiSpace(ch: string): boolean {
  return ch === " " || ch === "\t";
}

function isTokenChar(ch: string): boolean {
  if (ch.length !== 1) return false;
  const code = ch.charCodeAt(0);
  if (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a)
  )
    return true;
  return "!#$%&'*+-.^_`|~".includes(ch);
}

// RFC 8288 Link parser for rel="next". Fails closed (returns true) on malformed headers.
function hasNextLink(header: string | null): boolean {
  if (header === null) return false;
  const len = header.length;
  let i = 0;
  while (i < len) {
    while (i < len && (isAsciiSpace(header.charAt(i)) || header.charAt(i) === ",")) i++;
    if (i >= len) return false;
    if (header.charAt(i) !== "<") return true;
    const close = header.indexOf(">", i + 1);
    if (close === -1) return true;
    if (header.slice(i + 1, close).includes("<")) return true;
    i = close + 1;
    while (i < len) {
      while (i < len && isAsciiSpace(header.charAt(i))) i++;
      if (i >= len) return false;
      const sep = header.charAt(i);
      if (sep === ",") {
        i++;
        break;
      }
      if (sep !== ";") return true;
      i++;
      while (i < len && isAsciiSpace(header.charAt(i))) i++;
      const nameStart = i;
      while (i < len && isTokenChar(header.charAt(i))) i++;
      if (i === nameStart) return true;
      const name = header.slice(nameStart, i).toLowerCase();
      while (i < len && isAsciiSpace(header.charAt(i))) i++;
      if (i >= len || header.charAt(i) === ";" || header.charAt(i) === ",") {
        if (name === "rel") return true;
        continue;
      }
      if (header.charAt(i) !== "=") return true;
      i++;
      while (i < len && isAsciiSpace(header.charAt(i))) i++;
      if (i >= len || header.charAt(i) === ";" || header.charAt(i) === ",") return true;
      let value = "";
      if (header.charAt(i) === '"') {
        i++;
        while (i < len && header.charAt(i) !== '"') {
          if (header.charAt(i) === "\\") {
            i++;
            if (i >= len) return true;
          }
          value += header.charAt(i);
          i++;
        }
        if (i >= len) return true;
        i++;
        while (i < len && isAsciiSpace(header.charAt(i))) i++;
        if (i < len && header.charAt(i) !== ";" && header.charAt(i) !== ",") return true;
      } else {
        const valueStart = i;
        while (i < len && isTokenChar(header.charAt(i))) i++;
        if (i === valueStart) return true;
        value = header.slice(valueStart, i);
        while (i < len && isAsciiSpace(header.charAt(i))) i++;
        if (i < len && header.charAt(i) !== ";" && header.charAt(i) !== ",") return true;
      }
      if (name === "rel") {
        const trimmed = value.trim();
        if (trimmed === "") return true;
        for (const token of trimmed.split(/\s+/u)) {
          const rel = token.toLowerCase();
          if (rel === "next" || !/^[a-z][a-z0-9.-]*$/u.test(rel)) return true;
        }
      }
    }
  }
  return false;
}

function exclude(job: Row, run: number, options: MeasureRunnerPoolOptions) {
  if (options.excludeJobId !== undefined) return job.id === options.excludeJobId;
  if (run !== options.excludeRunId) return false;
  if (options.excludeJobName !== undefined) return job.name === options.excludeJobName;
  return options.excludeSelfSlot !== false && job.status === "in_progress";
}

export async function measureRunnerPool(
  input: RunnerPoolConfig,
  options: MeasureRunnerPoolOptions,
): Promise<PoolSnapshot> {
  const config = parseRunnerPoolConfig(input);
  const now = options.now ?? Date.now;
  const start = now();
  const root = apiRoot(
    options.apiBaseUrl ?? ((process.env.GITHUB_API_URL ?? "") || "https://api.github.com"),
  );
  const token = options.token?.trim() ?? "";
  const missingToken = token === "" && options.allowUnauthenticated !== true;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = "Bearer " + token;
  const selfKey = options.selfRepo.toLowerCase();
  const runsPerPage = Math.max(30, config.maxRunsPerRepo);
  let restCalls = 0;
  const tasks: (() => Promise<void>)[] = [];
  const repos = config.repos.map(({ repo }) => {
    const stats = {
      repo,
      inProgress: 0,
      queued: 0,
      sampledRuns: 0,
      omittedRuns: 0,
      truncated: false,
      failure: null as RepoReadFailure | null,
    };
    const ids = new Set<number>();
    let pending = 2;
    let unseenRuns = 0;
    let stopped = false;
    let excluded = false;

    function enqueue(path: string, run?: number) {
      const phase = run === undefined ? "runs" : "jobs";
      function fail(reason: PoolReadFailureReason, httpStatus: number | null = null) {
        if (reason === "runs-truncated" || reason === "jobs-truncated") stats.truncated = true;
        else stopped = true;
        stats.failure ??= { repo, phase, reason, httpStatus };
      }
      tasks.push(async () => {
        if (stopped) return;
        if (missingToken) return fail("missing-token");
        const requested = now();
        const remaining = start + config.totalTimeoutMs - requested;
        if (remaining <= 0) return fail("total-timeout");
        const timeout = Math.min(config.requestTimeoutMs, remaining);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        const timeoutReason = timeout === remaining ? "total-timeout" : "request-timeout";
        try {
          restCalls++;
          const response = await (options.fetch ?? fetch)(
            root + "/repos/" + repo + "/actions/runs" + path,
            { headers, redirect: "error", signal: controller.signal },
          );
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            return fail(httpReason(response), response.status);
          }
          const page = await readPage(response, phase);
          if (controller.signal.aborted || now() >= requested + timeout) return fail(timeoutReason);
          if (typeof page === "string") return fail(page);
          if (run === undefined) {
            // GitHub's total_count can transiently overcount on a short final page.
            const nextPage = hasNextLink(response.headers.get("link"));
            if (nextPage) unseenRuns += Math.max(1, page.total - page.rows.length);
            else if (page.rows.length >= runsPerPage) unseenRuns += page.total - page.rows.length;
            for (const row of page.rows) ids.add(row.id);
            if (--pending === 0) {
              const sampled = Array.from(ids)
                .sort((a, b) => b - a)
                .slice(0, config.maxRunsPerRepo);
              stats.sampledRuns = sampled.length;
              stats.omittedRuns = unseenRuns + ids.size - sampled.length;
              if (stats.omittedRuns > 0) fail("runs-truncated");
              for (const id of sampled) enqueue("/" + id + "/jobs?filter=latest&per_page=100", id);
            }
          } else {
            if (page.total > page.rows.length || page.total > 100) fail("jobs-truncated");
            for (const job of page.rows.slice(0, 100)) {
              if (job.status !== "in_progress" && job.status !== "queued") continue;
              if (repo.toLowerCase() === selfKey && !excluded && exclude(job, run, options)) {
                excluded = true;
                continue;
              }
              if (job.status === "queued") stats.queued++;
              else stats.inProgress++;
            }
          }
        } catch {
          fail(controller.signal.aborted ? timeoutReason : "network-error");
        } finally {
          clearTimeout(timer);
          controller.abort();
        }
      });
    }
    for (const status of ["in_progress", "queued"])
      enqueue("?status=" + status + "&per_page=" + runsPerPage);
    return stats;
  });
  const self = repos.find((entry) => entry.repo.toLowerCase() === selfKey);
  if (!self)
    throw new ToolError(
      "RUNNER_POOL_CONFIG",
      "Unknown repository.",
      "action: Set selfRepo to a configured repos[].repo.",
    );
  // A run page can add jobs after other workers have exhausted the initial queue.
  await new Promise<void>((resolve, reject) => {
    let next = 0;
    let active = 0;
    function dispatch() {
      while (active < config.maxConcurrency && next < tasks.length) {
        const task = tasks[next++];
        if (!task) continue;
        active++;
        void task().then(() => {
          active--;
          dispatch();
        }, reject);
      }
      if (active === 0) resolve();
    }
    dispatch();
  });
  const demands = repos.map((stats) => ({
    ...stats,
    demand: stats.inProgress + stats.queued,
    ok: !stats.failure,
  }));

  const peers = demands.filter((entry) => entry.repo !== self.repo);
  const failedPeers = peers.flatMap((entry) => (entry.failure ? [entry.failure] : []));
  const peerInProgress = peers.reduce((sum, p) => sum + p.inProgress, 0);
  const peerQueued = peers.reduce((sum, p) => sum + p.queued, 0);
  return {
    selfRepo: self.repo,
    selfReadOk: !self.failure,
    peerReadOk: failedPeers.length === 0 && !missingToken,
    ownInProgress: self.inProgress,
    ownQueued: self.queued,
    ownDemand: self.inProgress + self.queued,
    peerInProgress,
    peerQueued,
    peerDemand: peerInProgress + peerQueued,
    repos: demands,
    failedPeers,
    selfFailure: self.failure,
    restCalls,
    elapsedMs: now() - start,
  };
}
