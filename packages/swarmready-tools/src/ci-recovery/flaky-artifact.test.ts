import assert from "node:assert/strict";
import test from "node:test";

import { parseFlakyRecoveryArtifact } from "./index.ts";

await test("artifact schema normalizes only bounded, safe evidence", () => {
  const entry = { file: "src/foo.test.ts", classification: "contention-cpu" };
  const parse = (extra: object) =>
    parseFlakyRecoveryArtifact({ schema: 1, entries: [{ ...entry, ...extra }] });
  assert.deepEqual(parse({}).artifact?.entries, [
    {
      ...entry,
      tests: [],
      triggers: [],
      isolatedDurationMs: null,
      performanceMarginWarning: false,
    },
  ]);
  for (const file of [
    "",
    "../a",
    "a/../b",
    "a/./b",
    "a//b",
    "a/",
    "/a",
    "C:\\a",
    "a\\b",
    "a\n",
    "a\u202eb",
    "a b",
    "foo#1",
    "a".repeat(241),
  ])
    assert.equal(parse({ file }).ok, false, file);
  for (const extra of [
    { constructor: 1 },
    { prototype: 1 },
    { ["__proto__"]: 1 },
    { unknown: true },
    { classification: "functional" },
    { triggers: ["cpuFull", "cpuFull"] },
    { triggers: ["bogus"] },
    { tests: ["a\n"] },
    { tests: [""] },
    { tests: Array(21).fill("a") },
    { isolatedDurationMs: -1 },
    { isolatedDurationMs: Infinity },
    { performanceMarginWarning: 1 },
  ])
    assert.equal(parse(extra).ok, false);
  for (const input of [
    null,
    [],
    { schema: 2, entries: [entry] },
    { schema: 1, entries: [] },
    { schema: 1, entries: [entry], extra: 1 },
    { schema: 1, entries: Array(51).fill(entry) },
  ])
    assert.equal(parseFlakyRecoveryArtifact(input).ok, false);
});

for (const field of ["tests", "triggers"]) {
  await test("rejects sparse " + field + " in direct parser calls", () => {
    const values = Array<string>(2);
    values[0] = "cpuFull";
    const entry = { file: "a.ts", classification: "contention-cpu", [field]: values };
    assert.equal(parseFlakyRecoveryArtifact({ schema: 1, entries: [entry] }).ok, false);
    values[1] = "cpuSome";
    assert.equal(parseFlakyRecoveryArtifact({ schema: 1, entries: [entry] }).ok, true);
  });
}
