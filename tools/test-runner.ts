import { readFileSync, writeSync } from "node:fs";
import { availableParallelism, cpus } from "node:os";

import { testPatterns } from "./test-shards.ts";

export function testConcurrency(
  override: string | undefined,
  hostCpus: number,
  capacity: number,
): string | undefined {
  if (
    override !== undefined &&
    (!/^[1-9]\d*$/u.test(override) || !Number.isSafeInteger(Number(override)))
  ) {
    throw new Error("Set SWARMREADY_TEST_CONCURRENCY to a positive integer.");
  }
  return override ?? (hostCpus > 12 ? String(Math.max(1, Math.min(capacity - 1, 8))) : undefined);
}

async function main() {
  let files = process.argv.slice(2);
  const offset = testPatterns.every((pattern, index) => files[index] === pattern)
    ? testPatterns.length
    : 0;
  if (files[offset] === "--affected") {
    const [base = "origin/main", ...rest] = files.slice(offset + 1);
    if (rest.length > 0 || base.startsWith("-"))
      throw new Error("Run pnpm test --affected [baseRef].");
    const { planFromGit } = await import("./ci-plan.ts");
    const plan = planFromGit(process.cwd(), base, true);
    writeSync(1, `Test plan: ${plan.mode} (${plan.files.length} files)\n`);
    if (plan.files.length === 0)
      throw new Error("Run from the repository root; no test files matched.");
    files = plan.files;
  }
  let capacity = availableParallelism();
  try {
    const [quota, period] = readFileSync("/sys/fs/cgroup/cpu.max", "utf8").trim().split(/\s+/u);
    if (quota !== "max" && Number(quota) > 0 && Number(period) > 0)
      capacity = Math.min(capacity, Math.max(1, Math.ceil(Number(quota) / Number(period))));
  } catch {
    // Non-cgroup hosts use the available CPU affinity.
  }
  const concurrency = testConcurrency(
    process.env.SWARMREADY_TEST_CONCURRENCY,
    cpus().length,
    capacity,
  );
  const args = ["--import", "./tools/test-isolation.ts", "--test"];
  if (concurrency !== undefined) args.push(`--test-concurrency=${concurrency}`);
  if (process.execve === undefined) throw new Error("Node.js does not support process.execve.");
  process.execve(process.execPath, [process.execPath, ...args, ...files], process.env);
}
if (import.meta.main) await main();
