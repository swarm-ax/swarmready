import assert from "node:assert/strict";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";

import { artifactLimit, decodeArtifact } from "./github-zip.ts";
import { recover } from "./github.ts";

function zip(data: Buffer, stream = false): Buffer {
  const name = Buffer.from("swarmready-flaky-recovery.json");
  const local = Buffer.alloc(30);
  const central = Buffer.alloc(46);
  const end = Buffer.alloc(22);
  const payload = stream ? deflateRawSync(data) : data;
  const descriptor = Buffer.alloc(stream ? 16 : 0);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(stream ? 8 : 0, 6);
  local.writeUInt16LE(stream ? 8 : 0, 8);
  local.writeUInt16LE(name.length, 26);
  central.writeUInt32LE(0x02014b50);
  local.copy(central, 6, 4, 14);
  central.writeUInt32LE(crc32(data), 16);
  central.writeUInt32LE(payload.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  if (stream) {
    descriptor.writeUInt32LE(0x08074b50);
    central.copy(descriptor, 4, 16, 28);
  } else central.copy(local, 14, 16, 28);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + payload.length + descriptor.length, 16);
  return Buffer.concat([local, name, payload, descriptor, central, name, end]);
}

function json(files: string[]): Buffer {
  return Buffer.from(
    JSON.stringify({
      schema: 1,
      entries: files.map((file) => ({
        file,
        classification: "intermittent-test",
        tests: ["<!-- untrusted --> @someone"],
      })),
    }),
  );
}

await test("accepts stored and streamed ZIPs and rejects structural, encoding and size errors", () => {
  const data = json(["a"]);
  for (const stream of [false, true]) {
    const bytes = zip(data, stream);
    assert.equal(decodeArtifact(bytes)?.entries[0]?.file, "a");
    for (const offset of [
      0,
      6,
      8,
      14,
      26,
      30,
      bytes.length - 23,
      bytes.length - 12,
      bytes.length - 6,
      bytes.length - 1,
    ]) {
      const corrupt = Buffer.from(bytes);
      corrupt.writeUInt8(255, offset);
      assert.equal(decodeArtifact(corrupt), null, String(offset));
    }
  }
  const invalid = Buffer.from(data);
  invalid.writeUInt8(255, invalid.indexOf("untrusted"));
  const full = Buffer.concat([data, Buffer.alloc(artifactLimit - data.length, 32)]);
  assert.ok(decodeArtifact(zip(full, true)));
  for (const bytes of [
    zip(invalid),
    zip(full),
    zip(Buffer.concat([full, Buffer.from(" ")]), true),
    zip(json(["../a"])),
    zip(Buffer.from("{}")),
    Buffer.alloc(1),
  ])
    assert.equal(decodeArtifact(bytes), null);
});

const run = {
  id: 42,
  status: "completed",
  event: "pull_request",
  path: "ci",
  head_repository: { full_name: "example/sample" },
  conclusion: "success",
  run_attempt: 1,
  created_at: "2026-01-01T00:00:00Z",
  run_started_at: "2026-01-01T00:01:00Z",
  updated_at: "2026-01-01T00:02:00Z",
};
const options = {
  repository: "example/sample",
  runId: 42,
  workflowPaths: ["ci"],
  defaultBranch: "main",
  operation: "record",
  recordGreenArtifacts: true,
} as const;
const one = zip(json(["a"]));
interface Scenario {
  run?: Partial<typeof run>;
  options?: Partial<Parameters<typeof recover>[0]>;
  issues?: object[];
  comments?: object[];
  old?: boolean;
  extraPage?: boolean;
  prior?: boolean;
}

async function simulate(archives: (Buffer | null)[], scenario: Scenario = {}) {
  const reads: string[] = [];
  const writes: { path: string; data: object; method: string }[] = [];
  const summaries: string[] = [];
  const downloads: number[] = [];
  const artifacts = archives.map((bytes, index) => ({
    id: index + 1,
    name: "swarmready-flaky-recovery-" + index,
    size_in_bytes: bytes?.length ?? 1,
    expired: false,
    created_at:
      scenario.old === true && index === 0 ? "2026-01-01T00:00:30Z" : "2026-01-01T00:01:30Z",
  }));
  if (scenario.extraPage === true)
    for (let id = 100; id < 200; id++)
      artifacts.unshift({ id, name: "other", expired: false, size_in_bytes: 1, created_at: "" });
  await recover(
    { ...options, ...scenario.options },
    (path, data, method) => {
      if (data !== undefined) {
        writes.push({ path, data, method: method ?? "POST" });
        return Promise.resolve(new Response(null, { status: 201 }));
      }
      reads.push(path);
      const page = Number(path.split("page=").at(-1));
      const start = (page - 1) * 100;
      if (path === "/actions/runs/42")
        return Promise.resolve(Response.json({ ...run, ...scenario.run }));
      if (path.includes("/attempts/1/jobs?")) {
        const jobs =
          scenario.prior === true
            ? [
                {
                  id: 1,
                  status: "completed",
                  conclusion: "failure",
                  steps: [
                    {
                      name: "Run test",
                      number: 2,
                      status: "completed",
                      conclusion: "failure",
                      started_at: run.created_at,
                      completed_at: run.run_started_at,
                    },
                  ],
                },
              ]
            : [];
        return Promise.resolve(Response.json({ total_count: jobs.length, jobs }));
      }
      if (path.includes("/artifacts?"))
        return Promise.resolve(
          Response.json({
            total_count: artifacts.length,
            artifacts: artifacts.slice(start, start + 100),
          }),
        );
      assert.match(path, /^\/issues/u);
      const rows = path.includes("/comments?") ? scenario.comments : scenario.issues;
      return Promise.resolve(Response.json(rows?.slice(start, start + 100) ?? []));
    },
    () =>
      Promise.resolve(
        Buffer.from(
          run.created_at +
            " ##[group]Run test\n##[endgroup]\nSWARMREADY_INTERMITTENT_TEST prior.ts::case\nCleaning up orphan processes\n",
        ),
      ),
    (line) => summaries.push(line),
    (id, max) => {
      assert.equal(max, 131072);
      downloads.push(id);
      return Promise.resolve(archives[id - 1] ?? null);
    },
  );
  return { writes, reads, summaries, downloads };
}

await test("first successes require opt-in, allowed workflow, same repository and recorder mode", async () => {
  for (const scenario of [
    { options: { operation: "recover" as const } },
    { options: { recordGreenArtifacts: false } },
    { options: { attempt: 2 } },
    { run: { event: "push" } },
    { run: { event: "schedule" } },
    { run: { path: "other" } },
    { run: { head_repository: { full_name: "fork/sample" } } },
    { run: { conclusion: "failure" } },
  ]) {
    const result = await simulate([one], scenario);
    assert.deepEqual(result.reads, ["/actions/runs/42"]);
    assert.deepEqual(result.writes, []);
  }
});

await test("successful reruns combine prior classified logs with current artifacts only", async () => {
  const result = await simulate([one, zip(json(["b"]))], {
    run: { run_attempt: 2 },
    options: { recordGreenArtifacts: false },
    old: true,
    prior: true,
  });
  assert.deepEqual(
    result.writes.map(({ data }) => ("title" in data ? data.title : null)),
    ["Flaky test: b", "Flaky test: prior.ts"],
  );
  assert.match(JSON.stringify(result.writes), /flaky-occurrence:42:2:/u);
});

await test("all shards and previous failures contribute to the five-file guard before any mutation", async () => {
  for (const metadata of [
    { run_started_at: "" },
    { run_started_at: "2026-01-01T00:01:30Z" },
    { updated_at: "2026-01-01T00:01:01Z" },
  ]) {
    assert.deepEqual(
      (await simulate([one], { run: { run_attempt: 2, ...metadata }, prior: true })).writes,
      [],
    );
  }
  const five = zip(json(["a", "b", "c", "d", "e"]));
  assert.equal((await simulate([five, one])).writes.length, 5);
  for (const bad of [
    zip(json(["f"])),
    null,
    zip(json(["../x"])),
    Buffer.alloc(artifactLimit + 1),
  ]) {
    const result = await simulate([five, bad], { extraPage: true });
    assert.deepEqual(result.writes, []);
    assert.equal(result.summaries.length, 1);
    assert.ok(!result.reads.some((path) => path.startsWith("/issues")));
  }
  assert.deepEqual((await simulate([five], { run: { run_attempt: 2 }, prior: true })).writes, []);
});

await test("paginated PRs, issues and comments preserve one occurrence per file and attempt", async () => {
  const prs = Array<object>(100).fill({ pull_request: {}, title: "Flaky test: a", body: null });
  const created = await simulate([one, one], {
    issues: prs,
    run: { event: "merge_group" },
    extraPage: true,
  });
  assert.equal(created.writes.length, 1);
  const data = created.writes[0]?.data;
  assert.ok(data && "body" in data && typeof data.body === "string");
  assert.doesNotMatch(data.body, /untrusted|someone/u);
  assert.deepEqual(Reflect.get(data, "labels"), ["flaky-test"]);
  const issue = { number: 6, title: "Flaky test: a", state: "closed", body: null };
  const issues = [...prs, issue];
  const recurrence = await simulate([one], { issues });
  assert.deepEqual(
    recurrence.writes.map(({ path, method }) => [path, method]),
    [
      ["/issues/6", "PATCH"],
      ["/issues/6/comments", "POST"],
    ],
  );
  assert.deepEqual((await simulate([one], { issues: [{ ...issue, body: data.body }] })).writes, []);
  const comment = recurrence.writes[1]?.data;
  assert.ok(comment);
  const comments = [...Array<object>(100).fill({ body: "other" }), comment];
  assert.deepEqual((await simulate([one], { issues, comments })).writes, []);
  assert.equal(
    (await simulate([one], { issues, comments, run: { run_attempt: 2 } })).writes.length,
    2,
  );
});

await test("one file can carry independent log and artifact occurrences", async () => {
  const archives = [zip(json(["prior.ts"]))];
  const scenario = { run: { run_attempt: 2 }, prior: true };
  const result = await simulate(archives, scenario);
  assert.equal(result.writes.length, 1);
  assert.match(JSON.stringify(result.writes), /flaky-occurrence:42:1:/u);
  assert.match(JSON.stringify(result.writes), /flaky-occurrence:42:2:/u);
  const original = await simulate(archives);
  const issue = { ...original.writes[0]?.data, state: "closed", number: 4 };
  const recurrence = await simulate(archives, { ...scenario, issues: [issue] });
  assert.deepEqual(
    recurrence.writes.map((write) => write.path),
    ["/issues/4", "/issues/4/comments"],
  );
  assert.match(JSON.stringify(recurrence.writes), /flaky-occurrence:42:2:/u);
  assert.doesNotMatch(JSON.stringify(recurrence.writes), /flaky-occurrence:42:1:/u);
});
