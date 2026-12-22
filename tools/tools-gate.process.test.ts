import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { runCommand } from "./git.ts";

interface Job {
  needs?: string | string[];
  if?: string;
  uses?: string;
  with?: Record<string, string>;
  permissions?: Record<string, string>;
  strategy?: { "fail-fast": string | boolean; matrix: { os: string; node: string[] } };
  steps: {
    run?: string;
    id?: string;
    if?: string;
    env?: Record<string, string>;
    "continue-on-error"?: unknown;
  }[];
}

function readWorkflow(name: string) {
  return parse(
    readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8"),
  ) as {
    on: Record<string, unknown>;
    env: Record<string, string>;
    concurrency?: Record<string, string>;
    permissions: Record<string, string>;
    jobs: Partial<Record<string, Job>>;
  };
}

const workflow = readWorkflow("tools-release");
const buildWorkflow = readWorkflow("tools-build");
const matrixWorkflow = readWorkflow("tools-matrix");
const mainWorkflow = readWorkflow("tools-main");
// A failed reuse check or a missing output builds and tests every target.
const mainMacOSOnly =
  "${{ needs.reuse.result == 'success' && needs.reuse.outputs.linux == 'true' }}";

await test("tag pushes and dispatch dry-runs have a successful changes ancestor before the full matrix", (t) => {
  assert.deepEqual(workflow.on.push, { tags: ["tools-v*"] });
  assert.deepEqual(workflow.on.workflow_dispatch, {
    inputs: { mode: { type: "choice", required: true, options: ["dry-run", "reserved"] } },
  });
  const { changes, build, matrix, release } = workflow.jobs;
  assert.ok(
    changes !== undefined && build !== undefined && matrix !== undefined && release !== undefined,
  );
  assert.equal(changes.if, undefined);
  assert.equal(changes.steps[0]?.if, "env.TOOLS_VALIDATION == 'true'");
  const paths = changes.steps[1];
  assert.ok(paths?.run !== undefined);
  const dir = mkdtempSync(join(tmpdir(), "tools-release-paths-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "output");
  const result = runCommand(
    "env",
    [
      "TOOLS_VALIDATION=false",
      "BASE_SHA=",
      `GITHUB_OUTPUT=${output}`,
      "bash",
      "-e",
      "-c",
      paths.run,
    ],
    dir,
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(output, "utf8"), "tools=true\n");

  assert.equal(build.needs, "changes");
  assert.equal(build.uses, "./.github/workflows/tools-build.yml");
  assert.equal(
    build.if?.trim().replaceAll(/\s+/gu, " "),
    "!cancelled() && inputs.mode != 'reserved' && github.event.pull_request.draft != true && needs.changes.result == 'success' && needs.changes.outputs.tools == 'true'",
  );
  assert.equal(matrix.needs, "build");
  assert.equal(matrix.if, undefined);
  assert.equal(matrix.uses, "./.github/workflows/tools-matrix.yml");
  assert.equal(release.needs, "matrix");
  assert.equal(release.if, "github.event_name == 'push'");
  assert.equal(buildWorkflow.env.SHARED_SHA, workflow.env.SHARED_SHA);
  const releaseDocs = readFileSync(new URL("../docs/tools-release.md", import.meta.url), "utf8");
  assert.match(
    releaseDocs,
    new RegExp(
      `https://github\\.com/swarm-ax/agent-orchestration/blob/${workflow.env.SHARED_SHA}/docs/npm-bootstrap\\.md`,
      "u",
    ),
  );
  assert.equal(buildWorkflow.env.TOOLS_VALIDATION, workflow.env.TOOLS_VALIDATION);
  for (const job of [buildWorkflow.jobs.build, matrixWorkflow.jobs.smoke]) {
    assert.ok(job !== undefined);
    const retried = job.steps.filter((step) => step["continue-on-error"] !== undefined);
    assert.ok(retried.length > 0);
    for (const step of retried) {
      assert.equal(step["continue-on-error"], "${{ env.TOOLS_VALIDATION == 'true' }}", step.id);
    }
  }
});

await test("tools-gate reports on PRs and merge groups after build and matrix", () => {
  assert.deepEqual(workflow.on.pull_request, {
    types: ["opened", "reopened", "synchronize", "ready_for_review"],
  });
  assert.deepEqual(workflow.concurrency, {
    group:
      "${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.ref || github.run_id }}",
    "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
  });
  assert.deepEqual(buildWorkflow.on.workflow_call, {
    inputs: {
      "linux-only": { type: "boolean", default: false },
      "macos-only": { type: "boolean", default: false },
    },
    outputs: { version: { value: "${{ jobs.build.outputs.version }}" } },
  });
  assert.equal(buildWorkflow.env.TOOLS_LINUX_ONLY, "${{ inputs.linux-only }}");
  assert.equal(buildWorkflow.env.TOOLS_MACOS_ONLY, "${{ inputs.macos-only }}");
  assert.deepEqual(mainWorkflow.jobs.build?.with, { "macos-only": mainMacOSOnly });
  assert.equal(workflow.jobs.build?.with?.["macos-only"], undefined);
  assert.equal(workflow.jobs.matrix?.with?.["macos-only"], undefined);
  assert.equal(
    workflow.jobs.build?.with?.["linux-only"],
    "${{ github.event_name == 'merge_group' }}",
  );
  assert.equal(workflow.on.merge_group, null);
  const gate = workflow.jobs["tools-gate"];
  assert.ok(gate !== undefined);
  assert.deepEqual(gate.needs, ["changes", "build", "matrix"]);
  assert.match(gate.if ?? "", /^always\(\)/u);
  assert.equal(
    workflow.jobs.matrix?.with?.["linux-only"],
    "${{ github.event_name == 'merge_group' }}",
  );
  const macOS = gate.steps[3];
  assert.ok(macOS !== undefined);
  assert.equal(
    macOS.if,
    "github.event_name == 'pull_request' && needs.changes.outputs.tools == 'true'",
  );
  assert.match(macOS.run ?? "", /node tools\/tools-matrix\.ts require-macos\s*$/u);
});

await test("draft tools-gate fails even when path detection reports no tools changes", () => {
  const step = workflow.jobs["tools-gate"]?.steps[0];
  assert.ok(step?.run !== undefined);
  const result = runCommand(
    "env",
    [
      "PR_DRAFT=true",
      "DETECTION_RESULT=success",
      "TOOLS_CHANGED=false",
      "BUILD_RESULT=skipped",
      "MATRIX_RESULT=skipped",
      "bash",
      "-e",
      "-c",
      step.run,
    ],
    process.cwd(),
  );
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /::error::.*ready for review/u);
});

const gateRows = [
  ["docs only", "success", "false", "skipped", "skipped", 0],
  ["merge-group Linux legs all pass", "success", "true", "success", "success", 0],
  ["one matrix leg fails", "success", "true", "success", "failure", 1],
  ["build skipped", "success", "true", "skipped", "skipped", 1],
  ["build cancelled", "success", "true", "cancelled", "skipped", 1],
  ["build skipped despite matrix success", "success", "true", "skipped", "success", 1],
  ["build cancelled despite matrix success", "success", "true", "cancelled", "success", 1],
  ["build failed", "success", "true", "failure", "skipped", 1],
  ["matrix cancelled", "success", "true", "success", "cancelled", 1],
  ["path detection failed", "failure", "", "skipped", "skipped", 1],
  ["missing path result", "success", "", "skipped", "skipped", 1],
] as const;

for (const [
  name,
  DETECTION_RESULT,
  TOOLS_CHANGED,
  BUILD_RESULT,
  MATRIX_RESULT,
  expected,
] of gateRows) {
  await test(`tools-gate: ${name}`, () => {
    const step = workflow.jobs["tools-gate"]?.steps[0];
    assert.ok(step?.run !== undefined);
    assert.deepEqual(step.env, {
      PR_DRAFT: "${{ github.event.pull_request.draft }}",
      TOOLS_CHANGED: "${{ needs.changes.outputs.tools }}",
      DETECTION_RESULT: "${{ needs.changes.result }}",
      BUILD_RESULT: "${{ needs.build.result }}",
      MATRIX_RESULT: "${{ needs.matrix.result }}",
    });
    const result = runCommand(
      "env",
      [
        "PR_DRAFT=false",
        `DETECTION_RESULT=${DETECTION_RESULT}`,
        `TOOLS_CHANGED=${TOOLS_CHANGED}`,
        `BUILD_RESULT=${BUILD_RESULT}`,
        `MATRIX_RESULT=${MATRIX_RESULT}`,
        "GITHUB_RUN_ID=321",
        "bash",
        "-e",
        "-c",
        step.run,
      ],
      process.cwd(),
    );
    assert.equal(result.status, expected, result.stdout + result.stderr);
    if (expected === 1) assert.match(result.stdout, /::error::.*gh run rerun 321 --failed/u);
  });
}

await test("tools path detection compares the event base to HEAD, including renamed tools files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tools-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function git(...args: string[]) {
    const result = runCommand("git", args, dir);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout.trim();
  }
  function commit(message: string) {
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=noreply@example.invalid",
      "commit",
      "-qm",
      message,
    );
    return git("rev-parse", "HEAD");
  }
  const step = workflow.jobs.changes?.steps[1];
  assert.ok(step?.run !== undefined);
  const script = fileURLToPath(new URL("./tools-changed.sh", import.meta.url));
  const paths = /HEAD -- \\\n([\s\S]+?) \|\| status=/u.exec(readFileSync(script, "utf8"))?.[1];
  assert.deepEqual(paths?.replaceAll("\\\n", "").trim().split(/\s+/u), [
    ".nvmrc",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    "packages/swarmready-tools/",
    ".github/workflows/tools-release.yml",
    ".github/workflows/tools-build.yml",
    ".github/workflows/tools-matrix.yml",
    ".github/workflows/tools-main.yml",
    "tools/tools-changed.sh",
    "tools/tools-matrix.ts",
    "tools/tools-reuse.ts",
    "templates/workflows/ci-recovery.yml",
    '"$@"',
  ]);
  assert.match(step.run, /bash -e tools\/tools-changed\.sh\s*$/u);
  assert.equal(
    step.env?.BASE_SHA,
    "${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}",
  );
  const mainPaths = mainWorkflow.jobs.changes?.steps[1];
  const mainBuild = mainWorkflow.jobs.build;
  assert.ok(mainPaths !== undefined && mainBuild !== undefined);
  assert.equal(mainPaths.env?.BASE_SHA, "${{ github.event.before }}");
  assert.equal(mainPaths.run, "bash -e tools/tools-changed.sh");
  assert.deepEqual(mainBuild.needs, ["changes", "reuse"]);
  assert.equal(
    mainBuild.if,
    "!cancelled() && needs.changes.result == 'success' && needs.changes.outputs.tools == 'true'",
  );
  const output = join(dir, "output");
  function detect(base: string, expected: string, ...extraPaths: string[]) {
    writeFileSync(output, "");
    const result = runCommand(
      "env",
      [`BASE_SHA=${base}`, `GITHUB_OUTPUT=${output}`, "bash", "-e", script, ...extraPaths],
      dir,
    );
    assert.equal(result.status, expected === "" ? 128 : 0, result.stdout + result.stderr);
    assert.equal(readFileSync(output, "utf8"), expected);
    rmSync(output);
  }

  git("init", "-q");
  mkdirSync(join(dir, "packages/swarmready-tools"), { recursive: true });
  writeFileSync(join(dir, "packages/swarmready-tools/tool.ts"), "export {};\n");
  const base = commit("base");
  writeFileSync(join(dir, "README.md"), "Documentation\n");
  const docs = commit("docs only");
  detect(base, "tools=false\n");
  git("mv", "packages/swarmready-tools/tool.ts", "tool.ts");
  const moved = commit("move tool out of package");
  detect(docs, "tools=true\n");
  writeFileSync(join(dir, "README.md"), "More documentation\n");
  const moreDocs = commit("more docs");
  detect(base, "tools=true\n");
  detect(moved, "tools=false\n");
  detect(moved, "tools=true\n", "README.md");
  // The published ci-recovery template ships in the package, so a template-only change builds it.
  mkdirSync(join(dir, "templates/workflows"), { recursive: true });
  writeFileSync(join(dir, "templates/workflows/ci-recovery.yml"), "name: CI recovery\n");
  commit("template only");
  detect(moreDocs, "tools=true\n");
  detect("missing-base", "");
});

await test("merge groups select only Linux and pull requests reject missing, skipped, or failed macOS legs", () => {
  const matrix = matrixWorkflow.jobs.smoke?.strategy?.matrix;
  assert.ok(matrix !== undefined);
  const lists = [...matrix.os.matchAll(/'(\[[^']+\])'/gu)].map(
    (match) => JSON.parse(match[1] ?? "[]") as string[],
  );
  const [linux, macOSOnly, full] = lists;
  assert.deepEqual(linux, ["ubuntu-24.04", "ubuntu-24.04-arm"]);
  assert.deepEqual(full, [...linux, "macos-15"]);
  assert.deepEqual(macOSOnly, ["macos-15"]);
  assert.match(matrix.os, /inputs\.linux-only && '\[[^']+\]' \|\| inputs\.macos-only && /u);
  const macOS = full.filter((os) => os.startsWith("macos-"));
  const jobs = macOS.flatMap((os) =>
    matrix.node.map((runtime) => ({
      id: 1,
      name: `matrix / ${os} / ${runtime}`,
      status: "completed",
      conclusion: "success",
    })),
  );
  const [first, ...rest] = jobs;
  assert.ok(first !== undefined);
  for (const [sample, expected] of [
    [jobs, 0],
    [rest, 1],
    [[...jobs, { ...first, id: 2, conclusion: "skipped" }], 1],
    [[...jobs, { ...first, id: 2, conclusion: "failure" }], 1],
  ] as const) {
    const result = runMatrix("require-macos", sample);
    assert.equal(result.status, expected, result.stderr);
    if (expected === 1) assert.match(result.stderr, /gh run rerun 321 --failed/u);
  }
});

function runMatrix(mode: string, jobs: readonly object[]) {
  return runCommand(
    "env",
    [
      "GITHUB_RUN_ID=321",
      process.execPath,
      fileURLToPath(new URL("./tools-matrix.ts", import.meta.url)),
      mode,
    ],
    process.cwd(),
    JSON.stringify([{ jobs }]),
  );
}

// Evaluates the Actions expression subset of a job condition whose only need is matrix.
function runsAfterMatrix(condition: string, matrix: string) {
  const tokens = condition.match(/\|\||&&|[!=]=|[!()]|'[^']*'|[\w.]+(?:\(\))?/gu) ?? [];
  assert.equal(tokens.join(""), condition.replaceAll(/\s+/gu, ""), `Unsupported: ${condition}`);
  const status = new Map([
    ["always()", true],
    ["success()", matrix === "success"],
    ["failure()", matrix === "failure"],
    ["cancelled()", false],
  ]);
  let position = 0;
  const truthy = (value: string | boolean) => (typeof value === "string" ? value !== "" : value);
  function primary(): string | boolean {
    const token = tokens[position++] ?? "";
    if (token === "!") return !truthy(primary());
    if (token === "(") {
      const value = or();
      assert.equal(tokens[position++], ")");
      return value;
    }
    if (token === "needs.matrix.result") return matrix;
    if (token.startsWith("'")) return token.slice(1, -1);
    const value = status.get(token);
    assert.ok(value !== undefined, `Unsupported token ${token} in ${condition}`);
    return value;
  }
  function comparison() {
    let left = primary();
    while (tokens[position] === "==" || tokens[position] === "!=") {
      const equal = tokens[position++] === "==";
      left = (left === primary()) === equal;
    }
    return left;
  }
  function and() {
    let value = truthy(comparison());
    while (tokens[position] === "&&") {
      position++;
      value = truthy(comparison()) && value;
    }
    return value;
  }
  function or(): boolean {
    let value = and();
    while (tokens[position] === "||") {
      position++;
      value = and() || value;
    }
    return value;
  }
  const value = or();
  assert.equal(position, tokens.length, `Unsupported: ${condition}`);
  // Without a status function, Actions adds success().
  return value && (tokens.some((token) => status.has(token)) || matrix === "success");
}

// Actions run 50162986435 reported the undocumented `abandoned` for a leg no runner acquired.
const reporterRows = [
  ["success", false],
  ["skipped", false],
  ["failure", true],
  ["cancelled", true],
  ["abandoned", true],
] as const;

await test("main keeps all matrix legs and runs the reporter for every matrix result except success or skipped", () => {
  assert.deepEqual(mainWorkflow.on.push, { branches: ["main"] });
  assert.deepEqual(mainWorkflow.permissions, { contents: "read" });
  const mainMatrix = mainWorkflow.jobs.matrix;
  assert.ok(mainMatrix !== undefined);
  assert.equal(mainMatrix.uses, workflow.jobs.matrix?.uses);
  assert.equal(mainMatrix.if, "!cancelled() && needs.build.result == 'success'");
  assert.deepEqual(mainMatrix.with, { "macos-only": mainMacOSOnly });
  assert.deepEqual(mainMatrix.needs, ["reuse", "build"]);
  assert.equal(
    matrixWorkflow.jobs.smoke?.strategy?.["fail-fast"],
    "${{ github.ref != 'refs/heads/main' || github.event_name != 'push' }}",
  );
  const reporter = mainWorkflow.jobs["report-macos"];
  assert.ok(reporter !== undefined);
  assert.equal(reporter.needs, "matrix");
  for (const [result, runs] of reporterRows) {
    assert.equal(runsAfterMatrix(reporter.if ?? "", result), runs, `matrix=${result}`);
  }
  assert.deepEqual(reporter.permissions, {
    actions: "read",
    checks: "read",
    contents: "read",
    issues: "write",
  });
});

await test("main pushes use the rehearsal version", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tools-main-version-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "output");
  const script = fileURLToPath(
    new URL("../packages/swarmready-tools/npm/version.sh", import.meta.url),
  );
  const result = runCommand(
    "env",
    [
      "GITHUB_EVENT_NAME=push",
      "GITHUB_REF_TYPE=branch",
      `GITHUB_OUTPUT=${output}`,
      "bash",
      "-e",
      script,
    ],
    dir,
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(output, "utf8"), "version=999999.0.0\n");
});

await test("a push without a ref type still enforces the tag ancestry guard", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tools-tag-version-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = fileURLToPath(
    new URL("../packages/swarmready-tools/npm/version.sh", import.meta.url),
  );
  const result = runCommand(
    "env",
    [
      "-u",
      "GITHUB_REF_TYPE",
      "GITHUB_EVENT_NAME=push",
      "GITHUB_REF_NAME=tools-v0.2.0",
      `GITHUB_OUTPUT=${join(dir, "output")}`,
      "bash",
      "-e",
      script,
    ],
    dir,
  );
  assert.equal(result.status, 128, result.stdout + result.stderr);
  assert.match(result.stderr, /not a git repository/u);
});
