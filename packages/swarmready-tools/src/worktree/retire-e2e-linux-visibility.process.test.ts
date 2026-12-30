import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  first,
  idleProcessMount,
  makeFixture,
  makeMergedForge,
} from "../test/retire-e2e-fixture.ts";
import { reasonExit, rowsError } from "./contract.ts";
import type { LinuxProcessVisibility } from "./observation.ts";
import { retire } from "./retire.ts";

const scoped = ["--process-visibility", "same-uid-visible"];
const evidence = {
  visibility: "same-uid-visible",
  sameUid: 1,
  sameUidAllowlisted: 0,
  sameUidContainerVerified: 0,
  sameUidDenied: 0,
  otherUidSkipped: 2,
  foreignNamespaces: 0,
} as const;

function fixture(t: TestContext, forceSealScan = false) {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-scoped");
  const config = join(fx.configDir, "worktree.json");
  const consent = (enabled: boolean) =>
    writeFileSync(
      config,
      JSON.stringify({
        ...(enabled ? { linuxProcessVisibility: "same-uid-visible" } : {}),
        // A trusted mount exception requires the per-candidate Step 6.0b scan.
        ...(forceSealScan
          ? {
              containerMountAllowlist: [
                { source: "/", destination: "/host", image: "fixture/metrics", readOnly: true },
              ],
            }
          : {}),
      }),
      { mode: 0o600 },
    );
  consent(true);
  const flags = fx.baseFlags(["--path", target, "--user-config", config]);
  const modes: LinuxProcessVisibility[] = [];
  const idle = idleProcessMount();
  const events = { activeOnScan: 0, revokeOnScan: 0, deniedOnScan: 0 };
  const processMount = {
    ...idle,
    async scanBatchWithSnapshot(
      ...args: Parameters<typeof idle.scanBatchWithSnapshot>
    ): ReturnType<typeof idle.scanBatchWithSnapshot> {
      const mode = args[2]?.processVisibility ?? "strict";
      modes.push(mode);
      if (modes.length === events.revokeOnScan) consent(false);
      const scan = await idle.scanBatchWithSnapshot(...args);
      return {
        ...scan,
        view: {
          ...scan.view,
          partial: mode === "strict",
          match: (path: string) => {
            const denied = modes.length === events.deniedOnScan;
            return {
              active: path === target && modes.length === events.activeOnScan,
              exposed: false,
              ...(denied ? { uncertain: "unreadable same-UID process" } : {}),
              ...(mode === "same-uid-visible"
                ? { linuxProcessEvidence: { ...evidence, sameUidDenied: denied ? 1 : 0 } }
                : {}),
            };
          },
        },
      };
    },
  };
  return { fx, target, consent, flags, modes, events, processMount };
}

void test("WL-process-linux-same-uid-visible requires trusted config and explicit CLI consent", async (t) => {
  const { fx, target, consent, flags, modes, processMount } = fixture(t);
  const opts = fx.baseOverrides({ processMount });
  const strict = first((await retire(flags, true, fx.env, opts)).rows);
  assert.equal(strict.reason, "unknown-checkout-process");
  assert.equal(strict.process_visibility, undefined);
  assert.deepEqual(modes, ["strict"]);

  consent(false);
  await assert.rejects(() => retire([...flags, ...scoped, "--apply"], true, fx.env, opts), {
    code: "WORKTREE_USAGE",
    nextAction: /linuxProcessVisibility.*--process-visibility strict/u,
  });
  const repoConfig = join(fx.repo, "retire-user.json");
  writeFileSync(repoConfig, '{"linuxProcessVisibility":"same-uid-visible"}', { mode: 0o600 });
  const untrusted = await retire(
    fx.baseFlags(["--apply", "--path", target, "--user-config", repoConfig, ...scoped]),
    true,
    fx.env,
    opts,
  );
  assert.equal(first(untrusted.rows).reason, "unknown-retirement-preference");
  assert.deepEqual(modes, ["strict"]);
  assert.ok(existsSync(target));
});

const automaticSelectors = [
  ["--mode auto", (path: string) => ["--path", path, "--mode", "auto"]],
  ["--apply --branch", () => ["--branch", "topic", "--apply"]],
] as const;

function branchFixture(t: TestContext, autoRetire: boolean | "unset" = true) {
  const base = fixture(t);
  const { fx, consent } = base;
  const { target, head } = fx.addBranch("wt-branch", "topic");
  const userConfig = join(fx.configDir, "worktree.json");
  const configure = (linuxConsent: boolean) => {
    consent(false);
    writeFileSync(
      userConfig,
      JSON.stringify({
        ...(autoRetire === "unset" ? {} : { autoRetireEnabled: autoRetire }),
        ...(linuxConsent ? { linuxProcessVisibility: "same-uid-visible" } : {}),
      }),
    );
  };
  configure(true);
  const { forge } = makeMergedForge("example/project", { topic: { head } });
  const flags = (extra: readonly string[]) => fx.baseFlags(["--user-config", userConfig, ...extra]);
  const opts = fx.baseOverrides({ processMount: base.processMount, forge });
  return { ...base, target, head, configure, flags, opts };
}

void test("WL-process-linux-same-uid-visible previews an exact --apply --branch command", async (t) => {
  const { fx, target, flags, modes, opts } = branchFixture(t);
  const row = first(
    (await retire(flags(["--branch", "topic", ...scoped]), true, fx.env, opts)).rows,
  );
  assert.equal(row.reason, "eligible", JSON.stringify(row));
  assert.ok(row.next.includes(" --apply --branch topic " + scoped.join(" ") + " "), row.next);
  assert.ok(!row.next.includes("--path"), row.next);

  modes.length = 0;
  const strict = first((await retire(flags(["--branch", "topic"]), true, fx.env, opts)).rows);
  assert.equal(strict.reason, "unknown-checkout-process", JSON.stringify(strict));
  assert.equal(strict.process_visibility, undefined);
  assert.deepEqual(modes, ["strict"]);
  assert.ok(existsSync(target));
});

for (const [name, select] of automaticSelectors) {
  void test("WL-process-linux-same-uid-visible retires with " + name, async (t) => {
    const { fx, target, flags, modes, opts } = branchFixture(t);
    const result = await retire(flags([...select(target), ...scoped]), true, fx.env, opts);
    const row = first(result.rows);
    assert.equal(row.reason, "retired", JSON.stringify(row));
    assert.equal(row.process_visibility, "same-uid-visible");
    assert.ok(modes.length > 0 && modes.every((mode) => mode === "same-uid-visible"));
    assert.ok(!existsSync(target));
  });

  void test("WL-process-linux-same-uid-visible keeps without consent with " + name, async (t) => {
    const { fx, target, configure, flags, modes, opts } = branchFixture(t);
    configure(false);
    await assert.rejects(() => retire(flags([...select(target), ...scoped]), true, fx.env, opts), {
      code: "WORKTREE_USAGE",
      nextAction: /linuxProcessVisibility/u,
    });
    assert.deepEqual(modes, []);
    assert.ok(existsSync(target));
  });

  for (const enabled of ["unset", false] as const)
    void test(
      "WL-process-linux-same-uid-visible keeps with autoRetireEnabled " +
        String(enabled) +
        " and " +
        name,
      async (t) => {
        const { fx, target, flags, modes, opts } = branchFixture(t, enabled);
        const result = await retire(flags([...select(target), ...scoped]), true, fx.env, opts);
        const row = first(result.rows);
        assert.equal(
          row.reason,
          enabled === false ? "automatic-retirement-opt-out" : "unverified-policy",
          JSON.stringify(row),
        );
        assert.deepEqual(modes, []);
        assert.ok(existsSync(target));
      },
    );

  void test(
    "WL-process-linux-same-uid-visible keeps a denied same-UID process with " + name,
    async (t) => {
      const { fx, target, flags, events, opts } = branchFixture(t);
      events.deniedOnScan = 1;
      const result = await retire(flags([...select(target), ...scoped]), true, fx.env, opts);
      const row = first(result.rows);
      assert.equal(row.reason, "unknown-checkout-process", JSON.stringify(row));
      assert.deepEqual(row.process_evidence, { ...evidence, sameUidDenied: 1 });
      assert.ok(existsSync(target));
    },
  );
}

void test("WL-process-linux-same-uid-visible previews and applies a bulk selection with row evidence", async (t) => {
  const { fx, target, modes, processMount } = fixture(t);
  const second = fx.addDetached("wt-second").target;
  const flags = fx.baseFlags(["--path", target, "--path", second, ...scoped]);
  const opts = fx.baseOverrides({ processMount });
  const preview = await retire(flags, true, fx.env, opts);
  const apply = await retire([...flags, "--apply"], true, fx.env, opts);
  for (const [{ rows }, verdict] of [
    [preview, "retire"],
    [apply, "retired"],
  ] as const) {
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.verdict, verdict, JSON.stringify(row));
      assert.equal(row.process_visibility, "same-uid-visible");
      assert.deepEqual(row.process_evidence, evidence);
      assert.match(row.exclusions ?? "", /other-UID processes.*pre-pivot inherited FDs/u);
    }
  }
  assert.ok(preview.rows.every((row) => row.next.includes(scoped.join(" "))));
  assert.ok(apply.rows.every((row) => row.reason === "retired"));
  assert.ok(modes.length >= 4);
  assert.ok(modes.every((mode) => mode === "same-uid-visible"));
  assert.ok(!existsSync(target) && !existsSync(second));
});

for (const scan of [1, 2, 3])
  void test(
    "WL-process-linux-same-uid-visible keeps a checkout with a same-UID process on scan " +
      String(scan),
    async (t) => {
      const { fx, target, flags, modes, events, processMount } = fixture(t, scan === 3);
      events.activeOnScan = scan;
      const result = await retire(
        [...flags, ...scoped, "--apply"],
        true,
        fx.env,
        fx.baseOverrides({ processMount }),
      );
      const row = first(result.rows);
      assert.equal(row.reason, "checkout-process", JSON.stringify(row));
      assert.deepEqual(row.process_evidence, evidence);
      assert.deepEqual(
        modes,
        Array.from({ length: scan }, () => "same-uid-visible"),
      );
      assert.ok(existsSync(target));
    },
  );

for (const [step, scan] of [
  ["4.1", 1],
  ["6.1", 3],
] as const)
  void test("WL-process-linux-same-uid-visible rechecks consent at Step " + step, async (t) => {
    const { fx, target, flags, modes, events, processMount } = fixture(t, scan === 3);
    const opts = fx.baseOverrides({ processMount });
    assert.equal(
      first((await retire([...flags, ...scoped], true, fx.env, opts)).rows).reason,
      "eligible",
    );
    modes.length = 0;
    events.revokeOnScan = scan;
    const row = first((await retire([...flags, ...scoped, "--apply"], true, fx.env, opts)).rows);
    assert.equal(row.reason, "unverified-policy", JSON.stringify(row));
    assert.match(row.next, /linuxProcessVisibility.*--process-visibility strict/u);
    assert.equal(modes.length, scan);
    assert.ok(existsSync(target));
  });

void test("WL-process-linux-same-uid-visible reports mutation when consent is revoked after discard", async (t) => {
  const { fx, target, flags, modes, events, processMount } = fixture(t);
  const file = join(target, "out.log");
  writeFileSync(file, "confirmed");
  const digest = createHash("sha256").update("confirmed").digest("hex");
  events.revokeOnScan = 2;
  // Treat the directory mtime updated by discard as idle during Step 3.
  const now = Date.now() + 2 * 60 * 60 * 1000;
  const result = await retire(
    [...flags, ...scoped, "--apply", "--discard-evidence", "out.log=" + digest],
    true,
    fx.env,
    fx.baseOverrides({ processMount, now: () => now }),
  );
  const row = first(result.rows);
  assert.equal(row.reason, "unverified-policy", JSON.stringify(row));
  assert.equal(row.mutated, true);
  assert.equal(reasonExit(row.reason, row.mutated), 1);
  assert.equal(rowsError(result.rows)?.code, "WORKTREE_ACTION_REQUIRED");
  assert.equal(modes.length, 2);
  assert.ok(!existsSync(file) && existsSync(target));
});

void test("WL-process-linux-same-uid-visible falls back to strict when a live mount-policy read finds revocation", async (t) => {
  const { fx, target, consent, flags, modes, processMount } = fixture(t, true);
  const result = await retire(
    [...flags, ...scoped, "--apply"],
    true,
    fx.env,
    fx.baseOverrides({ processMount, onAfterRelease: () => consent(false) }),
  );
  const row = first(result.rows);
  assert.equal(row.reason, "unknown-checkout-process", JSON.stringify(row));
  assert.equal(row.process_evidence, null);
  assert.deepEqual(modes, ["same-uid-visible", "strict"]);
  assert.ok(existsSync(target));
});
