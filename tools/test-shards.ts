import { globSync } from "node:fs";
import { run } from "node:test";
import { spec } from "node:test/reporters";

const shardCount = 4;

export function testFiles(shard?: number): string[] {
  const files = [...new Set(globSync(["tools/**/*.test.ts", "packages/**/*.test.ts"]))].sort();
  if (shard === undefined) return files;
  if (!Number.isInteger(shard) || shard < 1 || shard > shardCount)
    throw new Error("Run pnpm test with a shard number from 1 to 4.");
  return files.filter((_, index) => index % shardCount === shard - 1);
}

if (import.meta.main) {
  const shard = process.argv[2];
  const files = testFiles(shard === undefined ? undefined : Number(shard));
  if (files.length === 0)
    throw new Error("No test files found. Run pnpm test from the repository root.");
  const tests = run({
    files,
    concurrency: true,
    execArgv: ["--import", "./tools/test-isolation.ts"],
  });
  tests.on("test:fail", () => {
    process.exitCode = 1;
  });
  tests.compose(spec).pipe(process.stdout);
}
