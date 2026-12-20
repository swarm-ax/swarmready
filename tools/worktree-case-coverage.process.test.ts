import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

const script = path.join(import.meta.dirname, "worktree-case-coverage.ts");

function fixture(t: TestContext, catalog: string, tests: string) {
  const cwd = mkdtempSync(path.join(tmpdir(), "worktree-case-coverage-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, "tests/sub"), { recursive: true });
  writeFileSync(path.join(cwd, "cases.md"), catalog);
  writeFileSync(path.join(cwd, "tests/sub/cases.test.ts"), tests);
  return spawnSync(process.execPath, [script, "--catalog", "cases.md", "--tests-dir", "tests"], {
    cwd,
    encoding: "utf8",
  });
}

void test("accepts real names and stays silent on success", (t) => {
  const result = fixture(
    t,
    [
      "### WL-basic",
      "### WL-process-unknown-mount-namespace A title",
      "### WL-template",
      "### WL-conditional",
      "### WL-nested",
      "## WL-reference",
      "| WL-table-reference |",
      "> ### WL-quoted-reference",
      "<!--",
      "### WL-comment-heading",
      "-->",
      "```md",
      "### WL-example",
      "```",
    ].join("\n"),
    [
      'test("WL-basic", () => {});',
      'void test("WL-process-unknown-mount-namespace " + JSON.stringify(options), () => {});',
      'const label = "WL-template";',
      "it(`${label} ${options.title}`, () => {});",
      'test(options.flag ? "WL-conditional" : "WL-basic", (t) => {',
      '  void t.test("WL-nested", () => {});',
      '  /example/.test("WL-regex-argument");',
      "});",
      'const text = "WL-other-string";',
    ].join("\n"),
  );
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

void test("lists each missing case once and ignores commented-out calls", (t) => {
  const result = fixture(
    t,
    "### WL-covered\n### WL-absent\n### WL-only-comment\n",
    [
      'test("WL-covered", () => {});',
      '// test("WL-only-comment", () => {});',
      "/* void test(`WL-only-comment`, () => {}); */",
    ].join("\n"),
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "missing WL-absent\nmissing WL-only-comment\n");
});

void test("reports unknown case IDs at the test name", (t) => {
  const result = fixture(
    t,
    "### WL-known\n",
    [
      'void test("WL-known", () => {});',
      '// test("WL-comment", () => {});',
      "void test(",
      '  "WL-" + "unknown (WL-unknown)",',
      "  () => {},",
      ");",
    ].join("\n"),
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "unknown WL-unknown tests/sub/cases.test.ts:4\n");
});

void test("requires runnable tests to cover cases", (t) => {
  const result = fixture(
    t,
    "### WL-a\n### WL-b\n### WL-c\n### WL-nested-skip\n### WL-enabled\n",
    [
      'test("WL-a", { skip: true }, () => {});',
      'it("WL-b", { todo: "later" }, () => {});',
      'test("WL-c");',
      'test("WL-enabled", { skip: false, todo: false }, function (t) {',
      '  void t.test("WL-nested-skip", { ["skip"]: flag }, () => {});',
      "});",
    ].join("\n"),
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "missing WL-a\nmissing WL-b\nmissing WL-c\nmissing WL-nested-skip\n");
});
