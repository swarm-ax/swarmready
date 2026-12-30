import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { first, makeFixture } from "../test/retire-e2e-fixture.ts";
import { retire } from "./retire.ts";

const repository = "example/project";
const source = "plan-store";

function openWorld(t: TestContext) {
  const fx = makeFixture(t);
  const config = join(fx.root, "ownership.json");
  const snapshot = join(fx.root, "snapshot.json");
  writeFileSync(
    config,
    JSON.stringify({
      repo: repository,
      requiredSources: [source],
      maxAgeMs: 60_000,
      file: snapshot,
    }),
  );
  function writeSnapshot(observedAt: number, unclaimed: string, cleared: string[]) {
    writeFileSync(
      snapshot,
      JSON.stringify({
        repo: repository,
        observed_at: new Date(observedAt).toISOString(),
        valid_until: new Date(observedAt + 60_000).toISOString(),
        complete: true,
        unclaimed,
        sources: [{ id: source, status: "ok" }],
        claims: cleared.map((path) => ({ state: "clear", owner_ref: "task", path })),
      }),
    );
  }
  const base = fx.baseFlags();
  const flags = (...args: string[]) => [
    ...base.toSpliced(base.indexOf("--ownership") + 1, 1, config),
    "--apply",
    ...args,
  ];
  return { fx, flags, writeSnapshot };
}

void test("WL-unknown-orchestration-owner open world retires only an explicitly clear checkout", async (t) => {
  const { fx, flags, writeSnapshot } = openWorld(t);
  const cleared = fx.addDetached("wt-cleared");
  const shell = fx.addDetached("wt-shell");
  const now = Date.now();
  writeSnapshot(now, "unknown", [cleared.target]);
  const result = await retire(
    flags("--path", cleared.target, "--path", shell.target),
    true,
    fx.env,
    fx.baseOverrides({ now: () => now }),
  );
  const rows = new Map(result.rows.map((row) => [row.path, row]));
  assert.equal(rows.get(cleared.target)?.reason, "retired", JSON.stringify(result.rows));
  assert.equal(rows.get(shell.target)?.reason, "unknown-orchestration-owner");
  assert.match(rows.get(shell.target)?.next ?? "", / # unclaimed=unknown; /u);
  assert.equal(existsSync(cleared.target), false);
  assert.ok(existsSync(shell.target));
});

void test("WL-unknown-orchestration-owner keeps when final revalidation turns open world", async (t) => {
  const { fx, flags, writeSnapshot } = openWorld(t);
  const { target } = fx.addDetached("wt-late-session");
  let now = Date.now();
  writeSnapshot(now, "clear", []);
  const result = await retire(
    flags("--path", target),
    true,
    fx.env,
    fx.baseOverrides({
      now: () => now,
      onAfterRelease: ({ releasedAt }) => {
        now = releasedAt + 1;
        writeSnapshot(now, "unknown", []);
      },
    }),
  );
  assert.equal(first(result.rows).reason, "unknown-orchestration-owner");
  assert.ok(existsSync(target));
});
