import assert from "node:assert/strict";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { parse } from "yaml";

import { runCommand } from "./git.ts";

void test("validate runs every workspace test file in exactly one Node shard", (t) => {
  const workflow = parse(readFileSync(".github/workflows/validate.yml", "utf8")) as {
    jobs: { test: { strategy: { matrix: { shard: number[] } }; steps: { run?: string }[] } };
  };
  const job = workflow.jobs.test;
  const command = job.steps.find(({ run }) => run?.includes("--test-shard=") === true)?.run ?? "";
  assert.match(
    command,
    /^pnpm exec node /mu,
    "Use pnpm exec so test subprocesses can find workspace binaries.",
  );
  const args = /--test-shard="\$SHARD\/(?<total>\d+)" "(?<tools>[^"]+)" "(?<packages>[^"]+)"/u.exec(
    command,
  )?.groups;
  assert.ok(args !== undefined, "Use the Node test CLI with both workspace globs.");
  const patterns = ["tools/**/*.test.ts", "packages/**/*.test.ts"];
  assert.deepEqual([args["tools"], args["packages"]], patterns);
  const files = globSync(patterns, { exclude: (name) => name === "node_modules" }).sort();
  const scratch = mkdtempSync(join(tmpdir(), "test-shards-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  for (const file of [...files, "packages/sample/node_modules/dependency/ignored.test.ts"]) {
    const path = join(scratch, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "console.log(" + JSON.stringify("shard-fixture " + file) + ");\n");
  }

  const shards = job.strategy.matrix.shard.map((shard) => {
    const result = runCommand(
      process.execPath,
      [
        "--test",
        "--test-isolation=none",
        "--test-shard=" + shard + "/" + args["total"],
        ...patterns,
      ],
      scratch,
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout.split("\n").flatMap((line) => {
      const prefix = "shard-fixture ";
      return line.startsWith(prefix) ? [line.slice(prefix.length)] : [];
    });
  });
  assert.equal(shards.length, 4);
  assert.deepEqual(shards.flat().sort(), files);
  const counts = shards.map((shard) => shard.length);
  assert.ok(Math.max(...counts) - Math.min(...counts) <= 1);
});
