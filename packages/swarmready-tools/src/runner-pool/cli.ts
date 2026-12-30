import { closeSync, constants, fstatSync, openSync, writeFileSync } from "node:fs";

import { shellQuote, ToolError, ToolResult } from "../shared/output.ts";
import { decidePoolBudget } from "./budget.ts";
import { loadRunnerPoolConfig } from "./config.ts";
import { measureRunnerPool } from "./rest.ts";

const checkFlags = ["--config", "--self"];
const budgetFlags = [
  "--api-url",
  "--token-env",
  "--exclude-run-id",
  "--exclude-job-id",
  "--exclude-job-name",
  "--ideal-shards",
  "--min-shards",
  "--max-shards",
  "--fixed-lane-jobs",
  "--max-two-lane-shards",
  "--second-lane-cost",
  "--github-output",
];
const switches = ["--no-exclude-self-slot", "--first-lane-pending"];
const tokenNames = ["RUNNER_POOL_TOKEN", "ACTIONS_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"];

function usage(message: string): ToolError {
  return new ToolError("RUNNER_POOL_USAGE", message, "action: Run swarmready help runner-pool.");
}

function optionalEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value === "" ? undefined : value;
}

function integer(value: string | undefined, flag: string, min: number): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number) || number < min)
    throw usage(`Set ${flag} to a safe integer of at least ${min}.`);
  return number;
}

function configError(path: string, message: string, fix: string): ToolError {
  return new ToolError(
    "RUNNER_POOL_CONFIG",
    message,
    `action: ${fix} Verify with swarmready runner-pool check --config ${shellQuote(path)}`,
  );
}

function appendOutput(path: string, lines: string): void {
  const flags =
    constants.O_APPEND |
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_NOFOLLOW |
    constants.O_NONBLOCK;
  try {
    const fd = openSync(path, flags, 0o600);
    try {
      if (!fstatSync(fd).isFile()) throw new Error("Expected a regular file");
      writeFileSync(fd, lines);
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new ToolError(
      "RUNNER_POOL_IO",
      "Cannot append GitHub Actions outputs.",
      'action: Pass a writable regular file such as --github-output "$GITHUB_OUTPUT".',
    );
  }
}

export async function runRunnerPool(args: string[]): Promise<ToolResult> {
  const command = args[0];
  if (command !== "check" && command !== "budget") throw usage("Expected check or budget.");

  const flags = command === "check" ? checkFlags : [...checkFlags, ...budgetFlags];
  const values: Record<string, string> = {};
  for (let i = 1; i < args.length; i++) {
    const flag = args[i] ?? "";
    const isSwitch = command === "budget" && switches.includes(flag);
    if ((!isSwitch && !flags.includes(flag)) || Object.hasOwn(values, flag))
      throw usage("Unknown or repeated option.");
    const value = isSwitch ? "true" : args[++i];
    if (value === undefined || value.trim() === "" || value.startsWith("--"))
      throw usage("Supply a value for " + flag + ".");
    values[flag] = value;
  }

  const path = values["--config"] ?? ".github/runner-pool.json";
  const repo = values["--self"] ?? optionalEnv("GITHUB_REPOSITORY");
  if (
    repo !== undefined &&
    (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/u.test(repo) ||
      /\/\.{1,2}$/u.test(repo))
  )
    throw usage("Set --self to OWNER/REPO.");
  if (command === "budget" && repo === undefined)
    throw usage("Set --self OWNER/REPO or GITHUB_REPOSITORY.");

  const config = (() => {
    try {
      return loadRunnerPoolConfig(path);
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      throw configError(path, error.message, error.nextAction.replace(/^action: /u, ""));
    }
  })();
  const self = config.repos.find(({ repo: entry }) => entry.toLowerCase() === repo?.toLowerCase());
  if (repo !== undefined && self === undefined)
    throw configError(
      path,
      "The current repository is missing from repos.",
      "Add it and rebalance the weights.",
    );
  if (command === "check") return new ToolResult({ config }, null, null, [], { silent: true });

  const tokenEnv = values["--token-env"];
  if (tokenEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(tokenEnv))
    throw usage("Set --token-env to an environment variable name.");
  const token = (tokenEnv === undefined ? tokenNames : [tokenEnv])
    .map(optionalEnv)
    .find((value) => value !== undefined);
  const number = (flag: string, min: number) => integer(values[flag], flag, min);
  const minShards = number("--min-shards", 1) ?? 1;
  const idealShards = number("--ideal-shards", 1) ?? minShards;
  const maxShards = number("--max-shards", 1) ?? Math.max(idealShards, minShards);
  if (maxShards < minShards) throw usage("Set --max-shards at or above --min-shards.");
  const maxTwoLaneShards = number("--max-two-lane-shards", 0);
  const secondLaneCost = number("--second-lane-cost", 1);
  const request = {
    minShards,
    idealShards,
    maxShards,
    fixedLaneJobs: number("--fixed-lane-jobs", 0) ?? 0,
    ...(maxTwoLaneShards === undefined ? {} : { maxTwoLaneShards }),
    ...(secondLaneCost === undefined ? {} : { secondLaneCost }),
    firstLanePending: Boolean(values["--first-lane-pending"]),
  };
  const excludeRunId = integer(
    values["--exclude-run-id"] ?? optionalEnv("GITHUB_RUN_ID"),
    "--exclude-run-id or GITHUB_RUN_ID",
    1,
  );
  const excludeJobId = number("--exclude-job-id", 1);
  const excludeJobName = values["--exclude-job-name"];
  if (excludeJobName !== undefined && excludeRunId === undefined)
    throw usage("Set --exclude-run-id or GITHUB_RUN_ID with --exclude-job-name.");
  const apiBaseUrl = values["--api-url"];
  const snapshot = await measureRunnerPool(config, {
    selfRepo: repo ?? "",
    ...(token === undefined ? {} : { token }),
    ...(apiBaseUrl === undefined ? {} : { apiBaseUrl }),
    ...(excludeRunId === undefined ? {} : { excludeRunId }),
    ...(excludeJobId === undefined ? {} : { excludeJobId }),
    ...(excludeJobName === undefined ? {} : { excludeJobName }),
    excludeSelfSlot: values["--no-exclude-self-slot"] === undefined,
  }).catch((error: unknown) => {
    if (error instanceof ToolError && error.code === "RUNNER_POOL_USAGE")
      throw usage(error.message);
    throw error;
  });
  const decision = decidePoolBudget(config, snapshot, request);
  const output = values["--github-output"];
  if (output !== undefined)
    appendOutput(
      output,
      `recommended_shards=${decision.recommendedShards}\nallow_second_lane=${decision.allowSecondLane}\ndegraded=${decision.degraded}\n`,
    );
  const failures = snapshot.selfFailure
    ? [snapshot.selfFailure, ...snapshot.failedPeers]
    : snapshot.failedPeers;
  const warnings = decision.degraded
    ? [
        {
          code: "RUNNER_POOL_DEGRADED",
          message:
            failures.map(({ repo: name, reason }) => `${name} (${reason})`).join(", ") +
            `. action: Set permissions: actions: read for self or supply ${tokenEnv ?? tokenNames[0]} with Actions read access to the configured repositories.`,
        },
      ]
    : [];
  return new ToolResult({ snapshot, decision }, JSON.stringify(decision), null, warnings);
}
