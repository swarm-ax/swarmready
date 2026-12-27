import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { test } from "node:test";

import {
  type ArtifactRecord,
  type CompareResult,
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
  maxReuseAgeMs,
  nativeBuildStep,
  nativeSmokeSteps,
  packLintStep,
  packToolsStep,
  planRequiredSteps,
  prepareMarkerStep,
  queueBranchPrefix,
  rejectPullRequestProducerDiff,
  rejectRun,
  testShardJobs,
  testShardStep,
  uploadMarkerStep,
  validateGateStep,
  validateWorkflow,
} from "./validation-key.ts";

const headSha = "0123456789abcdef0123456789abcdef01234567";
const baseSha = "fedcba9876543210fedcba9876543210fedcba98";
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
const artifactCreatedAt = "2026-12-20T12:00:05Z";
const artifactCreatedMs = Date.parse(artifactCreatedAt);
const nowWithinFreshnessMs = artifactCreatedMs + 10 * 60 * 1000;

const cleanCompare: CompareResult = {
  status: "ahead",
  behind_by: 0,
  files: [{ filename: "packages/swarmready/src/index.ts", status: "modified" }],
};

const baseExpected: ReuseExpectation = {
  targetEvent: "merge_group",
  repositoryId,
  headSha,
  baseSha,
  tools: true,
  docsOnly: false,
  validationKey,
  producerFilesChanged: false,
  nowMs: nowWithinFreshnessMs,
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
    created_at: artifactCreatedAt,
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
    nativeBuild?: boolean;
    nativeSmoke?: "success" | "skipped";
    packLint?: "success" | "skipped";
    packTools?: "success" | "skipped";
    withMarker?: boolean;
  } = {},
): WorkflowJob[] {
  const {
    nativeBuild = true,
    nativeSmoke = "success",
    packLint = "success",
    packTools = "success",
    withMarker = true,
  } = options;
  let id = 1;
  const fastSteps = [
    ...fastGatesBaseSteps,
    ...(nativeBuild ? [nativeBuildStep] : []),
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
      steps: nativeSmoke === "success" ? makeSteps(nativeSmokeSteps) : [],
    },
    {
      id: id++,
      name: "pack-lint",
      head_sha: headSha,
      status: "completed",
      conclusion: packLint,
      run_attempt: 1,
      steps: packLint === "success" ? makeSteps([packLintStep]) : [],
    },
    {
      id: id++,
      name: "pack-tools",
      head_sha: headSha,
      status: "completed",
      conclusion: packTools,
      run_attempt: 1,
      steps: packTools === "success" ? makeSteps([packToolsStep]) : [],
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

void test("rejectRun accepts complete fresh verified pull_request and merge_group runs", () => {
  assert.equal(
    rejectRun(makeRun(), makeJobs("pull_request"), baseExpected, makeArtifact(), cleanCompare),
    undefined,
  );

  // Identical compare with behind_by === 0 is also accepted.
  assert.equal(
    rejectRun(makeRun(), makeJobs("pull_request"), baseExpected, makeArtifact(), {
      status: "identical",
      behind_by: 0,
      files: [],
    }),
    undefined,
  );

  // Exact freshness boundary (2 hours) is accepted.
  assert.equal(maxReuseAgeMs, 2 * 60 * 60 * 1000);
  assert.equal(
    rejectRun(
      makeRun(),
      makeJobs("pull_request"),
      { ...baseExpected, nowMs: artifactCreatedMs + maxReuseAgeMs },
      makeArtifact(),
      cleanCompare,
    ),
    undefined,
  );

  // Failed-job rerun replaces an earlier failed attempt of the same job.
  const shard3 = makeJobs("pull_request").find((job) => job.name === "test (3)");
  assert.ok(shard3 !== undefined);
  const rerunJobs = [
    ...editJob(makeJobs("pull_request"), "test (3)", (job) => ({ ...job, conclusion: "failure" })),
    { ...shard3, id: 999 },
  ];
  assert.equal(
    rejectRun(makeRun(), rerunJobs, baseExpected, makeArtifact(), cleanCompare),
    undefined,
  );

  // Merge-group run reused on push requires a valid marker artifact and matching head_sha,
  // and is allowed even when the merged change touched trusted producer files.
  const mqRun = makeRun({
    event: "merge_group",
    head_branch: `${queueBranchPrefix}pr-1-${"f".repeat(40)}`,
  });
  assert.equal(
    rejectRun(
      mqRun,
      makeJobs("merge_group"),
      { ...baseExpected, targetEvent: "push", producerFilesChanged: true },
      makeArtifact(),
    ),
    undefined,
  );

  // A docs-only run may skip both pack jobs, while other non-tools runs still pack lint.
  assert.equal(
    rejectRun(
      makeRun(),
      makeJobs("pull_request", { nativeBuild: false, nativeSmoke: "skipped" }).flatMap((job) =>
        job.name === "pack-tools"
          ? []
          : job.name === "pack-lint"
            ? [{ ...job, name: "pack", conclusion: "skipped", steps: [] }]
            : [job],
      ),
      { ...baseExpected, tools: false, docsOnly: true },
      makeArtifact(),
      cleanCompare,
    ),
    undefined,
  );
  assert.equal(
    rejectRun(
      makeRun(),
      makeJobs("pull_request", {
        nativeBuild: false,
        nativeSmoke: "skipped",
        packTools: "skipped",
      }),
      { ...baseExpected, tools: false },
      makeArtifact(),
      cleanCompare,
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
      cleanCompare,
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
    "a missing strict retirement result",
    editJob(makeJobs("pull_request"), "native-smoke", (job) => ({
      ...job,
      steps: job.steps?.filter((step) => step.name !== "Check strict retirement in Linux") ?? [],
    })),
    /Check strict retirement in Linux did not run once and pass/u,
  ],
  [
    "a skipped strict retirement result",
    editJob(makeJobs("pull_request"), "native-smoke", (job) => ({
      ...job,
      steps: (job.steps ?? []).map((step) =>
        step.name === "Check strict retirement in Linux"
          ? { ...step, conclusion: "skipped" }
          : step,
      ),
    })),
    /Check strict retirement in Linux did not run once and pass/u,
  ],
  [
    "a skipped pack-lint when docsOnly=false",
    makeJobs("pull_request", { packLint: "skipped" }),
    /pack-lint is completed\/skipped/u,
  ],
  [
    "a skipped pack-tools when tools=true and docsOnly=false",
    makeJobs("pull_request", { packTools: "skipped" }),
    /pack-tools is completed\/skipped/u,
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
    const reason = rejectRun(makeRun(), jobs, baseExpected, makeArtifact(), cleanCompare);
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
      cleanCompare,
    );
    assert.match(reason ?? "", pattern);
  });
}

void test("rejectRun enforces the 2-hour freshness window and rejects missing artifacts", () => {
  // Exceeding 2 hours by 1 ms fails closed.
  assert.match(
    rejectRun(
      makeRun(),
      makeJobs("pull_request"),
      { ...baseExpected, nowMs: artifactCreatedMs + maxReuseAgeMs + 1 },
      makeArtifact(),
      cleanCompare,
    ) ?? "",
    /exceeds the 120m freshness window/u,
  );
  // Future artifact timestamp fails closed.
  assert.match(
    rejectRun(
      makeRun(),
      makeJobs("pull_request"),
      { ...baseExpected, nowMs: artifactCreatedMs - 120_000 },
      makeArtifact(),
      cleanCompare,
    ) ?? "",
    /in the future/u,
  );
  // Missing artifact fails closed even for push with matching merge_group head_sha.
  const mqRun = makeRun({
    event: "merge_group",
    head_branch: `${queueBranchPrefix}pr-1-${"f".repeat(40)}`,
  });
  assert.match(
    rejectRun(
      mqRun,
      makeJobs("merge_group"),
      { ...baseExpected, targetEvent: "push" },
      undefined,
    ) ?? "",
    /missing artifact metadata/u,
  );
});

void test("rejectRun rejects pull_request candidates that touch trusted producer files or lack compare verification", () => {
  assert.match(
    rejectRun(
      makeRun(),
      makeJobs("pull_request"),
      { ...baseExpected, targetEvent: "pull_request" },
      makeArtifact(),
      cleanCompare,
    ) ?? "",
    /target event pull_request cannot reuse validation/u,
  );
  assert.match(
    rejectRun(
      makeRun(),
      makeJobs("pull_request"),
      { ...baseExpected, producerFilesChanged: true },
      makeArtifact(),
      cleanCompare,
    ) ?? "",
    /trusted producer files/u,
  );
  assert.match(
    rejectRun(
      makeRun(),
      makeJobs("pull_request"),
      { ...baseExpected, baseSha: "" },
      makeArtifact(),
      cleanCompare,
    ) ?? "",
    /valid BASE_SHA/u,
  );
  assert.match(
    rejectRun(makeRun(), makeJobs("pull_request"), baseExpected, makeArtifact(), undefined) ?? "",
    /missing producer diff verification/u,
  );

  const producerMutations: readonly [string, CompareResult, RegExp][] = [
    [
      "modified validate.yml",
      { status: "ahead", behind_by: 0, files: [{ filename: ".github/workflows/validate.yml" }] },
      /modified trusted producer file \.github\/workflows\/validate\.yml/u,
    ],
    [
      "modified tools/validation-key.ts",
      { status: "ahead", behind_by: 0, files: [{ filename: "tools/validation-key.ts" }] },
      /modified trusted producer file tools\/validation-key\.ts/u,
    ],
    [
      "modified transitive import tools/git.ts",
      { status: "ahead", behind_by: 0, files: [{ filename: "tools/git.ts" }] },
      /modified trusted producer file tools\/git\.ts/u,
    ],
    [
      "renamed trusted producer file",
      {
        status: "ahead",
        behind_by: 0,
        files: [{ filename: "tools/other.ts", previous_filename: "tools/validation-key.ts" }],
      },
      /modified trusted producer file tools\/validation-key\.ts/u,
    ],
    [
      "truncated compare (>=300 files)",
      {
        status: "ahead",
        behind_by: 0,
        files: Array.from({ length: 300 }, (_, index) => ({ filename: `docs/f-${index}.md` })),
      },
      /may be truncated/u,
    ],
    [
      "diverged branch",
      { status: "diverged", behind_by: 1, files: [{ filename: "docs/a.md" }] },
      /compare status is diverged/u,
    ],
    [
      "diverged branch even with behind_by 0",
      { status: "diverged", behind_by: 0, files: [{ filename: "docs/a.md" }] },
      /compare status is diverged/u,
    ],
    [
      "ahead with behind_by > 0",
      { status: "ahead", behind_by: 2, files: [{ filename: "docs/a.md" }] },
      /compare behind_by is 2/u,
    ],
    [
      "ahead with missing behind_by",
      { status: "ahead", files: [{ filename: "docs/a.md" }] },
      /compare behind_by is undefined/u,
    ],
    [
      "unexpected compare status",
      { status: "behind", behind_by: 1, files: [] },
      /compare status is behind/u,
    ],
  ];

  for (const [label, compare, pattern] of producerMutations) {
    assert.match(rejectPullRequestProducerDiff(100, compare) ?? "", pattern, label);
    assert.match(
      rejectRun(makeRun(), makeJobs("pull_request"), baseExpected, makeArtifact(), compare) ?? "",
      pattern,
      label,
    );
  }
});

void test("findReusableRun skips fork artifacts and rejects pull_request candidates that edited validate.yml", async () => {
  const calls: string[] = [];
  const api: GitHubApi = {
    async listArtifacts() {
      calls.push("listArtifacts");
      return [
        makeArtifact({
          id: 502,
          workflow_run: {
            id: 102,
            repository_id: repositoryId,
            head_repository_id: 999,
            head_sha: headSha,
          },
        }),
        makeArtifact({
          id: 501,
          workflow_run: {
            id: 101,
            repository_id: repositoryId,
            head_repository_id: repositoryId,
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
    async compareCommits(_repo, _base, _head) {
      const count = calls.filter((call) => call.startsWith("compare:")).length;
      calls.push(`compare:${count}`);
      if (count === 0) {
        // First same-repo candidate (run 101) modified validate.yml -> rejected!
        return {
          status: "ahead",
          behind_by: 0,
          files: [{ filename: ".github/workflows/validate.yml" }],
        };
      }
      return cleanCompare;
    },
  };

  const result = await findReusableRun(api, "owner/repo", baseExpected);
  assert.deepEqual(result, { reuse: true, runId: 100, sourceEvent: "pull_request" });
  assert.deepEqual(calls, [
    "listArtifacts",
    "getRun:101",
    "compare:0",
    "listRunJobs:101",
    "getRun:100",
    "compare:1",
    "listRunJobs:100",
  ]);
});

void test("findReusableRun on push rejects missing or expired markers even when merge_group head_sha matches", async () => {
  const mqRun = makeRun({
    id: 200,
    event: "merge_group",
    head_branch: `${queueBranchPrefix}pr-1-${"f".repeat(40)}`,
  });

  // 1. No artifact marker at all -> must NOT reuse even though merge_group completed for headSha.
  const noMarkerApi: GitHubApi = {
    async listArtifacts() {
      return [];
    },
    async getRun() {
      return mqRun;
    },
    async listRunJobs() {
      return makeJobs("merge_group");
    },
    async listMergeGroupRuns() {
      return [mqRun];
    },
    async compareCommits() {
      return cleanCompare;
    },
  };
  const missing = await findReusableRun(
    noMarkerApi,
    "owner/repo",
    { ...baseExpected, targetEvent: "push" },
    async () => {},
  );
  assert.equal(missing.reuse, false);

  // 2. Expired artifact marker -> must NOT reuse.
  const expiredApi: GitHubApi = {
    ...noMarkerApi,
    async listArtifacts() {
      return [
        makeArtifact({
          expired: true,
          workflow_run: {
            id: 200,
            repository_id: repositoryId,
            head_repository_id: repositoryId,
            head_sha: headSha,
          },
        }),
      ];
    },
  };
  const expired = await findReusableRun(
    expiredApi,
    "owner/repo",
    { ...baseExpected, targetEvent: "push" },
    async () => {},
  );
  assert.equal(expired.reuse, false);

  // 3. Stale artifact marker (>2h) -> must NOT reuse.
  const staleApi: GitHubApi = {
    ...noMarkerApi,
    async listArtifacts() {
      return [
        makeArtifact({
          workflow_run: {
            id: 200,
            repository_id: repositoryId,
            head_repository_id: repositoryId,
            head_sha: headSha,
          },
        }),
      ];
    },
  };
  const stale = await findReusableRun(
    staleApi,
    "owner/repo",
    { ...baseExpected, targetEvent: "push", nowMs: artifactCreatedMs + maxReuseAgeMs + 60_000 },
    async () => {},
  );
  assert.equal(stale.reuse, false);
  assert.match(stale.reason, /freshness window/u);

  // 4. In-progress merge_group finishes and uploads a fresh valid marker -> push reuses it on retry.
  let polls = 0;
  const pollingApi: GitHubApi = {
    ...noMarkerApi,
    async listArtifacts() {
      polls += 1;
      if (polls === 1) return [];
      return [
        makeArtifact({
          workflow_run: {
            id: 200,
            repository_id: repositoryId,
            head_repository_id: repositoryId,
            head_sha: headSha,
          },
        }),
      ];
    },
    async listMergeGroupRuns() {
      return [polls === 1 ? { ...mqRun, status: "in_progress", conclusion: null } : mqRun];
    },
  };
  const verified = await findReusableRun(
    pollingApi,
    "owner/repo",
    { ...baseExpected, targetEvent: "push" },
    async () => {},
  );
  assert.deepEqual(verified, { reuse: true, runId: 200, sourceEvent: "merge_group" });
  assert.equal(polls, 2);
});

void test("findReusableRun rejects diverged or behind pull_request candidates", async () => {
  const makeCompareApi = (compare: CompareResult): GitHubApi => ({
    async listArtifacts() {
      return [makeArtifact()];
    },
    async getRun() {
      return makeRun();
    },
    async listRunJobs() {
      return makeJobs("pull_request");
    },
    async listMergeGroupRuns() {
      return [];
    },
    async compareCommits() {
      return compare;
    },
  });

  const diverged = await findReusableRun(
    makeCompareApi({ status: "diverged", behind_by: 1, files: [] }),
    "owner/repo",
    baseExpected,
  );
  assert.equal(diverged.reuse, false);
  assert.match(diverged.reason, /compare status is diverged/u);

  const behind = await findReusableRun(
    makeCompareApi({ status: "ahead", behind_by: 1, files: [] }),
    "owner/repo",
    baseExpected,
  );
  assert.equal(behind.reuse, false);
  assert.match(behind.reason, /compare behind_by is 1/u);
});
