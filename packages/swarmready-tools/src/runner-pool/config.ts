import { readOptional } from "../shared/files.ts";
import { shellQuote, ToolError } from "../shared/output.ts";
import type { RunnerPoolConfig, RunnerPoolRepo } from "./types.ts";

const rootKeys = [
  "schema",
  "poolCapacity",
  "burstReserve",
  "maxRunsPerRepo",
  "requestTimeoutMs",
  "totalTimeoutMs",
  "maxConcurrency",
  "repos",
];
const repoPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/u;

function invalid(field: string, fix: string): ToolError {
  return new ToolError("RUNNER_POOL_CONFIG", "Invalid " + field + ".", "action: " + fix);
}

function closedObject(input: unknown, field: string, keys: string[]) {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw invalid(field, "Set " + field + " to a JSON object.");

  const record = input as Record<string, unknown>;
  if (Object.keys(record).some((key) => !keys.includes(key)))
    throw invalid(field, "Keep only these keys in " + field + ": " + keys.join(", ") + ".");
  return { ...record };
}

function boundedInteger(
  raw: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
  fallback?: number,
) {
  const value = Object.hasOwn(raw, field) ? raw[field] : fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw invalid(field, `Set ${field} to an integer from ${min} to ${max}.`);
  return value;
}

export function parseRunnerPoolConfig(input: unknown): RunnerPoolConfig {
  const raw = closedObject(input, "config", rootKeys);
  if (raw.schema !== "runner-pool-v1") throw invalid("schema", 'Set schema to "runner-pool-v1".');

  const poolCapacity = boundedInteger(raw, "poolCapacity", 1, 100_000);
  const burstReserve = boundedInteger(raw, "burstReserve", 0, poolCapacity - 1);
  const maxRunsPerRepo = boundedInteger(raw, "maxRunsPerRepo", 1, 100);
  const requestTimeoutMs = boundedInteger(raw, "requestTimeoutMs", 100, 30_000);
  const totalTimeoutMs = boundedInteger(raw, "totalTimeoutMs", requestTimeoutMs, 60_000);
  const maxConcurrency = boundedInteger(raw, "maxConcurrency", 1, 8, 4);

  if (!Array.isArray(raw.repos) || raw.repos.length < 1 || raw.repos.length > 32)
    throw invalid("repos", "Set repos to an array of 1 to 32 repository entries.");

  const seen = new Set<string>();
  const repos: RunnerPoolRepo[] = [];
  let sum = 0;
  for (let index = 0; index < raw.repos.length; index++) {
    const field = "repos[" + index + "]";
    const { repo, weight } = closedObject(raw.repos[index], field, ["repo", "weight"]);
    if (typeof repo !== "string" || !repoPattern.test(repo) || /\/\.{1,2}$/u.test(repo))
      throw invalid(field + ".repo", `Set ${field}.repo to owner/repository without dot segments.`);
    const key = repo.toLowerCase();
    if (seen.has(key))
      throw invalid(field + ".repo", `Set ${field}.repo to a unique repository (ignore case).`);
    if (typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0 || weight > 1)
      throw invalid(field + ".weight", `Set ${field}.weight to a number in (0, 1].`);
    seen.add(key);
    repos.push({ repo, weight });
    sum += weight;
  }
  if (Math.abs(sum - 1) > 1e-6)
    throw invalid("repos weights", "Adjust repos[].weight values to sum to 1 within 0.000001.");

  return {
    schema: "runner-pool-v1",
    poolCapacity,
    burstReserve,
    maxRunsPerRepo,
    requestTimeoutMs,
    totalTimeoutMs,
    maxConcurrency,
    repos,
  };
}

export function loadRunnerPoolConfig(path = ".github/runner-pool.json"): RunnerPoolConfig {
  const file = shellQuote(path);
  const fix = `Put a readable, regular UTF-8 JSON file (max 1 MiB) at ${file}.`;
  let contents: string | undefined;
  try {
    contents = readOptional(
      path,
      (problem) => new ToolError("RUNNER_POOL_CONFIG", problem, "action: " + fix),
    );
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw invalid("config file", fix);
  }
  if (contents === undefined) throw invalid("config file", fix);
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    throw invalid("config file", `Write valid JSON to ${file}.`);
  }
  return parseRunnerPoolConfig(value);
}
