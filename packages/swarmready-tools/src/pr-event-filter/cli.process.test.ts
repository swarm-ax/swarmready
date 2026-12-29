import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const cliEntry = join(import.meta.dirname, "..", "cli.ts");
const PR_URL = "https://github.com/octocat/hello-world/pull/123";
const HEAD_SHA = "03fc1a6402db3246bae14324b0db9daeef7855ac";

function runCli(args: readonly string[], options: { pathOverride?: string; input?: string } = {}) {
  return spawnSync(process.execPath, [cliEntry, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      ...(options.pathOverride === undefined ? {} : { PATH: options.pathOverride }),
    },
    ...(options.input === undefined ? {} : { input: options.input }),
  });
}

function writeFakeGh(dir: string, script: string): string {
  const path = join(dir, "gh");
  writeFileSync(path, `#!/usr/bin/env node\n${script}\n`, "utf8");
  chmodSync(path, 0o755);
  return dir;
}

void test("swarmready pr-event-filter exposes --help, usage exit 2, and unsupported-host action line", () => {
  const help = runCli(["pr-event-filter", "--help", "--json"]);
  assert.equal(help.status, 0, help.stderr);
  const helpEnv = JSON.parse(help.stdout) as {
    schema: number;
    ok: boolean;
    command: string;
    data: { name: string; flags: string[] };
  };
  assert.equal(helpEnv.schema, 1);
  assert.equal(helpEnv.ok, true);
  assert.equal(helpEnv.command, "swarmready help pr-event-filter");
  assert.equal(helpEnv.data.name, "pr-event-filter");
  assert.ok(helpEnv.data.flags.includes("--stdin"));
  assert.ok(helpEnv.data.flags.includes("--input -"));

  const missingPr = runCli(["pr-event-filter", "--json"]);
  assert.equal(missingPr.status, 2);
  assert.equal(missingPr.stderr, "");
  const errEnv = JSON.parse(missingPr.stdout) as {
    ok: boolean;
    error: { code: string; nextAction: string };
  };
  assert.equal(errEnv.ok, false);
  assert.equal(errEnv.error.code, "PR_EVENT_FILTER_USAGE");
  assert.match(errEnv.error.nextAction, /^action: /u);

  const ghesHuman = runCli([
    "pr-event-filter",
    "--pr",
    "https://ghe.example.com/owner/repo/pull/1",
  ]);
  assert.equal(ghesHuman.status, 1);
  assert.equal(ghesHuman.stdout, "");
  const ghesLines = ghesHuman.stderr.trim().split("\n");
  assert.equal(ghesLines.length, 2);
  assert.match(ghesLines[0] ?? "", /^PR_EVENT_FILTER_UNSUPPORTED_HOST /u);
  assert.match(ghesLines[1] ?? "", /^action: /u);

  const badUrlHuman = runCli([
    "pr-event-filter",
    "--pr",
    ["https://user:secret", "github.com/o/r/pull/1"].join("@"),
  ]);
  assert.equal(badUrlHuman.status, 2);
  assert.equal(badUrlHuman.stdout, "");
  assert.ok(!badUrlHuman.stderr.includes("secret"));
  assert.match(badUrlHuman.stderr, /\naction: /u);
});

void test("swarmready pr-event-filter --stdin streams JSONL offline and emits compact results", () => {
  const input = [
    JSON.stringify({ type: "com.github.pull_request.comment.created.v1", data: { body: "noise" } }),
    JSON.stringify({
      type: "com.github.pull_request.check_suite.status.changed.v1",
      data: { status: "in_progress", conclusion: null },
    }),
    JSON.stringify({
      type: "com.github.pull_request.check_suite.status.changed.v1",
      data: { status: "completed", conclusion: "failure", name: "ci-lint", head_sha: HEAD_SHA },
    }),
    JSON.stringify({ type: "com.github.pull_request.state.changed.v1", data: { merged: true } }),
  ].join("\n");

  const failedJson = runCli(["pr-event-filter", "--stdin", "--json"], {
    input,
    pathOverride: dirname(process.execPath),
  });
  assert.equal(failedJson.status, 1, failedJson.stdout + failedJson.stderr);
  assert.equal(failedJson.stderr, "");
  const env = JSON.parse(failedJson.stdout) as {
    ok: boolean;
    data: { outcome: string; mode: string; events_seen: number; reads: number; action: string };
    error: { code: string; nextAction: string };
  };
  assert.equal(env.ok, false);
  assert.equal(env.data.outcome, "checks_failed");
  assert.equal(env.data.mode, "stdin");
  assert.equal(env.data.events_seen, 3);
  assert.equal(env.data.reads, 0);
  assert.ok(env.data.action.length > 0);
  assert.equal(env.error.code, "PR_EVENT_FILTER_CHECKS_FAILED");
  assert.match(env.error.nextAction, /^action: /u);

  const readyHuman = runCli(["pr-event-filter", "--input", "-", "--until", "checks"], {
    input:
      JSON.stringify({
        type: "com.github.pull_request.check_suite.status.changed.v1",
        data: { conclusion: "success", head_sha: HEAD_SHA },
      }) + "\n",
    pathOverride: dirname(process.execPath),
  });
  assert.equal(readyHuman.status, 0, readyHuman.stdout + readyHuman.stderr);
  assert.equal(readyHuman.stderr, "");
  assert.match(readyHuman.stdout, /^ready stdin head=03fc1a6402db /u);
});

void test("swarmready pr-event-filter attaches via gh event listen, waits for merged, and terminates listener child", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pr-event-filter-proc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidFile = join(dir, "listener.pid");
  const stateCounter = join(dir, "reads.count");

  writeFakeGh(
    dir,
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "event" && args[1] === "listen") {
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  process.stderr.write("Listening for events.\\n");
  const timer = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(stateCounter)}) && Number(fs.readFileSync(${JSON.stringify(stateCounter)}, "utf8")) >= 1) {
      clearInterval(timer);
      process.stdout.write(JSON.stringify({ type: "com.github.pull_request.state.changed.v1" }) + "\\n");
    }
  }, 10);
  setInterval(() => {}, 60000);
} else if (args[0] === "api" && args[1] === "graphql") {
  const count = (fs.existsSync(${JSON.stringify(stateCounter)}) ? Number(fs.readFileSync(${JSON.stringify(stateCounter)}, "utf8")) : 0) + 1;
  fs.writeFileSync(${JSON.stringify(stateCounter)}, String(count));
  const merged = count >= 2;
  const payload = {
    data: {
      repository: {
        pullRequest: {
          state: merged ? "MERGED" : "OPEN",
          isDraft: false,
          headRefOid: ${JSON.stringify(HEAD_SHA)},
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          reviewDecision: "APPROVED",
          mergeQueueEntry: null,
          commits: {
            nodes: [{
              commit: {
                oid: ${JSON.stringify(HEAD_SHA)},
                statusCheckRollup: {
                  state: "SUCCESS",
                  contexts: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
                  },
                },
              },
            }],
          },
          timelineItems: { nodes: [] },
        },
      },
    },
  };
  process.stdout.write(JSON.stringify(payload));
} else {
  process.stderr.write("unexpected gh args: " + args.join(" ") + "\\n");
  process.exit(1);
}
`,
  );

  const pathEnv = `${dir}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`;
  const result = runCli(["pr-event-filter", "--pr", PR_URL, "--json"], {
    pathOverride: pathEnv,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stderr, "");
  const env = JSON.parse(result.stdout) as {
    schema: number;
    ok: boolean;
    command: string;
    data: { outcome: string; mode: string; reads: number; events_seen: number; head: string };
    error: null;
  };
  assert.equal(env.schema, 1);
  assert.equal(env.ok, true);
  assert.equal(env.command, "swarmready pr-event-filter");
  assert.equal(env.data.outcome, "merged");
  assert.equal(env.data.mode, "live");
  assert.equal(env.data.reads, 2);
  assert.equal(env.data.events_seen, 1);
  assert.equal(env.data.head, HEAD_SHA);
  assert.equal(env.error, null);

  const listenerPid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(listenerPid) && listenerPid > 0);
  assert.throws(
    () => process.kill(listenerPid, 0),
    (error: NodeJS.ErrnoException) => error.code === "ESRCH",
  );
});

void test("swarmready pr-event-filter emits exit 1 with action: line on checks_failed and timeout exit 8", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pr-event-filter-fail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFakeGh(
    dir,
    `
const args = process.argv.slice(2);
if (args[0] === "event" && args[1] === "listen") {
  if (args.includes("1s")) {
    process.exit(8);
  }
  process.stderr.write("Listening for events.\\n");
  setInterval(() => {}, 60000);
} else if (args[0] === "api" && args[1] === "graphql") {
  process.stdout.write(JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          state: "OPEN",
          isDraft: false,
          headRefOid: ${JSON.stringify(HEAD_SHA)},
          mergeable: "MERGEABLE",
          mergeStateStatus: "UNSTABLE",
          reviewDecision: null,
          mergeQueueEntry: null,
          commits: {
            nodes: [{
              commit: {
                oid: ${JSON.stringify(HEAD_SHA)},
                statusCheckRollup: {
                  state: "FAILURE",
                  contexts: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{ __typename: "CheckRun", name: "unit-tests", status: "COMPLETED", conclusion: "FAILURE" }],
                  },
                },
              },
            }],
          },
          timelineItems: { nodes: [] },
        },
      },
    },
  }));
}
`,
  );

  const pathEnv = `${dir}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`;

  const failed = runCli(["pr-event-filter", "--pr", PR_URL, "--json"], {
    pathOverride: pathEnv,
  });
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.equal(failed.stderr, "");
  const failedEnv = JSON.parse(failed.stdout) as {
    ok: boolean;
    data: { outcome: string; action: string; checks: { failed: number; failed_names?: string[] } };
    error: { code: string; nextAction: string };
  };
  assert.equal(failedEnv.ok, false);
  assert.equal(failedEnv.data.outcome, "checks_failed");
  assert.equal(failedEnv.data.checks.failed, 1);
  assert.deepEqual(failedEnv.data.checks.failed_names, ["unit-tests"]);
  assert.equal(failedEnv.data.action, `gh pr checks ${PR_URL}`);
  assert.equal(failedEnv.error.code, "PR_EVENT_FILTER_CHECKS_FAILED");
  assert.equal(failedEnv.error.nextAction, `action: gh pr checks ${PR_URL}`);

  const failedHuman = runCli(["pr-event-filter", "--pr", PR_URL], { pathOverride: pathEnv });
  assert.equal(failedHuman.status, 1, failedHuman.stdout + failedHuman.stderr);
  assert.equal(failedHuman.stdout, "");
  const lines = failedHuman.stderr.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "PR_EVENT_FILTER_CHECKS_FAILED 1 check failed: unit-tests.");
  assert.equal(lines[1], `action: gh pr checks ${PR_URL}`);

  const timedOut = runCli(["pr-event-filter", "--pr", PR_URL, "--timeout", "1s", "--json"], {
    pathOverride: pathEnv,
  });
  assert.equal(timedOut.status, 1, timedOut.stdout + timedOut.stderr);
  assert.equal(timedOut.stderr, "");
  const timeoutEnv = JSON.parse(timedOut.stdout) as {
    ok: boolean;
    data: { outcome: string; action: string };
    error: { code: string; nextAction: string };
  };
  assert.equal(timeoutEnv.ok, false);
  assert.equal(timeoutEnv.data.outcome, "timeout");
  assert.equal(timeoutEnv.error.code, "PR_EVENT_FILTER_TIMEOUT");
  assert.match(timeoutEnv.error.nextAction, /^action: /u);
});
