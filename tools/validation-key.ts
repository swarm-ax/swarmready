// Computes a deterministic validation key for validate.yml and decides whether
// a merge_group or push run can reuse a prior completed, successful validation
// from this repository. Reuse requires a verified validate.yml run backed by a
// non-expired, in-window validation-key marker artifact (within maxReuseAgeMs),
// with every required job and step complete, and (for pull_request candidates)
// proof that no trusted marker-producer file was modified relative to BASE_SHA.
// Any uncertainty, API error, timeout, or mismatch falls back to full validation.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { runCommand, runCommandAsync } from "./git.ts";

export const validateWorkflow = ".github/workflows/validate.yml";
export const queueBranchPrefix = "gh-readonly-queue/main/";
export const keyVersion = "validation-key-v1";
export const artifactPrefix = "validation-key-";
export const shardCount = 6;

// Cap reuse age to 2 hours so mutable external checks (such as marker-issues)
// cannot drift across the 1-day artifact retention period.
export const maxReuseAgeMs = 2 * 60 * 60 * 1000;

// Files that produce or gate the validation key marker. A pull_request candidate
// that modifies any of these relative to BASE_SHA cannot be reused by merge_group
// or push because its marker was produced by unmerged workflow/script code.
export const trustedProducerFiles: readonly string[] = [
  ".github/workflows/validate.yml",
  ".github/actions/validation-setup/action.yml",
  ".github/actions/validate/action.yml",
  ".github/actions/private-terms/action.yml",
  "tools/tools-changed.sh",
  "packages/swarmready-tools/npm/retire-smoke.ts",
  "packages/swarmready-tools/npm/retire-vm/amd64.lock",
  "packages/swarmready-tools/npm/retire-vm/arm64.lock",
  "packages/swarmready-tools/npm/retire-vm/run.sh",
  "packages/swarmready-tools/npm/retire-vm/observe.ts",
  "packages/swarmready-tools/npm/retire-vm/hosted.sh",
  "tools/validation-key.ts",
  "tools/ci-plan.ts",
  "tools/module-graph.ts",
  "tools/test-shards.ts",
  "tools/test-weights.json",
  "tools/test-isolation.ts",
  "tools/git.ts",
];

// Files hashed explicitly into the toolchain digest (in addition to HEAD^{tree}).
export const toolchainInputFiles: readonly string[] = [
  ".nvmrc",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ...trustedProducerFiles,
];

export const planRequiredSteps: readonly string[] = [
  "Classify changed paths",
  "Plan test files",
  "Compute validation key",
];

export const fastGatesBaseSteps: readonly string[] = [
  "Check formatting",
  "Prepare private terms",
  "Check schema and privacy",
  "Lint",
];

export const fastGatesPullRequestSteps: readonly string[] = [
  "Check pull request changelog fragments",
  "Check pull request metadata",
];

export const fastGatesMergeGroupSteps: readonly string[] = [
  "Check changelog fragments against the merge queue base",
];

export const testShardStep = "Run test shard";
export const nativeBuildStep = "Check native build";
export const nativeSmokeSteps = [
  "Run native smoke tests",
  "Check unprivileged retirement",
  "Check strict retirement in Linux",
];
export const packLintStep = "Run lint package pack tests";
export const packToolsStep = "Run tools package pack tests";
export const validateGateStep = "Require every applicable validation lane";
export const prepareMarkerStep = "Prepare validation key marker";
export const uploadMarkerStep = "Upload validation key marker";

export const testShardJobs: readonly string[] = Array.from(
  { length: shardCount },
  (_, index) => `test (${index + 1})`,
);

export const knownJobs: ReadonlySet<string> = new Set<string>([
  "plan",
  "fast-gates",
  ...testShardJobs,
  "native-smoke",
  "pack",
  "pack-lint",
  "pack-tools",
  "edited-metadata",
  "validate",
]);

const trustedProducerFileSet: ReadonlySet<string> = new Set<string>(trustedProducerFiles);
const allowedCompareStatuses: ReadonlySet<string> = new Set<string>(["ahead", "identical"]);
const sha1Pattern = /^[0-9a-f]{40}$/u;
const sha256Pattern = /^[0-9a-f]{64}$/u;
const repositoryPattern = /^[\w.-]+\/[\w.-]+$/u;
const apiTimeoutMs = 8_000;
const maxArtifactCandidates = 5;
const compareFileLimit = 300;
const artifactStartToleranceMs = 5_000;
const artifactEndToleranceMs = 60_000;
const pushWaitAttempts = 3;
const pushWaitPauseMs = 5_000;

export interface ValidationKeyInput {
  tree: string;
  baseTree: string;
  tools: boolean;
  docsOnly: boolean;
  runnerOs: string;
  runnerArch: string;
  nodeVersion: string;
  toolchainDigest: string;
}

export interface WorkflowRun {
  id: number;
  path: string;
  event: string;
  head_sha: string;
  head_branch: string | null;
  status: string;
  conclusion: string | null;
  run_attempt?: number;
  repository?: { id: number } | null;
  head_repository?: { id: number } | null;
}

export interface WorkflowStep {
  name: string;
  status: string;
  conclusion: string | null;
  started_at?: string | null;
  completed_at?: string | null;
}

export interface WorkflowJob {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  run_attempt?: number;
  started_at?: string | null;
  completed_at?: string | null;
  steps?: readonly WorkflowStep[];
}

export interface ArtifactRecord {
  id: number;
  name: string;
  expired: boolean;
  created_at: string;
  workflow_run?: {
    id: number;
    repository_id?: number;
    head_repository_id?: number;
    head_sha?: string;
  } | null;
}

export interface CompareFile {
  filename: string;
  previous_filename?: string | null;
  status?: string;
}

export interface CompareResult {
  status: string;
  behind_by?: number;
  files?: readonly CompareFile[];
}

export interface ReuseExpectation {
  targetEvent: string;
  repositoryId: number;
  headSha: string;
  baseSha: string;
  tools: boolean;
  docsOnly: boolean;
  validationKey: string;
  producerFilesChanged: boolean;
  nowMs: number;
}

export interface GitHubApi {
  listArtifacts(repo: string, name: string): Promise<readonly ArtifactRecord[]>;
  getRun(repo: string, runId: number): Promise<WorkflowRun>;
  listRunJobs(repo: string, runId: number): Promise<readonly WorkflowJob[]>;
  listMergeGroupRuns(repo: string, headSha: string): Promise<readonly WorkflowRun[]>;
  compareCommits(repo: string, baseSha: string, headSha: string): Promise<CompareResult>;
}

export type ProbeResult =
  | { reuse: true; runId: number; sourceEvent: string; reason?: undefined }
  | { reuse: false; runId?: undefined; sourceEvent?: undefined; reason: string };

export function computeToolchainDigest(
  root: string,
  files: readonly string[] = toolchainInputFiles,
): string {
  if (files.length === 0) throw new Error("toolchain input file list must not be empty");
  const hash = createHash("sha256");
  hash.update("toolchain-v1\0");
  for (const file of [...files].sort()) {
    const content = readFileSync(path.join(root, file));
    hash.update(file);
    hash.update("\0");
    hash.update(String(content.byteLength));
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function computeValidationKey(input: ValidationKeyInput): string {
  if (!sha1Pattern.test(input.tree)) throw new Error(`invalid tree hash: ${input.tree}`);
  if (!sha1Pattern.test(input.baseTree)) {
    throw new Error(`invalid baseTree hash: ${input.baseTree}`);
  }
  if (!sha256Pattern.test(input.toolchainDigest)) {
    throw new Error(`invalid toolchainDigest: ${input.toolchainDigest}`);
  }
  if (input.runnerOs.trim() === "") throw new Error("runnerOs must be non-empty");
  if (input.runnerArch.trim() === "") throw new Error("runnerArch must be non-empty");
  if (input.nodeVersion.trim() === "") throw new Error("nodeVersion must be non-empty");
  const payload = JSON.stringify({
    version: keyVersion,
    tree: input.tree,
    baseTree: input.baseTree,
    tools: input.tools,
    docsOnly: input.docsOnly,
    runnerOs: input.runnerOs,
    runnerArch: input.runnerArch,
    nodeVersion: input.nodeVersion,
    toolchainDigest: input.toolchainDigest,
  });
  return createHash("sha256").update(`${keyVersion}\0${payload}`).digest("hex");
}

function latestJobs(jobs: readonly WorkflowJob[]): Map<string, WorkflowJob> {
  const latest = new Map<string, WorkflowJob>();
  // Failed-job reruns retain earlier job records alongside the retried attempt.
  for (const job of jobs) {
    const previous = latest.get(job.name);
    if (previous === undefined || job.id > previous.id) latest.set(job.name, job);
  }
  return latest;
}

function rejectSteps(job: WorkflowJob, required: readonly string[]): string | undefined {
  const steps = job.steps ?? [];
  if (steps.length === 0) return `${job.name} reported no steps`;
  const failed = steps.find(
    (step) =>
      step.status !== "completed" ||
      (step.conclusion !== "success" && step.conclusion !== "skipped"),
  );
  if (failed !== undefined) {
    return `${job.name} step ${failed.name} is ${failed.status}/${failed.conclusion}`;
  }
  for (const name of required) {
    const matches = steps.filter((step) => step.name === name);
    if (matches.length !== 1 || matches[0]?.conclusion !== "success") {
      return `${job.name} step ${name} did not run once and pass`;
    }
  }
  return undefined;
}

function rejectArtifactBinding(
  run: WorkflowRun,
  validateJob: WorkflowJob,
  artifact: ArtifactRecord,
  expected: ReuseExpectation,
): string | undefined {
  if (!sha256Pattern.test(expected.validationKey)) {
    return "expected validation key is not a SHA-256 hex digest";
  }
  if (artifact.expired) return `artifact ${artifact.id} is expired`;
  const expectedName = `${artifactPrefix}${expected.validationKey}`;
  if (artifact.name !== expectedName) return `artifact ${artifact.id} name is ${artifact.name}`;
  if (artifact.workflow_run?.id !== run.id) {
    return `artifact ${artifact.id} belongs to run ${String(artifact.workflow_run?.id)}`;
  }
  if (
    artifact.workflow_run.repository_id !== expected.repositoryId ||
    artifact.workflow_run.head_repository_id !== expected.repositoryId
  ) {
    return `artifact ${artifact.id} came from another repository`;
  }
  if (artifact.workflow_run.head_sha !== run.head_sha) {
    return `artifact ${artifact.id} head_sha ${String(artifact.workflow_run.head_sha)} does not match run ${run.head_sha}`;
  }
  if (
    run.run_attempt !== undefined &&
    validateJob.run_attempt !== undefined &&
    validateJob.run_attempt !== run.run_attempt
  ) {
    return `validate job attempt ${validateJob.run_attempt} does not match run attempt ${run.run_attempt}`;
  }
  const uploadStep = (validateJob.steps ?? []).find((step) => step.name === uploadMarkerStep);
  const createdMs = Date.parse(artifact.created_at);
  const startedMs =
    uploadStep?.started_at !== undefined && uploadStep.started_at !== null
      ? Date.parse(uploadStep.started_at)
      : Number.NaN;
  const completedMs =
    uploadStep?.completed_at !== undefined && uploadStep.completed_at !== null
      ? Date.parse(uploadStep.completed_at)
      : Number.NaN;
  if (
    Number.isNaN(createdMs) ||
    Number.isNaN(startedMs) ||
    Number.isNaN(completedMs) ||
    !Number.isFinite(expected.nowMs)
  ) {
    return `artifact ${artifact.id} or upload step is missing valid timestamps`;
  }
  if (
    createdMs < startedMs - artifactStartToleranceMs ||
    createdMs > completedMs + artifactEndToleranceMs
  ) {
    return `artifact ${artifact.id} created_at ${artifact.created_at} is outside the upload step window`;
  }
  const ageMs = expected.nowMs - createdMs;
  if (ageMs < -artifactEndToleranceMs) {
    return `artifact ${artifact.id} created_at ${artifact.created_at} is in the future`;
  }
  if (ageMs > maxReuseAgeMs) {
    return `artifact ${artifact.id} exceeds the ${maxReuseAgeMs / 60_000}m freshness window`;
  }
  return undefined;
}

export function rejectPullRequestProducerDiff(
  runId: number,
  compare: CompareResult | undefined,
): string | undefined {
  if (compare === undefined) return `pull_request ${runId} is missing producer diff verification`;
  if (!allowedCompareStatuses.has(compare.status)) {
    return `pull_request ${runId} compare status is ${compare.status}`;
  }
  if (compare.behind_by !== 0) {
    return `pull_request ${runId} compare behind_by is ${String(compare.behind_by)}`;
  }
  const files: readonly CompareFile[] | undefined = Array.isArray(compare.files)
    ? compare.files
    : undefined;
  if (files === undefined) {
    return `pull_request ${runId} compare response is missing files`;
  }
  if (files.length >= compareFileLimit) {
    return `pull_request ${runId} compare returned ${files.length} files and may be truncated`;
  }
  for (const file of files) {
    if (trustedProducerFileSet.has(file.filename)) {
      return `pull_request ${runId} modified trusted producer file ${file.filename}`;
    }
    if (
      file.previous_filename !== undefined &&
      file.previous_filename !== null &&
      trustedProducerFileSet.has(file.previous_filename)
    ) {
      return `pull_request ${runId} modified trusted producer file ${file.previous_filename}`;
    }
  }
  return undefined;
}

function requiredJobSteps(
  runEvent: "pull_request" | "merge_group",
  expected: ReuseExpectation,
): Map<string, readonly string[]> {
  const fastGatesSteps = [
    ...fastGatesBaseSteps,
    ...(runEvent === "pull_request" ? fastGatesPullRequestSteps : fastGatesMergeGroupSteps),
    ...(expected.tools ? [nativeBuildStep] : []),
  ];
  const map = new Map<string, readonly string[]>([
    ["plan", planRequiredSteps],
    ["fast-gates", fastGatesSteps],
    ...testShardJobs.map((job) => [job, [testShardStep]] as const),
    ["validate", [validateGateStep, prepareMarkerStep, uploadMarkerStep]],
  ]);
  if (expected.tools) map.set("native-smoke", nativeSmokeSteps);
  if (!expected.docsOnly) {
    map.set("pack-lint", [packLintStep]);
    if (expected.tools) map.set("pack-tools", [packToolsStep]);
  }
  return map;
}

function rejectOptionalJob(
  name: string,
  job: WorkflowJob | undefined,
  requiredSteps: readonly string[],
): string | undefined {
  if (job === undefined) return `run has no ${name} job`;
  if (job.status === "completed" && job.conclusion === "skipped") return undefined;
  if (job.status === "completed" && job.conclusion === "success") {
    return rejectSteps(job, requiredSteps);
  }
  return `${name} is ${job.status}/${job.conclusion}`;
}

function rejectRunHeader(run: WorkflowRun, expected: ReuseExpectation): string | undefined {
  if (expected.targetEvent !== "merge_group" && expected.targetEvent !== "push") {
    return `target event ${expected.targetEvent} cannot reuse validation`;
  }
  if (run.path !== validateWorkflow) return `run ${run.id} is ${run.path}`;
  if (
    run.repository?.id !== expected.repositoryId ||
    run.head_repository?.id !== expected.repositoryId
  ) {
    return `run ${run.id} came from another repository`;
  }
  if (run.status !== "completed" || run.conclusion !== "success") {
    return `run ${run.id} is ${run.status}/${run.conclusion}`;
  }
  if (run.event !== "pull_request" && run.event !== "merge_group") {
    return `run ${run.id} is a ${run.event} run`;
  }
  if (run.event === "merge_group") {
    if (run.head_branch?.startsWith(queueBranchPrefix) !== true) {
      return `run ${run.id} ran on ${run.head_branch}, not a main merge-queue branch`;
    }
    if (expected.targetEvent === "push" && run.head_sha !== expected.headSha) {
      return `run ${run.id} tested ${run.head_sha}`;
    }
  } else {
    if (!sha1Pattern.test(expected.baseSha)) {
      return `pull_request ${run.id} cannot be verified without a valid BASE_SHA`;
    }
    if (expected.producerFilesChanged) {
      return `pull_request ${run.id} cannot be reused when candidate changes touch trusted producer files`;
    }
  }
  return undefined;
}

// Returns undefined only when run + jobs + artifact (and compare for pull_request)
// prove a complete, fresh, non-reused, non-edited validation of the exact inputs.
export function rejectRun(
  run: WorkflowRun,
  jobs: readonly WorkflowJob[],
  expected: ReuseExpectation,
  artifact: ArtifactRecord | undefined,
  pullRequestCompare?: CompareResult,
): string | undefined {
  const headerReason = rejectRunHeader(run, expected);
  if (headerReason !== undefined) return headerReason;

  const sourceEvent = run.event as "pull_request" | "merge_group";
  if (sourceEvent === "pull_request") {
    const compareReason = rejectPullRequestProducerDiff(run.id, pullRequestCompare);
    if (compareReason !== undefined) return compareReason;
  }

  const latest = latestJobs(jobs);
  for (const job of latest.values()) {
    if (job.head_sha !== run.head_sha) return `${job.name} tested ${job.head_sha}`;
    if (!knownJobs.has(job.name)) {
      return `unexpected job ${job.name} is ${job.status}/${job.conclusion}`;
    }
  }

  const edited = latest.get("edited-metadata");
  if (edited !== undefined && (edited.status !== "completed" || edited.conclusion !== "skipped")) {
    return `edited-metadata is ${edited.status}/${edited.conclusion}`;
  }

  const required = requiredJobSteps(sourceEvent, expected);
  for (const [name, steps] of required) {
    const job = latest.get(name);
    if (job === undefined) return `run ${run.id} has no ${name} job`;
    if (job.status !== "completed" || job.conclusion !== "success") {
      return `${name} is ${job.status}/${job.conclusion}`;
    }
    const stepReason = rejectSteps(job, steps);
    if (stepReason !== undefined) return stepReason;
  }

  if (!expected.tools) {
    const nativeReason = rejectOptionalJob(
      "native-smoke",
      latest.get("native-smoke"),
      nativeSmokeSteps,
    );
    if (nativeReason !== undefined) return nativeReason;
  }
  for (const name of ["pack", "pack-lint", "pack-tools"]) {
    if (required.has(name)) continue;
    const job = latest.get(name);
    if (job !== undefined && (job.status !== "completed" || job.conclusion !== "skipped")) {
      return `${name} is ${job.status}/${job.conclusion}`;
    }
  }

  const validateJob = latest.get("validate");
  if (validateJob === undefined) return `run ${run.id} has no validate job`;
  if (artifact === undefined) return "missing artifact metadata";
  return rejectArtifactBinding(run, validateJob, artifact, expected);
}

async function probeArtifactsOnce(
  api: GitHubApi,
  repo: string,
  expected: ReuseExpectation,
): Promise<ProbeResult> {
  const reasons: string[] = [];
  const artifactName = `${artifactPrefix}${expected.validationKey}`;
  const artifacts = await api.listArtifacts(repo, artifactName);
  const candidates = [...artifacts]
    .filter((artifact) => !artifact.expired && artifact.name === artifactName)
    .sort((a, b) => b.id - a.id)
    .slice(0, maxArtifactCandidates);

  for (const artifact of candidates) {
    const workflowRun = artifact.workflow_run;
    const runId = workflowRun?.id;
    if (runId === undefined || !Number.isSafeInteger(runId) || runId < 1) {
      reasons.push(`artifact ${artifact.id} has no workflow_run id`);
      continue;
    }
    if (
      workflowRun?.repository_id !== expected.repositoryId ||
      workflowRun.head_repository_id !== expected.repositoryId
    ) {
      reasons.push(`artifact ${artifact.id} came from another repository`);
      continue;
    }
    const run = await api.getRun(repo, runId);
    const headerReason = rejectRunHeader(run, expected);
    if (headerReason !== undefined) {
      reasons.push(headerReason);
      continue;
    }
    const pullRequestCompare =
      run.event === "pull_request"
        ? await api.compareCommits(repo, expected.baseSha, run.head_sha)
        : undefined;
    const jobs = await api.listRunJobs(repo, runId);
    const reason = rejectRun(run, jobs, expected, artifact, pullRequestCompare);
    if (reason === undefined) {
      return { reuse: true, runId: run.id, sourceEvent: run.event };
    }
    reasons.push(reason);
  }

  return {
    reuse: false,
    reason: reasons.join("; ") || "no matching completed validation marker found",
  };
}

export async function findReusableRun(
  api: GitHubApi,
  repo: string,
  expected: ReuseExpectation,
  wait: (ms: number) => Promise<void> = delay,
): Promise<ProbeResult> {
  if (expected.targetEvent !== "merge_group" && expected.targetEvent !== "push") {
    return { reuse: false, reason: `reuse is disabled for ${expected.targetEvent} events` };
  }
  if (!sha256Pattern.test(expected.validationKey)) {
    return { reuse: false, reason: "validation key is missing or invalid" };
  }

  const attempts = expected.targetEvent === "push" ? pushWaitAttempts : 1;
  let lastReason = "no matching completed validation marker found";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const result = await probeArtifactsOnce(api, repo, expected);
    if (result.reuse) return result;
    lastReason = result.reason;

    if (expected.targetEvent !== "push" || attempt >= attempts) break;
    // Wait briefly only while a merge-group run for this exact commit is still
    // finishing its marker upload; never bypass marker verification.
    const mergeRuns = await api.listMergeGroupRuns(repo, expected.headSha);
    if (!mergeRuns.some((run) => run.status !== "completed")) break;
    await wait(pushWaitPauseMs);
  }
  return { reuse: false, reason: lastReason };
}

async function ghApi<T>(endpoint: string, paginate = false): Promise<T> {
  const args = ["api", ...(paginate ? ["--paginate", "--slurp"] : []), endpoint];
  const result = await runCommandAsync("gh", args, process.cwd(), apiTimeoutMs);
  if (result.status !== 0) {
    const detail = result.stderr.trim().split("\n")[0] ?? "";
    throw new Error(`gh api ${endpoint} failed: ${detail}`);
  }
  return JSON.parse(result.stdout) as T;
}

function createGhApi(): GitHubApi {
  return {
    async listArtifacts(repo: string, name: string): Promise<readonly ArtifactRecord[]> {
      const { artifacts } = await ghApi<{ artifacts: ArtifactRecord[] }>(
        `repos/${repo}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=20`,
      );
      return artifacts;
    },
    getRun(repo: string, runId: number): Promise<WorkflowRun> {
      return ghApi<WorkflowRun>(`repos/${repo}/actions/runs/${runId}`);
    },
    async listRunJobs(repo: string, runId: number): Promise<readonly WorkflowJob[]> {
      const pages = await ghApi<{ jobs: WorkflowJob[] }[]>(
        `repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
        true,
      );
      return pages.flatMap((page) => page.jobs);
    },
    async listMergeGroupRuns(repo: string, headSha: string): Promise<readonly WorkflowRun[]> {
      const { workflow_runs: runs } = await ghApi<{ workflow_runs: WorkflowRun[] }>(
        `repos/${repo}/actions/workflows/validate.yml/runs?event=merge_group&head_sha=${headSha}&per_page=10`,
      );
      return runs;
    },
    compareCommits(repo: string, baseSha: string, headSha: string): Promise<CompareResult> {
      return ghApi<CompareResult>(`repos/${repo}/compare/${baseSha}...${headSha}`);
    },
  };
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is unset`);
  return value;
}

function parseBoolEnv(name: string): boolean {
  const value = requiredEnv(name);
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${name} must be "true" or "false", got ${value}`);
}

function gitTree(ref: string, cwd: string): string {
  const result = runCommand(
    "git",
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{tree}`],
    cwd,
  );
  if (result.status !== 0) {
    throw new Error(`git rev-parse ${ref}^{tree} failed: ${result.stderr.trim()}`);
  }
  const tree = result.stdout.trim();
  if (!sha1Pattern.test(tree)) throw new Error(`unexpected tree hash for ${ref}: ${tree}`);
  return tree;
}

function didProducerFilesChange(baseSha: string, cwd: string): boolean {
  if (!sha1Pattern.test(baseSha)) return true;
  try {
    const result = runCommand(
      "git",
      [
        "diff",
        "--quiet",
        "--no-ext-diff",
        "--no-renames",
        baseSha,
        "HEAD",
        "--",
        ...trustedProducerFiles,
      ],
      cwd,
    );
    // Fail closed on status 1 (changed) or any git error (>1).
    return result.status !== 0;
  } catch {
    return true;
  }
}

function writeOutput(lines: readonly string[]): void {
  const target = process.env.GITHUB_OUTPUT;
  if (target !== undefined && target !== "") {
    appendFileSync(target, `${lines.join("\n")}\n`);
  }
}

function runComputeCli(): void {
  let key = "";
  try {
    const baseSha = requiredEnv("BASE_SHA");
    if (!sha1Pattern.test(baseSha)) throw new Error(`BASE_SHA is ${baseSha}`);
    const tools = parseBoolEnv("TOOLS");
    const docsOnly = parseBoolEnv("DOCS_ONLY");
    const runnerOs = requiredEnv("RUNNER_OS");
    const runnerArch = requiredEnv("RUNNER_ARCH");
    const cwd = process.cwd();
    const tree = gitTree("HEAD", cwd);
    const baseTree = gitTree(baseSha, cwd);
    const toolchainDigest = computeToolchainDigest(cwd);
    key = computeValidationKey({
      tree,
      baseTree,
      tools,
      docsOnly,
      runnerOs,
      runnerArch,
      nodeVersion: process.versions.node,
      toolchainDigest,
    });
    console.log(`Validation key: ${key}`);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(
      `::warning::Could not compute validation key: ${message.replaceAll(/\s+/gu, " ")}. Reuse will be skipped.`,
    );
  }
  writeOutput([`key=${key}`]);
}

async function runProbeCli(): Promise<void> {
  let reuse = false;
  let runId = "";
  const headSha = process.env.GITHUB_SHA ?? "";
  try {
    const event = requiredEnv("GITHUB_EVENT_NAME");
    if (event !== "merge_group" && event !== "push") {
      console.log(`Full validation: reuse is disabled for ${event} events.`);
      writeOutput(["reuse=false", "run_id="]);
      return;
    }
    const repo = requiredEnv("GITHUB_REPOSITORY");
    if (!repositoryPattern.test(repo)) throw new Error(`GITHUB_REPOSITORY is ${repo}`);
    const repositoryId = Number(requiredEnv("GITHUB_REPOSITORY_ID"));
    if (!Number.isSafeInteger(repositoryId) || repositoryId < 1) {
      throw new Error("GITHUB_REPOSITORY_ID is not a positive integer");
    }
    if (!sha1Pattern.test(headSha)) throw new Error(`GITHUB_SHA is ${headSha}`);
    const tools = parseBoolEnv("TOOLS");
    const docsOnly = parseBoolEnv("DOCS_ONLY");
    const validationKey = process.env.VALIDATION_KEY ?? "";
    if (!sha256Pattern.test(validationKey)) {
      console.log("Full validation: validation key is missing or invalid.");
      writeOutput(["reuse=false", "run_id="]);
      return;
    }
    const baseSha = process.env.BASE_SHA ?? "";
    const producerFilesChanged = didProducerFilesChange(baseSha, process.cwd());
    const result = await findReusableRun(createGhApi(), repo, {
      targetEvent: event,
      repositoryId,
      headSha,
      baseSha,
      tools,
      docsOnly,
      validationKey,
      producerFilesChanged,
      nowMs: Date.now(),
    });
    if (result.reuse) {
      reuse = true;
      runId = String(result.runId);
      console.log(
        `::notice::Reusing verified ${result.sourceEvent} validation from run ${result.runId}.`,
      );
    } else {
      console.log(`Full validation: ${result.reason}.`);
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(
      `::warning::Running full validation: ${message.replaceAll(/\s+/gu, " ")}. Inspect gh run list --workflow validate.yml --commit ${headSha}.`,
    );
  }
  writeOutput([`reuse=${reuse}`, `run_id=${runId}`]);
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === "compute") {
    runComputeCli();
  } else if (mode === "probe") {
    await runProbeCli();
  } else {
    console.error("Usage: node tools/validation-key.ts <compute|probe>");
    process.exitCode = 1;
  }
}
