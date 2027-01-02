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
    assert.deepEqual(partialNumbers(result), [7]);
  });
}

function partialNumbers(result: { failedNumbers?: readonly number[] }) {
  return result.failedNumbers;
}

const branchSha = "b".repeat(40);
const retainedSha = "c".repeat(40);

function graphqlPullNode(branch: string, overrides: Record<string, unknown> = {}) {
  return {
    number: 11,
    state: "MERGED",
    headRefOid: branchSha,
    headRefName: branch,
    headRepository: { name: "project" },
    headRepositoryOwner: { login: "org" },
    labels: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ name: "retain" }] },
    ...overrides,
  };
}

function parseGraphqlBranchVars(args: string[]): Map<string, string> {
  const vars = new Map<string, string>();
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === "-f") {
      const pair = args[i + 1] ?? "";
      const eq = pair.indexOf("=");
      if (eq > 0) vars.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
  }
  return vars;
}

void test("lookupBranches deduplicates, sorts, and chunks into GraphQL batches of at most 25", async () => {
  const chunks: string[][] = [];
  const restCalls: string[][] = [];
  const forge = github(
    "org/project",
    100,
    500,
    () => 1000,
    async (args) => {
      if (args[3] !== "graphql") {
        restCalls.push(args);
        return "null";
      }
      const vars = parseGraphqlBranchVars(args);
      const query = vars.get("query") ?? "";
      assert.equal(query.includes("ref(qualifiedName:"), false);
      const branches: string[] = [];
      const repoData: Record<string, unknown> = {};
      for (let i = 0; i < 30; i++) {
        const branch = vars.get("b" + i);
        if (branch === undefined) break;
        branches.push(branch);
        assert.equal(vars.has("r" + i), false);
        repoData["b" + i] = {
          pageInfo: { hasNextPage: false },
          nodes: [graphqlPullNode(branch)],
        };
      }
      chunks.push(branches);
      return JSON.stringify({ data: { repository: repoData } });
    },
  );
  const input = Array.from({ length: 51 }, (_, i) => "branch-" + String(i).padStart(2, "0"));
  const result = await forge.lookupBranches([...input].reverse().concat("branch-00", "branch-25"), {
    resolveUpstream: false,
  });
  assert.deepEqual(
    chunks.map((chunk) => chunk.length),
    [25, 25, 1],
  );
  assert.deepEqual(chunks.flat(), input);
  assert.equal(restCalls.length, 0);
  assert.equal(result.size, 51);
  assert.deepEqual(Array.from(result.keys()), input);
  for (const branch of input) {
    const obs = result.get(branch);
    assert.ok(obs !== undefined);
    assert.equal(obs.complete, true);
    assert.equal(obs.upstream, "unknown");
    assert.equal(obs.expiresAt, 1500);
    assert.equal(obs.pulls.length, 1);
    const firstPull = obs.pulls[0];
    assert.ok(firstPull !== undefined);
    assert.equal(firstPull.labelsComplete, true);
    assert.deepEqual(firstPull.labels, ["retain"]);
  }
  const empty = await forge.lookupBranches([]);
  assert.equal(empty.size, 0);
});

void test("lookupBranches passes special branch names via GraphQL variables with safe aliases", async () => {
  const tricky = 'feat/"quoted" $var {x} a=b/sub';
  let seenVar: string | undefined;
  let seenRef: string | undefined;
  let seenQuery = "";
  const forge = github(
    "org/project",
    100,
    500,
    () => 1000,
    async (args) => {
      const vars = parseGraphqlBranchVars(args);
      seenVar = vars.get("b0");
      seenRef = vars.get("r0");
      seenQuery = vars.get("query") ?? "";
      return JSON.stringify({
        data: {
          repository: {
            b0: { pageInfo: { hasNextPage: false }, nodes: [graphqlPullNode(tricky)] },
            r0: {
              prefix: "refs/heads/",
              name: tricky,
              target: { __typename: "Commit", oid: branchSha },
            },
          },
        },
      });
    },
  );
  const result = await forge.lookupBranches([tricky]);
  assert.equal(seenVar, tricky);
  assert.equal(seenRef, "refs/heads/" + tricky);
  assert.match(seenQuery, /b0: pullRequests\(headRefName: \$b0,/u);
  assert.match(
    seenQuery,
    /r0: ref\(qualifiedName: \$r0\) \{ prefix name target \{ __typename oid \} \}/u,
  );
  assert.equal(seenQuery.includes(tricky), false);
  assert.equal(result.get(tricky)?.complete, true);
  assert.equal(result.get(tricky)?.upstream, "present");
});

void test("lookupBranches resolves upstream via GraphQL and falls back to REST only for deleted single terminal PRs", async () => {
  const restCalls: string[] = [];
  const forge = github(
    "org/project",
    100,
    500,
    () => 1000,
    async (args) => {
      if (args[3] !== "graphql") {
        const path = args[3] ?? "";
        restCalls.push(path);
        if (path === "repos/org/project/git/ref/pull/12/head")
          return JSON.stringify({
            ref: "refs/pull/12/head",
            object: { type: "commit", sha: retainedSha },
          });
        throw new Error("not found");
      }
      return JSON.stringify({
        data: {
          repository: {
            b0: {
              pageInfo: { hasNextPage: false },
              nodes: [graphqlPullNode("deleted-error", { number: 14 })],
            },
            r0: null,
            b1: {
              pageInfo: { hasNextPage: false },
              nodes: [
                graphqlPullNode("deleted-multi", { number: 15 }),
                graphqlPullNode("deleted-multi", { number: 16, state: "CLOSED" }),
              ],
            },
            r1: null,
            b2: {
              pageInfo: { hasNextPage: false },
              nodes: [graphqlPullNode("deleted-open", { number: 17, state: "OPEN" })],
            },
            r2: null,
            b3: {
              pageInfo: { hasNextPage: false },
              nodes: [graphqlPullNode("deleted-retained", { number: 12 })],
            },
            r3: null,
            b4: {
              pageInfo: { hasNextPage: false },
              nodes: [graphqlPullNode("missing-ref", { number: 13 })],
            },
            b5: {
              pageInfo: { hasNextPage: false },
              nodes: [graphqlPullNode("present-branch", { number: 11 })],
            },
            r5: {
              prefix: "refs/heads/",
              name: "present-branch",
              target: { __typename: "Commit", oid: branchSha },
            },
            b6: {
              pageInfo: { hasNextPage: false },
              nodes: [graphqlPullNode("wrong-ref-namespace", { number: 19 })],
            },
            r6: {
              prefix: "refs/tags/",
              name: "wrong-ref-namespace",
              target: { __typename: "Commit", oid: branchSha },
            },
            b7: {
              pageInfo: { hasNextPage: false },
              nodes: [graphqlPullNode("wrong-ref-prefix", { number: 20 })],
            },
            r7: {
              name: "refs/heads/wrong-ref-prefix",
              target: { __typename: "Commit", oid: branchSha },
            },
            b8: {
              pageInfo: { hasNextPage: false },
              nodes: [graphqlPullNode("wrong-ref-type", { number: 18 })],
            },
            r8: {
              prefix: "refs/heads/",
              name: "wrong-ref-type",
              target: { __typename: "Tag", oid: branchSha },
            },
          },
        },
      });
    },
  );
  const result = await forge.lookupBranches([
    "present-branch",
    "deleted-retained",
    "missing-ref",
    "deleted-error",
    "deleted-multi",
    "deleted-open",
    "wrong-ref-namespace",
    "wrong-ref-prefix",
    "wrong-ref-type",
  ]);
  assert.deepEqual(restCalls, [
    "repos/org/project/git/ref/pull/14/head",
    "repos/org/project/git/ref/pull/12/head",
  ]);
  assert.equal(result.get("present-branch")?.upstream, "present");
  assert.equal(result.get("deleted-retained")?.upstream, "deleted");
  assert.equal(result.get("deleted-retained")?.retained_head_sha, retainedSha);
  assert.equal(result.get("deleted-error")?.upstream, "deleted");
  assert.equal(result.get("deleted-error")?.retained_head_sha, undefined);
  assert.match(result.get("deleted-error")?.next ?? "", /ref\/pull\/14\/head/u);
  assert.equal(result.get("deleted-multi")?.upstream, "deleted");
  assert.equal(result.get("deleted-open")?.upstream, "deleted");
  assert.equal(result.get("missing-ref")?.upstream, "unknown");
  assert.equal(result.get("wrong-ref-namespace")?.upstream, "unknown");
  assert.equal(result.get("wrong-ref-prefix")?.upstream, "unknown");
  assert.equal(result.get("wrong-ref-type")?.upstream, "unknown");
});

for (const [name, response] of [
  ["invalid JSON", "{"],
  ["missing repository", "{}"],
  ["missing branch alias", JSON.stringify({ data: { repository: {} } })],
  [
    "missing pageInfo",
    JSON.stringify({ data: { repository: { b0: { nodes: [graphqlPullNode("topic")] } } } }),
  ],
  [
    "truncated pullRequests page",
    JSON.stringify({
      data: {
        repository: { b0: { pageInfo: { hasNextPage: true }, nodes: [graphqlPullNode("topic")] } },
      },
    }),
  ],
  [
    "pullRequests cap of 100",
    JSON.stringify({
      data: {
        repository: {
          b0: {
            pageInfo: { hasNextPage: false },
            nodes: Array.from({ length: 100 }, (_, i) =>
              graphqlPullNode("topic", { number: i + 1 }),
            ),
          },
        },
      },
    }),
  ],
  [
    "null PR node",
    JSON.stringify({
      data: { repository: { b0: { pageInfo: { hasNextPage: false }, nodes: [null] } } },
    }),
  ],
  [
    "partial errors",
    JSON.stringify({
      data: {
        repository: {
          b0: { pageInfo: { hasNextPage: false }, nodes: [graphqlPullNode("topic")] },
          r0: null,
        },
      },
      errors: [{ message: "partial" }],
    }),
  ],
  [
    "malformed errors",
    JSON.stringify({
      data: {
        repository: { b0: { pageInfo: { hasNextPage: false }, nodes: [graphqlPullNode("topic")] } },
      },
      errors: null,
    }),
  ],
  [
    "malformed headRefOid",
    JSON.stringify({
      data: {
        repository: {
          b0: {
            pageInfo: { hasNextPage: false },
            nodes: [graphqlPullNode("topic", { headRefOid: "abc" })],
          },
        },
      },
    }),
  ],
  [
    "open PR with null headRepository",
    JSON.stringify({
      data: {
        repository: {
          b0: {
            pageInfo: { hasNextPage: false },
            nodes: [
              graphqlPullNode("topic", {
                state: "OPEN",
                headRepository: null,
                headRepositoryOwner: null,
              }),
            ],
          },
        },
      },
    }),
  ],
  [
    "mismatched headRepository and owner",
    JSON.stringify({
      data: {
        repository: {
          b0: {
            pageInfo: { hasNextPage: false },
            nodes: [graphqlPullNode("topic", { headRepository: null })],
          },
        },
      },
    }),
  ],
  [
    "malformed label node",
    JSON.stringify({
      data: {
        repository: {
          b0: {
            pageInfo: { hasNextPage: false },
            nodes: [
              graphqlPullNode("topic", {
                labels: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ name: "" }] },
              }),
            ],
          },
        },
      },
    }),
  ],
  [
    "negative label totalCount",
    JSON.stringify({
      data: {
        repository: {
          b0: {
            pageInfo: { hasNextPage: false },
            nodes: [
              graphqlPullNode("topic", {
                labels: { totalCount: -1, pageInfo: { hasNextPage: false }, nodes: [] },
              }),
            ],
          },
        },
      },
    }),
  ],
  ["transport failure", undefined],
] as const) {
  void test("lookupBranches fails closed on " + name, async () => {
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
    const result = await forge.lookupBranches(["topic"]);
    const obs = result.get("topic");
    assert.ok(obs !== undefined);
    assert.equal(obs.complete, false);
    assert.equal(obs.upstream, "unknown");
    assert.equal(obs.pulls.length, 0);
  });
}

void test("lookupBranches marks truncated labels incomplete, filters deleted forks, isolates invalid names, and bounds concurrency", async () => {
  let active = 0;
  let peak = 0;
  let started = 0;
  const waiters: (() => void)[] = [];
  const forge = github(
    "org/project",
    100,
    500,
    () => 1000,
    async (args) => {
      started++;
      active++;
      peak = Math.max(peak, active);
      if (started < 4) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      } else if (started === 4) {
        for (const resolve of waiters.splice(0)) resolve();
      }
      active--;
      const vars = parseGraphqlBranchVars(args);
      const repoData: Record<string, unknown> = {};
      for (let i = 0; i < 25; i++) {
        const branch = vars.get("b" + i);
        if (branch === undefined) break;
        const nodes =
          branch === "b-000"
            ? [
                graphqlPullNode(branch, {
                  labels: {
                    totalCount: 2,
                    pageInfo: { hasNextPage: true },
                    nodes: [{ name: "one" }],
                  },
                }),
                graphqlPullNode(branch, {
                  number: 99,
                  state: "CLOSED",
                  headRepository: null,
                  headRepositoryOwner: null,
                }),
              ]
            : branch === "b-001"
              ? [
                  graphqlPullNode(branch, {
                    labels: {
                      totalCount: 2,
                      pageInfo: { hasNextPage: false },
                      nodes: [{ name: "one" }],
                    },
                  }),
                ]
              : [graphqlPullNode(branch)];
        repoData["b" + i] = { pageInfo: { hasNextPage: false }, nodes };
      }
      return JSON.stringify({ data: { repository: repoData } });
    },
  );
  const branches = Array.from({ length: 125 }, (_, i) => "b-" + String(i).padStart(3, "0"));
  const result = await forge.lookupBranches(["bad\nname", ...branches], { resolveUpstream: false });
  assert.equal(result.get("bad\nname")?.complete, false);
  assert.equal(result.get("b-000")?.complete, true);
  assert.equal(result.get("b-000")?.pulls.length, 1);
  assert.equal(result.get("b-000")?.pulls[0]?.labelsComplete, false);
  assert.equal(result.get("b-001")?.pulls[0]?.labelsComplete, false);
  assert.ok(peak <= 4 && peak >= 2, "expected bounded concurrency 2..4, got " + peak);
});

void test("lookupBranches fails closed on invalid repository without calling gh", async () => {
  let called = false;
  const forge = github(
    "not-a-slug",
    100,
    500,
    () => 1000,
    async () => {
      called = true;
      return "{}";
    },
  );
  const result = await forge.lookupBranches(["topic"]);
  assert.equal(called, false);
  assert.equal(result.get("topic")?.complete, false);
});
