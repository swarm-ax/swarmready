import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runCommand, runCommandAsync } from "./git.ts";
import type {
  ArtifactRecord,
  CompareFile,
  CompareResult,
  WorkflowJob,
  WorkflowRun,
} from "./validation-key.ts";

export const releaseWorkflow = ".github/workflows/tools-release.yml";
const buildWorkflow = ".github/workflows/tools-build.yml";
const producerFiles = [
  releaseWorkflow,
  buildWorkflow,
  ".github/workflows/tools-matrix.yml",
  ".github/workflows/tools-main.yml",
  ".gitattributes",
  ".nvmrc",
  "tools/tools-changed.sh",
  "tools/tools-reuse.ts",
  "tools/git.ts",
  "tools/package-assets.ts",
  "tsconfig.json",
  "packages/swarmready-tools/npm/",
  "packages/swarmready-tools/native/",
  "packages/swarmready-tools/package.json",
  "packages/swarmready-tools/build.ts",
  "packages/swarmready-tools/check-native.ts",
  "packages/swarmready-tools/native-posix-probe.ts",
  "packages/swarmready-tools/native-smoke.ts",
  "packages/swarmready-tools/native-smoke-cache.ts",
  "packages/swarmready-tools/registry.ts",
];
const keyVersion = "tools-validation-key-v1";
export const artifactPrefix = "tools-validation-key-";
export const maxAgeMs = 2 * 60 * 60 * 1000;
const uploadStartToleranceMs = 5_000;
const uploadEndToleranceMs = 60_000;
const shaPattern = /^[0-9a-f]{40}$/u;
const mainRef = "refs/heads/main";

export const linuxImages = ["ubuntu-24.04", "ubuntu-24.04-arm"];
export const runtimes = ["24.17.0", "26.15.0", "bun"];
export const uploadStep = "Upload tools validation marker";
const nativeSteps = ["Build native targets", "Upload transport fixtures"];
const macOSJob = "matrix / macos-15";
const macOSTransport = ["Run the cross-linked Darwin arm64 transport"];
export const requiredJobs = new Map<string, readonly string[]>([
  ["changes", ["Select tools validation against the event base"]],
  ["build / native (linux-x64)", nativeSteps],
  ["build / native (linux-arm64)", nativeSteps],
  ["build / native (darwin-arm64)", nativeSteps],
  [
    "build / package",
    [
      "Build the JavaScript package",
      "Test launcher layouts and static shells",
      "Rehearse and compare packed executables",
    ],
  ],
  ...linuxImages.flatMap((os) =>
    runtimes.map(
      (runtime) =>
        [
          `matrix / ${os} / ${runtime}`,
          [
            ...(runtime === runtimes[0]
              ? [
                  "Run the optimized GNU and musl transports",
                  "Check unprivileged retirement",
                  "Check strict retirement in Linux",
                ]
              : []),
            "Run both bins natively and without optional packages",
          ],
        ] as const,
    ),
  ),
  [
    "tools-gate",
    ["Require build and matrix for tools changes", "Prepare tools validation marker", uploadStep],
  ],
]);
const skippedJobs = new Set(["reuse", "release", "npm"]);

interface PullRequestRun extends WorkflowRun {
  pull_requests?: {
    base?: { ref?: string; sha?: string; repo?: { id: number } };
    head?: { sha?: string; repo?: { id: number } };
  }[];
}

interface Expected {
  repositoryId: number;
  key: string;
  nowMs: number;
}

function boundRun(artifact: ArtifactRecord, expected: Expected): number | undefined {
  const run = artifact.workflow_run;
  const age = expected.nowMs - Date.parse(artifact.created_at);
  if (
    artifact.expired !== false ||
    artifact.name !== artifactPrefix + expected.key ||
    !(age >= -uploadEndToleranceMs && age <= maxAgeMs) ||
    run?.repository_id !== expected.repositoryId ||
    run.head_repository_id !== expected.repositoryId ||
    !shaPattern.test(run.head_sha ?? "") ||
    !Number.isSafeInteger(run.id) ||
    run.id < 1
  )
    return undefined;
  return run.id;
}

function isTrustedPullRequest(run: PullRequestRun, artifact: ArtifactRecord, expected: Expected) {
  if (
    run.id !== artifact.workflow_run?.id ||
    run.head_sha !== artifact.workflow_run.head_sha ||
    run.path !== releaseWorkflow ||
    run.event !== "pull_request" ||
    run.status !== "completed" ||
    run.conclusion !== "success" ||
    run.repository?.id !== expected.repositoryId ||
    run.head_repository?.id !== expected.repositoryId
  )
    return false;
  // GitHub can omit the association once the pull request merges.
  const associated: PullRequestRun["pull_requests"] = Array.isArray(run.pull_requests)
    ? run.pull_requests
    : undefined;
  if (associated === undefined) return run.pull_requests === undefined;
  if (associated.length === 0) return true;
  if (associated.length !== 1) return false;
  const pr = associated[0];
  const base = pr?.base?.sha;
  return (
    pr?.base?.ref === "main" &&
    pr.base.repo?.id === expected.repositoryId &&
    pr.head?.sha === run.head_sha &&
    pr.head.repo?.id === expected.repositoryId &&
    base !== undefined &&
    shaPattern.test(base) &&
    localProducerFilesUnchanged(base)
  );
}

function isProducer(file: string) {
  return producerFiles.some((path) => (path.endsWith("/") ? file.startsWith(path) : file === path));
}

interface ProducerCompare extends CompareResult {
  merge_base_commit?: { sha?: string };
}

function producerFilesUnchanged(compare: ProducerCompare) {
  // GitHub lists the PR side of a three-dot comparison. Also check the main
  // side when it advanced, so both sides use the same marker producers.
  if (compare.status === "diverged") {
    const mergeBase = compare.merge_base_commit?.sha;
    if (
      compare.behind_by === undefined ||
      !Number.isSafeInteger(compare.behind_by) ||
      compare.behind_by < 1 ||
      mergeBase === undefined ||
      !shaPattern.test(mergeBase) ||
      !localProducerFilesUnchanged(mergeBase)
    )
      return false;
  } else if (
    (compare.status !== "ahead" && compare.status !== "identical") ||
    compare.behind_by !== 0
  )
    return false;

  const files: readonly CompareFile[] | undefined = Array.isArray(compare.files)
    ? compare.files
    : undefined;
  return (
    files !== undefined &&
    files.length < 300 &&
    files.every(
      ({ filename, previous_filename }) =>
        typeof filename === "string" &&
        !isProducer(filename) &&
        (previous_filename == null || !isProducer(previous_filename)),
    )
  );
}

function passed(job: WorkflowJob, required: readonly string[]) {
  const steps = job.steps ?? [];
  return (
    job.conclusion === "success" &&
    steps.every(
      (step) =>
        step.status === "completed" &&
        (step.conclusion === "success" || step.conclusion === "skipped"),
    ) &&
    required.every((name) => {
      const matches = steps.filter((step) => step.name === name);
      return matches.length === 1 && matches[0]?.conclusion === "success";
    })
  );
}

function verifiedJobs(run: PullRequestRun, jobs: WorkflowJob[], artifact: ArtifactRecord) {
  // Rerunning just the gate must not refresh an older build or matrix.
  const attempt = run.run_attempt;
  if (attempt === undefined || !Number.isSafeInteger(attempt) || attempt < 1) return false;
  const found = new Set<string>();
  for (const job of jobs) {
    if (job.head_sha !== run.head_sha || job.status !== "completed" || found.has(job.name)) {
      return false;
    }
    found.add(job.name);
    const steps = requiredJobs.get(job.name);
    if (steps === undefined) {
      if (job.name === macOSJob) {
        if (
          job.conclusion !== "skipped" &&
          (job.run_attempt !== attempt || !passed(job, macOSTransport))
        )
          return false;
      } else if (!skippedJobs.has(job.name) || job.conclusion !== "skipped") return false;
    } else if (job.run_attempt !== attempt || !passed(job, steps)) {
      return false;
    }
  }
  if (![...requiredJobs.keys()].every((name) => found.has(name))) return false;
  const gate = jobs.find((job) => job.name === "tools-gate");
  const upload = gate?.steps?.find((step) => step.name === uploadStep);
  const started = Date.parse(upload?.started_at ?? "");
  const completed = Date.parse(upload?.completed_at ?? "");
  const created = Date.parse(artifact.created_at);
  return (
    started <= completed &&
    started - uploadStartToleranceMs <= created &&
    created <= completed + uploadEndToleranceMs
  );
}

function git(args: string[]) {
  const result = runCommand("git", args, process.cwd());
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

function environment(name: string) {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") throw new Error(`${name} is unset`);
  return value;
}

function localProducerFilesUnchanged(base: string) {
  const result = runCommand(
    "git",
    ["diff", "--quiet", "--no-ext-diff", "--no-renames", base, "HEAD", "--", ...producerFiles],
    process.cwd(),
  );
  return result.status === 0;
}

function toolsKey(base: string) {
  if (!shaPattern.test(base) || git(["rev-parse", "HEAD"]).trim() !== environment("GITHUB_SHA")) {
    throw new Error("The event base or checkout SHA is invalid");
  }
  if (!localProducerFilesUnchanged(base))
    throw new Error("Tools producer files differ from the event base");
  const pin = (file: string) =>
    /^  SHARED_SHA: ([0-9a-f]{40})$/mu.exec(git(["show", `HEAD:${file}`]))?.[1];
  const shared = pin(buildWorkflow);
  if (shared === undefined || shared !== pin(releaseWorkflow)) {
    throw new Error("Tools release and build SHARED_SHA pins must agree");
  }
  const listing = runCommand("bash", ["tools/tools-changed.sh", "--list"], process.cwd());
  if (listing.status !== 0 || !listing.stdout.endsWith("\0")) {
    throw new Error("Could not read the tools path list");
  }
  const paths = listing.stdout.slice(0, -1).split("\0");
  // Git tree records include the path, mode, and content ID, even in a sparse checkout.
  const subtree = git([
    "-c",
    "core.quotePath=true",
    "ls-tree",
    "-r",
    "--full-tree",
    "HEAD",
    "--",
    ...paths,
  ]);
  if (subtree === "") throw new Error("The tools subtree is empty");
  const inputs = [
    keyVersion,
    shared,
    environment("RUNNER_OS"),
    environment("RUNNER_ARCH"),
    subtree,
  ];
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
}

async function api<T>(endpoint: string, paginate = false): Promise<T> {
  const args = ["api", ...(paginate ? ["--paginate", "--slurp"] : []), endpoint];
  const result = await runCommandAsync("gh", args, process.cwd(), 8_000);
  if (result.status !== 0) throw new Error(`gh api ${endpoint} failed`);
  return JSON.parse(result.stdout) as T;
}

async function findRun(base: string, key: string) {
  const repo = environment("GITHUB_REPOSITORY");
  const repositoryId = Number(environment("GITHUB_REPOSITORY_ID"));
  if (
    !/^[\w.-]+\/[\w.-]+$/u.test(repo) ||
    !Number.isSafeInteger(repositoryId) ||
    repositoryId < 1
  ) {
    throw new Error("Invalid GitHub repository identity");
  }
  const root = `repos/${repo}`;
  const name = artifactPrefix + key;
  const { artifacts } = await api<{ artifacts: ArtifactRecord[] }>(
    `${root}/actions/artifacts?name=${name}&per_page=5`,
  );
  for (const artifact of artifacts.slice(0, 5)) {
    try {
      const expected = { repositoryId, key, nowMs: Date.now() };
      const id = boundRun(artifact, expected);
      if (id === undefined) continue;
      const endpoint = `${root}/actions/runs/${id}`;
      const run = await api<PullRequestRun>(endpoint);
      if (!isTrustedPullRequest(run, artifact, expected)) continue;
      const compare = await api<ProducerCompare>(`${root}/compare/${base}...${run.head_sha}`);
      if (!producerFilesUnchanged(compare)) continue;
      const pages = await api<{ jobs: WorkflowJob[] }[]>(
        `${endpoint}/jobs?filter=latest&per_page=100`,
        true,
      );
      if (
        verifiedJobs(
          run,
          pages.flatMap((page) => page.jobs),
          artifact,
        ) &&
        boundRun(artifact, { ...expected, nowMs: Date.now() }) !== undefined
      )
        return run.id;
    } catch {
      // The artifacts and producing runs can disappear between requests.
    }
  }
  return undefined;
}

function prepareMarker() {
  if (
    process.env.GITHUB_EVENT_NAME !== "pull_request" ||
    process.env.PR_BASE_REF !== "main" ||
    !/^[1-9][0-9]*$/u.test(environment("GITHUB_REPOSITORY_ID")) ||
    process.env.PR_HEAD_REPOSITORY_ID !== process.env.GITHUB_REPOSITORY_ID
  )
    return;
  const base = environment("BASE_SHA");
  const head = environment("PR_HEAD_SHA");
  const parents = git(["show", "-s", "--format=%P", "HEAD"]).trim();
  if (!shaPattern.test(head) || parents !== `${base} ${head}`) {
    throw new Error("The PR merge checkout does not match the event parents");
  }
  const key = toolsKey(base);
  const dir = mkdtempSync(join(environment("RUNNER_TEMP"), "tools-validation-"));
  const marker = join(dir, "marker.txt");
  writeFileSync(marker, `${key}\n`);
  appendFileSync(environment("GITHUB_OUTPUT"), `key=${key}\npath=${marker}\n`);
}

async function probe() {
  let run: number | undefined;
  const event = process.env.GITHUB_EVENT_NAME;
  const ref = process.env.GITHUB_REF ?? "";
  if (
    (event === "merge_group" && ref.startsWith("refs/heads/gh-readonly-queue/main/")) ||
    (event === "push" && ref === mainRef && process.env.GITHUB_REF_TYPE === "branch")
  ) {
    try {
      const base = environment("BASE_SHA");
      run = await findRun(base, toolsKey(base));
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(`::warning::Running full tools validation: ${message.replaceAll(/\s+/gu, " ")}.`);
    }
  }
  if (run === undefined) console.log("Full tools validation: no verified PR marker.");
  else console.log(`::notice::Reusing Linux tools validation from pull request run ${run}.`);
  appendFileSync(environment("GITHUB_OUTPUT"), `linux=${run !== undefined}\n`);
}

if (import.meta.main) {
  if (process.argv[2] === "mark") {
    try {
      prepareMarker();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(
        `::warning::Skipping tools validation marker: ${message.replaceAll(/\s+/gu, " ")}.`,
      );
    }
  } else {
    await probe();
  }
}
