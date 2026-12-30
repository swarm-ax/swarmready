import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { runCommand } from "./git.ts";

interface Job {
  name?: string;
  env?: Record<string, string>;
  needs?: string | string[];
  if?: string;
  "runs-on"?: string;
  uses?: string;
  with?: Record<string, string>;
  permissions?: Record<string, string>;
  strategy?: { "fail-fast": string | boolean; matrix: { os: string[]; node: string[] } };
  steps: {
    name?: string;
    uses?: string;
    with?: Record<string, string>;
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
    concurrency?: Record<string, string | boolean>;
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

  assert.deepEqual(build.needs, ["changes", "reuse"]);
  assert.equal(build.uses, "./.github/workflows/tools-build.yml");
  assert.equal(
    build.if?.trim().replaceAll(/\s+/gu, " "),
    "!cancelled() && inputs.mode != 'reserved' && (github.event.pull_request.draft != true || needs.changes.outputs.transport == 'true') && needs.changes.result == 'success' && needs.changes.outputs.tools == 'true' && !(github.event_name == 'merge_group' && needs.reuse.result == 'success' && needs.reuse.outputs.linux == 'true')",
  );
  assert.deepEqual(matrix.needs, ["changes", "build"]);
  assert.equal(matrix.if, "!cancelled() && needs.build.result == 'success'");
  assert.equal(matrix.uses, "./.github/workflows/tools-matrix.yml");
  assert.equal(release.needs, "matrix");
  assert.equal(
    release.if,
    "!cancelled() && github.event_name == 'push' && needs.matrix.result == 'success'",
  );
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
  for (const job of [
    buildWorkflow.jobs.native,
    buildWorkflow.jobs.package,
    matrixWorkflow.jobs.smoke,
    matrixWorkflow.jobs["smoke-macos"],
  ]) {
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
    outputs: { version: { value: "${{ jobs.package.outputs.version }}" } },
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
  assert.deepEqual(gate.needs, ["changes", "reuse", "build", "matrix"]);
  assert.match(gate.if ?? "", /^always\(\)/u);
  assert.equal(
    workflow.jobs.matrix?.with?.["linux-only"],
    "${{ github.event_name == 'merge_group' || (github.event_name == 'pull_request' && needs.changes.outputs.transport != 'true') }}",
  );
  assert.equal(gate.permissions, undefined);
});

await test("native builds fan out by target and publish one tools artifact after rehearsal", () => {
  const { native, package: pack } = buildWorkflow.jobs;
  assert.ok(native !== undefined && pack !== undefined);
  assert.equal(native["runs-on"], "ubuntu-24.04");
  assert.deepEqual(native.strategy?.matrix, {
    target:
      '${{ fromJSON(inputs.macos-only && \'["darwin-arm64"]\' || inputs.linux-only && \'["linux-x64","linux-arm64"]\' || \'["linux-x64","linux-arm64","darwin-arm64"]\') }}',
  });
  assert.equal(
    native.steps.find((step) => step.name === "Build native targets")?.env?.TOOLS_BUILD_TARGET,
    "${{ matrix.target }}",
  );
  assert.deepEqual(native.steps.at(-2)?.with, {
    name: "tools-native-${{ matrix.target }}",
    path: "swarmready-tools-${{ matrix.target }}*",
    "retention-days": "${{ startsWith(github.ref, 'refs/tags/tools-v') && 7 || 1 }}",
    "if-no-files-found": "error",
  });
  assert.equal(native.steps.at(-1)?.if, undefined);
  assert.equal(native.steps.at(-1)?.name, "Upload transport fixtures");
  assert.equal(
    native.steps.find((step) => step.name === "Build native targets")?.env
      ?.TOOLS_TRANSPORT_FIXTURES,
    "true",
  );
  assert.deepEqual(native.steps.at(-1)?.with, {
    name: "tools-transport-${{ matrix.target }}",
    path: "transport/",
    "retention-days": 1,
    "if-no-files-found": "error",
  });
  assert.equal(pack.needs, "native");
  assert.equal(pack.if, undefined);
  const download = pack.steps.find((step) => step.id === "native-artifacts");
  assert.deepEqual(download?.with, { pattern: "tools-native-*", "merge-multiple": true });
  const rehearsal = pack.steps.find(
    (step) => step.name === "Rehearse and compare packed executables",
  );
  assert.match(rehearsal?.run ?? "", /test_release\.py.*\n[\s\S]*npm_publish release --dry-run/u);
  assert.deepEqual(pack.steps.at(-1)?.with, {
    name: "tools",
    path: "assets/",
    "retention-days": "${{ startsWith(github.ref, 'refs/tags/tools-v') && 7 || 1 }}",
    "if-no-files-found": "error",
  });
});

await test("tools caches restore on pull requests and save only on main or its merge queue", () => {
  const runnerKey = "${{ runner.os }}-${{ runner.arch }}";
  const keySuffix =
    "${{ hashFiles('pnpm-lock.yaml', 'packages/swarmready-tools/npm/zig-requirements.txt') }}-${{ env.SHARED_SHA }}";
  const targetKey = "${{ env.TOOLS_CACHE_TARGET }}";
  const dependencies = {
    path: "${{ steps.pnpm-store.outputs.path }}\n${{ runner.temp }}/tools-cache/pip\n",
    key: `tools-build-deps-v1-${runnerKey}-${keySuffix}`,
  };
  const compiler = {
    path: "${{ runner.temp }}/tools-cache/compiler\n${{ runner.temp }}/tools-cache/zig\n",
    key: `tools-build-compiler-v1-${runnerKey}-${targetKey}-${keySuffix}`,
  };
  const pr = "github.event_name == 'pull_request'";
  const trusted =
    "(github.event_name == 'push' && github.ref == 'refs/heads/main') || (github.event_name == 'merge_group' && github.event.merge_group.base_ref == 'refs/heads/main')";
  const { native, package: pack } = buildWorkflow.jobs;
  assert.ok(native !== undefined && pack !== undefined);
  const caches = native.steps.filter((step) => step.uses?.startsWith("actions/cache") === true);
  assert.equal(caches.length, 4);
  for (const [index, expected] of [dependencies, compiler].entries()) {
    const restore = caches.at(index * 2);
    const save = caches.at(index * 2 + 1);
    assert.ok(restore !== undefined && save !== undefined);
    assert.match(restore.uses ?? "", /^actions\/cache\/restore@/u);
    assert.equal(restore.if, pr);
    assert.match(save.uses ?? "", /^actions\/cache@/u);
    assert.equal(save.if, trusted);
    assert.deepEqual(restore.with, expected);
    assert.deepEqual(save.with, expected);
  }
  assert.equal(native.env?.TOOLS_CACHE_TARGET, "${{ matrix.target }}");
  const packageCaches = pack.steps.filter(
    (step) => step.uses?.startsWith("actions/cache") === true,
  );
  assert.equal(packageCaches.length, 1);
  const restore = packageCaches.at(0);
  assert.ok(restore !== undefined);
  assert.match(restore.uses ?? "", /^actions\/cache\/restore@/u);
  assert.equal(restore.if, `${pr} || ${trusted}`);
  assert.deepEqual(restore.with, dependencies);
});

await test("draft tools-gate fails even when path detection reports no tools changes", () => {
  const step = workflow.jobs["tools-gate"]?.steps[0];
  assert.ok(step?.run !== undefined);
  const result = runCommand(
    "env",
    [
      "PR_DRAFT=true",
      "TRANSPORT_CHANGED=false",
      "DETECTION_RESULT=success",
      "TOOLS_CHANGED=false",
      "BUILD_RESULT=skipped",
      "MATRIX_RESULT=skipped",
      "REUSED_LINUX=true",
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

await test("a transport draft reports the result of the pre-merge matrix", () => {
  const step = workflow.jobs["tools-gate"]?.steps[0];
  assert.ok(step?.run !== undefined);
  for (const [matrix, expected] of [
    ["success", 0],
    ["failure", 1],
  ] as const) {
    const result = runCommand(
      "env",
      [
        "PR_DRAFT=true",
        "TRANSPORT_CHANGED=true",
        "DETECTION_RESULT=success",
        "TOOLS_CHANGED=true",
        "BUILD_RESULT=success",
        `MATRIX_RESULT=${matrix}`,
        "REUSED_LINUX=false",
        "bash",
        "-e",
        "-c",
        step.run,
      ],
      process.cwd(),
    );
    assert.equal(result.status, expected, result.stdout + result.stderr);
  }
});

const gateRows = [
  ["docs only", "success", "false", "skipped", "skipped", "false", 0],
  ["merge-group Linux legs all pass", "success", "true", "success", "success", "false", 0],
  ["one matrix leg fails", "success", "true", "success", "failure", "false", 1],
  ["build skipped", "success", "true", "skipped", "skipped", "false", 1],
  ["build cancelled", "success", "true", "cancelled", "skipped", "false", 1],
  ["build skipped despite matrix success", "success", "true", "skipped", "success", "false", 1],
  ["build cancelled despite matrix success", "success", "true", "cancelled", "success", "false", 1],
  ["build failed", "success", "true", "failure", "skipped", "false", 1],
  ["matrix cancelled", "success", "true", "success", "cancelled", "false", 1],
  ["path detection failed", "failure", "", "skipped", "skipped", "false", 1],
  ["missing path result", "success", "", "skipped", "skipped", "false", 1],
  ["verified merge-group reuse", "success", "true", "skipped", "skipped", "true", 0],
  ["missing reuse output", "success", "true", "skipped", "skipped", "", 1],
  ["reuse with a failed build", "success", "true", "failure", "skipped", "true", 1],
  ["reuse with a failed matrix", "success", "true", "skipped", "failure", "true", 1],
  ["reuse with failed path detection", "failure", "true", "skipped", "skipped", "true", 1],
] as const;

for (const [
  name,
  DETECTION_RESULT,
  TOOLS_CHANGED,
  BUILD_RESULT,
  MATRIX_RESULT,
  REUSED_LINUX,
  expected,
] of gateRows) {
  await test(`tools-gate: ${name}`, () => {
    const step = workflow.jobs["tools-gate"]?.steps[0];
    assert.ok(step?.run !== undefined);
    assert.deepEqual(step.env, {
      PR_DRAFT: "${{ github.event.pull_request.draft }}",
      TRANSPORT_CHANGED: "${{ needs.changes.outputs.transport }}",
      TOOLS_CHANGED: "${{ needs.changes.outputs.tools }}",
      DETECTION_RESULT: "${{ needs.changes.result }}",
      BUILD_RESULT: "${{ needs.build.result }}",
      MATRIX_RESULT: "${{ needs.matrix.result }}",
      REUSED_LINUX:
        "${{ github.event_name == 'merge_group' && needs.reuse.result == 'success' && needs.reuse.outputs.linux == 'true' }}",
    });
    const result = runCommand(
      "env",
      [
        "PR_DRAFT=false",
        "TRANSPORT_CHANGED=false",
        `DETECTION_RESULT=${DETECTION_RESULT}`,
        `TOOLS_CHANGED=${TOOLS_CHANGED}`,
        `BUILD_RESULT=${BUILD_RESULT}`,
        `MATRIX_RESULT=${MATRIX_RESULT}`,
        `REUSED_LINUX=${REUSED_LINUX}`,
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
  const list = runCommand("bash", [script, "--list"], dir);
  assert.equal(list.status, 0, list.stdout + list.stderr);
  assert.deepEqual(list.stdout.split("\0").slice(0, -1), [
    ".nvmrc",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    ".gitattributes",
    "LICENSE",
    "tsconfig.json",
    "packages/swarmready-tools/",
    ".github/workflows/tools-release.yml",
    ".github/workflows/tools-build.yml",
    ".github/workflows/tools-matrix.yml",
    ".github/workflows/tools-main.yml",
    "tools/tools-changed.sh",
    "tools/tools-matrix.ts",
    "tools/tools-reuse.ts",
    "tools/git.ts",
    "tools/package-assets.ts",
    "templates/workflows/ci-recovery.yml",
    "templates/workflows/design-criteria.yml",
  ]);
  assert.match(step.run, /bash -e tools\/tools-changed\.sh\n/u);
  assert.equal(
    step.env?.BASE_SHA,
    "${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}",
  );
  const mainPaths = mainWorkflow.jobs.changes?.steps[1];
  const mainBuild = mainWorkflow.jobs.build;
  assert.ok(mainPaths !== undefined && mainBuild !== undefined);
  assert.equal(mainPaths.env?.BASE_SHA, "${{ github.event.before }}");
  assert.match(mainPaths.run ?? "", /\n\s*bash -e tools\/tools-changed\.sh\s*$/u);
  const output = join(dir, "output");
  for (const [event, ref, status, written] of [
    ["schedule", "refs/heads/main", 0, "tools=true\n"],
    ["workflow_dispatch", "refs/heads/main", 0, "tools=true\n"],
    ["workflow_dispatch", "refs/heads/topic", 1, ""],
  ] as const) {
    writeFileSync(output, "");
    const result = runCommand(
      "env",
      [
        `GITHUB_EVENT_NAME=${event}`,
        `GITHUB_REF=${ref}`,
        `GITHUB_OUTPUT=${output}`,
        "bash",
        "-e",
        "-c",
        mainPaths.run ?? "",
      ],
      dir,
    );
    assert.equal(result.status, status, `${event} ${ref}: ${result.stdout}${result.stderr}`);
    assert.equal(readFileSync(output, "utf8"), written);
    if (status === 1)
      assert.match(result.stdout, /::error::.*gh workflow run tools-main\.yml --ref main/u);
  }
  assert.deepEqual(mainBuild.needs, ["changes", "reuse"]);
  assert.equal(
    mainBuild.if,
    "!cancelled() && needs.changes.result == 'success' && needs.changes.outputs.tools == 'true'",
  );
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
  let previous = git("rev-parse", "HEAD");
  mkdirSync(join(dir, "tools"), { recursive: true });
  writeFileSync(join(dir, "tools/tools-changed.sh"), readFileSync(script));
  mkdirSync(join(dir, "packages/swarmready-tools/native"), { recursive: true });
  writeFileSync(join(dir, "packages/swarmready-tools/native/posix-proc.c"), "/* fixture */\n");
  commit("transport");
  const transportPaths = step.run;
  function checkTransport(ref: string, changed: boolean) {
    const result = runCommand(
      "env",
      [
        "TOOLS_VALIDATION=true",
        "GITHUB_EVENT_NAME=pull_request",
        `BASE_SHA=${ref}`,
        `GITHUB_OUTPUT=${output}`,
        "bash",
        "-e",
        "-c",
        transportPaths,
      ],
      dir,
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(readFileSync(output, "utf8"), `tools=${changed}\ntransport=${changed}\n`);
    rmSync(output);
  }
  checkTransport(previous, true);
  checkTransport("HEAD", false);
  for (const file of [
    "pnpm-lock.yaml",
    "packages/swarmready-tools/npm/zig-requirements.txt",
    ".github/workflows/tools-build.yml",
  ]) {
    previous = git("rev-parse", "HEAD");
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), "fixture\n");
    commit("toolchain input");
    checkTransport(previous, true);
  }
});

await test("strict retirement runs as root only on hosted arm64 and uses KVM on x64", (t) => {
  const retirement = matrixWorkflow.jobs.smoke?.steps.find(
    (step) => step.name === "Check strict retirement in Linux",
  );
  assert.equal(retirement?.if, "matrix.node == '24.17.0'");
  const dir = mkdtempSync(join(tmpdir(), "retirement-runner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runRetirement = (arch: string, environment: string) =>
    runCommand(
      "env",
      [
        "-i",
        "AGENT_EVIDENCE_ROOT_WITHIN=" + dir,
        "PATH=/nonexistent",
        "TOOLS=tools",
        "RUNNER_ARCH=" + arch,
        "RUNNER_ENVIRONMENT=" + environment,
        "/bin/bash",
        "-ec",
        'tar() { :; }; sudo() { echo "sudo $*"; }; bash() { echo "bash $*"; };\n' + retirement.run,
      ],
      dir,
    );
  const shared = runRetirement("ARM64", "self-hosted");
  assert.equal(shared.status, 1);
  assert.equal(shared.stdout, "");
  assert.match(shared.stderr, /GitHub-hosted arm64 runner/u);
  assert.match(
    runRetirement("ARM64", "github-hosted").stdout,
    /^sudo -n env -i .*retire-smoke\.ts strict installed$/mu,
  );
  assert.equal(
    runRetirement("X64", "github-hosted").stdout,
    "bash tools/retire-vm/hosted.sh installed\n",
  );
});

await test("one macOS job runs every runtime and fails when any runtime fails", () => {
  const { smoke, "smoke-macos": macOS } = matrixWorkflow.jobs;
  assert.ok(smoke?.strategy !== undefined && macOS !== undefined);
  assert.deepEqual(Object.keys(matrixWorkflow.jobs).sort(), ["smoke", "smoke-macos"]);
  assert.deepEqual(smoke.strategy.matrix.os, ["ubuntu-24.04", "ubuntu-24.04-arm"]);
  assert.deepEqual(smoke.strategy.matrix.node, ["24.17.0", "26.15.0", "bun"]);
  assert.equal(smoke.if, "${{ !inputs.macos-only }}");
  assert.equal(macOS.if, "${{ !inputs.linux-only }}");
  assert.equal(macOS.name, "macos-15");
  assert.equal(macOS["runs-on"], "macos-15");
  assert.equal(
    macOS.steps.filter((step) => step.uses?.includes("download-artifact") === true).length,
    3,
  );

  const smokes = macOS.steps.flatMap((step, index) =>
    step.name?.startsWith("Run both bins") === true ? [{ step, index }] : [],
  );
  assert.deepEqual(
    smokes.map(({ step }) => [step.name, step.env?.RUNTIME]),
    [
      ["Run both bins on Node.js 24.17.0", "node"],
      ["Run both bins on Node.js 26.15.0", "node"],
      ["Run both bins on Bun", "bun"],
    ],
  );
  // The sources go once, before the first runtime.
  const removal = macOS.steps.findIndex(
    (step) => step.run === "rm -rf packages/swarmready-tools/src",
  );
  assert.ok(removal >= 0 && removal < (smokes[0]?.index ?? -1));
  assert.equal(macOS.steps[removal]?.id, "macos-prepare");
  // pnpm is ready before the first Node.js setup, so no smoke runs pnpm without it.
  const pnpmSetup = macOS.steps.findIndex(
    (step) => step.uses?.startsWith("pnpm/action-setup@") === true,
  );
  const firstNodeSetup = macOS.steps.findIndex(
    (step) => step.uses?.startsWith("actions/setup-node@") === true,
  );
  const transport = macOS.steps.findIndex(
    (step) => step.name === "Run the cross-linked Darwin arm64 transport",
  );
  assert.ok(pnpmSetup < firstNodeSetup && firstNodeSetup < transport && transport < removal);
  assert.equal(macOS.steps[transport]?.if, undefined);
  assert.equal(
    smoke.steps.find((step) => step.name === "Run the optimized GNU and musl transports")?.if,
    "matrix.node == '24.17.0'",
  );
  assert.equal(macOS.steps.filter((step) => step.run?.includes("rm -rf") === true).length, 1);
  const [node24, node26, bun] = smokes;
  assert.ok(node24 !== undefined && node26 !== undefined && bun !== undefined);
  assert.ok(new Set(smokes.map(({ step }) => step.run)).size === 1);
  assert.match(node24.step.run ?? "", /smoke\.sh" npm .*\n.*\n\s*sh "\$TOOLS\/smoke\.sh" pnpm /u);
  assert.match(node24.step.run ?? "", /exit "\$failed"\s*$/u);

  // Each runtime selects its own Node.js before it runs.
  const nodeBefore = (index: number) =>
    macOS.steps
      .slice(0, index)
      .findLast((step) => step.uses?.startsWith("actions/setup-node@") === true)?.with?.[
      "node-version"
    ];
  assert.equal(nodeBefore(node24.index), "24.17.0");
  assert.equal(nodeBefore(node26.index), "26.15.0");
  assert.equal(nodeBefore(bun.index), "26.15.0");
  const bunSetup = macOS.steps.findIndex(
    (step) => step.uses?.startsWith("oven-sh/setup-bun@") === true,
  );
  assert.ok(node26.index < bunSetup && bunSetup < bun.index);

  // A failed runtime never hides the next one, and no smoke can fail without failing the job.
  for (const { step } of smokes) assert.equal(step["continue-on-error"], undefined, step.name);
  const prepared = /steps\.macos-prepare\.outcome == 'success'/u;
  const pnpmReady =
    /steps\.macos-pnpm\.outcome == 'success' \|\| steps\.macos-pnpm-retry\.outcome == 'success'/u;
  assert.match(node24.step.if ?? "", /^\$\{\{ success\(\) /u);
  for (const { step } of [node24, node26]) {
    assert.match(step.if ?? "", prepared, step.name);
    assert.match(step.if ?? "", pnpmReady, step.name);
  }
  for (const step of macOS.steps.slice(node24.index + 1)) {
    assert.match(step.if ?? "", /^\$\{\{ !cancelled\(\) /u, step.name ?? step.id);
    // Setup steps and smokes after a failed runtime still need a prepared checkout.
    if (step.id?.endsWith("-retry") !== true)
      assert.match(step.if ?? "", prepared, step.name ?? step.id);
  }
  assert.match(
    node26.step.if ?? "",
    /steps\.macos-node-26\.outcome == 'success' \|\| steps\.macos-node-26-retry\.outcome == 'success'/u,
  );
  assert.match(
    bun.step.if ?? "",
    /steps\.macos-bun\.outcome == 'success' \|\| steps\.macos-bun-retry\.outcome == 'success'/u,
  );
  assert.match(bun.step.if ?? "", /steps\.macos-node-26\.outcome == 'success'/u);
});

// Evaluates the Actions expression subset of a job condition. `ancestors` holds the
// results of every direct and transitive need, which the status functions read.
function jobRuns(
  condition: string,
  values: Record<string, string>,
  ancestors: string[],
  cancelled = false,
) {
  const tokens = condition.match(/\|\||&&|[!=]=|[!()]|'[^']*'|[\w.]+(?:\(\))?/gu) ?? [];
  assert.equal(
    tokens.join(""),
    condition.trim().replaceAll(/\s+(?=(?:[^']*'[^']*')*[^']*$)/gu, ""),
    `Unsupported: ${condition}`,
  );
  const succeeded = !cancelled && ancestors.every((result) => result === "success");
  const status = new Map([
    ["always()", true],
    ["success()", succeeded],
    ["failure()", ancestors.includes("failure")],
    ["cancelled()", cancelled],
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
    if (token.startsWith("'")) return token.slice(1, -1);
    const value = status.get(token) ?? values[token];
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
  // Without a status function, Actions adds success(), which a skipped ancestor fails.
  return value && (tokens.some((token) => status.has(token)) || succeeded);
}

function ancestorsOf(job: string): string[] {
  const needs = [workflow.jobs[job]?.needs ?? []].flat();
  return [...new Set(needs.flatMap((need) => [need, ...ancestorsOf(need)]))];
}

// Run 51211156671 (tag tools-v0.9.0) skipped reuse, passed build and matrix, and
// skipped release and npm.
const tagPush = { event: "push", build: "success", matrix: "success", cancelled: false };
const publishRows = [
  ["tag push with skipped reuse", tagPush, true],
  ["matrix failure", { ...tagPush, matrix: "failure" }, false],
  ["matrix cancelled", { ...tagPush, matrix: "cancelled" }, false],
  ["build failure", { ...tagPush, build: "failure", matrix: "skipped" }, false],
  ["cancelled run", { ...tagPush, cancelled: true }, false],
  ["pull request", { ...tagPush, event: "pull_request" }, false],
  ["merge group", { ...tagPush, event: "merge_group" }, false],
] as const;

for (const [name, run, publishes] of publishRows) {
  await test(`release and npm: ${name}`, () => {
    const results: Record<string, string> = {
      changes: "success",
      reuse: run.event === "merge_group" ? "success" : "skipped",
      build: run.build,
      matrix: run.matrix,
    };
    function runs(job: "release" | "npm") {
      return jobRuns(
        workflow.jobs[job]?.if ?? "",
        {
          "github.event_name": run.event,
          "github.ref": "refs/tags/tools-v0.9.1",
          "inputs.mode": "",
          "vars.TOOLS_NPM_PUBLISH": "1",
          ...Object.fromEntries(
            Object.entries(results).map(([need, result]) => [`needs.${need}.result`, result]),
          ),
        },
        ancestorsOf(job).map((need) => results[need] ?? ""),
        run.cancelled,
      );
    }
    assert.equal(runs("release"), publishes, "release");
    results["release"] = publishes ? "success" : "skipped";
    assert.equal(runs("npm"), publishes, "npm");
  });
}

const npmRows = [
  ["tag push", {}, true],
  ["publishing disabled", { "vars.TOOLS_NPM_PUBLISH": "" }, false],
  ["failed release", { "needs.release.result": "failure" }, false],
  ["failed build", { "needs.build.result": "failure" }, false],
  [
    "reserved dispatch on main",
    {
      "github.event_name": "workflow_dispatch",
      "github.ref": "refs/heads/main",
      "inputs.mode": "reserved",
      "needs.build.result": "skipped",
      "needs.release.result": "skipped",
    },
    true,
  ],
] as const;

for (const [name, overrides, expected] of npmRows) {
  await test(`npm condition: ${name}`, () => {
    const values: Record<string, string> = {
      "github.event_name": "push",
      "github.ref": "refs/tags/tools-v0.9.1",
      "inputs.mode": "",
      "vars.TOOLS_NPM_PUBLISH": "1",
      "needs.build.result": "success",
      "needs.release.result": "success",
      ...overrides,
    };
    // npm names always(), so the ancestor results do not gate it.
    assert.equal(jobRuns(workflow.jobs.npm?.if ?? "", values, ["skipped"]), expected);
  });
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
  assert.deepEqual(mainWorkflow.on.schedule, [{ cron: "17 4 * * *" }]);
  assert.equal(mainWorkflow.on.workflow_dispatch, null);
  // Distinct pushes never share a group, so a later merge cannot cancel a queued macOS job.
  assert.deepEqual(mainWorkflow.concurrency, {
    group: "${{ github.workflow }}-${{ github.event_name == 'push' && github.sha || 'periodic' }}",
    "cancel-in-progress": false,
  });
  assert.deepEqual(mainWorkflow.permissions, { contents: "read" });
  const mainMatrix = mainWorkflow.jobs.matrix;
  assert.ok(mainMatrix !== undefined);
  assert.equal(mainMatrix.uses, workflow.jobs.matrix?.uses);
  assert.equal(mainMatrix.if, "!cancelled() && needs.build.result == 'success'");
  assert.deepEqual(mainMatrix.with, { "macos-only": mainMacOSOnly });
  assert.deepEqual(mainMatrix.needs, ["reuse", "build"]);
  assert.equal(
    matrixWorkflow.jobs.smoke?.strategy?.["fail-fast"],
    "${{ github.ref != 'refs/heads/main' }}",
  );
  const reporter = mainWorkflow.jobs["report-macos"];
  assert.ok(reporter !== undefined);
  assert.equal(reporter.needs, "matrix");
  for (const [result, runs] of reporterRows) {
    const actual = jobRuns(reporter.if ?? "", { "needs.matrix.result": result }, [result]);
    assert.equal(actual, runs, `matrix=${result}`);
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
