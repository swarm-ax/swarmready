import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const testPatterns = ["tools/**/*.test.ts", "packages/**/*.test.ts"];
export const testOrSmokeSource = /(?:\.test|(?:^|\/|-)smoke)\.[cm]?[jt]s$/u;

export type TestWeights = { fallback: number; files: Record<string, number> };

export function listTestFiles(cwd = process.cwd()): string[] {
  return globSync(testPatterns, { cwd, exclude: (name) => name === "node_modules" }).sort();
}

export function readTestWeights(
  location = fileURLToPath(new URL("test-weights.json", import.meta.url)),
): TestWeights {
  const parsed = JSON.parse(readFileSync(location, "utf8")) as {
    fallback?: unknown;
    files?: unknown;
  } | null;
  const fallback = parsed?.fallback;
  const files = parsed?.files;
  if (
    typeof fallback !== "number" ||
    !(fallback > 0) ||
    typeof files !== "object" ||
    files === null ||
    Array.isArray(files)
  )
    throw new Error(
      `Fix ${location}: expected { "fallback": <seconds>, "files": { <path>: <seconds> } }.`,
    );
  for (const [file, weight] of Object.entries(files)) {
    if (typeof weight !== "number" || !(weight > 0))
      throw new Error(`Fix ${location}: weight for ${file} must be a positive number of seconds.`);
  }
  return { fallback, files: files as Record<string, number> };
}

/**
 * Longest-processing-time-first partition. A file without a measured weight gets the fallback
 * weight, so a new test file always runs. The result is deterministic and lists each shard's
 * heaviest files first. Throws unless every input file lands in exactly one shard.
 */
export function planShards(
  files: readonly string[],
  weights: TestWeights,
  total: number,
): string[][] {
  if (!Number.isSafeInteger(total) || total < 1)
    throw new Error("Pass a positive integer shard total.");
  const unique = [...new Set(files)].sort();
  if (unique.length !== files.length) throw new Error("Pass each test file once.");
  const weigh = (file: string): number => weights.files[file] ?? weights.fallback;
  const ordered = [...unique].sort((a, b) => weigh(b) - weigh(a) || (a < b ? -1 : 1));
  const shards: string[][] = Array.from({ length: total }, () => []);
  const loads = Array.from({ length: total }, () => 0);
  for (const file of ordered) {
    let target = 0;
    for (let index = 1; index < total; index++)
      if ((loads[index] ?? 0) < (loads[target] ?? 0)) target = index;
    shards[target]?.push(file);
    loads[target] = (loads[target] ?? 0) + weigh(file);
  }
  const placed = shards.flat();
  if (placed.length !== unique.length || new Set(placed).size !== unique.length)
    throw new Error(
      "Shard plan lost or duplicated a test file. Report this as a bug in tools/test-shards.ts.",
    );
  return shards;
}

export function shardLoads(shards: readonly (readonly string[])[], weights: TestWeights): number[] {
  return shards.map((shard) =>
    shard.reduce((sum, file) => sum + (weights.files[file] ?? weights.fallback), 0),
  );
}

function main(): void {
  const args = process.argv.slice(2);
  const nullSeparated = args[0] === "--null";
  const [shardArg, totalArg, ...rest] = nullSeparated ? args.slice(1) : args;
  const shard = Number(shardArg);
  const total = Number(totalArg);
  const [option, json] = rest;
  const partial = rest.length === 2 && option === "--files-json" && json !== undefined;
  if (
    (rest.length > 0 && !partial) ||
    !Number.isSafeInteger(shard) ||
    !Number.isSafeInteger(total)
  ) {
    throw new Error(
      "Run node tools/test-shards.ts [--null] <shard> <total> [--files-json <files>].",
    );
  }
  if (shard < 1 || shard > total) throw new Error(`Pass a shard from 1 to ${total}.`);
  const files = listTestFiles();
  if (files.length === 0) throw new Error("Run from the repository root; no test files matched.");
  const selection: unknown = partial ? JSON.parse(json) : files;
  const known = new Set(files);
  if (
    !Array.isArray(selection) ||
    selection.length === 0 ||
    !selection.every((file: unknown): file is string => typeof file === "string" && known.has(file))
  )
    throw new Error("Pass a nonempty JSON array of known test files to --files-json.");
  const selected = planShards(selection as string[], readTestWeights(), total)[shard - 1] ?? [];
  if (selected.length === 0) {
    if (partial) return;
    throw new Error(`Shard ${shard}/${total} has no test files. Lower the shard total.`);
  }
  const separator = nullSeparated ? "\0" : "\n";
  process.stdout.write(selected.join(separator) + separator);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
