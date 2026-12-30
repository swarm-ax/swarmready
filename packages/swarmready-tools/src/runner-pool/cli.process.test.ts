import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import type { envelope } from "../shared/output.ts";
import type { PoolBudgetDecision, PoolSnapshot, RunnerPoolConfig } from "./types.ts";

function parse<T>(stdout: string) {
  return JSON.parse(stdout) as Omit<ReturnType<typeof envelope>, "data"> & { data: T };
}

type BudgetData = { snapshot: PoolSnapshot; decision: PoolBudgetDecision };
const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const self = "team/self";
const peer = "team/peer";
const config = {
  schema: "runner-pool-v1",
  poolCapacity: 12,
  burstReserve: 2,
  requestTimeoutMs: 2000,
  totalTimeoutMs: 4000,
  maxRunsPerRepo: 4,
  repos: [
    { repo: self, weight: 0.5 },
    { repo: peer, weight: 0.5 },
  ],
};

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "runner-pool-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, "pool config.json");
  writeFileSync(file, JSON.stringify(config));
  const env = {
    AGENT_EVIDENCE_ROOT_WITHIN: process.env.AGENT_EVIDENCE_ROOT_WITHIN ?? cwd,
    GITHUB_REPOSITORY: self,
    GITHUB_RUN_ID: "",
    RUNNER_POOL_TOKEN: "fixture-token",
  };
  function run(args: string[], budgetEnv = {}) {
    return new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile(
        process.execPath,
        [cli, ...args],
        { cwd, env: { ...env, ...budgetEnv }, timeout: 10000 },
        (error, stdout, stderr) => {
          const code = error?.code;
          if (error !== null && typeof code !== "number") reject(error);
          else resolve({ status: typeof code === "number" ? code : 0, stdout, stderr });
        },
      );
    });
  }
  return { file, cwd, run };
}

void test("check validates offline and the registry publishes a compact schema", async (t) => {
  const { file, run } = fixture(t);
  const args = ["runner-pool", "check", "--config", file];
  const emptyRepo = await run(args, { GITHUB_REPOSITORY: "" });
  assert.deepEqual(emptyRepo, { status: 0, stdout: "", stderr: "" });
  const json = await run([...args, "--self", self.toUpperCase(), "--json"]);
  const result = parse<{ config: RunnerPoolConfig }>(json.stdout);
  assert.equal(result.schema, 1);
  assert.deepEqual(result.data.config.repos, config.repos);
  const { stdout } = await run(["help", "runner-pool", "--json"]);
  const schema = parse<{ commands: string[] }>(stdout).data;
  assert.deepEqual(schema.commands, ["check", "budget"]);
  assert.ok(Buffer.byteLength(JSON.stringify(schema)) < 1024);
  writeFileSync(file, "{}");
  const bad = await run(args);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /RUNNER_POOL_CONFIG .*action:/u);
  assert.ok(bad.stderr.includes("swarmready runner-pool check --config "));
});

void test("budget bursts, yields, excludes jobs, and degrades against a loopback API", async (t) => {
  const { file, cwd, run } = fixture(t);
  let peerMode = 0;
  let requests = 0;
  let authorization: string | undefined;
  const server = createServer((req, res) => {
    requests++;
    authorization = req.headers.authorization;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const isPeer = url.pathname.startsWith("/repos/" + peer + "/");
    if (isPeer && peerMode === -1) return;
    if (isPeer && peerMode >= 400) {
      res.writeHead(peerMode).end();
      return;
    }
    if (url.pathname.endsWith("/jobs")) {
      const jobs = Array.from({ length: isPeer ? peerMode : 2 }, (_, id) => ({
        id: id + 1,
        name: id === 0 ? "budget" : "sibling",
        status: "in_progress",
      }));
      res.end(JSON.stringify({ total_count: jobs.length, jobs }));
    } else {
      const active =
        (!isPeer || peerMode !== 0) && url.searchParams.get("status") === "in_progress";
      const runs = active ? [{ id: 42 }] : [];
      res.end(JSON.stringify({ total_count: runs.length, workflow_runs: runs }));
    }
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const apiUrl = "http://127.0.0.1:" + address.port;
  const budget = (flags: string[] = [], env: Record<string, string> = {}) =>
    run(["runner-pool", "budget", "--config", file, ...flags], { GITHUB_API_URL: apiUrl, ...env });
  const sizing = [
    "--ideal-shards",
    "8",
    "--fixed-lane-jobs",
    "1",
    "--max-two-lane-shards",
    "8",
    "--second-lane-cost",
    "5",
  ];
  const output = join(cwd, "output");
  writeFileSync(output, "existing=value\n");
  const burst = await budget([
    "--api-url",
    apiUrl,
    ...sizing,
    "--exclude-job-id",
    "2",
    "--github-output",
    output,
    "--json",
  ]);
  const envelope = parse<BudgetData>(burst.stdout);
  assert.equal(envelope.schema, 1);
  assert.equal(envelope.data.snapshot.ownDemand, 1);
  assert.equal(envelope.data.decision.recommendedShards, 8);
  assert.equal(envelope.data.decision.allowSecondLane, true);
  assert.equal(
    readFileSync(output, "utf8"),
    "existing=value\nrecommended_shards=8\nallow_second_lane=true\ndegraded=false\n",
  );
  peerMode = 7;
  const yielded = await budget(
    [
      ...sizing,
      "--exclude-job-name",
      "budget",
      "--first-lane-pending",
      "--token-env",
      "CUSTOM_TOKEN",
      "--json",
    ],
    { GITHUB_RUN_ID: "42", CUSTOM_TOKEN: "explicit-token" },
  );
  assert.equal(authorization, "Bearer explicit-token");
  const { snapshot, decision } = parse<BudgetData>(yielded.stdout).data;
  assert.equal(snapshot.ownDemand, 1);
  assert.equal(decision.targetCap, 6);
  assert.equal(decision.allowSecondLane, false);
  for (const exclude of [true, false]) {
    const flags = exclude ? [] : ["--no-exclude-self-slot"];
    const result = await budget(["--exclude-run-id", "42", ...flags, "--json"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(parse<BudgetData>(result.stdout).data.snapshot.ownDemand, exclude ? 1 : 2);
  }
  for (const path of [join(cwd, "link"), cwd]) {
    if (path !== cwd) symlinkSync(output, path);
    const result = await budget(["--github-output", path]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /RUNNER_POOL_IO .*action: /u);
  }
  assert.equal(readFileSync(output, "utf8").split("\n").length, 5);
  for (const flags of [
    ["--self", ""],
    ["--exclude-run-id", ""],
    ["--token", "secret"],
    ["--token-env", "BAD-NAME"],
    ["--min-shards", "3", "--max-shards", "2"],
    ["--exclude-job-id", "1e3"],
    ["--api-url"],
    ["--api-url", "http://example.test"],
  ]) {
    const result = await budget([...flags]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /RUNNER_POOL_USAGE .*action: /u);
    assert.doesNotMatch(result.stderr, /secret/u);
  }
  const absent = await budget([], { GITHUB_REPOSITORY: "" });
  assert.equal(absent.status, 2);
  assert.match(absent.stderr, /Set --self OWNER\/REPO or GITHUB_REPOSITORY.*action:/u);
  const malformed = await budget([], { GITHUB_RUN_ID: "abc" });
  assert.equal(malformed.status, 2);
  assert.match(malformed.stderr, /RUNNER_POOL_USAGE .*GITHUB_RUN_ID.*action:/u);
  writeFileSync(file, JSON.stringify({ ...config, requestTimeoutMs: 250 }));
  for (const mode of [429, 403, -1]) {
    const reason = mode === -1 ? "request-timeout" : "http-" + mode;
    peerMode = mode;
    const result = await budget();
    assert.equal(result.status, 0);
    assert.match(result.stderr, /RUNNER_POOL_DEGRADED .*action: /u);
    assert.ok(result.stderr.includes(peer + " (" + reason + ")"), result.stderr);
    assert.equal((JSON.parse(result.stdout) as PoolBudgetDecision).allowSecondLane, false);
  }
  const before = requests;
  const missing = await budget(["--self", self, "--token-env", "UNSET_TOKEN", "--json"]);
  assert.equal(missing.status, 0);
  assert.equal(requests, before);
  const degraded = parse<BudgetData>(missing.stdout);
  assert.equal(degraded.warnings[0]?.code, "RUNNER_POOL_DEGRADED");
  assert.match(degraded.warnings[0].message, /UNSET_TOKEN/u);
  assert.equal(degraded.data.decision.degradedReason, "missing-token");
});
