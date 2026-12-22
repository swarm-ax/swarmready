import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseSync, Visitor } from "oxc-parser";
import { parse } from "yaml";

import { runCommand } from "./git.ts";
import {
  type Job,
  type Run,
  linuxImages,
  macOSJob,
  queueBranchPrefix,
  rejectRun,
  releaseWorkflow,
  requiredJobs,
  runtimes,
} from "./tools-reuse.ts";

interface WorkflowJob {
  name?: string;
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  strategy?: { matrix: { os: string[]; node: string[] } };
  steps?: {
    id?: string;
    name?: string;
    uses?: string;
    with?: Record<string, unknown>;
    run?: string;
    env?: Record<string, string>;
  }[];
}

function readWorkflow(name: string) {
  return parse(
    readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8"),
  ) as { jobs: Record<string, WorkflowJob | undefined> };
}

const sha = "0123456789abcdef0123456789abcdef01234567";
const repositoryId = 42;
const expected = { repositoryId, sha };

function verifiedRun(): Run {
  return {
    id: 100,
    path: releaseWorkflow,
    event: "merge_group",
    head_sha: sha,
    head_branch: `${queueBranchPrefix}pr-1-${"f".repeat(40)}`,
    status: "completed",
    conclusion: "success",
    repository: { id: repositoryId },
    head_repository: { id: repositoryId },
  };
}

function verifiedJobs(): Job[] {
  let id = 1;
  const jobs: Job[] = [...requiredJobs].map(([name, steps]) => ({
    id: id++,
    name,
    head_sha: sha,
    status: "completed",
    conclusion: "success",
    steps: [
      { name: "Set up job", status: "completed", conclusion: "success" },
      { name: "Retry Node setup", status: "completed", conclusion: "skipped" },
      ...steps.map((step) => ({ name: step, status: "completed", conclusion: "success" })),
      { name: "Complete job", status: "completed", conclusion: "success" },
    ],
  }));
  for (const name of [macOSJob, "release", "npm"]) {
    jobs.push({ id: id++, name, head_sha: sha, status: "completed", conclusion: "skipped" });
  }
  return jobs;
}

function edit(name: string, change: (job: Job) => Job) {
  return verifiedJobs().map((job) => (job.name === name ? change(job) : job));
}

const leg = `matrix / ${linuxImages[0]} / ${runtimes[0]}`;
const nativeX64 = "build / native (linux-x64)";
const nativeArm64 = "build / native (linux-arm64)";
const packageJob = "build / package";

function legJob() {
  const job = verifiedJobs().find((candidate) => candidate.name === leg);
  assert.ok(job !== undefined);
  return job;
}

await test("the expected jobs match the merge-group Linux legs and the workflow step names", () => {
  const release = readWorkflow("tools-release");
  const build = readWorkflow("tools-build");
  const matrix = readWorkflow("tools-matrix");
  const smoke = matrix.jobs.smoke;
  assert.ok(smoke?.strategy !== undefined);
  assert.deepEqual(smoke.strategy.matrix.os, linuxImages);
  // Merge groups pass linux-only, which skips this job.
  assert.equal(`matrix / ${matrix.jobs["smoke-macos"]?.name}`, macOSJob);
  assert.deepEqual(smoke.strategy.matrix.node, runtimes);
  const names = (job: WorkflowJob | undefined) => (job?.steps ?? []).map((step) => step.name);
  const stepsOf = new Map([
    ["changes", names(release.jobs.changes)],
    ...["linux-x64", "linux-arm64"].map(
      (target) =>
        [
          `build / ${build.jobs.native?.name?.replace("${{ matrix.target }}", target)}`,
          names(build.jobs.native),
        ] as const,
    ),
    [packageJob, names(build.jobs.package)],
    ["tools-gate", names(release.jobs["tools-gate"])],
    ...linuxImages.flatMap((os) =>
      runtimes.map((runtime) => [`matrix / ${os} / ${runtime}`, names(smoke)] as const),
    ),
  ]);
  assert.deepEqual([...requiredJobs.keys()].sort(), [...stepsOf.keys()].sort());
  for (const [job, steps] of requiredJobs) {
    for (const step of steps)
      assert.ok(stepsOf.get(job)?.includes(step) === true, `${job}: ${step}`);
  }
  assert.deepEqual(Object.keys(release.jobs).sort(), [
    "build",
    "changes",
    "matrix",
    "npm",
    "release",
    "tools-gate",
  ]);
});

await test("a complete successful merge-group run of this commit is reusable", () => {
  assert.equal(rejectRun(verifiedRun(), verifiedJobs(), expected), undefined);
  // A failed-job rerun replaces the earlier attempt of the same job.
  const rerun = [
    ...edit(leg, (job) => ({ ...job, conclusion: "failure" })),
    { ...legJob(), id: 999 },
  ];
  assert.equal(rejectRun(verifiedRun(), rerun, expected), undefined);
});

const runRows: [string, Partial<Run>, RegExp][] = [
  ["another workflow", { path: ".github/workflows/validate.yml" }, /validate\.yml/u],
  ["a pull request run", { event: "pull_request" }, /pull_request run/u],
  ["a push run", { event: "push" }, /push run/u],
  ["another commit", { head_sha: "f".repeat(40) }, /tested f{40}/u],
  ["a non-queue branch", { head_branch: "main" }, /not a main merge-queue branch/u],
  ["another base branch", { head_branch: "gh-readonly-queue/next/pr-1-x" }, /merge-queue/u],
  ["a missing branch", { head_branch: null }, /merge-queue/u],
  ["a fork head", { head_repository: { id: 7 } }, /another repository/u],
  ["a missing head repository", { head_repository: null }, /another repository/u],
  ["another repository", { repository: { id: 7 } }, /another repository/u],
  ["a running run", { status: "in_progress", conclusion: null }, /in_progress/u],
  ["a failed run", { conclusion: "failure" }, /completed\/failure/u],
  ["a cancelled run", { conclusion: "cancelled" }, /completed\/cancelled/u],
];

for (const [name, change, reason] of runRows) {
  await test(`reuse rejects ${name}`, () => {
    assert.match(
      rejectRun({ ...verifiedRun(), ...change }, verifiedJobs(), expected) ?? "",
      reason,
    );
  });
}

const jobRows: [string, Job[], RegExp][] = [
  ["a missing Linux leg", verifiedJobs().filter((job) => job.name !== leg), /no matrix \//u],
  ["a missing ARM64 build", verifiedJobs().filter((job) => job.name !== nativeArm64), /no build/u],
  ["a missing gate", verifiedJobs().filter((job) => job.name !== "tools-gate"), /no tools-gate/u],
  ["a failed leg", edit(leg, (job) => ({ ...job, conclusion: "failure" })), /failure/u],
  ["a skipped build", edit(nativeX64, (job) => ({ ...job, conclusion: "skipped" })), /skip/u],
  ["a running gate", edit("tools-gate", (job) => ({ ...job, status: "queued" })), /queued/u],
  ["a job without steps", edit(leg, (job) => ({ ...job, steps: [] })), /no steps/u],
  [
    "a skipped native build step",
    edit(nativeX64, (job) => ({
      ...job,
      steps: (job.steps ?? []).map((step) =>
        step.name === "Build native targets" ? { ...step, conclusion: "skipped" } : step,
      ),
    })),
    /Build native targets did not run once and pass/u,
  ],
  [
    "a missing rehearsal step",
    edit(packageJob, (job) => ({
      ...job,
      steps: (job.steps ?? []).filter(
        (step) => step.name !== "Rehearse and compare packed executables",
      ),
    })),
    /Rehearse and compare packed executables/u,
  ],
  [
    "a failed step that continued",
    edit(leg, (job) => ({
      ...job,
      steps: [...(job.steps ?? []), { name: "Retry", status: "completed", conclusion: "failure" }],
    })),
    /step Retry is completed\/failure/u,
  ],
  [
    "an unfinished step",
    edit(leg, (job) => ({
      ...job,
      steps: [...(job.steps ?? []), { name: "Post", status: "in_progress", conclusion: null }],
    })),
    /step Post is in_progress/u,
  ],
  [
    "a job from another commit",
    edit(leg, (job) => ({ ...job, head_sha: "f".repeat(40) })),
    /tested f{40}/u,
  ],
  ["a release that ran", edit("release", (job) => ({ ...job, conclusion: "success" })), /release/u],
  [
    "a macOS smoke that ran",
    edit(macOSJob, (job) => ({ ...job, conclusion: "success" })),
    /unexpected job matrix \/ macos-15 is completed\/success/u,
  ],
  [
    "an unexpected macOS leg",
    [
      ...verifiedJobs(),
      {
        id: 500,
        name: "matrix / macos-15 / bun",
        head_sha: sha,
        status: "completed",
        conclusion: "success",
      },
    ],
    /unexpected job matrix \/ macos-15/u,
  ],
  [
    "a rerun whose latest attempt failed",
    [...verifiedJobs(), { ...legJob(), id: 999, conclusion: "failure" }],
    /failure/u,
  ],
];

for (const [name, jobs, reason] of jobRows) {
  await test(`reuse rejects ${name}`, () => {
    assert.match(rejectRun(verifiedRun(), jobs, expected) ?? "", reason);
  });
}

function runReuse(t: { after: (fn: () => void) => void }, environment: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "tools-reuse-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "output");
  const result = runCommand(
    "env",
    [
      "-i",
      `AGENT_EVIDENCE_ROOT_WITHIN=${dir}`,
      `PATH=${dir}`,
      `GITHUB_OUTPUT=${output}`,
      ...environment,
      process.execPath,
      fileURLToPath(new URL("./tools-reuse.ts", import.meta.url)),
    ],
    dir,
  );
  return { result, output: readFileSync(output, "utf8") };
}

await test("the reuse step selects the full matrix when GitHub cannot be queried", (t) => {
  const { result, output } = runReuse(t, [
    "GITHUB_REPOSITORY=owner/repo",
    `GITHUB_REPOSITORY_ID=${repositoryId}`,
    `GITHUB_SHA=${sha}`,
  ]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(output, "linux=false\n");
  assert.match(result.stdout, /^::warning::Running full tools validation: gh api /u);
  assert.match(result.stdout, /gh run list --workflow tools-release\.yml --event merge_group/u);
});

const invalidRows = [
  ["a missing repository id", ["GITHUB_REPOSITORY=owner/repo", `GITHUB_SHA=${sha}`]],
  [
    "a non-numeric repository id",
    ["GITHUB_REPOSITORY=owner/repo", "GITHUB_REPOSITORY_ID=x", `GITHUB_SHA=${sha}`],
  ],
  ["a short commit", ["GITHUB_REPOSITORY=owner/repo", "GITHUB_REPOSITORY_ID=1", "GITHUB_SHA=abc"]],
  [
    "an injected repository",
    ["GITHUB_REPOSITORY=owner/repo?x=1", "GITHUB_REPOSITORY_ID=1", `GITHUB_SHA=${sha}`],
  ],
] as const;

for (const [name, environment] of invalidRows) {
  await test(`the reuse step selects the full matrix for ${name}`, (t) => {
    const { result, output } = runReuse(t, [...environment]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(output, "linux=false\n");
    assert.match(result.stdout, /^::warning::Running full tools validation: /u);
  });
}

await test("main reads only Actions metadata and builds every target when reuse fails", () => {
  const main = readWorkflow("tools-main");
  const reuse = main.jobs.reuse;
  assert.ok(reuse !== undefined);
  assert.equal(reuse.needs, "changes");
  assert.equal(reuse.if, "needs.changes.outputs.tools == 'true'");
  assert.deepEqual(reuse.permissions, { actions: "read", contents: "read" });
  assert.deepEqual(reuse.outputs, { linux: "${{ steps.merge-group.outputs.linux }}" });
  const step = reuse.steps?.find((candidate) => candidate.id === "merge-group");
  assert.ok(step !== undefined);
  assert.equal(step.run, "node tools/tools-reuse.ts");
  assert.deepEqual(step.env, { GH_TOKEN: "${{ github.token }}" });
});

function localImports(root: string, entry: string): string[] {
  const visited = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift();
    if (file === undefined || visited.has(file)) continue;
    visited.add(file);
    const source = readFileSync(join(root, file), "utf8");
    const parsed = parseSync(file, source);
    assert.deepEqual(parsed.errors, [], `parse errors in ${file}`);
    const specifiers: string[] = [];
    new Visitor({
      ImportDeclaration({ source: module }) {
        specifiers.push(module.value);
      },
      ExportAllDeclaration({ source: module }) {
        specifiers.push(module.value);
      },
      ExportNamedDeclaration({ source: module }) {
        if (module !== null) specifiers.push(module.value);
      },
      ImportExpression({ source: module }) {
        assert.ok(
          module.type === "Literal" && typeof module.value === "string",
          `non-literal dynamic import in ${file}`,
        );
        specifiers.push(module.value);
      },
    }).visit(parsed.program);
    for (const specifier of specifiers) {
      if (specifier.startsWith("node:")) continue;
      assert.ok(
        specifier.startsWith("./") || specifier.startsWith("../"),
        `non-relative import ${specifier} in ${file}`,
      );
      queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)));
    }
  }
  return [...visited].sort();
}

await test("the reuse sparse-checkout includes tools-reuse.ts and every local import", (t) => {
  const main = readWorkflow("tools-main");
  const checkout = main.jobs.reuse?.steps?.find(
    (step) => step.uses?.startsWith("actions/checkout@") === true,
  );
  const raw = checkout?.with?.["sparse-checkout"];
  assert.ok(typeof raw === "string");
  assert.equal(checkout?.with?.["sparse-checkout-cone-mode"], false);
  const entries = raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const root = fileURLToPath(new URL("..", import.meta.url));
  const closure = localImports(root, "tools/tools-reuse.ts");
  assert.ok(closure.includes("tools/git.ts"));
  for (const file of [".nvmrc", ...closure]) {
    assert.ok(entries.includes(file), `missing ${file} in tools-main.yml sparse-checkout`);
  }

  const dir = mkdtempSync(join(tmpdir(), "tools-reuse-sparse-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of entries) {
    const target = join(dir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(join(root, file), target);
  }
  const output = join(dir, "output");
  const result = runCommand(
    "env",
    [
      "-i",
      `AGENT_EVIDENCE_ROOT_WITHIN=${dir}`,
      `PATH=${dir}`,
      `GITHUB_OUTPUT=${output}`,
      "GITHUB_REPOSITORY=owner/repo",
      `GITHUB_REPOSITORY_ID=${repositoryId}`,
      `GITHUB_SHA=${sha}`,
      process.execPath,
      "tools/tools-reuse.ts",
    ],
    dir,
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(output, "utf8"), "linux=false\n");
  assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND/u);
});
