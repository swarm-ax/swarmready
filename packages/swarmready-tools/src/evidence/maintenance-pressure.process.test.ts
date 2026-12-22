import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fingerprint, shellQuote } from "../shared/index.ts";
import { setup, crPath } from "../test/maintenance-fixture.ts";
import { locked } from "./reservation.ts";
import { DAY } from "./retention.ts";
import { makeStore } from "./store.ts";

delete process.env.AGENT_EVIDENCE_ROOT;
process.env.AGENT_EVIDENCE_NO_BACKGROUND_PRUNE = "1";

void test("a pinned burst stays visible to metrics, then physical pressure refuses the next write", async (t) => {
  const { repo, config } = setup(t);
  const host = makeStore({ ...config, quotas: { diskHeadroomBytes: 0, repoHighBytes: 2 } });
  const store = host.openRepo(repo);
  const run = await store.withDurableRun(
    { producer: "test", pin: { ref: "r", reason: "test", days: null } },
    async ({ dir }) => {
      writeFileSync(join(dir, "a"), "data");
    },
  );
  assert.equal(run.overCap, true);
  const list = "swarmready evidence list --repo " + repo;
  assert.equal(run.warnings.find((w) => w.code === "EVIDENCE_OVER_CAP")?.nextAction, list);
  const { samples } = await host.metrics({ all: true });
  assert.equal(samples.find((s) => s.name === "agent_evidence_over_cap")?.value, 1);
  assert.equal(samples.find((s) => s.name === "agent_evidence_logical_bytes")?.value, 4);
  assert.equal(samples.find((s) => s.name === "agent_evidence_pending_markers")?.value, 1);
  await store.reconcile({ apply: true });
  const next = await store.withDurableRun({ producer: "test" }, async () => 0);
  assert.equal(
    next.warnings.find((w) => w.code === "EVIDENCE_PINNED_BYTES")?.nextAction,
    list + " --pinned",
  );
  const full = makeStore(config, {
    statfs: () => ({ type: 0, bsize: 1, blocks: 1e9, bavail: 0 }),
  }).openRepo(repo);
  await assert.rejects(
    full.withDurableRun({ producer: "test" }, async () => assert.fail()),
    { code: "EVIDENCE_DISK_HEADROOM" },
  );
  assert.ok(existsSync(run.directory));
});

void test("repo pressure evicts cached merged runs before the TTL, keeping open runs", async (t) => {
  const { config, repo, put, store } = setup(t);
  const open = await put({ pr: 1 });
  const merged = await put({ pr: 2 });
  await store.prune({
    apply: true,
    resolver: async (refs) =>
      new Map(
        refs.map(({ repo: key, id }) => [
          JSON.stringify([key, id]),
          { state: id === "pr-1" ? "open" : "merged" },
        ]),
      ),
  });
  const host = makeStore({
    ...config,
    repos: { [repo]: { quotas: { repoHighBytes: 6, repoLowBytes: 4 } } },
  });
  await host.openRepo(repo).withDurableRun({ producer: "test" }, async () => 0);
  assert.ok(existsSync(open.directory));
  assert.equal(existsSync(merged.directory), false);
  const { samples } = await host.metrics({ repo });
  assert.equal(
    samples.find((s) => "reason" in s.labels && s.labels.reason === "repo_high")?.value,
    1,
  );
  assert.equal(samples.find((s) => s.name === "agent_evidence_logical_bytes")?.value, 4);
});

void test("explicit quotas require all limits", async (t) => {
  const { config, repo } = setup(t);
  const store = makeStore({ ...config, quotas: { strategy: "explicit" } }).openRepo(repo);
  await assert.rejects(
    store.withDurableRun({ producer: "test" }, async () => 0),
    { code: "EVIDENCE_CONFIG" },
  );
});

void test("emergency admission measures free bytes again after reclaiming a known orphan", async (t) => {
  const { base, config, repo, put, store } = setup(t);
  const old = await put({ pr: 2 });
  await store.prune({
    apply: true,
    resolver: async (refs) =>
      new Map(refs.map(({ repo: key, id }) => [JSON.stringify([key, id]), { state: "merged" }])),
  });
  const digest = old.manifest.files[0]?.sha256 ?? "";
  const blob = join(base, "blobs/sha256", digest.slice(0, 2), digest);
  assert.ok(existsSync(blob));
  const host = makeStore(config, {
    statfs: () => ({ type: 0, bsize: 1, blocks: 1e9, bavail: existsSync(blob) ? 0 : 1e9 }),
  });
  await host.openRepo(repo).withDurableRun({ producer: "test" }, async () => 0);
  assert.equal(existsSync(blob), false);
  assert.equal(
    (await host.metrics({ all: true })).samples.find(
      (s) => "reason" in s.labels && s.labels.reason === "disk_headroom",
    )?.value,
    1,
  );
});

void test("host admission reclaims another repo under the host lock", async (t) => {
  const { config, put, store } = setup(t);
  const old = await put({ pr: 1 });
  await store.prune({
    apply: true,
    resolver: async (refs) =>
      new Map(refs.map(({ repo, id }) => [JSON.stringify([repo, id]), { state: "closed" }])),
  });
  const host = makeStore({ ...config, quotas: { hostHighBytes: 2, diskHeadroomBytes: 0 } });
  await host.openRepo("test/second").withDurableRun({ producer: "test" }, async () => 0);
  assert.equal(existsSync(old.directory), false);
  assert.equal(
    (await host.metrics({ all: true })).samples
      .filter((s) => "reason" in s.labels && s.labels.reason === "host_high")
      .reduce((sum, s) => sum + s.value, 0),
    1,
  );
});

void test("an unexplained pin after the move rolls GC back before pointer removal", async (t) => {
  const { base, repo, config, put } = setup(t);
  const run = await put();
  const store = makeStore(config, {
    checkpoint(step) {
      if (step !== "gc-moved") return;
      mkdirSync(join(base, "pins"), { recursive: true, mode: 0o700 });
      writeFileSync(join(base, "pins/bad.json"), "{");
    },
  }).openRepo(repo);
  const report = await store.prune({ apply: true, now: new Date(Date.now() + 60 * DAY) });
  assert.ok(report.issues.length);
  assert.equal(report.removedRuns, 0);
  assert.ok(existsSync(run.directory));
  assert.ok(existsSync(join(base, "links/producer/test", run.runId + ".json")));
});

void test("host size and prune honor the same repo overrides as metrics and verifyRef", async (t) => {
  const { config, repo, put } = setup(t);
  const { runId, manifest } = await put();
  const host = makeStore({
    ...config,
    repos: { [repo]: { quotas: { repoHighBytes: 2 }, retention: { unlinkedDays: 20 } } },
  });
  assert.equal((await host.size({ all: true })).repos[0]?.overCap, true);
  const { samples } = await host.metrics({ repo });
  assert.equal(samples.find((s) => s.name === "agent_evidence_over_cap")?.value, 1);
  const result = await host.openRepo(repo).verifyRef({
    version: 1,
    repo,
    runId,
    path: "a",
    sha256: fingerprint("data"),
  });
  assert.ok(result.ok);
  const expiry = Date.parse(manifest.createdAt) + 20 * DAY;
  assert.equal(result.retention.earliestPruneAt, new Date(expiry).toISOString());
  for (const offset of [-1, 0]) {
    const report = await host.prune({ all: true, apply: true, now: new Date(expiry + offset) });
    assert.equal(report.repos[0]?.removedRuns, offset === 0 ? 1 : 0);
  }
});

async function closedRun(t: TestContext) {
  const fixture = setup(t);
  const run = await fixture.put({ pr: 1 });
  await fixture.store.prune({
    apply: true,
    resolver: async (refs) =>
      new Map(refs.map(({ repo, id }) => [JSON.stringify([repo, id]), { state: "closed" }])),
  });
  return { ...fixture, run };
}

for (const contention of ["eight writers", "a busy repo"] as const)
  void test("emergency admission waits for " + contention, async (t) => {
    const { config, base, repo, run } = await closedRun(t);
    const store = makeStore(config, {
      statfs: () => ({
        type: 0,
        bsize: 1,
        blocks: 1e12,
        bavail: existsSync(run.directory) ? 0 : 1e12,
      }),
    }).openRepo(repo);
    const write = () => store.withDurableRun({ producer: "test" }, async () => 0);
    if (contention === "eight writers") {
      await Promise.all(Array.from({ length: 8 }, write));
    } else {
      const source = `import { locked } from "./reservation.ts";
        await locked(process.argv[1], async () => {
          console.log("held");
          await new Promise(resolve => setTimeout(resolve, 3000));
        });`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", source, base], {
        cwd: import.meta.dirname,
        stdio: ["ignore", "pipe", "inherit"],
      });
      const exited = once(child, "exit");
      t.after(() => {
        child.kill();
      });
      const ready = await Promise.race([once(child.stdout, "data"), exited]);
      assert.equal(String(ready[0]).trim(), "held");
      await write();
      assert.equal((await exited)[0], 0);
    }
    assert.equal(existsSync(run.directory), false);
  });

for (const fault of ["snapshot", "backlog", "quota"] as const)
  void test("emergency eviction skips a repo with a bad " + fault, async (t) => {
    const { config, repo, run } = await closedRun(t);
    const other = "github.com/test/other";
    const sibling = makeStore(config).openRepo(other);
    for (let i = 0; i < (fault === "backlog" ? 5 : 1); i++)
      await sibling.withDurableRun({ producer: "test" }, async () => i);
    if (fault === "snapshot") writeFileSync(join(config.root, "v2", other, "status.json"), "{");
    const host = makeStore(
      {
        ...config,
        pendingMarkerThreshold: 1,
        repos: fault === "quota" ? { [other]: { quotas: { repoHighBytes: -1 } } } : {},
      },
      {
        statfs: () => ({
          type: 0,
          bsize: 1,
          blocks: 1e12,
          bavail: existsSync(run.directory) ? 0 : 1e12,
        }),
      },
    );
    const result = await host.openRepo(repo).withDurableRun({ producer: "test" }, async () => 0);
    assert.equal(existsSync(run.directory), false);
    if (fault === "quota") {
      assert.ok(
        result.warnings.some((w) => w.code === "EVIDENCE_CONFIG" && w.message.includes(other)),
      );
      await assert.rejects(
        host.openRepo(other).withDurableRun({ producer: "test" }, async () => assert.fail()),
        {
          code: "EVIDENCE_CONFIG",
          message: "Invalid evidence quotas for " + other + ".",
        },
      );
    } else {
      assert.ok(
        result.warnings.some(
          (w) => w.nextAction === "swarmready evidence reconcile --repo " + other + " --apply",
        ),
      );
    }
  });

void test("a corrupt prune request is preserved and reported without blocking logical eviction", async (t) => {
  const { base, config, repo, run, store } = await closedRun(t);
  const dir = join(base, "prune-requests");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = join(dir, "000000000001.json");
  writeFileSync(marker, "{}");
  const host = makeStore({
    ...config,
    quotas: { diskHeadroomBytes: 0, repoHighBytes: 1, repoLowBytes: 0 },
  });
  const result = await host.openRepo(repo).withDurableRun({ producer: "test" }, async () => 0);
  assert.equal(existsSync(run.directory), false);
  assert.deepEqual(
    result.warnings.filter((w) => w.code === "EVIDENCE_IO").map((w) => w.path),
    [marker],
  );
  assert.equal(readFileSync(marker + ".invalid", "utf8"), "{}");
  assert.ok(
    (await store.reconcile({ apply: true })).issues.some((i) => i.path === marker + ".invalid"),
  );
  await store.withDurableRun({ producer: "test" }, async ({ dir }) =>
    writeFileSync(join(dir, "a"), "more"),
  );
  const next = await host.openRepo(repo).withDurableRun({ producer: "test" }, async () => 0);
  assert.equal(next.overCap, true);
  assert.ok(!next.warnings.some((w) => w.code === "EVIDENCE_IO"));
});

void test("inline maintenance forwards the cache repair once per repo", async (t) => {
  const { base, config, repo, run } = await closedRun(t);
  const path = crPath(base, "pr-1");
  writeFileSync(path, "{");
  const store = makeStore({
    ...config,
    quotas: { diskHeadroomBytes: 0, repoHighBytes: 1, hostHighBytes: 1 },
  }).openRepo(repo);
  const result = await store.withDurableRun({ producer: "test" }, async () => 0);
  const issues = result.warnings.filter((w) => w.code === "EVIDENCE_IO");
  assert.equal(issues.length, 1);
  assert.equal(issues[0]?.path, run.runId);
  assert.equal(
    issues[0].nextAction,
    "Inspect it, then move it aside: mv " + shellQuote(path) + " " + shellQuote(path + ".invalid"),
  );
});

void test("repo timeout overrides preserve a shared callback for an old open request", async (t) => {
  const { config, repo, put } = setup(t);
  const run = await put({ pr: 1 });
  const now = Date.now() + 25 * DAY;
  let calls = 0;
  const host = makeStore({
    ...config,
    changeRequestResolver: async (refs) => {
      calls++;
      return new Map(
        refs.map(({ repo: key, id }) => [
          JSON.stringify([key, id]),
          { state: "open", updatedAt: new Date(now - DAY).toISOString() },
        ]),
      );
    },
    repos: { [repo]: { changeRequestResolver: { timeoutMs: 2000 } } },
  });
  const report = await host.openRepo(repo).prune({ apply: true, now: new Date(now) });
  assert.equal(calls, 1);
  assert.equal(report.removedRuns, 0);
  assert.ok(existsSync(run.directory));
});

void test("inline pressure skips busy locks and cools down after one empty scan", async (t) => {
  const { base, config, repo, put } = setup(t);
  await put();
  let scans = 0;
  const store = makeStore(
    { ...config, quotas: { diskHeadroomBytes: 0, repoHighBytes: 1, hostHighBytes: 1 } },
    {
      checkpoint(step) {
        if (step === "stages-listed") scans++;
      },
    },
  ).openRepo(repo);
  const write = () => store.withDurableRun({ producer: "test" }, async () => 0);
  await locked(base, async () => {
    assert.equal((await write()).overCap, true);
    assert.equal(scans, 0);
    assert.equal(readdirSync(join(base, "prune-requests")).length, 1);
  });
  await write();
  await write();
  assert.equal(scans, 1);
});

void test("host eviction ranks closed requests ahead of older unlinked runs in a larger repo", async (t) => {
  const { config, repo, run } = await closedRun(t);
  const other = "github.com/test/larger";
  const sibling = makeStore(config).openRepo(other);
  const now = Date.now;
  t.mock.method(Date, "now", () => now() - 3 * DAY);
  const unlinked = await sibling.withDurableRun({ producer: "test" }, async ({ dir }) => {
    writeFileSync(join(dir, "a"), "12345678");
  });
  t.mock.restoreAll();
  const host = makeStore({
    ...config,
    quotas: { diskHeadroomBytes: 0, hostHighBytes: 11, hostLowBytes: 8, repoHighBytes: 100 },
  });
  await host.openRepo(repo).withDurableRun({ producer: "test" }, async () => 0);
  assert.equal(existsSync(run.directory), false);
  assert.ok(existsSync(unlinked.directory));
});

void test("an unreadable sibling snapshot does not block eviction to the repo low watermark", async (t) => {
  const { config, repo, run } = await closedRun(t);
  const other = "github.com/test/other";
  await makeStore(config)
    .openRepo(other)
    .withDurableRun({ producer: "test" }, async () => 0);
  writeFileSync(join(config.root, "v2", other, "status.json"), "{");
  const host = makeStore({
    ...config,
    repos: {
      [repo]: { quotas: { repoHighBytes: 1, repoLowBytes: 0 } },
      [other]: { quotas: { repoHighBytes: -1 } },
    },
  });
  const result = await host.openRepo(repo).withDurableRun({ producer: "test" }, async () => 0);
  assert.equal(existsSync(run.directory), false);
  assert.ok(
    result.warnings.some(
      (w) => w.nextAction === "swarmready evidence reconcile --repo " + other + " --apply",
    ),
  );
  await assert.rejects(
    host.openRepo(other).withDurableRun({ producer: "test" }, async () => assert.fail()),
    {
      code: "EVIDENCE_CONFIG",
      message: "Invalid evidence quotas for " + other + ".",
    },
  );
});
