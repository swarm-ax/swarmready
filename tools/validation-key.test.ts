import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { test } from "node:test";

import {
  type ArtifactRecord,
  type GitHubApi,
  type ReuseExpectation,
  type WorkflowJob,
  type WorkflowRun,
  artifactPrefix,
  computeToolchainDigest,
  computeValidationKey,
  fastGatesBaseSteps,
  fastGatesMergeGroupSteps,
  fastGatesPullRequestSteps,
  findReusableRun,
  nativeSmokeStep,
  packTestStep,
  planRequiredSteps,
  prepareMarkerStep,
  queueBranchPrefix,
  rejectRun,
  testShardJobs,
  testShardStep,
  uploadMarkerStep,
  validateGateStep,
  validateWorkflow,
} from "./validation-key.ts";

const headSha = "0123456789abcdef0123456789abcdef01234567";
const treeHash = "1111111111111111111111111111111111111111";
const baseTreeHash = "2222222222222222222222222222222222222222";
const digest = "a".repeat(64);
const validationKey = computeValidationKey({
  tree: treeHash,
  baseTree: baseTreeHash,
  tools: true,
  docsOnly: false,
  runnerOs: "Linux",
  runnerArch: "X64",
  nodeVersion: "26.15.0",
  toolchainDigest: digest,
});
const repositoryId = 42;

const baseExpected: ReuseExpectation = {
  targetEvent: "merge_group",
  repositoryId,
  headSha,
  tools: true,
  docsOnly: false,
  validationKey,
  matchByArtifact: true,
};

function makeRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: 100,
    path: validateWorkflow,
    event: "pull_request",
    head_sha: headSha,
    head_branch: "feat/sample",
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    repository: { id: repositoryId },
    head_repository: { id: repositoryId },
    ...overrides,
  };
}

function makeArtifact(overrides: Partial<ArtifactRecord> = {}): ArtifactRecord {
  return {
    id: 500,
    name: `${artifactPrefix}${validationKey}`,
    expired: false,
    created_at: "2026-12-20T12:00:05Z",
    workflow_run: {
      id: 100,
      repository_id: repositoryId,
      head_repository_id: repositoryId,
      head_sha: headSha,
    },
    ...overrides,
  };
}

function makeSteps(names: readonly string[]) {
  return [
    { name: "Set up job", status: "completed", conclusion: "success" },
    ...names.map((name) => ({
      name,
      status: "completed",
      conclusion: "success",
      ...(name === uploadMarkerStep
        ? { started_at: "2026-12-20T12:00:00Z", completed_at: "2026-12-20T12:00:10Z" }
        : {}),
    })),
    { name: "Complete job", status: "completed", conclusion: "success" },
  ];
}

function makeJobs(
  event: "pull_request" | "merge_group" = "pull_request",
  options: {
    nativeSmoke?: "success" | "skipped";
    packTest?: "success" | "skipped";
    withMarker?: boolean;
  } = {},
): WorkflowJob[] {
  const { nativeSmoke = "success", packTest = "success", withMarker = true } = options;
  let id = 1;
  const fastSteps = [
    ...fastGatesBaseSteps,
    ...(event === "pull_request" ? fastGatesPullRequestSteps : fastGatesMergeGroupSteps),
  ];
  const validateSteps = withMarker
    ? [validateGateStep, prepareMarkerStep, uploadMarkerStep]
    : [validateGateStep];

  return [
    {
      id: id++,
      name: "plan",
      head_sha: headSha,
      status: "completed",
      conclusion: "success",
      run_attempt: 1,
      steps: makeSteps(planRequiredSteps),
    },
    {
      id: id++,
      name: "fast-gates",
      head_sha: headSha,
      status: "completed",
      conclusion: "success",
      run_attempt: 1,
      steps: makeSteps(fastSteps),
    },
    ...testShardJobs.map((name) => ({
      id: id++,
      name,
      head_sha: headSha,
      status: "completed",
      conclusion: "success",
      run_attempt: 1,
      steps: makeSteps([testShardStep]),
    })),
    {
      id: id++,
      name: "native-smoke",
      head_sha: headSha,
      status: "completed",
      conclusion: nativeSmoke,
      run_attempt: 1,
      steps: nativeSmoke === "success" ? makeSteps([nativeSmokeStep]) : [],
    },
    {
      id: id++,
      name: "pack-test",
      head_sha: headSha,
      status: "completed",
      conclusion: packTest,
      run_attempt: 1,
      steps: packTest === "success" ? makeSteps([packTestStep]) : [],
    },
    {
      id: id++,
      name: "edited-metadata",
      head_sha: headSha,
      status: "completed",
      conclusion: "skipped",
      run_attempt: 1,
      steps: [],
    },
    {
      id: id++,
      name: "validate",
      head_sha: headSha,
      status: "completed",
      conclusion: "success",
      run_attempt: 1,
      steps: makeSteps(validateSteps),
    },
  ];
}

function editJob(
  jobs: readonly WorkflowJob[],
  name: string,
  change: (job: WorkflowJob) => WorkflowJob,
): WorkflowJob[] {
  return jobs.map((job) => (job.name === name ? change(job) : job));
}

void test("computeToolchainDigest is deterministic and sensitive to file content and boundaries", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "validation-key-digest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "sub"), { recursive: true });
  writeFileSync(join(dir, "a.txt"), "hello");
  writeFileSync(join(dir, "sub", "b.txt"), "world");

  const first = computeToolchainDigest(dir, ["sub/b.txt", "a.txt"]);
  const second = computeToolchainDigest(dir, ["a.txt", "sub/b.txt"]);
  assert.match(first, /^[0-9a-f]{64}$/u);
  assert.equal(first, second, "file order must not change the digest");

  // Moving a byte across file boundary must change the digest.
  writeFileSync(join(dir, "a.txt"), "hell");
  writeFileSync(join(dir, "sub", "b.txt"), "oworld");
  const shifted = computeToolchainDigest(dir, ["a.txt", "sub/b.txt"]);
  assert.notEqual(shifted, first);

  // Missing file or empty list must throw (fail-closed).
  assert.throws(() => computeToolchainDigest(dir, ["a.txt", "missing.txt"]));
  assert.throws(() => computeToolchainDigest(dir, []), /must not be empty/u);
  assert.equal(path.isAbsolute(dir), true);
});

void test("computeValidationKey is deterministic and changes on every input field", () => {
  const baseInput = {
    tree: treeHash,
    baseTree: baseTreeHash,
    tools: true,
    docsOnly: false,
    runnerOs: "Linux",
    runnerArch: "X64",
    nodeVersion: "26.15.0",
    toolchainDigest: digest,
  };
  const key = computeValidationKey(baseInput);
  assert.match(key, /^[0-9a-f]{64}$/u);
  assert.equal(computeValidationKey({ ...baseInput }), key);

  const mutations = [
    { tree: "3".repeat(40) },
    { baseTree: "4".repeat(40) },
    { tools: false },
    { docsOnly: true },
    { runnerOs: "macOS" },
    { runnerArch: "ARM64" },
    { nodeVersion: "26.16.0" },
    { toolchainDigest: "b".repeat(64) },
  ];
  for (const mutation of mutations) {
    assert.notEqual(
      computeValidationKey({ ...baseInput, ...mutation }),
      key,
      JSON.stringify(mutation),
    );
  }

  assert.throws(() => computeValidationKey({ ...baseInput, tree: "not-a-sha" }));
  assert.throws(() => computeValidationKey({ ...baseInput, baseTree: "1234" }));
  assert.throws(() => computeValidationKey({ ...baseInput, toolchainDigest: "short" }));
  assert.throws(() => computeValidationKey({ ...baseInput, runnerOs: "  " }));
  assert.throws(() => computeValidationKey({ ...baseInput, runnerArch: "" }));
  assert.throws(() => computeValidationKey({ ...baseInput, nodeVersion: "" }));
});

void test("rejectRun accepts complete verified pull_request and merge_group runs", () => {
  assert.equal(
    rejectRun(makeRun(), makeJobs("pull_request"), baseExpected, makeArtifact()),
    undefined,
  );

  // Failed-job rerun replaces an earlier failed attempt of the same job.
  const shard3 = makeJobs("pull_request").find((job) => job.name === "test (3)");
  assert.ok(shard3 !== undefined);
  const rerunJobs = [
    ...editJob(makeJobs("pull_request"), "test (3)", (job) => ({ ...job, conclusion: "failure" })),
    { ...shard3, id: 999 },
  ];
  assert.equal(rejectRun(makeRun(), rerunJobs, baseExpected, makeArtifact()), undefined);

  // Merge-group run reused on push via direct head_sha lookup.
  const mqRun = makeRun({
    event: "merge_group",
    head_branch: `${queueBranchPrefix}pr-1-${"f".repeat(40)}`,
  });
  assert.equal(
    rejectRun(mqRun, makeJobs("merge_group", { withMarker: false }), {
      ...baseExpected,
      targetEvent: "push",
      matchByArtifact: false,
    }),
    undefined,
  );

  // Non-tools, docs-only run accepts skipped native-smoke and pack-test only when expected matches.
  assert.equal(
    rejectRun(
      makeRun(),
      makeJobs("pull_request", { nativeSmoke: "skipped", packTest: "skipped" }),
      { ...baseExpected, tools: false, docsOnly: true },
      makeArtifact(),
    ),
    undefined,
  );
});

const runRejectionCases: readonly [string, Partial<WorkflowRun>, RegExp][] = [
  ["another workflow", { path: ".github/workflows/tools-release.yml" }, /tools-release\.yml/u],
  ["a push run", { event: "push" }, /push run/u],
  ["a workflow_dispatch run", { event: "workflow_dispatch" }, /workflow_dispatch run/u],
  ["a fork head_repository", { head_repository: { id: 99 } }, /another repository/u],
  ["a missing head_repository", { head_repository: null }, /another repository/u],
  ["another repository", { repository: { id: 99 } }, /another repository/u],
  ["an in_progress run", { status: "in_progress", conclusion: null }, /in_progress/u],
  ["a failed run", { conclusion: "failure" }, /completed\/failure/u],
  ["a cancelled run", { conclusion: "cancelled" }, /completed\/cancelled/u],
  [
    "a merge_group run on a non-queue branch",
    { event: "merge_group", head_branch: "main" },
    /not a main merge-queue branch/u,
  ],
];

for (const [label, overrides, pattern] of runRejectionCases) {
  void test(`rejectRun rejects ${label}`, () => {
    const reason = rejectRun(
      makeRun(overrides),
      makeJobs("pull_request"),
      baseExpected,
      makeArtifact(),
    );
    assert.match(reason ?? "", pattern);
  });
}

const jobRejectionCases: readonly [string, WorkflowJob[], RegExp][] = [
  [
    "an edited-metadata run",
    editJob(makeJobs("pull_request"), "edited-metadata", (job) => ({
      ...job,
      conclusion: "success",
    })),
    /edited-metadata is completed\/success/u,
  ],
  [
    "a previously reused (skipped) run",
    makeJobs("pull_request").map((job) =>
      job.name === "fast-gates" || job.name.startsWith("test (")
        ? { ...job, conclusion: "skipped", steps: [] }
        : job,
    ),
    /fast-gates is completed\/skipped/u,
  ],
  [
    "a missing fast-gates job",
    makeJobs("pull_request").filter((job) => job.name !== "fast-gates"),
    /no fast-gates job/u,
  ],
  [
    "a missing test shard",
    makeJobs("pull_request").filter((job) => job.name !== "test (2)"),
    /no test \(2\) job/u,
  ],
  [
    "a failed test shard",
    editJob(makeJobs("pull_request"), "test (4)", (job) => ({ ...job, conclusion: "failure" })),
    /test \(4\) is completed\/failure/u,
  ],
  [
    "a skipped native-smoke when tools=true",
    makeJobs("pull_request", { nativeSmoke: "skipped" }),
    /native-smoke is completed\/skipped/u,
  ],
  [
    "a skipped pack-test when docsOnly=false",
    makeJobs("pull_request", { packTest: "skipped" }),
    /pack-test is completed\/skipped/u,
  ],
  [
    "a missing validate job",
    makeJobs("pull_request").filter((job) => job.name !== "validate"),
    /no validate job/u,
  ],
  [
    "a job with a failed continue-on-error step",
    editJob(makeJobs("pull_request"), "fast-gates", (job) => ({
      ...job,
      steps: [...(job.steps ?? []), { name: "Extra", status: "completed", conclusion: "failure" }],
    })),
    /step Extra is completed\/failure/u,
  ],
  [
    "a job missing a required step",
    editJob(makeJobs("pull_request"), "fast-gates", (job) => ({
      ...job,
      steps: (job.steps ?? []).filter((step) => step.name !== "Check native build"),
    })),
    /Check native build did not run once and pass/u,
  ],
  [
    "a job with a different head_sha",
    editJob(makeJobs("pull_request"), "test (1)", (job) => ({ ...job, head_sha: "f".repeat(40) })),
    /tested f{40}/u,
  ],
  [
    "an unexpected job",
    [
      ...makeJobs("pull_request"),
      {
        id: 777,
        name: "rogue-job",
        head_sha: headSha,
        status: "completed",
        conclusion: "success",
      },
    ],
    /unexpected job rogue-job/u,
  ],
  [
    "a validate job without marker steps",
    makeJobs("pull_request", { withMarker: false }),
    /Prepare validation key marker did not run once and pass/u,
  ],
  [
    "a validate job where marker upload step was skipped",
    editJob(makeJobs("pull_request"), "validate", (job) => ({
      ...job,
      steps: (job.steps ?? []).map((step) =>
        step.name === uploadMarkerStep ? { ...step, conclusion: "skipped" } : step,
      ),
    })),
    /Upload validation key marker did not run once and pass/u,
  ],
];

for (const [label, jobs, pattern] of jobRejectionCases) {
  void test(`rejectRun rejects ${label}`, () => {
    const reason = rejectRun(makeRun(), jobs, baseExpected, makeArtifact());
    assert.match(reason ?? "", pattern);
  });
}

const artifactRejectionCases: readonly [string, Partial<ArtifactRecord>, RegExp][] = [
  ["an expired artifact", { expired: true }, /expired/u],
  ["an artifact with mismatched name", { name: `${artifactPrefix}${"f".repeat(64)}` }, /name is/u],
  [
    "an artifact from another run",
    {
      workflow_run: {
        id: 999,
        repository_id: repositoryId,
        head_repository_id: repositoryId,
        head_sha: headSha,
      },
    },
    /belongs to run 999/u,
  ],
  [
    "an artifact from a fork",
    {
      workflow_run: {
        id: 100,
        repository_id: repositoryId,
        head_repository_id: 99,
        head_sha: headSha,
      },
    },
    /another repository/u,
  ],
  [
    "an artifact created outside the upload step window",
    { created_at: "2026-12-20T12:05:00Z" },
    /outside the upload step window/u,
  ],
  [
    "an artifact with invalid created_at",
    { created_at: "invalid-date" },
    /missing valid timestamps/u,
  ],
];

for (const [label, overrides, pattern] of artifactRejectionCases) {
  void test(`rejectRun rejects ${label}`, () => {
    const reason = rejectRun(
      makeRun(),
      makeJobs("pull_request"),
      baseExpected,
      makeArtifact(overrides),
    );
    assert.match(reason ?? "", pattern);
  });
}

void test("rejectRun rejects pull_request targetEvent and direct head_sha lookup for merge_group", () => {
  assert.match(
    rejectRun(
      makeRun(),
      makeJobs("pull_request"),
      { ...baseExpected, targetEvent: "pull_request" },
      makeArtifact(),
    ) ?? "",
    /target event pull_request cannot reuse validation/u,
  );
  const mqRun = makeRun({
    event: "merge_group",
    head_branch: `${queueBranchPrefix}pr-1-${"f".repeat(40)}`,
  });
  const reason = rejectRun(mqRun, makeJobs("merge_group"), {
    ...baseExpected,
    targetEvent: "merge_group",
    matchByArtifact: false,
  });
  assert.match(reason ?? "", /direct head_sha reuse is not allowed for merge_group/u);
});

void test("findReusableRun skips fork artifacts and returns a verified run", async () => {
  const calls: string[] = [];
  const api: GitHubApi = {
    async listArtifacts() {
      calls.push("listArtifacts");
      return [
        makeArtifact({
          id: 501,
          workflow_run: {
            id: 101,
            repository_id: repositoryId,
            head_repository_id: 999,
            head_sha: headSha,
          },
        }),
        makeArtifact({ id: 500 }),
      ];
    },
    async getRun(_repo, runId) {
      calls.push(`getRun:${runId}`);
      return makeRun({ id: runId });
    },
    async listRunJobs(_repo, runId) {
      calls.push(`listRunJobs:${runId}`);
      return makeJobs("pull_request");
    },
    async listMergeGroupRuns() {
      calls.push("listMergeGroupRuns");
      return [];
    },
  };

  const result = await findReusableRun(api, "owner/repo", {
    targetEvent: "merge_group",
    repositoryId,
    headSha,
    tools: true,
    docsOnly: false,
    validationKey,
  });
  assert.deepEqual(result, { reuse: true, runId: 100, sourceEvent: "pull_request" });
  assert.deepEqual(calls, ["listArtifacts", "getRun:100", "listRunJobs:100"]);
});

void test("findReusableRun falls back to direct merge_group run on push when artifact is absent", async () => {
  let polls = 0;
  const mqRun = makeRun({
    id: 200,
    event: "merge_group",
    head_branch: `${queueBranchPrefix}pr-1-${"f".repeat(40)}`,
  });
  const api: GitHubApi = {
    async listArtifacts() {
      return [];
    },
    async getRun() {
      throw new Error("should not be called");
    },
    async listRunJobs() {
      return makeJobs("merge_group", { withMarker: false });
    },
    async listMergeGroupRuns() {
      polls += 1;
      return [polls === 1 ? { ...mqRun, status: "in_progress", conclusion: null } : mqRun];
    },
  };

  const result = await findReusableRun(
    api,
    "owner/repo",
    {
      targetEvent: "push",
      repositoryId,
      headSha,
      tools: true,
      docsOnly: false,
      validationKey: "",
    },
    async () => {},
  );
  assert.deepEqual(result, { reuse: true, runId: 200, sourceEvent: "merge_group" });
  assert.equal(polls, 2);
});
