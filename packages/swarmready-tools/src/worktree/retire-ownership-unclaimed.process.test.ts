import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { first, makeFixture } from "../test/retire-e2e-fixture.ts";
import { createLinuxAdmissionProvider } from "./admission.ts";
import { resolveProgram } from "./git-program.ts";
import { computeClosePlanSha256 } from "./release-hook.ts";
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

void test("WL-unknown-orchestration-owner rechecks freshness before resource release", async (t) => {
  const { fx, flags, writeSnapshot } = openWorld(t);
  const { target } = fx.addDetached("wt-expired-before-release");
  let now = Date.now();
  writeSnapshot(now, "unknown", [target]);
  const admission = createLinuxAdmissionProvider({ lockDir: fx.lockDir, now: () => now });
  let released = false;
  const result = await retire(
    flags("--path", target),
    true,
    fx.env,
    fx.baseOverrides({
      now: () => now,
      // The Step 4.1 admission recheck outlives the Step 3 snapshot. Journal
      // reconciliation also rechecks admission, earlier; leave that one alone.
      admission: {
        ...admission,
        verifyHeld: (hold) => {
          const caller = new Error().stack ?? "";
          if (!caller.includes("reconcileJournalUnderAdmission")) now += 120_000;
          return admission.verifyHeld(hold);
        },
      },
      releaseByTarget: new Map([
        [
          target,
          {
            recordDir: join(fx.root, "records"),
            onStepStart: () => {
              released = true;
            },
          },
        ],
      ]),
    }),
  );
  const row = first(result.rows);
  assert.equal(row.reason, "unknown-orchestration-owner", JSON.stringify(result.rows));
  // Step 3 passed with this snapshot, so the Keep comes from the Step 4.1 recheck.
  assert.equal(row.ownership, "snapshot");
  assert.notEqual(row.mutated, true);
  assert.equal(released, false);
  assert.ok(existsSync(target));
});

void test("WL-unknown-orchestration-owner rechecks freshness after a plan step's pool lock wait", async (t) => {
  const { fx, flags, writeSnapshot } = openWorld(t);
  const { target } = fx.addDetached("wt-expired-in-pool-wait");
  let now = Date.now();
  writeSnapshot(now, "unknown", [target]);
  const provider = createLinuxAdmissionProvider({ lockDir: fx.lockDir, now: () => now });
  const program = await resolveProgram("true");
  assert.ok(program);
  const plan = {
    ownerTarget: target,
    steps: [{ id: "service", ownerTarget: target, poolKey: "services", program }],
  };
  let started = false;
  const result = await retire(
    flags("--path", target),
    true,
    fx.env,
    fx.baseOverrides({
      now: () => now,
      admission: {
        ...provider,
        acquire: async (keys, lock, deadline) => {
          if (new Error().stack?.includes("executeResourceRelease") === true) now += 120_000;
          return provider.acquire(keys, lock, deadline);
        },
      },
      releaseByTarget: new Map([
        [
          target,
          {
            plan,
            expectedPlanSha256: computeClosePlanSha256(plan),
            onStepStart: () => {
              started = true;
            },
          },
        ],
      ]),
    }),
  );
  const row = first(result.rows);
  assert.equal(row.reason, "unknown-orchestration-owner", JSON.stringify(row));
  assert.notEqual(row.mutated, true);
  assert.equal(started, false);
  assert.ok(existsSync(target));
});
