import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const plugin = fileURLToPath(new URL("../index.ts", import.meta.url));
const oxlint = fileURLToPath(
  new URL("../../../../node_modules/oxlint/bin/oxlint", import.meta.url),
);

type Harness = {
  valid: (name: string, source: string) => void;
  invalid: (name: string, source: string, message: string) => void;
  expectValid: (source: string) => void;
  expectInvalid: (source: string, message: string) => void;
};

export function ruleHarness(
  rule: string,
  options?: unknown,
  respectEslintDisableDirectives = false,
  {
    files = {},
    path: fixturePath = "fixture.ts",
  }: { files?: Readonly<Record<string, string>>; path?: string } = {},
): Harness {
  const id = `swarmready/${rule}`;
  const cases: { source: string }[] = [];
  let results: { code: string; filename: string; message: string }[][] | undefined;
  function batch(): { code: string; filename: string; message: string }[][] {
    if (results !== undefined) return results;
    const folder = mkdtempSync(join(tmpdir(), "swarmready-oxlint-"));
    try {
      const config = join(folder, ".oxlintrc.json");
      writeFileSync(
        config,
        JSON.stringify({
          jsPlugins: [plugin],
          categories: { correctness: "off" },
          options: { respectEslintDisableDirectives },
          rules: { [id]: options === undefined ? "error" : ["error", options] },
        }),
      );
      const paths = cases.map((item, index) => {
        const path = `case-${index}/fixture.ts`;
        mkdirSync(join(folder, `case-${index}`));
        writeFileSync(join(folder, path), item.source);
        return path;
      });
      const result = spawnSync(
        process.execPath,
        [oxlint, "--format=json", "--threads=1", "--config", config, ...paths],
        { cwd: folder, encoding: "utf8" },
      );
      if (result.error !== undefined) throw result.error;
      assert.ok(result.status === 0 || result.status === 1, result.stdout + result.stderr);
      assert.doesNotMatch(result.stdout + result.stderr, /Error running JS plugin/u);
      const output = JSON.parse(result.stdout) as {
        diagnostics: { code: string; filename: string; message: string }[];
      };
      assert.equal(result.status, output.diagnostics.length === 0 ? 0 : 1, result.stdout);
      for (const diagnostic of output.diagnostics)
        assert.ok(paths.includes(diagnostic.filename), JSON.stringify(diagnostic));
      results = paths.map((path) =>
        output.diagnostics.filter((diagnostic) => diagnostic.filename === path),
      );
      return results;
    } finally {
      rmSync(folder, { force: true, recursive: true });
    }
  }
  function register(name: string, source: string, message?: string): void {
    if (
      results !== undefined ||
      fixturePath !== "fixture.ts" ||
      Object.keys(files).length > 0 ||
      (typeof options === "object" && options !== null && "runtimeFilePattern" in options) ||
      ["no-internal-barrels", "no-relative-package-imports", "no-shared-target-emulation"].includes(
        rule,
      )
    ) {
      void test(name, () =>
        message === undefined ? expectValid(source) : expectInvalid(source, message),
      );
      return;
    }
    const index = cases.push({ source }) - 1;
    void test(name, () => {
      if (cases.length === 1) {
        if (message === undefined) expectValid(source);
        else expectInvalid(source, message);
        return;
      }
      const diagnostics = batch()[index];
      assert.ok(diagnostics !== undefined);
      if (message === undefined) assert.deepEqual(diagnostics, []);
      else
        assert.ok(
          diagnostics.some(
            (d) =>
              (d.code === `swarmready(${rule})` || d.code === id) && d.message.includes(message),
          ),
          JSON.stringify(diagnostics),
        );
    });
  }
  function run(source: string): { status: number | null; output: string } {
    const folder = mkdtempSync(join(tmpdir(), "swarmready-oxlint-"));
    const config = join(folder, ".oxlintrc.json");
    const fixture = join(folder, fixturePath);
    try {
      writeFileSync(
        config,
        JSON.stringify({
          jsPlugins: [plugin],
          categories: { correctness: "off" },
          options: { respectEslintDisableDirectives },
          rules: { [id]: options === undefined ? "error" : ["error", options] },
        }),
      );
      for (const [relative, contents] of Object.entries(files)) {
        const path = join(folder, relative);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, contents);
      }
      mkdirSync(dirname(fixture), { recursive: true });
      writeFileSync(fixture, source);
      const result = spawnSync(
        process.execPath,
        [oxlint, "--format=agent", "--threads=1", "--config", config, fixture],
        { cwd: folder, encoding: "utf8" },
      );
      if (result.error !== undefined) throw result.error;
      return { status: result.status, output: result.stdout + result.stderr };
    } finally {
      rmSync(folder, { force: true, recursive: true });
    }
  }

  function expectValid(source: string): void {
    const { status, output } = run(source);
    assert.equal(status, 0, output);
    assert.equal(output, "");
  }

  function expectInvalid(source: string, message: string): void {
    const { status, output } = run(source);
    assert.equal(status, 1, output);
    assert.doesNotMatch(output, /Error running JS plugin/u);
    assert.ok(output.includes(`swarmready(${rule})`) || output.includes(id), output);
    assert.ok(output.includes(message), output);
  }

  return {
    valid: (name, source) => register(name, source),
    invalid: (name, source, message) => register(name, source, message),
    expectValid,
    expectInvalid,
  };
}
