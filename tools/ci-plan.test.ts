import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { planFromGit, planTests, selectTests } from "./ci-plan.ts";
import { runCommand } from "./git.ts";
import { buildModuleGraph } from "./module-graph.ts";

const focus = "tools/focus.test.ts";
const processTest = "tools/cli.process.test.ts";
const isolated = "tools/isolated.test.ts";
const docs = "tools/docs/docs-links.test.ts";
const release = "tools/release-fragments.test.ts";
const tests = [isolated, release, processTest, docs, focus];
const fixtureWeights = { fallback: 1, files: {} };
const sources = new Map([
  ["tools/leaf.ts", "export const value = 1;"],
  ["tools/barrel.ts", 'export { value } from "./leaf.js";'],
  ["tools/cli.mts", 'await import("./barrel.ts");'],
  [focus, 'import "#leaf";'],
  [processTest, 'const childArgs = ["--test", "./cli.mjs"];'],
  [isolated, "export {};"],
]);
const aliases = () => new Map([["#leaf", ["tools/leaf.ts"]]]);
const known = new Set([
  ...sources.keys(),
  "docs/note.md",
  "changes/note.md",
  "README.md",
  "package.json",
  "pnpm-lock.yaml",
  "packages/lib/tsconfig.build.json",
  "tools/test-runner.ts",
  "tools/test-isolation.ts",
  "tools/test-shards.ts",
  "tools/ci-plan.ts",
  "tools/module-graph.ts",
  ".github/workflows/validate.yml",
  "tools/fixtures/shared.ts",
  "tools/test-fixture.ts",
]);

void test("selects the exact reverse closure including child CLI, aliases and literal dynamic imports", () => {
  const expected = { mode: "affected", files: [processTest, focus] };
  const graph = buildModuleGraph(sources, { aliases });
  assert.deepEqual(selectTests(["tools/leaf.ts"], known, tests, graph, fixtureWeights), expected);
  assert.deepEqual(selectTests([isolated], known, tests, graph, fixtureWeights), {
    mode: "affected",
    files: [processTest, isolated],
  });
  const reversed = buildModuleGraph(new Map([...sources].reverse()), { aliases });
  assert.deepEqual(
    selectTests(
      ["tools/barrel.ts", "tools/leaf.ts", "tools/leaf.ts"],
      known,
      [...tests].reverse(),
      reversed,
      fixtureWeights,
    ),
    expected,
  );
  assert.deepEqual(
    selectTests(["tools/leaf.ts", "tools/barrel.ts"], known, tests, graph, fixtureWeights),
    expected,
  );
});

void test("code changes include process tests whose script path is opaque", () => {
  for (const invocation of [
    'const script = path.format({ dir: import.meta.dirname, name: "cli", ext: ".mts" }); spawnSync(process.execPath, [script]);',
    "const script = process.env.TEST_ENTRY; spawnSync(process.execPath, [script]);",
    "const command = process.env.TEST_ENTRY; runCli(command);",
  ]) {
    const graph = buildModuleGraph(
      new Map(sources)
        .set(focus, 'import "./cli.mts";')
        .set(
          processTest,
          'import path from "node:path"; import { spawnSync } from "node:child_process"; ' +
            invocation,
        ),
      { aliases },
    );
    assert.deepEqual(
      selectTests(["tools/cli.mts"], known, tests, graph, fixtureWeights),
      { mode: "affected", files: [processTest, focus] },
      invocation,
    );
    assert.deepEqual(selectTests(["docs/note.md"], known, tests, graph, fixtureWeights), {
      mode: "docs-only",
      files: [docs, release],
    });
  }
});

void test("selects docs and release consumers for pure and mixed documentation changes", () => {
  const weights = { fallback: 1, files: { [focus]: 3 } };
  const graph = buildModuleGraph(
    new Map(sources).set("README.md", "").set(isolated, 'writeFileSync("README.md", "fixture");'),
    { aliases },
  );
  for (const change of ["docs/note.md", "changes/note.md", "README.md"]) {
    assert.deepEqual(selectTests([change], known, tests, graph, weights), {
      mode: "docs-only",
      files: [docs, release],
    });
    assert.deepEqual(selectTests([change, isolated], known, tests, graph, weights), {
      mode: "affected",
      files: [processTest, docs, isolated, release],
    });
  }
});

void test("promotes a partial plan only above 75 percent of the current suite weight", () => {
  const graph = buildModuleGraph(sources, { aliases });
  const atThreshold = {
    fallback: 1,
    files: { [focus]: 8, ["tools/removed.test.ts"]: 100 },
  };
  const changed = ["tools/leaf.ts"];
  assert.deepEqual(selectTests(changed, known, tests, graph, atThreshold), {
    mode: "affected",
    files: [processTest, focus],
  });
  assert.deepEqual(
    selectTests(changed, known, tests, graph, { ...atThreshold, files: { [focus]: 9 } }),
    { mode: "full", files: [...tests].sort() },
  );
});

void test("unknown, empty, workflow, shared configuration and fixture inputs run the full suite", () => {
  const graph = buildModuleGraph(sources, { aliases });
  for (const changed of [
    [],
    ["unknown.ts"],
    ["docs/unknown.md"],
    ...[...known]
      .filter((file) => !sources.has(file) && !file.endsWith(".md"))
      .map((file) => [file]),
  ]) {
    assert.deepEqual(
      selectTests(changed, known, tests, graph, fixtureWeights),
      { mode: "full", files: [...tests].sort() },
      changed.join(", "),
    );
  }
});

void test("unbounded loaders fail closed even when the hidden dependency could be outside the changed set", () => {
  for (const source of [
    "await import(input);",
    'await import("./missing.ts");',
    'export * from "./missing.js";',
    'import "unknown-package";',
    'import missing from "#missing";',
    "export const = 1;",
    'import { createRequire as loader } from "node:module"; loader(import.meta.url)(input);',
    'import * as loader from "node:module"; loader["createRequire"](import.meta.url)(input);',
    "import.meta.resolve(input);",
    "runCommand(process.execPath, [`${command}.ts`], root);",
    'const ext = ".ts"; spawnSync(process.execPath, [new URL(name + ext, import.meta.url).pathname]);',
    'const ext = ".ts" as const; spawnSync(process.execPath, [name + ext]);',
    "spawnSync(process.execPath, [new URL(name + extension, import.meta.url).pathname]);",
    'type Input = import("./missing.ts").Input;',
  ]) {
    const graph = buildModuleGraph(new Map(sources).set("tools/leaf.ts", source), { aliases });
    assert.ok(graph.opaque.has("tools/leaf.ts"), source);
    assert.equal(
      selectTests(["tools/leaf.ts"], known, tests, graph, fixtureWeights).mode,
      "full",
      source,
    );
    assert.equal(selectTests([isolated], known, tests, graph, fixtureWeights).mode, "full", source);
  }
});

void test("local planning includes committed, staged, untracked and unstaged paths and fails closed for bad bases and deletes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "affected-plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(file: string, source: string) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
  }
  function git(...args: string[]) {
    const result = runCommand("git", args, root);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  git("init", "-qb", "main");
  git("config", "user.name", "Test Author");
  git("config", "user.email", ["test", "example.invalid"].join("@"));
  for (const [file, source] of sources) write(file, source);
  write("tools/untouched.test.ts", "export {};");
  write("tsconfig.json", '{"compilerOptions":{"paths":{"#*":["./tools/*.ts"]}}}');
  git("add", ".");
  git("commit", "-qm", "base");
  git("branch", "base");

  write("tools/leaf.ts", "export const value = 2;");
  const expected = { mode: "affected", files: [processTest, focus] };
  assert.deepEqual(planFromGit(root, "base", true), expected);
  git("add", "tools/leaf.ts");
  assert.deepEqual(planFromGit(root, "base", true), expected);
  write("tools/leaf.ts", "export const value = 1;");
  write(isolated, "export const other = true;");
  assert.deepEqual(planFromGit(root, "base", true), {
    mode: "affected",
    files: [processTest, focus, isolated].sort(),
  });
  git("restore", "tools/leaf.ts", isolated);
  git("commit", "-qm", "change");
  assert.deepEqual(planFromGit(root, "base"), expected);
  assert.equal(planFromGit(root, "missing").mode, "full");
  write("unknown.bin", "");
  assert.equal(planFromGit(root, "base", true).mode, "full");
  assert.deepEqual(planFromGit(root, "base"), expected);
  rmSync(join(root, "unknown.bin"));
  git("mv", "tools/leaf.ts", "tools/other.ts");
  assert.equal(planFromGit(root, "base", true).mode, "full");
});

void test("repository process edges cover CLI scripts, generated registries and package builds", () => {
  const plan = (file: string) => planTests(process.cwd(), [file]);
  assert.equal(plan("README.md").mode, "docs-only");
  for (const [doc, consumer] of [
    ["docs/evidence-store.md", "packages/swarmready-tools/src/cli.test.ts"],
    ["docs/tools-release.md", "tools/tools-gate.process.test.ts"],
  ] as const) {
    const docs = plan(doc);
    assert.ok(docs.files.includes(consumer), consumer);
  }
  assert.equal(plan("docs/worktree-lifecycle-mount-fixtures.md").mode, "full");
  const lint = plan("tools/lint-checks/line-headroom.ts");
  assert.ok(lint.files.includes("tools/lint-checks/tests/line-headroom.process.test.ts"));
  assert.ok(lint.files.includes("tools/lint-checks/tests/line-headroom-config.process.test.ts"));

  assert.ok(
    plan("packages/swarmready-tools/native-smoke.ts").files.includes(
      "tools/test-evidence-boundary.test.ts",
    ),
  );

  const gated = plan("packages/swarmready-tools/src/worktree/gates/checkout-process.ts");
  assert.ok(
    gated.files.includes("packages/swarmready-tools/src/worktree/inventory.process.test.ts"),
  );
  assert.ok(gated.files.includes("tools/tools-pack.process.test.ts"));
  for (const command of [
    "tools/research/measure.ts",
    "tools/research/inventory.ts",
    "tools/research/gap.ts",
  ]) {
    const research = plan(command);
    assert.ok(research.files.includes("tools/research/io.test.ts"));
  }
  const compiler = plan("tools/research/compiler-diagnostics.ts");
  assert.ok(compiler.files.includes("tools/research/measure.process.test.ts"));
});
