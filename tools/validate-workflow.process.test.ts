import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { parse } from "yaml";

import { runCommand } from "./git.ts";

const workflow = parse(readFileSync(".github/workflows/validate.yml", "utf8")) as {
  on: { pull_request: { types: string[] } };
  jobs: { validate: { if: string; steps: { run: string }[] } };
};

const full = {
  GITHUB_EVENT_NAME: "pull_request",
  PLAN: "success",
  REUSE: "false",
  TOOLS: "true",
  DOCS_ONLY: "false",
  FAST: "success",
  TEST: "success",
  SHARDS: "success,success,success,success",
  NATIVE: "success",
  PACK: "success",
};
const reused = {
  GITHUB_EVENT_NAME: "push",
  REUSE: "true",
  FAST: "skipped",
  TEST: "skipped",
  NATIVE: "skipped",
  PACK: "skipped",
  SHARDS: ",,,",
};

void test("validate accepts only successful or explicitly inapplicable lanes", () => {
  const gate = workflow.jobs.validate;
  assert.equal(gate.if, "always()");
  const script = gate.steps[0]?.run;
  assert.ok(typeof script === "string" && script.length > 0);
  const cases = [
    [{}, 0],
    [{ TOOLS: "false", NATIVE: "skipped", DOCS_ONLY: "true", PACK: "skipped" }, 0],
    [reused, 0],
    [{ ...reused, GITHUB_EVENT_NAME: "pull_request" }, 1],
    [{ ...reused, PLAN: "cancelled" }, 1],
    [{ ...reused, FAST: "cancelled" }, 1],
    [{ TOOLS: "", NATIVE: "skipped" }, 1],
    [{ DOCS_ONLY: "", PACK: "skipped" }, 1],
    [{ SHARDS: "success,,success,success" }, 1],
    ...["PLAN", "FAST", "TEST", "NATIVE", "PACK"].flatMap((lane) =>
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

void test("pull request edits only publish the metadata check", () => {
  const metadata = parse(readFileSync(".github/workflows/pr-metadata.yml", "utf8")) as {
    on: { pull_request: { types: string[] } };
    jobs: Record<string, unknown>;
  };
  assert.equal(workflow.on.pull_request.types.includes("edited"), false);
  assert.deepEqual(metadata.on, { pull_request: { types: ["edited"] } });
  assert.deepEqual(Object.keys(metadata.jobs), ["pr-metadata"]);
});
