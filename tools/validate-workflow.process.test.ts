import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseSync, Visitor } from "oxc-parser";
import { parse } from "yaml";

import { runCommand } from "./git.ts";
import {
  fastGatesBaseSteps,
  fastGatesMergeGroupSteps,
  fastGatesPullRequestSteps,
  knownJobs,
  nativeBuildStep,
  nativeSmokeSteps,
  packLintStep,
  packToolsStep,
  planRequiredSteps,
  prepareMarkerStep,
  shardCount,
  testShardStep,
  toolchainInputFiles,
  trustedProducerFiles,
  uploadMarkerStep,
  validateGateStep,
} from "./validation-key.ts";

interface WorkflowStep {
  id?: string;
  name?: string;
  uses?: string;
  if?: string;
  with?: Record<string, unknown>;
  run?: string;
  env?: Record<string, string>;
}

interface WorkflowJob {
  name?: string;
  if?: string;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  strategy?: { matrix?: { shard?: number[]; lane?: string } };
  steps?: WorkflowStep[];
}

interface ValidateWorkflow {
  on: { pull_request: { types: string[] }; schedule?: { cron: string }[] };
  permissions?: Record<string, string>;
  jobs: Record<string, WorkflowJob | undefined>;
}

const workflow = parse(readFileSync(".github/workflows/validate.yml", "utf8")) as ValidateWorkflow;

const shards = [1, 2, 3, 4, 5, 6];
const validKey = "a".repeat(64);
const full = {
  GITHUB_EVENT_NAME: "pull_request",
  EDITED: "false",
  METADATA: "skipped",
  PRIOR: "",
  PLAN: "success",
  REUSE: "false",
  REUSED_RUN: "",
  VALIDATION_KEY: validKey,
  TOOLS: "true",
  DOCS_ONLY: "false",
  FAST: "success",
  TEST: "success",
  TEST_MODE: "full",
  SHARDS: shards.map(() => "success").join(","),
  NATIVE: "success",
  PACK: "success",
  PACK_LINT: "true",
  PACK_TOOLS: "true",
};
const reusedPush = {
  GITHUB_EVENT_NAME: "push",
  REUSE: "true",
  REUSED_RUN: "12345",
  VALIDATION_KEY: validKey,
  FAST: "skipped",
  NATIVE: "skipped",
  PACK: "skipped",
  PACK_LINT: "",
  PACK_TOOLS: "",
  TEST: "skipped",
  SHARDS: shards.map(() => "").join(","),
};
const reusedMergeGroup = {
  ...reusedPush,
  GITHUB_EVENT_NAME: "merge_group",
};
const scheduled = { GITHUB_EVENT_NAME: "schedule", VALIDATION_KEY: "" };

void test("the daily schedule plans all lanes without a base SHA", () => {
  assert.deepEqual(workflow.on.schedule, [{ cron: "17 6 * * *" }]);
  const plan = workflow.jobs.plan;
  assert.ok(plan);
  const paths = plan.steps?.find((step) => step.id === "paths")?.run;
  const tests = plan.steps?.find((step) => step.id === "tests")?.run;
  assert.ok(typeof paths === "string" && typeof tests === "string");
  const scratch = mkdtempSync(join(tmpdir(), "swarmready-schedule-"));
  try {
    const output = join(scratch, "output");
    for (const script of [paths, tests]) {
      const result = runCommand(
        "env",
        [
          "-u",
          "BASE_SHA",
          "GITHUB_EVENT_NAME=schedule",
          `GITHUB_OUTPUT=${output}`,
          "bash",
          "-euc",
          script,
        ],
        scratch,
      );
      assert.equal(result.status, 0, result.stderr);
    }
    assert.equal(
      readFileSync(output, "utf8"),
      "tools=true\ndocs-only=false\nbase-sha=\nmode=full\n",
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

void test("changing any tools pack input selects the tools lane", (t) => {
  const paths = workflow.jobs.plan?.steps?.find((step) => step.id === "paths")?.run;
  assert.ok(paths !== undefined);
  const dir = mkdtempSync(join(tmpdir(), "tools-pack-paths-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const result = runCommand(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test", ...args],
      dir,
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  mkdirSync(join(dir, "tools"));
  copyFileSync("tools/tools-changed.sh", join(dir, "tools/tools-changed.sh"));
  git("init");
  git("add", "tools/tools-changed.sh");
  git("commit", "-m", "base");
  const output = join(dir, "output");
  for (const file of [
    "LICENSE",
    "tsconfig.json",
    "tools/git.ts",
    "tools/package-assets.ts",
    "tools/pack-cache.ts",
    "tools/path-identity.ts",
    "tools/test-isolation.ts",
    "tools/tools-pack.process.test.ts",
    ".github/workflows/validate.yml",
    ".github/actions/validation-setup/action.yml",
  ]) {
    const base = git("rev-parse", "HEAD");
    const target = join(dir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, "pack input\n");
    git("add", file);
    git("commit", "-m", file);
    writeFileSync(output, "");
    const result = runCommand(
      "env",
      ["GITHUB_EVENT_NAME=pull_request", `GITHUB_OUTPUT=${output}`, "bash", "-ec", paths],
      dir,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      readFileSync(output, "utf8"),
      `base-sha=${base}\ntools=true\ndocs-only=false\n`,
      file,
    );
  }
});

void test("validate accepts only successful or explicitly inapplicable lanes", () => {
  const gate = workflow.jobs.validate;
  assert.ok(gate !== undefined);
  assert.equal(gate.if, "always()");
  const script = gate.steps?.[0]?.run;
  assert.ok(typeof script === "string" && script.length > 0);
  const cases = [
    [{}, 0],
    [
      {
        TOOLS: "false",
        NATIVE: "skipped",
        DOCS_ONLY: "true",
        PACK: "skipped",
        PACK_LINT: "",
        PACK_TOOLS: "",
      },
      0,
    ],
    [reusedPush, 0],
    [reusedMergeGroup, 0],
    [scheduled, 0],
    [{ ...scheduled, TEST_MODE: "affected" }, 1],
    [{ ...scheduled, TOOLS: "false", NATIVE: "skipped", PACK_TOOLS: "" }, 1],
    [{ ...scheduled, DOCS_ONLY: "true", PACK: "skipped", PACK_LINT: "", PACK_TOOLS: "" }, 1],
    [{ ...reusedPush, ...scheduled, VALIDATION_KEY: validKey }, 1],
    [{ TEST_MODE: "affected", VALIDATION_KEY: "" }, 0],
    [{ TEST_MODE: "docs-only", VALIDATION_KEY: "" }, 0],
    [{ TEST_MODE: "affected" }, 1],
    [{ TEST_MODE: "" }, 1],
    [{ ...reusedPush, TEST_MODE: "affected" }, 1],
    [{ ...reusedMergeGroup, TEST_MODE: "docs-only" }, 1],
    [{ GITHUB_EVENT_NAME: "push", TEST_MODE: "affected", VALIDATION_KEY: "" }, 1],
    [{ GITHUB_EVENT_NAME: "merge_group", TEST_MODE: "affected", VALIDATION_KEY: "" }, 1],
    // Reuse is strictly forbidden on non-edited pull_request and other events.
    [{ ...reusedPush, GITHUB_EVENT_NAME: "pull_request" }, 1],
    [{ ...reusedPush, GITHUB_EVENT_NAME: "workflow_dispatch" }, 1],
    // Reuse requires a valid positive numeric run id AND a 64-hex key on both push and merge_group.
    [{ ...reusedPush, REUSED_RUN: "" }, 1],
    [{ ...reusedPush, REUSED_RUN: "0" }, 1],
    [{ ...reusedPush, REUSED_RUN: "abc" }, 1],
    [{ ...reusedPush, VALIDATION_KEY: "" }, 1],
    [{ ...reusedPush, VALIDATION_KEY: "not-a-sha256" }, 1],
    [{ ...reusedMergeGroup, REUSED_RUN: "" }, 1],
    [{ ...reusedMergeGroup, VALIDATION_KEY: "" }, 1],
    [{ ...reusedMergeGroup, VALIDATION_KEY: "not-a-sha256" }, 1],
    // Reuse rejects failed/cancelled plan or non-skipped downstream lanes.
    [{ ...reusedPush, PLAN: "cancelled" }, 1],
    [{ ...reusedPush, FAST: "cancelled" }, 1],
    [{ ...reusedMergeGroup, PLAN: "failure" }, 1],
    [{ ...reusedMergeGroup, FAST: "failure" }, 1],
    [{ ...reusedMergeGroup, TEST: "failure" }, 1],
    [{ ...reusedMergeGroup, NATIVE: "failure" }, 1],
    [{ ...reusedMergeGroup, PACK: "failure" }, 1],
    [{ ...reusedMergeGroup, PACK_LINT: "true" }, 1],
    [{ ...reusedMergeGroup, PACK_TOOLS: "true" }, 1],
    [{ ...reusedPush, SHARDS: full.SHARDS }, 1],
    [{ ...reusedPush, TEST: "cancelled" }, 1],
    [{ TOOLS: "false", NATIVE: "skipped", PACK_TOOLS: "" }, 0],
    [{ TOOLS: "false", NATIVE: "skipped" }, 1],
    [{ PACK_LINT: "" }, 1],
    [{ PACK_TOOLS: "" }, 1],
    [{ TOOLS: "false", NATIVE: "skipped", PACK: "skipped", PACK_LINT: "", PACK_TOOLS: "" }, 1],
    [{ DOCS_ONLY: "true", PACK: "skipped", PACK_LINT: "", PACK_TOOLS: "" }, 0],
    [{ ...reusedMergeGroup, TEST: "success", SHARDS: full.SHARDS }, 1],
    [{ ...reusedMergeGroup, METADATA: "success" }, 1],
    [{ TOOLS: "", NATIVE: "skipped" }, 1],
    [{ DOCS_ONLY: "", PACK: "skipped", PACK_LINT: "", PACK_TOOLS: "" }, 1],
    ...shards.map(
      (shard) =>
        [
          { SHARDS: shards.map((candidate) => (candidate === shard ? "" : "success")).join(",") },
          1,
        ] as const,
    ),
    [{ REUSE: "" }, 1],
    ...["PLAN", "FAST", "TEST", "NATIVE", "PACK", "PACK_LINT", "PACK_TOOLS"].flatMap((lane) =>
      ["cancelled", "skipped", "failure", "abandoned"].map(
        (result) => [{ [lane]: result }, 1] as const,
      ),
    ),
  ] as const;
  for (const [overrides, expected] of cases) {
    const env = Object.entries({ ...full, ...overrides }).map(([key, value]) => key + "=" + value);
    const result = runCommand("env", [...env, "bash", "-ec", script], process.cwd());
    assert.equal(result.status, expected, JSON.stringify(overrides));
  }
});

void test("pull request edits require valid metadata and prior validation", () => {
  assert.equal(workflow.on.pull_request.types.includes("edited"), true);
  const script = workflow.jobs.validate?.steps?.[0]?.run;
  assert.ok(typeof script === "string" && script.length > 0);
  const edited = {
    ...full,
    ...reusedPush,
    GITHUB_EVENT_NAME: "pull_request",
    EDITED: "true",
    METADATA: "success",
    PRIOR: "true",
    PLAN: "skipped",
    TEST: "skipped",
    SHARDS: shards.map(() => "").join(","),
    REUSE: "",
    REUSED_RUN: "",
    VALIDATION_KEY: "",
  };
  const cases = [
    [{}, 0],
    [{ METADATA: "failure" }, 1],
    [{ PRIOR: "" }, 1],
    [{ TEST: "success" }, 1],
    [{ PLAN: "success", REUSE: "true", REUSED_RUN: "123" }, 1],
  ] as const;
  for (const [overrides, expected] of cases) {
    const env = Object.entries({ ...edited, ...overrides }).map(
      ([key, value]) => key + "=" + value,
    );
    const result = runCommand("env", [...env, "bash", "-ec", script], process.cwd());
    assert.equal(result.status, expected, JSON.stringify(overrides));
  }
});

void test("validate.yml enforces minimal permissions and has no expression injection in run blocks", () => {
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(workflow.jobs.plan?.permissions, { actions: "read", contents: "read" });
  assert.deepEqual(workflow.jobs["fast-gates"]?.permissions, {
    contents: "read",
    issues: "read",
  });
  assert.deepEqual(workflow.jobs["edited-metadata"]?.permissions, {
    actions: "read",
    contents: "read",
  });
  assert.deepEqual(workflow.jobs.validate?.permissions, {});
  for (const jobName of ["test", "native-smoke", "pack"]) {
    assert.equal(
      workflow.jobs[jobName]?.permissions,
      undefined,
      `${jobName} should inherit only top-level contents: read`,
    );
  }
  const probeStep = workflow.jobs.plan.steps?.find((step) => step.id === "reuse");
  assert.equal(probeStep?.env?.BASE_SHA, "${{ steps.paths.outputs.base-sha }}");
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    for (const step of job?.steps ?? []) {
      if (typeof step.run === "string") {
        assert.doesNotMatch(
          step.run,
          /\$\{\{/u,
          `expression injection in ${jobName}/${step.name ?? "<unnamed>"}`,
        );
      }
    }
  }
});

void test("validation-key job and step constants match validate.yml exactly", () => {
  const stepNames = (job: WorkflowJob | undefined) =>
    (job?.steps ?? [])
      .map((step) => step.name)
      .filter((name): name is string => name !== undefined);

  assert.deepEqual(Object.keys(workflow.jobs).sort(), [
    "edited-metadata",
    "fast-gates",
    "native-smoke",
    "pack",
    "plan",
    "test",
    "validate",
  ]);
  assert.equal(shardCount, shards.length);
  assert.deepEqual(workflow.jobs.test?.strategy?.matrix?.shard, shards);
  assert.deepEqual(
    workflow.jobs.test.outputs,
    Object.fromEntries(
      shards.map((shard) => [
        `shard-${shard}`,
        "${{ steps.complete.outputs.shard-" + shard + " }}",
      ]),
    ),
  );
  const outputRefs = shards.map((shard) => `needs.test.outputs.shard-${shard}`).join(", ");
  const formatSlots = shards.map((_, index) => `{${index}}`).join(",");
  const gateStep = workflow.jobs.validate?.steps?.find(({ name }) => name === validateGateStep);
  assert.equal(gateStep?.env?.SHARDS, "${{ format('" + formatSlots + "', " + outputRefs + ") }}");
  assert.deepEqual(
    Array.from(knownJobs).filter((name) => name.startsWith("test (")),
    shards.map((shard) => `test (${shard})`),
  );
  assert.equal(knownJobs.size, 14);

  for (const step of planRequiredSteps) {
    assert.ok(stepNames(workflow.jobs.plan).includes(step), `plan missing step: ${step}`);
  }
  for (const step of [
    ...fastGatesBaseSteps,
    ...fastGatesPullRequestSteps,
    ...fastGatesMergeGroupSteps,
  ]) {
    assert.ok(
      stepNames(workflow.jobs["fast-gates"]).includes(step),
      `fast-gates missing step: ${step}`,
    );
  }
  assert.ok(stepNames(workflow.jobs.test).includes(testShardStep));
  for (const step of nativeSmokeSteps)
    assert.ok(stepNames(workflow.jobs["native-smoke"]).includes(step));
  assert.ok(stepNames(workflow.jobs.pack).includes(packLintStep));
  assert.ok(stepNames(workflow.jobs.pack).includes(packToolsStep));
  const nativeBuild = workflow.jobs["fast-gates"]?.steps?.find(
    (step) => step.name === nativeBuildStep,
  );
  assert.equal(nativeBuild?.if, "needs.plan.outputs.tools == 'true'");
  assert.equal(
    workflow.jobs.pack?.if,
    "needs.plan.outputs.reuse == 'false' && needs.plan.outputs.docs-only == 'false'",
  );
  assert.match(
    workflow.jobs.pack.strategy?.matrix?.lane ?? "",
    /fromJSON\(needs\.plan\.outputs\.tools == 'true' && '\["lint","tools"\]' \|\| '\["lint"\]'\)/u,
  );
  for (const step of [validateGateStep, prepareMarkerStep, uploadMarkerStep]) {
    assert.ok(stepNames(workflow.jobs.validate).includes(step), `validate missing step: ${step}`);
  }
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

void test("planning uses the complete checkout and validation-key trusts its transitive inputs", (t) => {
  const checkout = workflow.jobs.plan?.steps?.find(
    (step) => step.uses?.startsWith("actions/checkout@") === true,
  );
  assert.ok(checkout?.with !== undefined);
  assert.equal(checkout.with["sparse-checkout"], undefined);
  assert.equal(checkout.with["fetch-depth"], 0);
  assert.equal(checkout.with["persist-credentials"], false);
  const testCheckout = workflow.jobs.test?.steps?.find(
    (step) => step.uses?.startsWith("actions/checkout@") === true,
  );
  assert.ok(testCheckout);
  assert.equal(testCheckout.with?.["sparse-checkout"], undefined);

  const root = fileURLToPath(new URL("..", import.meta.url));
  const closure = localImports(root, "tools/validation-key.ts");
  assert.ok(closure.includes("tools/git.ts"));
  for (const file of [".github/workflows/validate.yml", ...closure]) {
    assert.ok(trustedProducerFiles.includes(file), `missing ${file} in trustedProducerFiles`);
  }
  assert.ok(toolchainInputFiles.includes("tools/ci-plan.ts"));
  assert.ok(toolchainInputFiles.includes("tools/module-graph.ts"));

  // Execute the key probe with only its explicit toolchain and module inputs.
  const dir = mkdtempSync(join(tmpdir(), "validation-key-inputs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of new Set([...toolchainInputFiles, ...closure])) {
    const target = join(dir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(join(root, file), target);
  }
  const output = join(dir, "output");
  const probe = runCommand(
    "env",
    [
      "-i",
      `AGENT_EVIDENCE_ROOT_WITHIN=${dir}`,
      `PATH=${dir}`,
      `GITHUB_OUTPUT=${output}`,
      "GITHUB_EVENT_NAME=merge_group",
      "GITHUB_REPOSITORY=owner/repo",
      "GITHUB_REPOSITORY_ID=42",
      `GITHUB_SHA=${"0123456789abcdef".repeat(2)}01234567`,
      `BASE_SHA=${"fedcba9876543210".repeat(2)}fedcba98`,
      `VALIDATION_KEY=${validKey}`,
      "TOOLS=true",
      "DOCS_ONLY=false",
      process.execPath,
      "tools/validation-key.ts",
      "probe",
    ],
    dir,
  );
  assert.equal(probe.status, 0, probe.stdout + probe.stderr);
  assert.equal(readFileSync(output, "utf8"), "reuse=false\nrun_id=\n");
  assert.doesNotMatch(probe.stderr, /ERR_MODULE_NOT_FOUND/u);
  assert.match(probe.stdout, /^::warning::Running full validation: gh api /u);
});

void test("only pull requests can select a partial plan and only full plans can upload a key", (t) => {
  const job = workflow.jobs.plan;
  assert.ok(job?.outputs !== undefined);
  const plan = job.steps?.find((step) => step.id === "tests");
  assert.ok(plan?.run !== undefined);
  assert.match(job.if ?? "", /github.event.action != 'edited'/u);
  assert.equal(job.outputs["test-mode"], "${{ steps.tests.outputs.mode }}");
  assert.equal(job.outputs["test-files"], "${{ steps.tests.outputs.files }}");
  assert.equal(
    job.steps?.find((step) => step.id === "validation-key")?.if,
    "github.event_name != 'schedule' && steps.tests.outputs.mode == 'full'",
  );
  assert.equal(workflow.jobs.test?.if, "needs.plan.outputs.reuse == 'false'");
  const shard = workflow.jobs.test.steps?.find((step) => step.name === testShardStep);
  assert.ok(shard?.env !== undefined);
  assert.equal(shard.env.TEST_MODE, "${{ needs.plan.outputs.test-mode }}");
  assert.equal(shard.env.TEST_FILES, "${{ needs.plan.outputs.test-files }}");
  assert.match(
    workflow.jobs.validate?.steps?.find((step) => step.name === prepareMarkerStep)?.if ?? "",
    /&&\s+needs.plan.outputs.test-mode == 'full'\s+&&/u,
  );
  assert.equal(
    workflow.jobs.validate?.steps?.find((step) => step.name === uploadMarkerStep)?.if,
    "needs.plan.outputs.test-mode == 'full' && steps.marker.outputs.artifact != ''",
  );
  const dir = mkdtempSync(join(tmpdir(), "test-plan-event-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Run the workflow shell without a usable planner. These events must not invoke it.
  for (const event of ["push", "merge_group", "schedule"]) {
    const output = join(dir, event);
    const result = runCommand(
      "env",
      [
        "PATH=/usr/bin:/bin",
        "BASE_SHA=unusable",
        `GITHUB_EVENT_NAME=${event}`,
        `GITHUB_OUTPUT=${output}`,
        "bash",
        "-ec",
        plan.run,
      ],
      dir,
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(readFileSync(output, "utf8"), "mode=full\n");
  }
});

void test("validation-key CLI fails closed on invalid inputs and non-reusable events", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "validation-key-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("./validation-key.ts", import.meta.url));
  const sha = "0123456789abcdef0123456789abcdef01234567";

  const cases: readonly [string, readonly string[], string][] = [
    [
      "pull_request event",
      [
        "GITHUB_EVENT_NAME=pull_request",
        "GITHUB_REPOSITORY=owner/repo",
        "GITHUB_REPOSITORY_ID=42",
        `GITHUB_SHA=${sha}`,
        `VALIDATION_KEY=${validKey}`,
        "TOOLS=true",
        "DOCS_ONLY=false",
      ],
      "reuse=false\nrun_id=\n",
    ],
    [
      "missing validation key on merge_group",
      [
        "GITHUB_EVENT_NAME=merge_group",
        "GITHUB_REPOSITORY=owner/repo",
        "GITHUB_REPOSITORY_ID=42",
        `GITHUB_SHA=${sha}`,
        "VALIDATION_KEY=",
        "TOOLS=true",
        "DOCS_ONLY=false",
      ],
      "reuse=false\nrun_id=\n",
    ],
    [
      "missing validation key on push",
      [
        "GITHUB_EVENT_NAME=push",
        "GITHUB_REPOSITORY=owner/repo",
        "GITHUB_REPOSITORY_ID=42",
        `GITHUB_SHA=${sha}`,
        "VALIDATION_KEY=",
        "TOOLS=true",
        "DOCS_ONLY=false",
      ],
      "reuse=false\nrun_id=\n",
    ],
    [
      "injected repository name",
      [
        "GITHUB_EVENT_NAME=merge_group",
        "GITHUB_REPOSITORY=owner/repo?x=1",
        "GITHUB_REPOSITORY_ID=42",
        `GITHUB_SHA=${sha}`,
        `VALIDATION_KEY=${validKey}`,
        "TOOLS=true",
        "DOCS_ONLY=false",
      ],
      "reuse=false\nrun_id=\n",
    ],
  ];

  for (const [label, environment, expectedOutput] of cases) {
    const out = join(dir, `out-${label.replaceAll(/\W+/gu, "-")}`);
    const result = runCommand(
      "env",
      [
        "-i",
        `AGENT_EVIDENCE_ROOT_WITHIN=${dir}`,
        `PATH=${dir}`,
        `GITHUB_OUTPUT=${out}`,
        ...environment,
        process.execPath,
        script,
        "probe",
      ],
      dir,
    );
    assert.equal(result.status, 0, `${label}: ${result.stdout}${result.stderr}`);
    assert.equal(readFileSync(out, "utf8"), expectedOutput, label);
  }
});

void test("validation-key compute is deterministic in a disposable repo and fails closed in shallow clones", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "validation-key-compute-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = fileURLToPath(new URL("..", import.meta.url));
  const repo = join(dir, "repo");
  const shallow = join(dir, "shallow");
  mkdirSync(repo, { recursive: true });

  for (const file of toolchainInputFiles) {
    const target = join(repo, file);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(join(root, file), target);
  }

  const git = (cwd: string, args: string[]) => {
    const result = runCommand(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test", ...args],
      cwd,
    );
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stdout}${result.stderr}`);
    return result.stdout.trim();
  };

  git(repo, ["init"]);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const baseSha = git(repo, ["rev-parse", "HEAD"]);

  writeFileSync(join(repo, "README.md"), "change\n");
  git(repo, ["add", "README.md"]);
  git(repo, ["commit", "-m", "head"]);

  const runCompute = (cwd: string, name: string, extraEnv: readonly string[]) => {
    const out = join(dir, name);
    const result = runCommand(
      "env",
      [
        `GITHUB_OUTPUT=${out}`,
        "TOOLS=true",
        "DOCS_ONLY=false",
        "RUNNER_OS=Linux",
        "RUNNER_ARCH=X64",
        ...extraEnv,
        process.execPath,
        join(root, "tools/validation-key.ts"),
        "compute",
      ],
      cwd,
    );
    return { result, output: readFileSync(out, "utf8") };
  };

  const first = runCompute(repo, "first", [`BASE_SHA=${baseSha}`]);
  const second = runCompute(repo, "second", [`BASE_SHA=${baseSha}`]);
  assert.equal(first.result.status, 0, first.result.stdout + first.result.stderr);
  assert.equal(second.result.status, 0, second.result.stdout + second.result.stderr);
  assert.match(first.output, /^key=[0-9a-f]{64}\n$/u);
  assert.equal(first.output, second.output);

  const invalid = runCompute(repo, "invalid", ["BASE_SHA=not-a-commit"]);
  assert.equal(invalid.result.status, 0, invalid.result.stdout + invalid.result.stderr);
  assert.equal(invalid.output, "key=\n");
  assert.match(invalid.result.stdout, /^::warning::Could not compute validation key:/u);

  // Under a depth=1 shallow clone where baseSha is absent, compute fails closed cleanly.
  git(dir, ["clone", "--depth=1", `file://${repo}`, shallow]);
  const shallowResult = runCompute(shallow, "shallow.out", [`BASE_SHA=${baseSha}`]);
  assert.equal(
    shallowResult.result.status,
    0,
    shallowResult.result.stdout + shallowResult.result.stderr,
  );
  assert.equal(shallowResult.output, "key=\n");
  assert.match(shallowResult.result.stdout, /^::warning::Could not compute validation key:/u);
});
