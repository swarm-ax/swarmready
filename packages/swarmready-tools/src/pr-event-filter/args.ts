import { hasUserinfo } from "../shared/evidence-set.ts";
import { ToolError } from "../shared/output.ts";
import type { PrEventFilterOptions, PrEventUntil, PrTarget } from "./types.ts";

export const PR_EVENT_TYPES: readonly string[] = [
  "com.github.pull_request.review.submitted.v1",
  "com.github.pull_request.comment.created.v1",
  "com.github.pull_request.state.changed.v1",
  "com.github.pull_request.head.changed.v1",
  "com.github.pull_request.merge_conflict.v1",
  "com.github.pull_request.check_suite.status.changed.v1",
];

// Max signed 32-bit timer delay (~24.8 days), matching Node's setTimeout bound.
export const MAX_TIMEOUT_MS = 2_147_483_647;

const GITHUB_PR_URL_PATTERN =
  /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)\/pull\/([1-9]\d*)\/?$/u;
const NON_GITHUB_PR_URL_PATTERN =
  /^https:\/\/([A-Za-z0-9.-]+)\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)\/pull\/([1-9]\d*)\/?$/u;
const HEAD_SHA_PATTERN = /^[0-9a-f]{7,64}$/iu;
const INTEGER_SECONDS_PATTERN = /^[1-9]\d*$/u;
const DURATION_PART_PATTERN = /(\d+(?:\.\d+)?)(ms|s|m|h)/gu;
const DURATION_FULL_PATTERN = /^(?:\d+(?:\.\d+)?(?:ms|s|m|h))+$/u;

const UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};

function usageError(message: string, action: string): never {
  throw new ToolError("PR_EVENT_FILTER_USAGE", message, `action: ${action}`);
}

export function parsePrUrl(raw: string): PrTarget {
  if (raw === "" || hasUserinfo(raw)) {
    usageError(
      "Invalid --pr URL. Expected https://github.com/<owner>/<repo>/pull/<number> without credentials.",
      "swarmready pr-event-filter --pr https://github.com/<owner>/<repo>/pull/<number>",
    );
  }
  const match = GITHUB_PR_URL_PATTERN.exec(raw);
  if (match === null) {
    const otherHost = NON_GITHUB_PR_URL_PATTERN.exec(raw);
    if (otherHost !== null && (otherHost[1] ?? "").toLowerCase() !== "github.com") {
      throw new ToolError(
        "PR_EVENT_FILTER_UNSUPPORTED_HOST",
        "gh event listen only supports pull requests on github.com, not GitHub Enterprise Server or GHE.com.",
        "action: Pipe CloudEvents JSONL into swarmready pr-event-filter --stdin or inspect directly with gh pr view <pr-url>",
      );
    }
    usageError(
      "Invalid --pr URL. Expected https://github.com/<owner>/<repo>/pull/<number>.",
      "swarmready pr-event-filter --pr https://github.com/<owner>/<repo>/pull/<number>",
    );
  }
  const owner = match[1] ?? "";
  const repo = match[2] ?? "";
  const numberText = match[3] ?? "";
  const prNumber = Number(numberText);
  if (repo === "." || repo === ".." || !Number.isSafeInteger(prNumber) || prNumber < 1) {
    usageError(
      "Invalid --pr URL. Expected https://github.com/<owner>/<repo>/pull/<number>.",
      "swarmready pr-event-filter --pr https://github.com/<owner>/<repo>/pull/<number>",
    );
  }
  return {
    owner,
    repo,
    number: prNumber,
    url: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
  };
}

export function parseDuration(raw: string): { ms: number; ghArg: string } {
  if (INTEGER_SECONDS_PATTERN.test(raw)) {
    const seconds = Number(raw);
    const ms = seconds * 1_000;
    if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_TIMEOUT_MS) {
      usageError(
        "Invalid --timeout duration: exceeds maximum supported range.",
        "swarmready pr-event-filter --timeout 10m --pr https://github.com/<owner>/<repo>/pull/<number>",
      );
    }
    return { ms, ghArg: `${seconds}s` };
  }
  if (!DURATION_FULL_PATTERN.test(raw)) {
    usageError(
      "Invalid --timeout duration. Expected positive seconds or a duration such as 30s, 10m, or 1h.",
      "swarmready pr-event-filter --timeout 30s --pr https://github.com/<owner>/<repo>/pull/<number>",
    );
  }
  let totalMs = 0;
  for (const match of raw.matchAll(DURATION_PART_PATTERN)) {
    const amount = Number(match[1]);
    const unit = match[2] ?? "";
    const factor = UNIT_MS[unit];
    if (!Number.isFinite(amount) || factor === undefined) {
      usageError(
        "Invalid --timeout duration.",
        "swarmready pr-event-filter --timeout 30s --pr https://github.com/<owner>/<repo>/pull/<number>",
      );
    }
    totalMs += amount * factor;
  }
  const rounded = Math.ceil(totalMs);
  if (!Number.isFinite(rounded) || rounded < 1 || rounded > MAX_TIMEOUT_MS) {
    usageError(
      "Invalid --timeout duration: must be positive and within the supported range.",
      "swarmready pr-event-filter --timeout 10m --pr https://github.com/<owner>/<repo>/pull/<number>",
    );
  }
  return { ms: rounded, ghArg: raw };
}

// Match an expected commit SHA against the observed PR head SHA.
// Supports either an exact full SHA match or an unambiguous >=7-char prefix match.
export function headMatches(expected: string, actual: string): boolean {
  const want = expected.toLowerCase();
  const got = actual.toLowerCase();
  if (got === "" || want === "") return false;
  if (want === got) return true;
  return want.length < got.length && got.startsWith(want);
}

export function parsePrEventFilterArgs(args: readonly string[]): PrEventFilterOptions {
  let prRaw: string | undefined;
  let stdinFlag = false;
  let inputRaw: string | undefined;
  let until: PrEventUntil | undefined;
  let head: string | undefined;
  let timeoutRaw: string | undefined;
  let timeoutMs: number | undefined;

  for (let i = 0; i < args.length;) {
    const flag = args[i++];
    if (flag === undefined || !flag.startsWith("--") || flag === "--") {
      usageError("Unexpected argument to pr-event-filter.", "swarmready help pr-event-filter");
    }
    if (flag === "--stdin") {
      if (stdinFlag) {
        usageError("Duplicate --stdin option.", "swarmready pr-event-filter --stdin");
      }
      stdinFlag = true;
      continue;
    }
    const value = args[i++];
    if (value === undefined || value === "" || (value.startsWith("--") && value !== "-")) {
      usageError(`Missing value for ${flag}.`, "swarmready help pr-event-filter");
    }
    if (flag === "--pr") {
      if (prRaw !== undefined) {
        usageError("Duplicate --pr option.", "swarmready help pr-event-filter");
      }
      prRaw = value;
    } else if (flag === "--input") {
      if (inputRaw !== undefined) {
        usageError("Duplicate --input option.", "swarmready pr-event-filter --input -");
      }
      if (value !== "-") {
        usageError(
          "Invalid --input source. Only '-' (stdin JSONL) is supported.",
          "swarmready pr-event-filter --input -",
        );
      }
      inputRaw = value;
    } else if (flag === "--until") {
      if (until !== undefined) {
        usageError("Duplicate --until option.", "swarmready help pr-event-filter");
      }
      if (value !== "checks" && value !== "merged") {
        usageError(
          "Invalid --until value. Expected checks or merged.",
          "swarmready pr-event-filter --until checks --pr https://github.com/<owner>/<repo>/pull/<number>",
        );
      }
      until = value;
    } else if (flag === "--head") {
      if (head !== undefined) {
        usageError("Duplicate --head option.", "swarmready help pr-event-filter");
      }
      if (!HEAD_SHA_PATTERN.test(value)) {
        usageError(
          "Invalid --head SHA. Expected 7 to 64 hexadecimal characters.",
          "swarmready pr-event-filter --head <commit-sha> --pr https://github.com/<owner>/<repo>/pull/<number>",
        );
      }
      head = value.toLowerCase();
    } else if (flag === "--timeout") {
      if (timeoutRaw !== undefined) {
        usageError("Duplicate --timeout option.", "swarmready help pr-event-filter");
      }
      const parsed = parseDuration(value);
      timeoutMs = parsed.ms;
      timeoutRaw = parsed.ghArg;
    } else {
      usageError(`Unknown option ${flag}.`, "swarmready help pr-event-filter");
    }
  }

  if (stdinFlag && inputRaw !== undefined) {
    usageError("Cannot combine --stdin and --input -.", "swarmready pr-event-filter --stdin");
  }

  const useStdin = stdinFlag || inputRaw === "-";
  if (!useStdin && prRaw === undefined) {
    usageError(
      "Missing required --pr <url> (or --stdin / --input - for JSONL input).",
      "swarmready pr-event-filter --pr https://github.com/<owner>/<repo>/pull/<number>",
    );
  }

  const pr = prRaw === undefined ? undefined : parsePrUrl(prRaw);
  return {
    mode: useStdin ? "stdin" : "live",
    ...(pr === undefined ? {} : { pr }),
    until: until ?? "merged",
    ...(head === undefined ? {} : { head }),
    ...(timeoutMs === undefined ? {} : { timeoutMs, timeoutRaw }),
  };
}

export function buildListenArgs(pr: PrTarget, timeoutRaw?: string): string[] {
  const args = [
    "event",
    "listen",
    "--resource",
    pr.url,
    "--follow",
    "--event",
    PR_EVENT_TYPES.join(","),
  ];
  if (timeoutRaw !== undefined) {
    args.push("--timeout", timeoutRaw);
  }
  return args;
}
