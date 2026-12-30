import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parse } from "yaml";

import { evidenceSmoke } from "../packages/swarmready-tools/evidence-smoke.ts";
import { repositoryRoot, runCommand } from "./git.ts";
import { reusePack, swarmreadyToolsPack } from "./pack-cache.ts";

// pnpm installs bins as shell shims and npm as symlinks; the alias must work under both.
const installers = {
  npm: ["install", "--offline", "--no-audit", "--no-fund", "--ignore-scripts"],
  pnpm: ["add", "--offline", "--ignore-scripts", "--store-dir", "store"],
};

// Adopters copy the classifier, the GitHub adapter and the workflow template.
function verifyCiRecovery(project: string, bin: string): void {
  const root = join(project, "node_modules", "@swarm-ax", "swarmready-tools");
  const template = readFileSync(join(root, "templates", "ci-recovery.yml"), "utf8");
  assert.match(template, /workflow_run:/u);
  assert.match(template, /node \.github\/swarmready\/ci-recovery\/github\.js/u);
  const workflow = parse(template) as {
    jobs: Record<string, { concurrency: { group: string; queue: string } }>;
  };
  const writers = workflow.jobs;
  assert.deepEqual(writers["record-flaky"]?.concurrency, {
    group: "swarmready-ci-recovery-report",
    queue: "max",
  });
  assert.equal(writers.recover?.concurrency.queue, "max");
  assert.match(writers.recover.concurrency.group, /swarmready-ci-recovery-report/u);
  assert.ok(!("cancel-in-progress" in writers.recover.concurrency));
  const recorder = template.split("  record-flaky:")[1] ?? "";
  assert.match(recorder, /if:[^]*run_attempt > 1[^]*SWARMREADY_CI_RECORD_GREEN[^]*runs-on:/u);
  assert.match(recorder, /actions: read/u);
  assert.doesNotMatch(recorder, /actions: write/u);
  assert.match(template, /event != 'merge_group'/u);
  assert.match(template, /conclusion == 'timed_out'/u);
  for (const gate of [
    "head_repository.full_name == github.repository",
    "workflow_run.path ==",
    "persist-credentials: false",
    "ref: ${{ github.sha }}",
  ])
    assert.equal(template.split(gate).length, 3);
  const types = readFileSync(join(root, "dist", "ci-recovery", "index.d.ts"), "utf8");
  assert.match(types, /export declare function parseFlakyRecoveryArtifact\(/u);
  assert.match(types, /export interface FlakyRecoveryEntry /u);
  assert.match(types, /export declare function classifyFailure\(/u);
  assert.match(types, /export declare function parseSignatures\(/u);
  assert.match(types, /export declare function classifyTimeouts\(/u);
  assert.match(types, /export declare function createContentionSampler\(/u);
  assert.match(types, /export declare function sampleContentionWindow\(/u);
  assert.match(types, /export declare const DEFAULT_CONTENTION_THRESHOLDS:/u);
  assert.match(types, /export interface TimeoutClassificationResult \{/u);
  assert.doesNotMatch(types, /^import /mu);
  assert.match(types, /export interface FailureResult \{/u);
  const copied = join(project, "adopter");
  mkdirSync(copied);
  for (const file of ["classifier.js", "flaky-artifact.js", "github-zip.js", "github.js"])
    copyFileSync(join(root, "dist", "ci-recovery", file), join(copied, file));
  writeFileSync(join(copied, "package.json"), '{"type":"module"}');
  // Without its workflow environment the adapter stops at its first check.
  const adapter = runCommand(
    "env",
    ["-u", "GH_TOKEN", "-u", "SWARMREADY_CI_WORKFLOW_PATHS", process.execPath, "github.js"],
    copied,
  );
  assert.equal(adapter.status, 1, adapter.stdout + adapter.stderr);
  assert.match(adapter.stderr, /Run from the trusted recovery workflow/u);
  const log = join(project, "job.log");
  writeFileSync(
    log,
    "##[group]Run npm ci\n##[endgroup]\nnpm error code ECONNRESET\n##[error]Process completed with exit code 1.\n",
  );
  const expected = {
    classification: "infrastructure",
    complete: true,
    signatures: ["npm-connection"],
    testIds: [],
    summary: "CI failure: infrastructure (1 matching signatures, 0 test IDs).",
  };
  const classified = runCommand(bin + "-ci-classify", ["--complete", log], project);
  assert.equal(classified.status, 0, classified.stdout + classified.stderr);
  assert.deepEqual(JSON.parse(classified.stdout), expected);
  assert.equal(classified.stderr, expected.summary + "\n");
  const imported = runCommand(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      'import { parseFlakyRecoveryArtifact, classifyFailure, classifyTimeouts, createContentionSampler, sampleContentionWindow, DEFAULT_CONTENTION_THRESHOLDS } from "@swarm-ax/swarmready-tools/ci-recovery"; ' +
        "console.log(JSON.stringify(classifyFailure({ complete: true, logs: [process.argv[1]] })));",
      readFileSync(log, "utf8"),
    ],
    project,
  );
  assert.equal(imported.status, 0, imported.stderr);
  assert.deepEqual(JSON.parse(imported.stdout), expected);
}

function verifyRunnerPool(project: string): void {
  const subpath = "@swarm-ax/swarmready-tools/runner-pool";
  const declarations = readFileSync(
    join(
      project,
      "node_modules",
      "@swarm-ax",
      "swarmready-tools",
      "dist",
      "runner-pool",
      "index.d.ts",
    ),
    "utf8",
  );
  assert.doesNotMatch(declarations, /\bimport\b|\bfrom\s+["']|<reference\b/u);
  assert.match(declarations, /export interface MeasureRunnerPoolOptions \{/u);
  assert.match(declarations, /export interface RunnerPoolConfig \{/u);
  const names = [
    "parseRunnerPoolConfig",
    "loadRunnerPoolConfig",
    "measureRunnerPool",
    "decidePoolBudget",
    "runRunnerPoolCli",
  ];
  writeFileSync(
    join(project, "runner-pool.mts"),
    `import { ${names.join(", ")} } from "${subpath}";\nexport { ${names.join(", ")} };\n`,
  );
  const checked = runCommand(
    join(repositoryRoot(), "node_modules", ".bin", "tsrs"),
    ["--noEmit", "--strict", "--module", "nodenext", "--lib", "es2022,dom", "runner-pool.mts"],
    project,
  );
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  const imported = runCommand(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { ${names.join(", ")} } from "${subpath}";
` + `if (![${names.join(", ")}].every((entry) => typeof entry === "function")) process.exit(1);`,
    ],
    project,
  );
  assert.equal(imported.status, 0, imported.stderr);
}

function verifyDesignCriteria(project: string): void {
  const root = join(project, "node_modules", "@swarm-ax", "swarmready-tools");
  assert.ok(existsSync(join(root, "skills/design-criteria/SKILL.md")));
  assert.match(
    readFileSync(join(root, "templates/design-criteria.yml"), "utf8"),
    /design-criteria check/u,
  );
  const declarations = readFileSync(join(root, "dist/design-criteria/index.d.ts"), "utf8");
  assert.doesNotMatch(declarations, /\bimport\b|\bfrom\s+["']|<reference\b/u);
  writeFileSync(
    join(project, "design-criteria.mts"),
    `import {
  resolveCriteria, loadDesignCriteria, checkDesignMarkdown, renderCriteriaMarkdown,
  renderScaffold, runDesignCriteriaCli, type CheckResult
} from "@swarm-ax/swarmready-tools/design-criteria";
const config = resolveCriteria({ builtinOnly: true });
const result: CheckResult = checkDesignMarkdown(renderScaffold(config), config);
if (resolveCriteria !== loadDesignCriteria || result.ok || !renderCriteriaMarkdown(config.criteria))
  throw new Error("Unexpected design criteria library result");
const processState = Reflect.get(globalThis, "process") as { exitCode?: number };
const exitCode = processState.exitCode;
const hook = runDesignCriteriaCli(["hook", "--advisory", "--no-user-config"]);
if (hook.exitCode !== 0 || hook.error?.code !== "DESIGN_CRITERIA_INCOMPLETE")
  throw new Error("Expected an advisory hook finding");
await new Promise<void>((resolve) => setTimeout(resolve, 0));
if (processState.exitCode !== exitCode) throw new Error("Library changed process exit code");
`,
  );
  writeFileSync(
    join(project, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        noEmit: true,
        strict: true,
        module: "nodenext",
        lib: ["es2022", "dom"],
        types: [],
      },
      files: ["design-criteria.mts"],
    }),
  );
  const checked = runCommand(
    join(repositoryRoot(), "node_modules/.bin/tsrs"),
    ["-p", "tsconfig.json"],
    project,
  );
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  mkdirSync(join(project, "docs/designs"), { recursive: true });
  const file = "docs/designs/proposal.md";
  writeFileSync(join(project, file), "# Proposal\n");
  const imported = runCommand(
    process.execPath,
    ["design-criteria.mts"],
    project,
    JSON.stringify({
      hook_event_name: "PostToolUse",
      tool_name: "Write",
      tool_input: { file_path: file },
    }),
  );
  assert.equal(imported.status, 0, imported.stdout + imported.stderr);
}

void test(
  "packed tools expose schema and evidence alias",
  { skip: process.env.SWARMREADY_PACK_IT !== "1" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tools-pack-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    function run(command: string, args: string[], cwd: string, status = 0) {
      const result = runCommand(command, args, cwd);
      assert.equal(result.status, status, result.stdout + result.stderr);
      return result.stdout;
    }
    // Reuse a verified archive when no input byte changed; a miss runs the real `pnpm pack`.
    const root = repositoryRoot();
    const archive = await reusePack(
      root,
      dir,
      async () => {
        run(
          "pnpm",
          ["--filter", "@swarm-ax/swarmready-tools", "pack", "--pack-destination", dir],
          root,
        );
        const archives = readdirSync(dir).filter((file) => file.endsWith(".tgz"));
        assert.equal(archives.length, 1);
        return archives[0] ?? "";
      },
      swarmreadyToolsPack,
    );
    assert.ok(archive.endsWith(".tgz") && existsSync(join(dir, archive)));
    for (const [installer, args] of Object.entries(installers)) {
      await t.test(installer, () => {
        const project = join(dir, installer);
        mkdirSync(project);
        writeFileSync(join(project, "package.json"), "{}");
        run(installer, [...args, join(dir, archive)], project);
        const bin = join(project, "node_modules", ".bin", "swarmready");
        const schema = JSON.parse(run(bin, ["schema"], project)) as { tools: { name: string }[] };
        assert.ok(schema.tools.some((tool) => tool.name === "evidence"));
        assert.ok(schema.tools.some((tool) => tool.name === "agent-guard"));
        assert.ok(schema.tools.some((tool) => tool.name === "ci-classify"));
        assert.ok(schema.tools.some((tool) => tool.name === "config-ratchet"));
        assert.ok(schema.tools.some((tool) => tool.name === "hotspots"));
        assert.ok(schema.tools.some((tool) => tool.name === "token-audit"));
        assert.ok(schema.tools.some((tool) => tool.name === "runner-pool"));
        assert.ok(schema.tools.some((tool) => tool.name === "design-criteria"));
        for (const tool of schema.tools) assert.ok(Buffer.byteLength(JSON.stringify(tool)) < 1024);
        // The built entry has no gate sources to index. It must not look for them.
        const contract = run(bin, ["worktree", "contract", "--json"], project);
        assert.equal((JSON.parse(contract) as { ok: boolean }).ok, true, contract);
        for (const tool of [
          "agent-guard",
          "ci-classify",
          "config-ratchet",
          "evidence",
          "hotspots",
          "token-audit",
        ]) {
          const alias = bin + "-" + tool;
          for (const flags of [["--help"], ["--help", "--json"]])
            assert.equal(run(alias, flags, project), run(bin, [tool, ...flags], project));
        }
        const embedded = run(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            'import { runEvidenceCli } from "@swarm-ax/swarmready-tools/evidence"; ' +
              'console.log(JSON.stringify(await runEvidenceCli(["schema"], { commandName: "sample evidence" })));',
          ],
          project,
        );
        const result = JSON.parse(embedded) as { envelope: { command: string }; exitCode: number };
        assert.equal(result.exitCode, 0);
        assert.equal(result.envelope.command, "sample evidence schema");
        verifyCiRecovery(project, bin);
        verifyRunnerPool(project);
        verifyDesignCriteria(project);
        const skill = join(
          project,
          "node_modules",
          "@swarm-ax",
          "swarmready-tools",
          "skills",
          "agent-evidence",
        );
        for (const path of ["SKILL.md", "references/maintenance.md", "references/recovery.md"])
          assert.ok(existsSync(join(skill, path)), path);
        evidenceSmoke(bin, project);
        // The launcher runs retire under this Node.js; project is not a Git repository.
        // Keep XDG_STATE_HOME outside /tmp so Linux stall-witness setup reaches discovery.
        const stateBase =
          process.env.XDG_STATE_HOME !== undefined &&
          process.env.XDG_STATE_HOME !== "" &&
          !process.env.XDG_STATE_HOME.startsWith("/tmp")
            ? process.env.XDG_STATE_HOME
            : join(homedir(), ".local", "state");
        mkdirSync(stateBase, { recursive: true, mode: 0o700 });
        const retireState = mkdtempSync(join(stateBase, "tools-pack-state-"));
        t.after(() => rmSync(retireState, { recursive: true, force: true }));
        const retire = JSON.parse(
          run(
            "env",
            ["XDG_STATE_HOME=" + retireState, bin, "worktree", "retire", "--json"],
            project,
            1,
          ),
        ) as {
          data: { reason: string }[];
        };
        assert.equal(
          retire.data[0]?.reason,
          process.platform === "linux" ? "discovery-failed" : "platform-unsupported",
        );
      });
    }
  },
);
