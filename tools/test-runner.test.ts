import assert from "node:assert/strict";
import { test } from "node:test";

import { testConcurrency } from "./test-runner.ts";

void test("test concurrency caps large hosts and validates overrides", () => {
  assert.equal(testConcurrency(undefined, 4, 4), undefined);
  assert.equal(testConcurrency(undefined, 32, 32), "8");
  assert.equal(testConcurrency(undefined, 32, 4), "3");
  assert.equal(testConcurrency(undefined, 32, 1), "1");
  assert.equal(testConcurrency("17", 4, 4), "17");
  for (const value of ["", "0", "-1", "1.5", "999999999999999999999"])
    assert.throws(() => testConcurrency(value, 32, 8));
});
