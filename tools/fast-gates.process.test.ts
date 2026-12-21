import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { gateFixture } from "./gates-test-fixture.ts";
import { runCommandAsync } from "./git.ts";

const root = await mkdtemp(path.join(os.tmpdir(), "fast-gates-test-"));
after(() => rm(root, { recursive: true, force: true }));
void test("fast gates run all checks, suppress success, and report failures without skipping tests", async (t) => {
  const cwd = await gateFixture(t, root);
  const scripts = Object.fromEntries(
    ["format:check", "lint", "check", "check:native", "release-fragments"].map((name) => [
      name,
      'node -e ""',
    ]),
  );
  await writeFile(
    path.join(cwd, "package.json"),
    JSON.stringify({
      type: "module",
      scripts: {
        ...scripts,
        "release-fragments":
          "node -e \"process.exit(process.argv[1] === '--base' && process.argv[2] === 'origin/main' ? 0 : 3)\" --",
        test: 'node -e "process.exit(99)"',
      },
    }),
  );
  const green = await runCommandAsync(process.execPath, ["gates.ts", "--fast"], cwd);
  assert.equal(green.status, 0, green.stderr);
  assert.equal(green.stdout, "");
  assert.equal(green.stderr, "");
  await writeFile(
    path.join(cwd, "package.json"),
    JSON.stringify({
      type: "module",
      scripts: {
        ...scripts,
        "release-fragments": 'node -e "process.exit(3)" --',
        lint: 'node -e "process.exit(3)"',
      },
    }),
  );
  const red = await runCommandAsync(process.execPath, ["gates.ts", "--fast"], cwd);
  assert.notEqual(red.status, 0);
  assert.match(red.stderr, /lint/u);
  assert.match(red.stderr, /pnpm release-fragments --base origin\/main/u);
  assert.doesNotMatch(red.stderr + red.stdout, /test.*skipped/u);
});
