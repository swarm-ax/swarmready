import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { parse } from "yaml";

import { runCommand } from "./git.ts";
import {
  listTestFiles,
  planShards,
  readTestWeights,
  shardLoads,
  testPatterns,
} from "./test-shards.ts";
import { shardCount } from "./validation-key.ts";

function shardJob() {
  const workflow = parse(readFileSync(".github/workflows/validate.yml", "utf8")) as {
    jobs: { test: { strategy: { matrix: { shard: number[] } }; steps: { run?: string }[] } };
  };
  const job = workflow.jobs.test;
  const command = job.steps.find(({ run }) => run?.includes("tools/test-shards.ts") === true)?.run;
  assert.ok(command !== undefined, "Plan test shards with node tools/test-shards.ts.");
  return { job, command };
}

function cli(
  shard: number | string,
  total: number | string,
  cwd = process.cwd(),
  nullSeparated = false,
) {
  const planner = join(process.cwd(), "tools/test-shards.ts");
  const args = nullSeparated
    ? [planner, "--null", String(shard), String(total)]
    : [planner, String(shard), String(total)];
  return runCommand(process.execPath, args, cwd);
}

void test("validate runs every workspace test file in exactly one weighted Node shard", () => {
  const { job, command } = shardJob();
  assert.match(
    command,
    /^\s*pnpm exec node /mu,
    "Use pnpm exec so test subprocesses can find workspace binaries.",
  );
  const planned = /node tools\/test-shards\.ts --null "\$SHARD" (?<total>\d+)/u.exec(command);
  assert.ok(
    planned?.groups !== undefined,
    "Read the shard's NUL-delimited files from the planner.",
  );
  const total = Number(planned.groups["total"]);
  assert.equal(total, shardCount);
  assert.match(command, /mapfile -d '' -t files/u, "Split planner output on NUL bytes.");
  assert.match(command, /--test "\$\{files\[@\]\}"/u, "Run exactly the planned files.");
  assert.doesNotMatch(command, /--test-shard|\*\*\/\*\.test\.ts/u, "Do not re-glob in the job.");
  assert.deepEqual(
    job.strategy.matrix.shard,
    Array.from({ length: total }, (_, index) => index + 1),
  );

  const files = listTestFiles();
  assert.ok(files.length > 100, "Run from the repository root.");
  const shards = job.strategy.matrix.shard.map((shard) => {
    const result = cli(shard, total, process.cwd(), true);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout.split("\0").filter(Boolean);
  });
  assert.deepEqual(shards.flat().sort(), files, "Each test file must run in exactly one shard.");

  const weights = readTestWeights();
  const discovered = new Set(files);
  assert.deepEqual(
    Object.keys(weights.files).filter((file) => !discovered.has(file)),
    [],
    "Remove weights for deleted files from tools/test-weights.json.",
  );
  const loads = shardLoads(shards, weights);
  assert.ok(
    Math.max(...loads) / Math.min(...loads) <= 1.05,
    `Rebalance tools/test-weights.json; shard loads are ${loads.join(", ")} seconds.`,
  );
  const weigh = (file: string) => weights.files[file] ?? weights.fallback;
  for (const shard of shards)
    assert.deepEqual(
      shard.map(weigh),
      shard.map(weigh).sort((a, b) => b - a),
      "List the heaviest files first.",
    );
});

void test("partial workspace test files are also assigned exactly once, with empty shard output", () => {
  const selection = listTestFiles().slice(0, 2);
  const byShard = Array.from({ length: shardCount }, (_, index) => {
    const result = runCommand(
      process.execPath,
      [
        "tools/test-shards.ts",
        "--null",
        String(index + 1),
        String(shardCount),
        "--files-json",
        JSON.stringify(selection),
      ],
      process.cwd(),
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.split("\0").filter(Boolean);
  });
  assert.deepEqual(byShard.flat().sort(), selection);
  assert.equal(byShard.filter((files) => files.length === 0).length, shardCount - selection.length);
  for (const bad of [[], ["tools/missing.test.ts"], [selection[0], selection[0]], "not an array"]) {
    const result = runCommand(
      process.execPath,
      [
        "tools/test-shards.ts",
        "--null",
        "1",
        String(shardCount),
        "--files-json",
        JSON.stringify(bad),
      ],
      process.cwd(),
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
  }
});

void test("shard plan is deterministic and runs files that have no measured weight", () => {
  const weights = readTestWeights();
  const files = listTestFiles();
  const plan = planShards(files, weights, shardCount);
  assert.deepEqual(planShards([...files].reverse(), weights, shardCount), plan);
  for (const added of ["tools/brand-new.test.ts", "packages/new/src/a.process.test.ts"]) {
    const next = planShards([...files, added], weights, shardCount);
    assert.equal(next.flat().filter((file) => file === added).length, 1);
    assert.deepEqual(next.flat().sort(), [...files, added].sort());
  }
  // A single huge weight must not leave any shard empty or lose files.
  const skewed = planShards(
    files,
    { fallback: 1, files: { [files[0] ?? ""]: 10_000 } },
    shardCount,
  );
  assert.deepEqual(skewed.flat().sort(), files);
  assert.equal(planShards([], weights, 3).flat().length, 0);
});

void test("shard planner fails closed on bad input", () => {
  const weights = readTestWeights();
  assert.throws(() => planShards(["a.test.ts", "a.test.ts"], weights, 2), /each test file once/u);
  assert.throws(() => planShards(["a.test.ts"], weights, 0), /positive integer/u);
  for (const [shard, total] of [
    [0, shardCount],
    [shardCount + 1, shardCount],
    ["x", shardCount],
    [1, "y"],
  ] as const) {
    const result = cli(shard, total);
    assert.equal(result.status, 1, `${shard}/${total}`);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Run node tools\/test-shards\.ts|Pass a shard from 1 to/u);
  }
  const scratch = mkdtempSync(join(tmpdir(), "test-shards-"));
  try {
    const empty = cli(1, shardCount, scratch);
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /no test files matched/u);
    for (const file of ["tools/a.test.ts", "packages/b/c.test.ts"]) {
      mkdirSync(dirname(join(scratch, file)), { recursive: true });
      writeFileSync(join(scratch, file), "");
    }
    const starved = cli(3, shardCount, scratch);
    assert.equal(starved.status, 1);
    assert.equal(
      starved.stderr.trim(),
      `Shard 3/${shardCount} has no test files. Lower the shard total.`,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

void test("test file discovery matches the workspace globs and skips node_modules", () => {
  const scratch = mkdtempSync(join(tmpdir(), "test-shards-"));
  try {
    const expected = [
      "packages/a/b.test.ts",
      "tools/c.test.ts",
      "tools/deep/d.process.test.ts",
      "tools/line\nbreak.test.ts",
    ];
    for (const file of [
      ...expected,
      "packages/sample/node_modules/dependency/ignored.test.ts",
      "tools/not-a-test.ts",
    ]) {
      mkdirSync(dirname(join(scratch, file)), { recursive: true });
      writeFileSync(join(scratch, file), "");
    }
    assert.deepEqual(listTestFiles(scratch), [...expected].sort());
    assert.deepEqual(testPatterns, ["tools/**/*.test.ts", "packages/**/*.test.ts"]);
    const result = cli(1, 1, scratch, true);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.split("\0").filter(Boolean).sort(), [...expected].sort());
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
