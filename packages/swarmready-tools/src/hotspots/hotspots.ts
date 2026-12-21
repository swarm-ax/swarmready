import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { spawnGitSync } from "../shared/git.ts";
import { ToolError, ToolResult } from "../shared/output.ts";

const options = {
  ref: { type: "string" },
  limit: { type: "string", default: "100" },
  "interval-hours": { type: "string", default: "48" },
  "min-touches": { type: "string", default: "4" },
  blocking: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

const usage =
  "Usage: swarmready-hotspots [--ref <local-ref>] [--limit <commits>] [--interval-hours <hours>] [--min-touches <count>] [--blocking]";
const defaultsNote =
  "Defaults: 100 first-parent commits, a 48-hour interval, and at least 4 touches. --blocking exits 1 on findings.";

const secondsPerHour = 60 * 60;
const maxGitBuffer = 128 * 1024 * 1024;

export interface HotspotFinding {
  path: string;
  count: number;
  intervalHours: number;
  message: string;
}

class HotspotFailure extends Error {
  readonly code: string;
  readonly nextAction: string;
  constructor(
    code: string,
    message: string,
    nextAction = "Run swarmready-hotspots --help for options.",
  ) {
    super(message);
    this.code = code;
    this.nextAction = nextAction;
  }
}

function positiveInteger(value: string, option: string, scale = 1): number {
  const number = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number * scale) || number < 1) {
    throw new HotspotFailure("HOTSPOTS_USAGE", `Pass a positive integer to --${option}.`);
  }
  return number * scale;
}

function gitEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_ALLOW_PROTOCOL = "";
  return env;
}

function git(args: readonly string[], allowMissing = false, input?: string): string {
  const result = spawnGitSync(args, {
    env: gitEnv(),
    input,
    maxBuffer: maxGitBuffer,
  });
  if (allowMissing && result.status === 1) return "";
  if (result.status !== 0) {
    const detail = result.errorMessage ?? result.stderr.trim();
    throw new HotspotFailure(
      "HOTSPOTS_GIT",
      `Git history unavailable. Run in a checkout with local history. ${detail}`.trim(),
    );
  }
  return result.stdout;
}

function resolveCommit(ref: string | undefined): string {
  const refs =
    ref === undefined
      ? [
          "refs/remotes/origin/HEAD",
          "refs/remotes/origin/main",
          "refs/remotes/origin/master",
          "refs/heads/main",
          "refs/heads/master",
        ]
      : [ref];
  for (const candidate of refs) {
    const commit = git(
      ["rev-parse", "--verify", "--quiet", "--end-of-options", `${candidate}^{commit}`],
      true,
    ).trim();
    if (commit !== "") return commit;
  }
  throw new HotspotFailure(
    "HOTSPOTS_USAGE",
    "Cannot resolve the default branch or requested ref. Pass --ref <existing-local-ref>.",
  );
}

function verifyHistoryWindow(commit: string, limit: number): void {
  if (git(["rev-parse", "--is-shallow-repository"]).trim() !== "true") return;
  const shallowPath = git([
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "shallow",
  ]).trimEnd();
  const boundaries = new Set(readFileSync(shallowPath, "utf8").trim().split("\n"));
  const commits = git(["rev-list", "--first-parent", `--max-count=${limit}`, commit]);
  if (
    commits
      .trim()
      .split("\n")
      .some((id) => boundaries.has(id))
  ) {
    throw new HotspotFailure(
      "HOTSPOTS_USAGE",
      "The requested window reaches a shallow commit. Run git fetch --deepen=<n> or git fetch --unshallow and retry.",
    );
  }
}

function readTouches(commit: string, limit: number): Map<string, number[]> {
  const history = git([
    "log",
    "--no-color",
    "--no-decorate",
    "--no-notes",
    "--no-show-signature",
    "--first-parent",
    "--diff-merges=first-parent",
    "--no-renames",
    "--no-relative",
    "--name-only",
    "-z",
    "--format=tformat:%x00%ct",
    `--max-count=${limit}`,
    commit,
    "--",
  ]);
  const touches = new Map<string, number[]>();
  const fields = history.split("\0");
  let timestamp = 0;
  let firstPath = false;
  for (let index = 0; index < fields.length - 1; index += 1) {
    const field = fields[index] ?? "";
    // An empty field starts a commit header. Git inserts one newline before its first path.
    if (field === "") {
      index += 1;
      timestamp = Number(fields[index]);
      firstPath = true;
      continue;
    }
    const path = firstPath ? field.slice(1) : field;
    firstPath = false;
    const timestamps = touches.get(path) ?? [];
    timestamps.push(timestamp);
    touches.set(path, timestamps);
  }
  return touches;
}

function peakTouches(timestamps: number[], interval: number): number {
  timestamps.sort((a, b) => a - b);
  let start = 0;
  let peak = 0;
  for (const [end, timestamp] of timestamps.entries()) {
    while (timestamp - (timestamps[start] ?? timestamp) > interval) start += 1;
    peak = Math.max(peak, end - start + 1);
  }
  return peak;
}

function sharedEntryPaths(commit: string): Set<string> {
  const pattern = String.raw`^[[:blank:]]*(export[[:blank:]]+(\*|.*[[:blank:]]from[[:blank:]])|-[[:blank:]]+(id|path)[[:blank:]]*:|\{?[[:blank:]]*"(id|path)"[[:blank:]]*:)`;
  const paths = git(
    [
      "grep",
      "--full-name",
      "--no-color",
      "--no-recurse-submodules",
      "-I",
      "-l",
      "-z",
      "-E",
      "-e",
      pattern,
      commit,
      "--",
      ":(top,glob)**/index.*",
      ":(top,glob)**/*.json",
      ":(top,glob)**/*.yaml",
      ":(top,glob)**/*.yml",
    ],
    true,
  );
  return new Set(paths.split("\0").map((entry) => entry.slice(commit.length + 1)));
}

const ordinaryRepair = {
  rank: 2,
  message: "If independent items share this file, move each into its own file beside its owner.",
};

function repair(path: string, sharedEntries: Set<string>): { rank: number; message: string } {
  const name = (path.split("/").at(-1) ?? path).toLowerCase();
  // Workflow and composite-action steps carry `- id:` keys but are not registries.
  if (path.startsWith(".github/workflows/") || /^action\.ya?ml$/u.test(name)) return ordinaryRepair;
  if (/(?:^|[._-])baselines?(?:[._-]|$)/u.test(name)) {
    return { rank: 0, message: "Fix the violations or use one fragment per source file." };
  }
  if (/^index\.[cm]?[jt]sx?$/u.test(name) && sharedEntries.has(path)) {
    return { rank: 0, message: "For internal re-exports, import directly from the owning module." };
  }
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(name)) {
    return { rank: 1, message: "Split the suite by responsibility beside the code it tests." };
  }
  if (
    /registr(?:y|ies)/u.test(name) ||
    (/\.(?:json|ya?ml)$/u.test(name) && sharedEntries.has(path))
  ) {
    return {
      rank: 0,
      message: "Move independently edited entries into separate files beside their owners.",
    };
  }
  return ordinaryRepair;
}

function formatHumanPath(path: string): string {
  return JSON.stringify(path).replace(
    /[\p{Cc}\u2028\u2029]/gu,
    (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

export function runHotspots(args: string[]): ToolResult {
  try {
    const { values } = parseArgs({ args, options });
    if (values.help === true) {
      return new ToolResult({ usage, defaults: defaultsNote }, `${usage}\n${defaultsNote}`);
    }
    const limit = positiveInteger(values.limit, "limit");
    const interval = positiveInteger(values["interval-hours"], "interval-hours", secondsPerHour);
    const minimum = positiveInteger(values["min-touches"], "min-touches");
    const intervalHours = interval / secondsPerHour;
    const blocking = values.blocking === true;
    const commit = resolveCommit(values.ref);
    verifyHistoryWindow(commit, limit);
    const matches = [...readTouches(commit, limit)].flatMap(([path, timestamps]) => {
      const count = peakTouches(timestamps, interval);
      return count < minimum ? [] : [{ path, count }];
    });
    if (matches.length === 0) {
      return new ToolResult({ findings: [], intervalHours, blocking }, null);
    }

    // A removed path is no longer a shared edit point at the selected ref.
    const currentPaths = new Set(
      git(["ls-tree", "--full-tree", "-r", "-z", "--name-only", commit]).split("\0"),
    );
    const sharedEntries = sharedEntryPaths(commit);
    const candidates = matches.filter(({ path }) => currentPaths.has(path));
    // Query all attributes in one Git process and use the selected tree, not the working tree.
    const attributes = git(
      ["check-attr", `--source=${commit}`, "-z", "--stdin", "linguist-generated"],
      false,
      candidates.map(({ path }) => `${path}\0`).join(""),
    ).split("\0");
    const generated = new Set<string>();
    for (let index = 0; index + 2 < attributes.length; index += 3) {
      if (["set", "true"].includes(attributes[index + 2] ?? ""))
        generated.add(attributes[index] ?? "");
    }
    const active = candidates
      .filter(({ path }) => {
        const name = path.split("/").at(-1) ?? path;
        return (
          !generated.has(path) &&
          !/^(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum)$/u.test(
            name,
          )
        );
      })
      .map((match) => ({ ...match, ...repair(match.path, sharedEntries) }));
    active.sort((a, b) => b.count - a.count || a.rank - b.rank || (a.path < b.path ? -1 : 1));
    if (active.length === 0) {
      return new ToolResult({ findings: [], intervalHours, blocking }, null);
    }
    const findings: HotspotFinding[] = active.map(({ path, count, message }) => ({
      path,
      count,
      intervalHours,
      message,
    }));
    const lines = findings.map(
      ({ path, count, message }) =>
        `${formatHumanPath(path)}: ${count} commits within ${intervalHours}h. ${message}`,
    );
    return new ToolResult(
      { findings, intervalHours, blocking },
      lines.join("\n"),
      null,
      [],
      blocking ? { exitCode: 1 } : undefined,
    );
  } catch (error) {
    const code = error instanceof HotspotFailure ? error.code : "HOTSPOTS_USAGE";
    const nextAction =
      error instanceof HotspotFailure
        ? error.nextAction
        : "Run swarmready-hotspots --help for options.";
    const detail = (error instanceof Error ? error.message : String(error)).replaceAll(
      /\s+/gu,
      " ",
    );
    const message = `swarmready-hotspots: ${detail} Run swarmready-hotspots --help for options.`;
    return new ToolResult(null, null, new ToolError(code, message, nextAction), [], {
      exitCode: 2,
      rawHumanError: true,
    });
  }
}
