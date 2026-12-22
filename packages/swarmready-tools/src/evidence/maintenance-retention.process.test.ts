import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { renameSync, utimesSync } from "node:fs";
import { existsSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { currentOwner, fingerprint, shellQuote, writeRecord } from "../shared/index.ts";
import { setup, future, crPath } from "../test/maintenance-fixture.ts";
import { record } from "./records.ts";
import { DAY, retention } from "./retention.ts";
import { makeStore } from "./store.ts";
import type { ChangeRequestState } from "./types.ts";

delete process.env.AGENT_EVIDENCE_ROOT;
process.env.AGENT_EVIDENCE_NO_BACKGROUND_PRUNE = "1";

void test("scheduled retention uses cached activity, terminal events and the unknown fallback", async (t) => {
  const { base, store, put } = setup(t);
  for (let pr = 1; pr <= 4; pr++) await put({ pr });
  const now = Date.now();
  const states: ChangeRequestState[] = [
    { state: "open", updatedAt: new Date(now + 5 * DAY).toISOString() },
    { state: "merged" },
    { state: "closed" },
    { state: "unknown" },
  ];
  const first = await store.prune({
    apply: true,
    now: new Date(now),
    resolver: async (refs) =>
      new Map(
        refs.map(({ repo, id }, i) => [
          JSON.stringify([repo, id]),
          states[i] ?? { state: "unknown" },
        ]),
      ),
  });
  assert.deepEqual(first.issues, []);
  assert.equal((await store.prune({ now: new Date(now + 22 * DAY) })).removedRuns, 2);
  assert.equal(readdirSync(join(base, "runs")).length, 4);
  const opts = { apply: true, now: new Date(now + 22 * DAY), idempotencyKey: "prune" };
  const report = await store.prune(opts);
  assert.deepEqual(report.issues, []);
  assert.equal(report.removedRuns, 2);
  assert.deepEqual(await store.prune(opts), report);
  assert.equal(report.removedBlobs, 0);
  assert.equal((await store.prune({ apply: true, now: new Date(now + 27 * DAY) })).removedRuns, 1);
  assert.equal((await store.prune({ apply: true, now: new Date(now + 31 * DAY) })).removedBlobs, 1);
});

void test("pins and unreadable protection records keep evidence", async (t) => {
  const { base, store, put } = setup(t);
  await put({ pin: { ref: "r", reason: "test", days: null } });
  await put();
  const bad = join(base, "pins", "broken.json");
  writeFileSync(bad, "{");
  const opts = { apply: true, now: new Date(Date.now() + 400 * DAY) };
  const r = await store.prune(opts);
  assert.equal(r.removedRuns, 0);
  assert.ok(r.issues.length);
  rmSync(bad);
  assert.equal((await store.prune(opts)).removedRuns, 1);
});

void test("normalizes UTC timestamps and isolates malformed answers by key and field", async (t) => {
  const { base, store, put, repo } = setup(t);
  for (let pr = 1; pr <= 3; pr++) await put({ pr });
  const now = future(22);
  const recent = future(21).toISOString().slice(0, 10) + "T10:00:00";
  const r = await store.prune({
    apply: true,
    now,
    resolver: async (refs) =>
      new Map(
        refs.map(({ id }, i) => [
          JSON.stringify([repo, id]),
          { state: "open", updatedAt: recent + ["Z", "+01:00", "+00:00"][i] },
        ]),
      ),
  });
  assert.equal(r.removedRuns, 0);
  assert.equal(r.issues.length, 1);
  assert.match(r.issues[0]?.message ?? "", /pr-2.*updatedAt/u);
  assert.equal(r.hasMore, true);
  for (const id of ["pr-1", "pr-3"])
    assert.equal(record(crPath(base, id))?.updatedAt, recent + ".000Z");
});

for (const kind of ["callback", "command"])
  void test(kind + " failure defers uncached TTL and preserves offline fallback", async (t) => {
    const { put, store } = setup(t);
    await put({ pr: 1 });
    const opts = { apply: true, now: future() };
    const r = await store.prune({
      ...opts,
      resolver:
        kind === "callback"
          ? async () => {
              throw new Error("forge unreachable");
            }
          : { mode: "command", command: ["false"] },
    });
    assert.equal(r.issues[0]?.code, "EVIDENCE_RESOLVER_FAILED");
    if (kind === "callback") assert.match(r.issues[0].message, /forge unreachable/u);
    assert.equal(r.removedRuns, 0);
    assert.equal(r.hasMore, true);
    assert.equal((await store.prune({ ...opts, resolver: { mode: "offline" } })).removedRuns, 1);
  });

void test("resolver timeout reserves local work and resumes at the next batch", async (t) => {
  const { base, store, put, config, repo } = setup(t);
  await put({ pr: 1 });
  await put({ pr: 2 });
  await put({ idempotencyKey: "old" });
  const stage = join(base, "incoming", "stage-12345678-1234-1234-1234-123456789012");
  mkdirSync(stage, { mode: 0o700 });
  writeFileSync(
    join(stage, ".owner.json"),
    JSON.stringify({ version: 1, ...currentOwner(), processToken: "dead" }),
  );
  const quarantine = join(base, "quarantine/refused-test");
  mkdirSync(quarantine, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(quarantine, ".refused.json"),
    JSON.stringify({ version: 1, createdAt: new Date().toISOString() }),
  );
  const opts = { apply: true, now: future(), maxWorkMs: 2000 };
  const configured = makeStore({
    ...config,
    changeRequestResolver: {
      mode: "command",
      command: [process.execPath, "-e", "setInterval(()=>{},10000)"],
      batchSize: 1,
    },
  }).openRepo(repo);
  const r = await configured.prune(opts);
  assert.equal(r.removedRuns, 1);
  assert.equal(r.removedReceipts, 1);
  assert.equal(r.removedQuarantineEntries, 1);
  assert.equal(r.removedStages, 1);
  assert.equal(r.hasMore, true);
  assert.equal(r.issues[0]?.code, "EVIDENCE_RESOLVER_FAILED");
  const asked: string[] = [];
  await store.prune({
    ...opts,
    resolver: async (refs) => {
      asked.push(...refs.map((x) => x.id));
      return new Map();
    },
  });
  assert.equal(asked[0], "pr-2");
});

void test("partial resolver options inherit the command and skip empty link directories", async (t) => {
  const { repo, put, base, config } = setup(t);
  await put({ pr: 1 });
  mkdirSync(join(base, "links/change-request/pr-2"), { mode: 0o700 });
  const command = [
    process.execPath,
    "-e",
    `const refs=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
  console.log(JSON.stringify(Object.fromEntries(refs.map(({repo,id})=>[JSON.stringify([repo,id]),{state:"open"}]))))`,
  ];
  const store = makeStore({
    ...config,
    changeRequestResolver: { mode: "command", command },
  }).openRepo(repo);
  await store.prune({ apply: true, resolver: { batchSize: 1 } });
  assert.ok(existsSync(crPath(base, "pr-1")));
  assert.ok(!existsSync(crPath(base, "pr-2")));
});

void test("terminal cache without event time expires from observation", async (t) => {
  const { base, store, put } = setup(t);
  await put({ pr: 1 });
  writeFileSync(
    crPath(base, "pr-1"),
    JSON.stringify({ version: 1, state: "closed", checkedAt: future(21).toISOString() }),
  );
  assert.equal((await store.prune({ now: future(22) })).removedRuns, 0);
  assert.equal((await store.prune({ now: future(36) })).removedRuns, 1);
});

void test("a newer link rechecks closed state and a concurrent cache update wins", async (t) => {
  const { base, store, put, repo } = setup(t);
  await put({ pr: 1 });
  const path = crPath(base, "pr-1");
  const old = new Date(0).toISOString();
  writeFileSync(
    path,
    JSON.stringify({ version: 1, state: "closed", closedAt: old, checkedAt: old }),
  );
  const key = JSON.stringify([repo, "pr-1"]);
  await store.prune({ apply: true, resolver: async () => new Map([[key, { state: "open" }]]) });
  assert.equal(record(path)?.state, "open");
  assert.equal(record(path)?.closedAt, undefined);
  const newer = {
    version: 1,
    state: "open",
    updatedAt: future(39).toISOString(),
    checkedAt: future().toISOString(),
  };
  const r = await store.prune({
    apply: true,
    now: future(),
    resolver: async () => {
      writeRecord(path, JSON.stringify(newer));
      return new Map([[key, { state: "merged", mergedAt: old }]]);
    },
  });
  assert.equal(r.removedRuns, 0);
  assert.deepEqual(record(path), newer);
});

void test("reappearing worktree clears the disappearance observation", async (t) => {
  const { base, put, config } = setup(t);
  const { manifest } = await put();
  manifest.source.worktree = base;
  const dir = join(base, "links/worktree", fingerprint(base));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, ".worktree.json");
  writeFileSync(
    path,
    JSON.stringify({ version: 1, path: base, goneObservedAt: new Date().toISOString() }),
  );
  retention(base, manifest, config, Date.now(), new Map(), true);
  assert.equal(record(path)?.goneObservedAt, null);
});

void test("hung callback leaves uncached runs intact and uses cached activity", async (t) => {
  const { base, put, store } = setup(t);
  const cached = await put({ pr: 1 });
  const uncached = await put({ pr: 2 });
  const local = await put();
  writeFileSync(
    crPath(base, "pr-1"),
    JSON.stringify({
      version: 1,
      state: "open",
      checkedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  const r = await store.prune({
    apply: true,
    now: future(),
    maxWorkMs: 3000,
    resolver: () => new Promise(() => {}),
  });
  assert.equal(r.hasMore, true);
  assert.match(r.issues[0]?.message ?? "", /timed out/u);
  assert.ok(!existsSync(local.directory));
  assert.ok(!existsSync(cached.directory));
  assert.ok(existsSync(uncached.directory));
});

for (const scenario of [
  "unlinked",
  "ownerless",
  "missing fileCount",
  "invalid producer",
  "numeric agentRunId",
  "malformed owner",
  "vanished",
  "unrelated cache",
  "moved pin",
  "unknown",
  "open",
  "merged",
  "closed",
  "pinned",
  "indefinite",
  "duplicate",
  "backwards",
  "live",
  "gone",
] as const) {
  void test("verifyRef and prune agree at the TTL boundary for " + scenario, async (t) => {
    const { base, repo, config } = setup(t);
    const stage = join(base, "incoming", "stage-" + randomUUID());
    let vanished = false;
    const store = makeStore(
      { ...config, retention: { minWorktreeGoneDays: 30 } },
      {
        checkpoint(step) {
          if (scenario === "vanished" && step === "stages-listed" && existsSync(stage)) {
            rmSync(stage, { recursive: true });
            vanished = true;
          }
        },
      },
    ).openRepo(repo);
    const brokenPointer = ["missing fileCount", "invalid producer", "numeric agentRunId"].includes(
      scenario,
    );
    const linked =
      brokenPointer || ["unknown", "open", "merged", "closed", "pinned"].includes(scenario);
    const { runId, manifest, directory } = await store.withDurableRun(
      { producer: "test", ...(linked ? { pr: 1 } : {}) },
      async ({ dir }) => {
        writeFileSync(join(dir, "a"), "data");
      },
    );
    const created = Date.parse(manifest.createdAt);
    const observed = new Date(created + 3 * DAY).toISOString();
    if (linked && scenario !== "unknown") {
      writeRecord(
        join(base, "links/change-request/pr-1/.cr-state.json"),
        JSON.stringify({
          version: 1,
          state: brokenPointer ? "merged" : scenario === "pinned" ? "closed" : scenario,
          checkedAt: observed,
          ...(scenario === "open" ? { updatedAt: observed } : {}),
        }),
      );
    }
    if (scenario === "live" || scenario === "gone") {
      const tree = scenario === "live" ? base : join(base, "absent");
      manifest.source.worktree = tree;
      writeRecord(join(directory, "manifest.json"), JSON.stringify(manifest));
      const dir = join(base, "links/worktree", fingerprint(tree));
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeRecord(
        join(dir, ".worktree.json"),
        JSON.stringify({ version: 1, path: tree, goneObservedAt: observed }),
      );
    }
    let expected: number | null =
      created +
      {
        unlinked: 14,
        ownerless: 14,
        "missing fileCount": 0,
        "invalid producer": 0,
        "numeric agentRunId": 0,
        "malformed owner": 14,
        vanished: 14,
        "unrelated cache": 14,
        "moved pin": 14,
        unknown: 21,
        open: 24,
        merged: 33,
        closed: 17,
        pinned: 40,
        live: 14,
        gone: 33,
        indefinite: 0,
        duplicate: 0,
        backwards: 0,
      }[scenario] *
        DAY;
    if (["pinned", "indefinite", "duplicate", "backwards"].includes(scenario)) {
      const invalid = scenario === "duplicate" || scenario === "backwards";
      const target = invalid
        ? (await store.withDurableRun({ producer: "test" }, async () => {})).runId
        : runId;
      const pin = await store.pin({
        runIds: [target],
        ref: "proof",
        reason: "audit",
        days: scenario === "indefinite" ? null : 40,
      });
      if (invalid) {
        if (scenario === "duplicate") pin.runIds.push(target);
        else pin.expiresAt = pin.createdAt;
        writeRecord(join(base, "pins", pin.pinId + ".json"), JSON.stringify(pin));
      }
      expected = !invalid && pin.expiresAt !== null ? Date.parse(pin.expiresAt) : null;
    }
    if (brokenPointer) {
      const path = join(base, "links/change-request/pr-1", runId + ".json");
      const pointer = record(path);
      assert.ok(pointer);
      if (scenario === "missing fileCount") delete pointer.fileCount;
      if (scenario === "invalid producer") pointer.producer = "Not Kebab";
      if (scenario === "numeric agentRunId") pointer.agentRunId = 7;
      writeRecord(path, JSON.stringify(pointer));
      expected = null;
    }
    if (scenario === "moved pin") {
      const bad = join(base, "pins/broken.json");
      mkdirSync(join(base, "pins"), { recursive: true, mode: 0o700 });
      writeFileSync(bad, "{");
      const report = await store.prune({ apply: false });
      const dest = join(base, "broken.json.invalid");
      assert.ok(
        report.issues.some(
          (i) => i.nextAction?.endsWith("mv " + shellQuote(bad) + " " + shellQuote(dest)) === true,
        ),
        JSON.stringify(report.issues),
      );
      renameSync(bad, dest);
      writeFileSync(bad + ".invalid", "{");
      assert.deepEqual((await store.query({ pinned: true })).runs, []);
      assert.equal((await store.size({ refresh: true })).runs, 1);
      assert.equal((await makeStore(config).size({ all: true })).totals.runs, 1);
      const preserved = (await store.prune({ apply: false })).issues;
      assert.deepEqual(preserved.map((i) => i.path).sort(), [dest, bad + ".invalid"].sort());
      for (const i of preserved) assert.match(i.message, /preserved/iu);
    }
    if (scenario === "unrelated cache") {
      await store.withDurableRun({ producer: "test", pr: 7 }, async () => {});
      writeFileSync(crPath(base, "pr-7"), "{");
    }
    const stale = scenario === "ownerless" || scenario === "malformed owner";
    if (stale) {
      mkdirSync(stage, { mode: 0o700 });
      if (scenario === "malformed owner") writeFileSync(join(stage, ".owner.json"), "{");
      const young = new Date(Date.now());
      utimesSync(stage, young, young);
    }
    const result = await store.verifyRef({
      version: 1,
      repo,
      runId,
      path: "a",
      sha256: fingerprint("data"),
    });
    assert.ok(result.ok);
    assert.equal(
      result.retention.earliestPruneAt,
      expected === null ? null : new Date(expected).toISOString(),
    );
    const before = await store.prune({
      apply: true,
      now: new Date(expected === null ? created + 365 * DAY : expected - 1),
    });
    assert.equal(before.removedRuns, 0);
    if (brokenPointer) assert.ok(before.issues.some((i) => i.message.includes(runId + ".json")));
    assert.ok(existsSync(directory));
    if (stale || scenario === "vanished") {
      assert.deepEqual(before.issues, []);
      assert.equal(before.removedStages, 0);
      assert.equal(existsSync(stage), stale);
      if (stale) {
        const old = new Date(Date.now() - 3600000);
        utimesSync(stage, old, old);
      } else mkdirSync(stage, { mode: 0o700 });
    }
    if (expected !== null) {
      const at = await store.prune({ apply: true, now: new Date(expected) });
      if (stale || scenario === "vanished") {
        if (scenario === "vanished") assert.ok(vanished);
        assert.deepEqual(at.issues, []);
        assert.equal(at.removedStages, stale ? 1 : 0);
        assert.ok(!existsSync(stage));
        assert.deepEqual((await store.reconcile({ apply: true })).issues, []);
      }
      assert.equal(at.removedRuns, 1, JSON.stringify(at.issues));
      assert.ok(!existsSync(directory));
    }
  });
}
