import assert from "node:assert/strict";
import test from "node:test";

import { classifyTimeouts, type ContentionSample, type TimeoutTestFailure } from "./index.ts";

const timeout: TimeoutTestFailure = {
  file: "a",
  testName: "query",
  startedAt: 0,
  finishedAt: 1000,
  errorName: null,
  errorCode: null,
  message: "Test timed out",
  timedOutByRunner: false,
};
const high: ContentionSample = {
  startedAt: 0,
  endedAt: 1000,
  measured: true,
  cpuSome: 1,
  cpuFull: 1,
  memoryFull: 1,
  throttledPeriods: 1,
  throttledUsec: 20,
  stealRatio: 1,
};
const low = {
  ...high,
  cpuSome: 0.24,
  cpuFull: 0.09,
  memoryFull: 0.04,
  throttledPeriods: 0.19,
  stealRatio: 0.09,
};

function classify(failures: TimeoutTestFailure[], samples: ContentionSample[] = [high]) {
  return classifyTimeouts({ processExit: "completed", failures, samples });
}

await test("functional and environment vetoes take priority over explicit timeouts", () => {
  for (const failure of [
    {
      ...timeout,
      errorName: "AssertionError",
      message: "expected < 2500 ms",
      timedOutByRunner: true,
    },
    { ...timeout, errorCode: "ERR_ASSERTION", message: "parity diff" },
    { ...timeout, message: "AssertionError: expected prompt failure, not timeout" },
    { ...timeout, errorName: "ParityError" },
    { ...timeout, errorName: "TypeError" },
    { ...timeout, errorCode: "ENOENT" },
    { ...timeout, message: "timeout", errorCode: "ERR_TEST_FAILURE" },
    { ...timeout, message: "cancelled", errorName: "AbortError" },
    { ...timeout, file: " " },
  ]) {
    const result = classify([timeout, failure]);
    assert.equal(result.classification, "functional");
    assert.equal(result.recoverable, false);
  }
  for (const errorCode of ["ENOSPC", "ERR_WORKER_OUT_OF_MEMORY"]) {
    const result = classify([{ ...timeout, errorCode }]);
    assert.equal(result.classification, "environment");
    assert.equal(result.recoverable, false);
  }
});

await test("only explicit timeouts can recover", () => {
  for (const detail of [
    { errorCode: "ETIMEDOUT" },
    { errorCode: "SQLITE_BUSY" },
    { errorName: "TimeoutError" },
    { timedOutByRunner: true },
    { errorName: "AbortError", message: "request timed out" },
    { message: "AbortSignal.timeout" },
  ]) {
    const result = classify([{ ...timeout, message: "", ...detail }]);
    assert.equal(result.classification, "contention-mixed");
    assert.equal(result.recoverable, true);
  }
});

await test("exact trigger and half-window boundaries qualify independently", () => {
  for (const [key, value] of Object.entries({
    cpuSome: 0.25,
    cpuFull: 0.1,
    memoryFull: 0.05,
    throttledPeriods: 0.2,
    stealRatio: 0.1,
  })) {
    const result = classify([timeout], [{ ...low, endedAt: 500, [key]: value }]);
    assert.deepEqual(result.triggers, [key]);
    assert.equal(
      result.classification,
      key === "memoryFull" ? "contention-memory" : "contention-cpu",
    );
    assert.equal(result.recoverable, true);
  }
});

await test("each signal needs its own coverage and duplicate intervals add none", () => {
  const brief = { ...high, endedAt: 499 };
  for (const samples of [
    [],
    [brief, brief],
    [{ ...high, measured: false }],
    [{ ...high, startedAt: NaN }],
  ]) {
    const result = classify([timeout], samples);
    assert.equal(result.classification, "unmeasured");
    assert.equal(result.recoverable, false);
  }
  const result = classify(
    [timeout],
    [
      { ...low, stealRatio: 1, endedAt: 499 },
      { ...low, startedAt: 499, stealRatio: null },
    ],
  );
  assert.equal(result.classification, "performance");
  assert.equal(result.recoverable, false);
  assert.deepEqual(result.triggers, []);
});

await test("every timeout needs a valid window and contention", () => {
  const later = { ...timeout, startedAt: 1000, finishedAt: 2000 };
  for (const failure of [
    later,
    { ...timeout, finishedAt: 0 },
    { ...timeout, finishedAt: Infinity },
  ]) {
    const result = classify([timeout, failure]);
    assert.equal(result.classification, "unmeasured");
    assert.equal(result.recoverable, false);
  }
  for (const failures of [[later], [timeout, later]]) {
    const result = classify(failures, [high, { ...low, startedAt: 1000, endedAt: 2000 }]);
    assert.equal(result.classification, "performance");
    assert.equal(result.recoverable, false);
  }
});

await test("count distinct files and reject incomplete processes and empty batches", () => {
  const files = ["a", "a", "b", "c"].map((file) => ({ ...timeout, file }));
  assert.equal(classify(files).recoverable, true);
  const many = classify([...files, { ...timeout, file: "d" }]);
  assert.equal(many.reason, "too-many-files");
  assert.equal(many.classification, "contention-mixed");
  assert.equal(many.recoverable, false);
  assert.equal(classify([]).recoverable, false);
  for (const processExit of ["crashed", "aborted", "oom"] as const) {
    const result = classifyTimeouts({ processExit, failures: [timeout], samples: [high] });
    assert.equal(result.classification, processExit === "oom" ? "environment" : "functional");
    assert.equal(result.recoverable, false);
  }
});
