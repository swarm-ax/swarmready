import { readFileSync } from "node:fs";
import { availableParallelism, cpus } from "node:os";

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

function main() {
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
  process.execve(
    process.execPath,
    [process.execPath, ...args, ...process.argv.slice(2)],
    process.env,
  );
}
if (import.meta.main) main();
