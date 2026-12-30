import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { first, makeFixture, makeMergedForge } from "../test/retire-e2e-fixture.ts";
import { github } from "./forge.ts";
import { retire } from "./retire.ts";

const repository = "example/project";
const prNumber = 7;
const unrelatedHead = "A".repeat(40);

function claimFixture(t: TestContext) {
  const fx = makeFixture(t);
  const config = join(fx.root, "ownership.json");
  const snapshot = join(fx.root, "snapshot.json");
  const source = "plan-store";
  writeFileSync(
    config,
    JSON.stringify({
      repo: repository,
      requiredSources: [source],
      maxAgeMs: 60_000,
      file: snapshot,
    }),
  );

  function writeSnapshot(observedAt: number, expiresAt = observedAt + 60_000) {
    writeFileSync(
      snapshot,
      JSON.stringify({
        repo: repository,
        observed_at: new Date(observedAt).toISOString(),
        valid_until: new Date(expiresAt).toISOString(),
        complete: true,
        sources: [{ id: source, status: "ok" }],
        claims: [
          {
            state: "active",
            owner_ref: "task-7",
            pr: { forge: "github", repo: repository, id: prNumber },
          },
        ],
      }),
    );
  }

  const base = fx.baseFlags();
  const flags = (...args: string[]) => [
    ...base.toSpliced(base.indexOf("--ownership") + 1, 1, config),
    "--github-repo",
    repository,
    ...args,
  ];
  return { fx, flags, snapshot, writeSnapshot };
}

function pullResponse(branch: string, head: string) {
  return JSON.stringify({
    data: {
      repository: {
        p7: {
          number: prNumber,
          headRefName: branch,
          headRefOid: head,
          isCrossRepository: true,
          state: "CLOSED",
        },
      },
    },
  });
}

void test("WL-pr-claim-without-head-sha protects fork checkouts by exact HEAD or branch name", async (t) => {
  const { fx, flags, writeSnapshot } = claimFixture(t);
  const detached = fx.addDetached("wt-fork-detached");
  const attached = fx.addBranch("wt-fork-branch", "topic");
  const now = Date.now();
  writeSnapshot(now);
  const { forge: branchForge } = makeMergedForge(
    repository,
    { topic: { head: attached.head } },
    () => now,
  );
  for (const [target, head] of [
    [detached.target, fx.head.toUpperCase()],
    [attached.target, unrelatedHead],
  ] as const) {
    let calls = 0;
    const batchForge = github(
      repository,
      100,
      60_000,
      () => now,
      async () => {
        calls++;
        return pullResponse("topic", head);
      },
    );
    const result = await retire(
      flags("--apply", "--path", target),
      true,
      fx.env,
      fx.baseOverrides({
        now: () => now,
        forge: { ...branchForge, lookupPulls: (numbers) => batchForge.lookupPulls(numbers) },
      }),
    );
    assert.equal(
      first(result.rows).reason,
      "active-orchestration-owner",
      JSON.stringify(result.rows),
    );
    assert.equal(calls, 1);
    assert.ok(existsSync(target));
  }
});

void test("WL-pr-claim-without-head-sha resolves again after release and rejects a pre-release observation", async (t) => {
  for (const stale of [false, true]) {
    await t.test(stale ? "pre-release observation" : "fresh observation", async (subtest) => {
      const { fx, flags, writeSnapshot } = claimFixture(subtest);
      const { target } = fx.addDetached("wt-revalidate-claim");
      const startedAt = Date.now();
      let now = startedAt;
      writeSnapshot(now);
      const events: string[] = [];
      const forge = github(
        repository,
        100,
        60_000,
        () => (stale ? startedAt : now),
        async () => {
          events.push("lookup");
          if (events.length === 1) now++;
          return pullResponse("unrelated", unrelatedHead);
        },
      );
      const result = await retire(
        flags("--apply", "--path", target),
        true,
        fx.env,
        fx.baseOverrides({
          now: () => now,
          forge,
          onAfterRelease({ releasedAt }) {
            events.push("release");
            assert.ok(releasedAt > startedAt);
            writeSnapshot(releasedAt);
          },
        }),
      );
      assert.deepEqual(events, ["lookup", "release", "lookup"]);
      const row = first(result.rows);
      assert.equal(
        row.reason,
        stale ? "unknown-orchestration-owner" : "retired",
        JSON.stringify(row),
      );
      assert.equal(existsSync(target), stale);
      if (stale) assert.match(row.next, /PR #7 .*owner_ref task-7.*gh pr view 7/u);
    });
  }
});

void test("WL-pr-claim-without-head-sha keeps the whole pass on lookup failure or snapshot expiry", async (t) => {
  for (const expired of [false, true]) {
    await t.test(
      expired ? "snapshot expires during lookup" : "PR lookup fails",
      async (subtest) => {
        const { fx, flags, snapshot, writeSnapshot } = claimFixture(subtest);
        const a = fx.addDetached("wt-a");
        const b = fx.addDetached("wt-b");
        let now = Date.now();
        writeSnapshot(now, now + 1);
        const calls: string[][] = [];
        const forge = github(
          repository,
          100,
          60_000,
          () => now,
          async (args) => {
            calls.push(args);
            if (!expired) return JSON.stringify({ data: { repository: { p7: null } } });
            now++;
            return pullResponse("unrelated", unrelatedHead);
          },
        );
        const result = await retire(
          flags("--apply", "--path", a.target, "--path", b.target),
          true,
          fx.env,
          fx.baseOverrides({ now: () => now, forge }),
        );
        assert.equal(result.rows.length, 2, JSON.stringify(result.rows));
        assert.equal(calls.length, 1);
        for (const row of result.rows) {
          assert.equal(row.verdict, "keep");
          assert.equal(row.reason, "unknown-orchestration-owner");
          assert.match(row.next, /PR #7 .*owner_ref task-7/u);
          if (expired) {
            assert.match(row.next, /Regenerate the snapshot and rerun/u);
            assert.ok(row.next.includes(snapshot));
          } else assert.match(row.next, /gh pr view 7 --repo .*github\.com\/example\/project/u);
        }
        assert.ok(existsSync(a.target));
        assert.ok(existsSync(b.target));
      },
    );
  }
});

void test("WL-automatic-retirement-opt-out stops before PR claim resolution", async (t) => {
  const { fx, flags, writeSnapshot } = claimFixture(t);
  const { target } = fx.addBranch("wt-opt-out", "topic");
  const now = Date.now();
  writeSnapshot(now);
  const calls: string[][] = [];
  const forge = github(
    repository,
    100,
    60_000,
    () => now,
    async (args) => {
      calls.push(args);
      return pullResponse("topic", fx.head);
    },
  );
  const result = await retire(
    flags("--apply", "--branch", "topic"),
    true,
    fx.env,
    fx.baseOverrides({ now: () => now, forge, autoRetireEnabled: false }),
  );
  assert.equal(first(result.rows).reason, "automatic-retirement-opt-out");
  assert.deepEqual(calls, []);
  assert.ok(existsSync(target));
});

void test("WL-pr-claim-without-head-sha keeps the checkout when lookup exhausts the monotonic budget", async (t) => {
  const { fx, flags, writeSnapshot } = claimFixture(t);
  const { target } = fx.addDetached("wt-claim-deadline");
  const now = Date.now();
  writeSnapshot(now);
  let ticks = 0;
  const forge = github(
    repository,
    100,
    60_000,
    () => now,
    async () => {
      ticks = 1000;
      return pullResponse("unrelated", unrelatedHead);
    },
  );
  const result = await retire(
    flags("--apply", "--path", target),
    true,
    fx.env,
    fx.baseOverrides({
      now: () => now,
      monotonic: () => ticks,
      passBudgetMs: 1000,
      forge,
    }),
  );
  assert.equal(ticks, 1000);
  assert.equal(first(result.rows).reason, "inspection-timeout", JSON.stringify(result.rows));
  assert.ok(existsSync(target));
});

void test("WL-pr-claim-without-head-sha decodes a 64-character uppercase GitHub head", async () => {
  const head = "A".repeat(64);
  const forge = github(repository, 100, 60_000, Date.now, async () => pullResponse("topic", head));
  const batch = await forge.lookupPulls([prNumber]);
  assert.equal(batch.complete, true);
  assert.equal(batch.pulls.get(prNumber)?.head, head);
});

// The compiled form of this path is checked by npm/retire-publication.ts.
void test("WL-pr-claim-without-head-sha reports an unpublished remote-reachable branch beside claims", async (t) => {
  const { fx, flags, writeSnapshot } = claimFixture(t);
  const { target } = fx.addBranch("wt-unpublished", "topic-unpublished");
  fx.git(
    target,
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@localhost",
    "commit",
    "-qm",
    "local",
    "--allow-empty",
  );
  fx.git(fx.repo, "remote", "set-url", "origin", "https://github.com/" + repository);
  const now = Date.now();
  writeSnapshot(now);
  const { forge: branchForge } = makeMergedForge(repository, {}, () => now);
  const batchForge = github(
    repository,
    100,
    60_000,
    () => now,
    async () => pullResponse("topic-elsewhere", unrelatedHead),
  );
  const args = flags(
    "--branch-publication",
    "remote-reachable",
    "--remote-reachability",
    "local-tracking",
    "--path",
    target,
  );
  const result = await retire(
    args
      .toSpliced(args.indexOf("--trusted-remote"), 2)
      .map((arg, i, all) => (all[i - 1] === "--min-idle-hours" ? "0" : arg)),
    true,
    fx.env,
    fx.baseOverrides({
      now: () => now,
      forge: { ...branchForge, lookupPulls: (numbers) => batchForge.lookupPulls(numbers) },
    }),
  );
  assert.equal(first(result.rows).reason, "unpublished-head", JSON.stringify(result.rows));
});
