// Decides whether a main push can skip the Linux half of the tools matrix.
// A merge group builds and tests the Linux targets on the exact commit that
// GitHub then pushes to main. Reuse requires a completed, successful
// tools-release.yml merge-group run from this repository for that commit,
// with every expected job and step complete. Any other record, an API error
// or a timeout selects the full build and matrix.
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import { runCommandAsync } from "./git.ts";

export const releaseWorkflow = ".github/workflows/tools-release.yml";
export const linuxImages = ["ubuntu-24.04", "ubuntu-24.04-arm"];
export const runtimes = ["24.17.0", "26.15.0", "bun"];
export const queueBranchPrefix = "gh-readonly-queue/main/";
const legStep = "Run both bins natively and without optional packages";

// Job name to the steps that must have run and passed.
export const requiredJobs: ReadonlyMap<string, readonly string[]> = new Map<
  string,
  readonly string[]
>([
  ["changes", ["Select tools validation against the event base"]],
  ["build / native (linux-x64)", ["Build native targets"]],
  ["build / native (linux-arm64)", ["Build native targets"]],
  [
    "build / package",
    ["Test launcher layouts and static shells", "Rehearse and compare packed executables"],
  ],
  ...linuxImages.flatMap((os) =>
    runtimes.map((runtime) => [`matrix / ${os} / ${runtime}`, [legStep]] as const),
  ),
  ["tools-gate", ["Require build and matrix for tools changes"]],
]);

// The macOS smoke and the tag and dispatch jobs that a merge group always skips.
export const macOSJob = "matrix / macos-15";
const skippedJobs = new Set([macOSJob, "release", "npm"]);

export interface Run {
  id: number;
  path: string;
  event: string;
  head_sha: string;
  head_branch: string | null;
  status: string;
  conclusion: string | null;
  repository?: { id: number } | null;
  head_repository?: { id: number } | null;
}

export interface Step {
  name: string;
  status: string;
  conclusion: string | null;
}

export interface Job {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  steps?: readonly Step[];
}

export interface Expected {
  repositoryId: number;
  sha: string;
}

function latestJobs(jobs: readonly Job[]) {
  const latest = new Map<string, Job>();
  // Failed-job reruns keep jobs from earlier attempts that were not retried.
  for (const job of jobs) {
    const previous = latest.get(job.name);
    if (previous === undefined || job.id > previous.id) latest.set(job.name, job);
  }
  return latest;
}

function rejectSteps(job: Job, names: readonly string[]): string | undefined {
  const steps = job.steps ?? [];
  if (steps.length === 0) return `${job.name} reported no steps`;
  const open = steps.find(
    (step) =>
      step.status !== "completed" ||
      (step.conclusion !== "success" && step.conclusion !== "skipped"),
  );
  if (open !== undefined)
    return `${job.name} step ${open.name} is ${open.status}/${open.conclusion}`;
  for (const name of names) {
    const matches = steps.filter((step) => step.name === name);
    if (matches.length !== 1 || matches[0]?.conclusion !== "success") {
      return `${job.name} step ${name} did not run once and pass`;
    }
  }
  return undefined;
}

// Returns undefined when the run validated the Linux targets of expected.sha.
export function rejectRun(run: Run, jobs: readonly Job[], expected: Expected): string | undefined {
  if (run.path !== releaseWorkflow) return `run ${run.id} is ${run.path}`;
  if (run.event !== "merge_group") return `run ${run.id} is a ${run.event} run`;
  if (run.head_sha !== expected.sha) return `run ${run.id} tested ${run.head_sha}`;
  if (run.head_branch?.startsWith(queueBranchPrefix) !== true) {
    return `run ${run.id} ran on ${run.head_branch}, not a main merge-queue branch`;
  }
  if (
    run.repository?.id !== expected.repositoryId ||
    run.head_repository?.id !== expected.repositoryId
  ) {
    return `run ${run.id} came from another repository`;
  }
  if (run.status !== "completed" || run.conclusion !== "success") {
    return `run ${run.id} is ${run.status}/${run.conclusion}`;
  }
  const latest = latestJobs(jobs);
  for (const job of latest.values()) {
    if (job.head_sha !== expected.sha) return `${job.name} tested ${job.head_sha}`;
    const steps = requiredJobs.get(job.name);
    if (steps !== undefined) {
      if (job.status !== "completed" || job.conclusion !== "success") {
        return `${job.name} is ${job.status}/${job.conclusion}`;
      }
      const reason = rejectSteps(job, steps);
      if (reason !== undefined) return reason;
    } else if (!skippedJobs.has(job.name) || job.conclusion !== "skipped") {
      return `unexpected job ${job.name} is ${job.status}/${job.conclusion}`;
    }
  }
  const missing = [...requiredJobs.keys()].find((name) => !latest.has(name));
  return missing === undefined ? undefined : `run ${run.id} has no ${missing} job`;
}

function environment(name: string) {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is unset`);
  return value;
}

async function api<T>(endpoint: string, paginate = false): Promise<T> {
  const args = ["api", ...(paginate ? ["--paginate", "--slurp"] : []), endpoint];
  const result = await runCommandAsync("gh", args, process.cwd(), 20_000);
  if (result.status !== 0) {
    throw new Error(`gh api ${endpoint} failed: ${result.stderr.trim().split("\n")[0] ?? ""}`);
  }
  return JSON.parse(result.stdout) as T;
}

// Waits briefly for a merge-group run that is still finishing its last job.
const attempts = 8;
const pause = 15_000;

async function findRun(
  repo: string,
  expected: Expected,
): Promise<{ run: number; reason?: undefined } | { run?: undefined; reason: string }> {
  const reasons: string[] = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const { workflow_runs: runs } = await api<{ workflow_runs: Run[] }>(
      `repos/${repo}/actions/workflows/tools-release.yml/runs?event=merge_group&head_sha=${expected.sha}&per_page=20`,
    );
    reasons.length = 0;
    for (const run of [...runs].sort((a, b) => b.id - a.id)) {
      if (run.status !== "completed") continue;
      const pages = await api<{ jobs: Job[] }[]>(
        `repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
        true,
      );
      const reason = rejectRun(
        run,
        pages.flatMap((page) => page.jobs),
        expected,
      );
      if (reason === undefined) return { run: run.id };
      reasons.push(reason);
    }
    if (!runs.some((run) => run.status !== "completed")) {
      return { reason: reasons.join("; ") || "no merge-group run tested this commit" };
    }
    if (attempt < attempts) await delay(pause);
  }
  return { reason: `merge-group run still running after ${attempts} checks` };
}

if (import.meta.main) {
  let linux = false;
  let sha = process.env.GITHUB_SHA ?? "";
  try {
    const repo = environment("GITHUB_REPOSITORY");
    const repositoryId = Number(environment("GITHUB_REPOSITORY_ID"));
    sha = environment("GITHUB_SHA");
    if (!/^[\w.-]+\/[\w.-]+$/u.test(repo)) throw new Error(`GITHUB_REPOSITORY is ${repo}`);
    if (!Number.isSafeInteger(repositoryId) || repositoryId < 1) {
      throw new Error("GITHUB_REPOSITORY_ID is not a positive integer");
    }
    if (!/^[0-9a-f]{40}$/u.test(sha)) throw new Error(`GITHUB_SHA is ${sha}`);
    const found = await findRun(repo, { repositoryId, sha });
    if (found.run === undefined) {
      console.log(`Full tools validation: ${found.reason}.`);
    } else {
      linux = true;
      console.log(
        `::notice::Merge-group run ${found.run} built and tested the Linux targets of ${sha}. Building and testing macOS only.`,
      );
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(
      `::warning::Running full tools validation: ${message.replaceAll(/\s+/gu, " ")}. Inspect gh run list --workflow tools-release.yml --event merge_group --commit ${sha}.`,
    );
  }
  appendFileSync(environment("GITHUB_OUTPUT"), `linux=${linux}\n`);
}
