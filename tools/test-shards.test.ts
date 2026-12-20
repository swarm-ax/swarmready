import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { parse } from "yaml";

import { testFiles } from "./test-shards.ts";

void test("validate shards cover each workspace test file exactly once", () => {
  const workflow = parse(readFileSync(".github/workflows/validate.yml", "utf8")) as {
    jobs: { test: { strategy: { matrix: { shard: number[] } } } };
  };
  const shards = workflow.jobs.test.strategy.matrix.shard.map((shard) => testFiles(shard));
  const expected = globSync(["tools/**/*.test.ts", "packages/**/*.test.ts"]).sort();
  assert.deepEqual(shards.flat().sort(), expected);
  assert.deepEqual(testFiles(), expected);
  const counts = shards.map((files) => files.length);
  assert.ok(Math.max(...counts) - Math.min(...counts) <= 1);
});
