import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
  function writeSnapshot(
    observedAt: number,
    unclaimed: string,
    cleared: string[],
    extraClaims: object[] = [],
    requireClearPin?: boolean,
  ) {
    writeFileSync(
      snapshot,
      JSON.stringify({
        repo: repository,
        observed_at: new Date(observedAt).toISOString(),
        valid_until: new Date(observedAt + 60_000).toISOString(),
        complete: true,
        unclaimed,
        ...(requireClearPin === undefined ? {} : { require_clear_pin: requireClearPin }),
        sources: [{ id: source, status: "ok" }],
        claims: [
          ...cleared.map((path) => ({ state: "clear", owner_ref: "task", path })),
          ...extraClaims,
        ],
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

function pinFor(path: string) {
  const st = lstatSync(path, { bigint: true });
  return {
    dev: String(st.dev),
    ino: String(st.ino),
    birthtime_ns: String(st.birthtimeNs),
  };
}

void test("WL-unknown-orchestration-owner checkout_pin blocks recreated checkout and empty-dir reuse", async (t) => {
  const { fx, flags, writeSnapshot } = openWorld(t);
  const matching = fx.addDetached("wt-pin-match");
  const recreated = fx.addDetached("wt-pin-recreated");
  const emptyReuse = fx.addDetached("wt-pin-empty-reuse");

  const matchPin = {
    target: pinFor(matching.target),
    git_file: pinFor(join(matching.target, ".git")),
  };
  const oldRecreatedPin = {
    target: pinFor(recreated.target),
    git_file: pinFor(join(recreated.target, ".git")),
  };
  const oldEmptyPin = {
    target: pinFor(emptyReuse.target),
    git_file: pinFor(join(emptyReuse.target, ".git")),
  };

  // Vector 1: full remove and re-add at the exact same path (G1 -> G2).
  fx.git(fx.repo, "worktree", "remove", "--force", recreated.target);
  fx.git(fx.repo, "worktree", "add", "-q", "--detach", recreated.target, "HEAD");
  ageTree(
    recreated.target,
    realpathSync(fx.git(recreated.target, "rev-parse", "--absolute-git-dir")),
  );

  // Vector 2: keep empty target directory (same target inode) and re-add (new .git file).
  const savedTargetIno = pinFor(emptyReuse.target).ino;
  for (const name of readdirSync(emptyReuse.target))
    rmSync(join(emptyReuse.target, name), { recursive: true, force: true });
  fx.git(fx.repo, "worktree", "prune");
  fx.git(fx.repo, "worktree", "add", "-q", "--detach", emptyReuse.target, "HEAD");
  ageTree(
    emptyReuse.target,
    realpathSync(fx.git(emptyReuse.target, "rev-parse", "--absolute-git-dir")),
  );
  assert.equal(pinFor(emptyReuse.target).ino, savedTargetIno);

  const now = Date.now();
  writeSnapshot(
    now,
    "unknown",
    [],
    [
      { state: "clear", owner_ref: "task", path: matching.target, checkout_pin: matchPin },
      { state: "clear", owner_ref: "task", path: recreated.target, checkout_pin: oldRecreatedPin },
      { state: "clear", owner_ref: "task", path: emptyReuse.target, checkout_pin: oldEmptyPin },
    ],
    true,
  );
  const result = await retire(
    flags("--path", matching.target, "--path", recreated.target, "--path", emptyReuse.target),
    true,
    fx.env,
    fx.baseOverrides({ now: () => now }),
  );
  const rows = new Map(result.rows.map((row) => [row.path, row]));
  assert.equal(rows.get(matching.target)?.reason, "retired", JSON.stringify(result.rows));
  assert.equal(existsSync(matching.target), false);
  for (const retained of [recreated.target, emptyReuse.target]) {
    const row = rows.get(retained);
    assert.equal(row?.reason, "unknown-orchestration-owner", JSON.stringify(row));
    assert.match(row.next, / # checkout_pin mismatch; attribute live checkout generation/u);
    assert.ok(existsSync(retained));
  }
});

void test("WL-unknown-orchestration-owner checkout_pin apply refreshes via command producer across Step 5", async (t) => {
  const { fx, flags } = openWorld(t);
  const matching = fx.addDetached("wt-pin-cmd-match");
  const recreated = fx.addDetached("wt-pin-cmd-recreated");
  const matchPin = {
    target: pinFor(matching.target),
    git_file: pinFor(join(matching.target, ".git")),
  };
  const oldRecreatedPin = {
    target: pinFor(recreated.target),
    git_file: pinFor(join(recreated.target, ".git")),
  };
  fx.git(fx.repo, "worktree", "remove", "--force", recreated.target);
  fx.git(fx.repo, "worktree", "add", "-q", "--detach", recreated.target, "HEAD");
  ageTree(
    recreated.target,
    realpathSync(fx.git(recreated.target, "rev-parse", "--absolute-git-dir")),
  );
  const claimsFile = join(fx.root, "claims-apply.json");
  const cmdConfig = join(fx.root, "ownership-apply.json");
  writeFileSync(
    claimsFile,
    JSON.stringify([
      { state: "clear", owner_ref: "task", path: matching.target, checkout_pin: matchPin },
      {
        state: "clear",
        owner_ref: "task",
        path: recreated.target,
        checkout_pin: oldRecreatedPin,
      },
    ]),
  );
  writeFileSync(
    cmdConfig,
    JSON.stringify({
      repo: repository,
      requiredSources: [source],
      maxAgeMs: 60_000,
      timeoutMs: 5_000,
      command: [
        process.execPath,
        "-e",
        "const now=Date.now(),claims=JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8'));process.stdout.write(JSON.stringify({repo:process.argv[2],observed_at:new Date(now).toISOString(),valid_until:new Date(now+60000).toISOString(),complete:true,sources:[{id:process.argv[3],status:'ok'}],unclaimed:'unknown',require_clear_pin:true,claims}))",
        claimsFile,
        repository,
        source,
      ],
    }),
  );
  const cmdFlags = flags("--path", matching.target, "--path", recreated.target).map((v, i, all) =>
    all[i - 1] === "--ownership" ? cmdConfig : v,
  );
  // Real advancing wall clock (no frozen now override), matching retire-publication.ts.
  const result = await retire(cmdFlags, true, fx.env, fx.baseOverrides());
  const rows = new Map(result.rows.map((row) => [row.path, row]));
  assert.equal(rows.get(matching.target)?.ownership, "snapshot", JSON.stringify(result.rows));
  assert.equal(rows.get(matching.target)?.reason, "retired", JSON.stringify(result.rows));
  assert.equal(existsSync(matching.target), false);
  const kept = rows.get(recreated.target);
  assert.equal(kept?.ownership, "snapshot", JSON.stringify(kept));
  assert.equal(kept.reason, "unknown-orchestration-owner", JSON.stringify(kept));
  assert.match(kept.next, / # checkout_pin mismatch; attribute live checkout generation/u);
  assert.ok(existsSync(recreated.target));
});
