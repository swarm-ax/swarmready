import assert from "node:assert/strict";
import { existsSync, symlinkSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { repositoryRoot, runCommand } from "../git.ts";
import { fixture, repoFixture } from "./test-fixture.ts";

void test("all research commands reject private report paths that resolve inside swarmready", (context) => {
  const dir = fixture(context);
  const target = repoFixture(dir, { ".oxlintrc.json": "{}" });
  const root = repositoryRoot();
  const linkedCheckout = path.join(dir, "public");
  symlinkSync(root, linkedCheckout, "dir");
  const file = path.join(linkedCheckout, "private-research-report.json");
  const commands = {
    "measure.ts": ["--repo", target.repo, "--commit", target.commit, "--config", ".oxlintrc.json"],
    "inventory.ts": ["--repos", "repos.txt"],
    "gap.ts": ["--findings", "findings.json"],
  };
  for (const [command, args] of Object.entries(commands)) {
    const script = path.join(root, "tools", "research", command);
    const result = runCommand(process.execPath, [script, ...args, "--out", file], dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Output is inside the swarmready checkout/u);
  }
  assert.equal(existsSync(file), false);
});
