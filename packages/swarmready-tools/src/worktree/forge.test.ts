import assert from "node:assert/strict";
import { test } from "node:test";

import { github } from "./forge.ts";

const pull = {
  headRefOid: "a".repeat(40),
  headRefName: "topic",
  isCrossRepository: true,
  state: "MERGED",
};

void test("WL-active-orchestration-owner deduplicates into GraphQL chunks of at most 50", async () => {
  const chunks: number[][] = [];
  let missing: number | undefined;
  const forge = github(
    "org/project",
    100,
    500,
    () => 1000,
    async (args) => {
      assert.deepEqual(args.slice(0, -1), [
        "api",
        "--hostname",
        "github.com",
        "graphql",
        "-f",
        "owner=org",
        "-f",
        "name=project",
        "-f",
      ]);
      const numbers = Array.from(
        args.at(-1)?.matchAll(/pullRequest\(number: (\d+)\)/gu) ?? [],
        (match) => Number(match[1]),
      );
      chunks.push(numbers);
      return JSON.stringify({
        data: {
          repository: Object.fromEntries(
            numbers.map((number) => [
              "p" + number,
              number === missing ? null : { ...pull, number },
            ]),
          ),
        },
      });
    },
  );
  const numbers = Array.from({ length: 101 }, (_, i) => i + 1);
  const result = await forge.lookupPulls([...numbers].reverse().concat(1, 50));
  assert.deepEqual(
    chunks.map((chunk) => chunk.length),
    [50, 50, 1],
  );
  assert.deepEqual(chunks.flat(), numbers);
  assert.equal(result.complete, true);
  assert.deepEqual(Array.from(result.pulls.keys()), numbers);
  assert.equal(result.expiresAt, 1500);
  missing = 51;
  chunks.length = 0;
  const partial = await forge.lookupPulls(numbers);
  assert.deepEqual(
    chunks.map((chunk) => chunk.length),
    [50, 50],
  );
  assert.equal(partial.complete, false);
  assert.equal(partial.pulls.size, 0);
  assert.deepEqual(partial.failedNumbers, [51]);
});

for (const [name, response] of [
  ["invalid JSON", "{"],
  ["missing repository", "{}"],
  ["missing alias", JSON.stringify({ data: { repository: {} } })],
  ["wrong number", JSON.stringify({ data: { repository: { p7: { ...pull, number: 8 } } } })],
  [
    "partial errors",
    JSON.stringify({
      data: { repository: { p7: { ...pull, number: 7 } } },
      errors: [{ message: "partial" }],
    }),
  ],
  [
    "malformed errors",
    JSON.stringify({ data: { repository: { p7: { ...pull, number: 7 } } }, errors: null }),
  ],
  [
    "malformed head",
    JSON.stringify({ data: { repository: { p7: { ...pull, number: 7, headRefOid: "abc" } } } }),
  ],
  ["transport failure", undefined],
] as const) {
  void test("WL-unknown-orchestration-owner rejects a PR batch with " + name, async () => {
    const forge = github(
      "org/project",
      100,
      500,
      () => 1000,
      async () => {
        if (response === undefined) throw new Error("Transport failure");
        return response;
      },
    );
    const result = await forge.lookupPulls([7]);
    assert.equal(result.complete, false);
    assert.equal(result.pulls.size, 0);
    assert.deepEqual(result.failedNumbers, [7]);
  });
}
