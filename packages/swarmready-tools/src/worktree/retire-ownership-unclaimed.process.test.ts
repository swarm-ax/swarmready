import assert from "node:assert/strict";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { ageTree, first, makeFixture } from "../test/retire-e2e-fixture.ts";
import { createLinuxAdmissionProvider } from "./admission.ts";
import { resolveProgram } from "./git-program.ts";
import { computeClosePlanSha256, type ClosePlan } from "./release.ts";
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

for (const expiry of [
  "pool lock",
  "between steps",
  "after child refresh",
  "after child refresh expires",
] as const) {
  void test(`retire uses current ownership before parent release steps (${expiry})`, async (t) => {
    const { fx, flags, writeSnapshot } = openWorld(t);
    const parent = fx.addDetached("wt-parent");
    const afterChild = expiry === "after child refresh" || expiry === "after child refresh expires";
    const child = join(parent.target, "validation");
    if (afterChild) {
      writeFileSync(join(fx.common, "info", "exclude"), "validation/\n");
      fx.git(fx.repo, "worktree", "add", "-q", "--detach", child, "HEAD");
      ageTree(child, realpathSync(fx.git(child, "rev-parse", "--absolute-git-dir")));
      ageTree(parent.target, parent.admin);
    }
    let now = Date.now();
    let refreshed = false;
    writeSnapshot(now, "clear", []);
    const provider = createLinuxAdmissionProvider({ lockDir: fx.lockDir, now: () => now });
    const ids = expiry === "between steps" ? ["first", "second"] : ["first"];
    const program = await resolveProgram(process.execPath);
    assert.ok(program);
    const plan: ClosePlan = {
      ownerTarget: parent.target,
      steps: ids.map((id) => ({
        id,
        ownerTarget: parent.target,
        program,
        args: ["-e", "require('node:fs').writeFileSync(process.argv[1], '')", join(fx.root, id)],
        ...(expiry === "pool lock" ? { poolKey: "services" } : {}),
      })),
    };
    let stepChecks = 0;
    const result = await retire(
      flags("--path", parent.target).map((value, i, all) =>
        all[i - 1] === "--min-idle-hours" ? "0" : value,
      ),
      true,
      fx.env,
      fx.baseOverrides({
        now: () => {
          if (afterChild && !refreshed && !existsSync(child)) {
            refreshed = true;
            now += 120_000;
            writeSnapshot(now, "clear", []);
          }
          return now;
        },
        admission: {
          ...provider,
          acquire: async (keys, lock, deadline) => {
            const hold = await provider.acquire(keys, lock, deadline);
            if (expiry === "pool lock" && keys.some((key) => key.rank === 2)) now += 120_000;
            return hold;
          },
        },
        ...(afterChild ? { validationChildren: new Map([[parent.target, [child]]]) } : {}),
        releaseByTarget: new Map([
          [
            parent.target,
            {
              plan,
              expectedPlanSha256: computeClosePlanSha256(plan),
              verifyLiveOwnership: () => {
                stepChecks++;
                if (
                  (expiry === "between steps" && stepChecks === 2) ||
                  expiry === "after child refresh expires"
                )
                  now += 120_000;
                return Promise.resolve(true);
              },
            },
          ],
        ]),
      }),
    );
    const row = result.rows.find((item) => item.path === parent.target);
    assert.ok(row, JSON.stringify(result.rows));
    assert.equal(
      existsSync(join(fx.root, "first")),
      expiry === "between steps" || expiry === "after child refresh",
    );
    assert.equal(existsSync(join(fx.root, "second")), false);
    if (afterChild) {
      assert.equal(refreshed, true);
      assert.equal(
        result.rows.find((item) => item.path === child)?.reason,
        "retired",
        JSON.stringify(result.rows),
      );
    }
    assert.equal(
      row.reason,
      expiry === "after child refresh" ? "retired" : "unknown-orchestration-owner",
      JSON.stringify(row),
    );
    assert.equal(row.mutated, afterChild || expiry === "between steps");
  });
}
