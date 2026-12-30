import { runRunnerPool } from "../runner-pool/cli.ts";

export const schema = {
  name: "runner-pool",
  description: "Validate runner pool configuration or budget runner slots.",
  commands: ["check", "budget"],
  flags: [
    "--config FILE",
    "--self OWNER/REPO",
    "--api-url URL",
    "--token-env VAR",
    "--exclude-run-id ID",
    "--exclude-job-id ID",
    "--exclude-job-name NAME",
    "--no-exclude-self-slot",
    "--ideal-shards N",
    "--min-shards N",
    "--max-shards N",
    "--fixed-lane-jobs N",
    "--max-two-lane-shards N",
    "--second-lane-cost N",
    "--first-lane-pending",
    "--github-output FILE",
    "--json",
  ],
};

export const codes: ReadonlyMap<string, string> = new Map([
  ["RUNNER_POOL_USAGE", "RUNNER_POOL_USAGE"],
  ["RUNNER_POOL_CONFIG", "RUNNER_POOL_CONFIG"],
  ["RUNNER_POOL_IO", "RUNNER_POOL_IO"],
  ["RUNNER_POOL_DEGRADED", "RUNNER_POOL_DEGRADED"],
]);

export const run = runRunnerPool;
