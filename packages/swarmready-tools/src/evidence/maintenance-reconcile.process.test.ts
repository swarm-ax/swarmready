import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, renameSync, statSync, utimesSync } from "node:fs";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { currentOwner, fingerprint, shellQuote, writeRecord } from "../shared/index.ts";
import { setup, future } from "../test/maintenance-fixture.ts";
import { day, summary } from "./links.ts";
import { record } from "./records.ts";
import { locked } from "./reservation.ts";
import { makeStore } from "./store.ts";

delete process.env.AGENT_EVIDENCE_ROOT;
process.env.AGENT_EVIDENCE_NO_BACKGROUND_PRUNE = "1";

for (const step of ["gc-moved", "gc-unlink"])
  void test("SIGKILL at " + step + " leaves recoverable GC", async (t) => {
    const { base, store, put, crash } = setup(t);
    const run = await put();
    crash(step);
    const path = join(base, "gc.pending.json");
    assert.ok(existsSync(path));
    const r = await store.reconcile({ apply: true });
    assert.equal(r.recoveredJournalEntries, 1);
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(run.directory), step === "gc-moved");
    await store.reconcile({ apply: true });
    assert.equal(
      (JSON.parse(readFileSync(join(base, "status.json"), "utf8")) as { runs: number }).runs,
      step === "gc-moved" ? 1 : 0,
    );
  });

void test("reconcile repairs publication and leaves live and malformed owners alone", async (t) => {
  const { base, store, crash } = setup(t);
  crash("published");
  const r = await store.reconcile({ apply: true });
  assert.deepEqual(r.issues, []);
  assert.equal(readdirSync(join(base, "links/change-request/pr-4")).length, 1);
  assert.equal(readdirSync(join(base, "pins")).length, 1);
  assert.equal(r.repairedReceipts, 1);
  for (const [i, owner] of [
    JSON.stringify({ version: 1, ...currentOwner(), startedAt: new Date(0).toISOString() }),
    "{",
  ].entries()) {
    const path = join(base, "incoming", "stage-12345678-1234-1234-1234-12345678901" + i);
    mkdirSync(path, { mode: 0o700 });
    writeFileSync(join(path, ".owner.json"), owner);
    await store.reconcile({ apply: true });
    assert.ok(existsSync(path));
  }
});

void test("report-only resolution leaves the tree unchanged", async (t) => {
  const { base, repo, put, store } = setup(t);
  await put({ pr: 1 });
  const tree = () => readdirSync(base, { recursive: true }).map(String).sort();
  const before = tree();
  await store.prune({
    now: future(),
    resolver: async () => new Map([[JSON.stringify([repo, "pr-1"]), { state: "merged" }]]),
  });
  assert.deepEqual(tree(), before);
});

void test("clean maintenance leaves pointers, status and cursor untouched", async (t) => {
  const { base, store, put } = setup(t);
  const run = await put({ pr: 1, actor: { agentRunId: "agent" } });
  const opts = { apply: true, now: new Date() };
  await store.prune(opts);
  await store.prune(opts);
  const dirs = [
    "by-day/" + day(run.runId),
    "producer/test",
    "agent/" + fingerprint("agent"),
    "change-request/pr-1",
  ];
  const stamps = () =>
    [
      ...dirs.map((d) => join(base, "links", d)),
      join(base, "status.json"),
      join(base, "prune-cursor.json"),
    ].map((p) => statSync(p, { bigint: true }).ctimeNs);
  const before = stamps();
  await store.prune(opts);
  assert.deepEqual(stamps(), before);
  const path = join(base, "links/agent", fingerprint("agent"), run.runId + ".json");
  rmSync(path);
  assert.equal((await store.reconcile({ apply: true })).repairedPointers, 1);
  assert.ok(existsSync(path));
});

void test("reconcile preserves invalid status and rebuilds once", async (t) => {
  const { base, store, put } = setup(t);
  await put();
  await store.reconcile({ apply: true });
  await put();
  const path = join(base, "status.json");
  const invalid = JSON.stringify({ version: 1, runs: -1 });
  writeFileSync(path, invalid);
  for (let i = 0; i < 2; i++) {
    const { issues } = await store.reconcile({ apply: true });
    assert.equal(issues.filter((i) => i.path === path + ".invalid").length, 1);
    assert.equal(readFileSync(path + ".invalid", "utf8"), invalid);
    assert.equal(record(path)?.runs, 2);
    assert.equal(record(path)?.logicalBytes, 8);
  }
});

void test("moved-aside records are reported once and leave TTL unblocked", async (t) => {
  const { base, store, put } = setup(t);
  await put({ pin: { reason: "test", ref: "r", days: null } });
  await put({ idempotencyKey: "old" });
  const bad = join(base, "pins/broken.json");
  writeFileSync(bad, "{");
  const opts = { apply: true, now: future() };
  assert.equal((await store.prune(opts)).removedRuns, 0);
  renameSync(bad, bad + ".invalid");
  for (const name of ["runs", "incoming", "idempotency"])
    writeFileSync(join(base, name, "broken.json.invalid"), "{");
  const r = await store.prune(opts);
  assert.equal(r.removedRuns, 1);
  assert.equal(r.issues.length, 4);
  assert.equal(new Set(r.issues.map((i) => i.path)).size, 4);
  for (const i of r.issues) {
    assert.match(i.message, /preserved/iu);
    assert.ok(existsSync(i.path));
  }
});

for (const operation of ["prune", "reconcile"] as const)
  void test(operation + " --all isolates corrupt and busy repositories", async (t) => {
    const { config, base, put } = setup(t);
    const host = makeStore(config);
    await put();
    for (const key of ["aaa", "zzz"])
      await host.openRepo("test/" + key).withDurableRun({ producer: "test" }, async () => 0);
    writeFileSync(join(base, "../aaa/.repo.json"), "{");
    const { repos } = await locked(base, async () =>
      host[operation]({ apply: true, all: true, now: future(), maxWorkMs: 1000 }),
    );
    assert.deepEqual(
      repos.map((r) => r.issues[0]?.code),
      ["EVIDENCE_IO", "EVIDENCE_LOCK_TIMEOUT", undefined],
    );
    assert.deepEqual(
      repos.map((r) => r.hasMore),
      [true, true, false],
    );
    assert.equal(record(join(base, "../zzz/status.json"))?.runs, operation === "prune" ? 0 : 1);
    assert.equal(repos[2]?.removedStages, 0);
    assert.equal(repos[2].removedBlobs, 0);
  });

void test("a missing blob reports recovery and allows unrelated TTL", async (t) => {
  const { base, store, put } = setup(t);
  await put();
  const other = await store.withDurableRun({ producer: "test" }, async ({ dir }) =>
    writeFileSync(join(dir, "a"), "different"),
  );
  const digest = fingerprint("data");
  rmSync(join(base, "blobs/sha256", digest.slice(0, 2), digest));
  const r = await store.prune({ apply: true, now: future() });
  assert.equal(r.issues[0]?.code, "EVIDENCE_INVALID_RUN");
  assert.match(r.issues[0].nextAction ?? "", /verified copy/u);
  assert.ok(!existsSync(other.directory));
});

void test("prepared journal without trash can be cleared despite invalid run metadata", async (t) => {
  const { base, store, put } = setup(t);
  await put();
  const path = join(base, "gc.pending.json");
  const id = randomUUID();
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      entries: [{ id, kind: "run", phase: "prepared", trash: join(base, "trash", id) }],
    }),
  );
  assert.equal((await store.reconcile({ apply: true })).recoveredJournalEntries, 1);
  assert.ok(!existsSync(path));
  assert.equal(record(join(base, "status.json"))?.runs, 1);
});

for (const kind of ["pin", "link"])
  void test(kind + " added after gc-moved restores the run", async (t) => {
    const { base, repo, put, config } = setup(t);
    const run = await put();
    const store = makeStore(config, {
      checkpoint(step) {
        if (step !== "gc-moved") return;
        const pinId = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b-12345678";
        const dir = join(base, kind === "pin" ? "pins" : "links/change-request/pr-9");
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const path = join(dir, (kind === "pin" ? pinId : run.runId) + ".json");
        const data =
          kind === "pin"
            ? {
                pinId,
                reason: "test",
                ref: "r",
                createdBy: null,
                createdAt: new Date().toISOString(),
                expiresAt: null,
                runIds: [run.runId],
              }
            : { ...summary(run.manifest), linkedAt: new Date().toISOString() };
        writeFileSync(path, JSON.stringify({ version: 1, ...data }));
      },
    }).openRepo(repo);
    const r = await store.prune({ apply: true, now: future() });
    assert.deepEqual(r.issues, []);
    assert.equal(r.removedRuns, 0);
    assert.ok(existsSync(run.directory));
    assert.ok(!existsSync(join(base, "gc.pending.json")));
  });

void test("an unreadable stage intent still protects published evidence", async (t) => {
  const { base, store, put } = setup(t);
  const run = await put();
  const stage = join(base, "incoming", "stage-" + randomUUID());
  mkdirSync(stage, { mode: 0o700 });
  const path = join(stage, ".intent.json");
  writeFileSync(path, "{");
  const r = await store.prune({ apply: true, now: future() });
  assert.deepEqual(
    r.issues.map((i) => i.path),
    [path],
  );
  assert.equal(r.removedStages, 0);
  assert.equal(r.removedRuns, 0);
  assert.ok(existsSync(run.directory));
});

void test("a simulated clock 15 days ahead preserves a new ownerless stage", async (t) => {
  const { base, store, put } = setup(t);
  await put();
  const stage = join(base, "incoming", "stage-" + randomUUID());
  mkdirSync(stage, { mode: 0o700 });
  const report = await store.prune({ apply: true, now: future(15) });
  assert.equal(report.removedStages, 0);
  assert.ok(existsSync(stage));
});

for (const kind of ["unsupported", "inaccessible"]) {
  void test("an " + kind + " owner protects only its intended run", async (t) => {
    if (kind === "inaccessible" && process.getuid?.() === 0)
      return t.skip("Root can read mode 000");
    const { base, store, put } = setup(t);
    const run = await put();
    const other = await put();
    const stage = join(base, "incoming", "stage-" + randomUUID());
    mkdirSync(stage, { mode: 0o700 });
    const path = join(stage, ".owner.json");
    writeRecord(
      path,
      JSON.stringify({ ...currentOwner(), version: kind === "unsupported" ? 2 : 1 }),
    );
    if (kind === "inaccessible") chmodSync(path, 0);
    writeRecord(join(stage, ".intent.json"), JSON.stringify({ version: 1, runId: run.runId }));
    const old = new Date(Date.now() - 3600000);
    utimesSync(stage, old, old);
    const report = await store.prune({ apply: true, now: future() });
    assert.equal(report.removedStages, 0);
    assert.ok(existsSync(stage));
    assert.ok(existsSync(run.directory));
    assert.ok(!existsSync(other.directory));
    const issue = report.issues.find((i) => i.path === path);
    assert.ok(issue?.nextAction !== undefined);
    if (kind === "unsupported") assert.match(issue.nextAction, /Upgrade swarmready/u);
  });
}

void test("a repo named pins keeps its cursor recovery inside the repo", async (t) => {
  const { base, store, put } = setup(t, "github.com/test/pins");
  await put();
  const path = join(base, "prune-cursor.json");
  writeFileSync(path, "{");
  await assert.rejects(store.prune({ apply: true }), {
    code: "EVIDENCE_IO",
    nextAction:
      "Inspect it, then move it aside: mv " +
      shellQuote(path) +
      " " +
      shellQuote(path + ".invalid"),
  });
});

void test("an unsupported pin recommends an upgrade", async (t) => {
  const { base, store, put } = setup(t);
  await put();
  mkdirSync(join(base, "pins"), { recursive: true, mode: 0o700 });
  writeRecord(join(base, "pins/new.json"), JSON.stringify({ version: 2 }));
  const report = await store.prune({ apply: true, now: future() });
  assert.equal(report.removedRuns, 0);
  assert.ok(report.issues.some((i) => i.nextAction?.includes("Upgrade swarmready") === true));
});

void test("a writer reports a reclaimed stage with a retry action", async (t) => {
  const { store } = setup(t);
  await assert.rejects(
    store.withDurableRun({ producer: "test" }, async ({ dir }) => {
      rmSync(join(dir, ".."), { recursive: true });
    }),
    {
      code: "EVIDENCE_IO",
      nextAction: "Retry the write; maintenance reclaimed a stage it considered abandoned.",
    },
  );
});
