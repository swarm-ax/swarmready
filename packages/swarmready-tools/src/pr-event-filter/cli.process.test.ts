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

function writeExecutable(dir: string, name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content, "utf8");
  chmodSync(path, 0o755);
  return path;
}

function writeFakeGh(dir: string, script: string): string {
  writeExecutable(dir, "gh", `#!/usr/bin/env node\n${script}\n`);
  return dir;
}

void test("swarmready pr-event-filter exposes --help, usage exit 2, and unsupported-host action line", () => {
  const help = runCli(["pr-event-filter", "--help", "--json"]);
  assert.equal(help.status, 0, help.stderr);
  const helpEnv = JSON.parse(help.stdout) as {
    schema: number;
    ok: boolean;
    command: string;
    data: { name: string; description: string; flags: string[] };
  };
  assert.equal(helpEnv.schema, 1);
  assert.equal(helpEnv.ok, true);
  assert.equal(helpEnv.command, "swarmready help pr-event-filter");
  assert.equal(helpEnv.data.name, "pr-event-filter");
  assert.match(helpEnv.data.description, /30m/u);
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

  // F3: --stdin --until checks without --pr exits 2 with action: line
  const stdinChecksNoPr = runCli(["pr-event-filter", "--stdin", "--until", "checks", "--json"]);
  assert.equal(stdinChecksNoPr.status, 2);
  const scEnv = JSON.parse(stdinChecksNoPr.stdout) as {
    ok: boolean;
    error: { code: string; nextAction: string };
  };
  assert.equal(scEnv.error.code, "PR_EVENT_FILTER_USAGE");
  assert.match(scEnv.error.nextAction, /^action: .*--pr /u);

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

  const mergedHuman = runCli(["pr-event-filter", "--input", "-"], {
    input:
      JSON.stringify({
        type: "com.github.pull_request.state.changed.v1",
        data: { merged: true, head_sha: HEAD_SHA },
      }) + "\n",
    pathOverride: dirname(process.execPath),
  });
  assert.equal(mergedHuman.status, 0, mergedHuman.stdout + mergedHuman.stderr);
  assert.equal(mergedHuman.stderr, "");
  assert.match(mergedHuman.stdout, /^merged stdin head=03fc1a6402db /u);

  // Final F5: multibyte UTF-8 line (>1 MiB bytes, <1M UTF-16 chars) fails with PR_EVENT_FILTER_LINE_TOO_LARGE
  const oversizedMultibyte = runCli(["pr-event-filter", "--stdin", "--json"], {
    input: `{"data":{"body":"${"€".repeat(400_000)}"}}\n`,
    pathOverride: dirname(process.execPath),
  });
  assert.equal(oversizedMultibyte.status, 1, oversizedMultibyte.stdout + oversizedMultibyte.stderr);
  assert.equal(oversizedMultibyte.stderr, "");
  const overEnv = JSON.parse(oversizedMultibyte.stdout) as {
    ok: boolean;
    error: { code: string; nextAction: string };
  };
  assert.equal(overEnv.ok, false);
  assert.equal(overEnv.error.code, "PR_EVENT_FILTER_LINE_TOO_LARGE");
  assert.match(overEnv.error.nextAction, /^action: /u);
});

void test("F7: non-exec bash wrapper script leaves zero orphaned grandchildren on merged and timeout", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pr-event-filter-pgid-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const grandchildPidMerged = join(dir, "grandchild-merged.pid");
  const grandchildPidTimeout = join(dir, "grandchild-timeout.pid");
  const stateCounter = join(dir, "reads.count");

  const realGh = writeExecutable(
    dir,
    "real-gh.mjs",
    `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "event" && args[1] === "listen") {
  const isTimeoutCase = args.includes("1s");
  const pidPath = isTimeoutCase ? ${JSON.stringify(grandchildPidTimeout)} : ${JSON.stringify(grandchildPidMerged)};
  fs.writeFileSync(pidPath, String(process.pid));
  if (!isTimeoutCase) {
    process.stderr.write("Listening for events.\\n");
    const timer = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(stateCounter)}) && Number(fs.readFileSync(${JSON.stringify(stateCounter)}, "utf8")) >= 1) {
        clearInterval(timer);
        process.stdout.write(JSON.stringify({ type: "com.github.pull_request.state.changed.v1" }) + "\\n");
      }
    }, 10);
  }
  setInterval(() => {}, 60000);
} else if (args[0] === "api" && args[1] === "graphql") {
  const count = (fs.existsSync(${JSON.stringify(stateCounter)}) ? Number(fs.readFileSync(${JSON.stringify(stateCounter)}, "utf8")) : 0) + 1;
  fs.writeFileSync(${JSON.stringify(stateCounter)}, String(count));
  const merged = count >= 2;
  process.stdout.write(JSON.stringify({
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
  }));
}
`,
  );

  // Non-exec bash wrapper: child is bash, grandchild is node running real-gh.mjs!
  writeExecutable(
    dir,
    "gh",
    `#!/usr/bin/env bash
"${process.execPath}" "${realGh}" "$@"
rc=$?
exit $rc
`,
  );

  const pathEnv = `${dir}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`;

  // Case 1: merged terminates wrapper + grandchild process group
  const merged = runCli(["pr-event-filter", "--pr", PR_URL, "--json"], { pathOverride: pathEnv });
  assert.equal(merged.status, 0, merged.stdout + merged.stderr);
  const mergedEnv = JSON.parse(merged.stdout) as {
    ok: boolean;
    data: { outcome: string; reads: number; events_seen: number };
  };
  assert.equal(mergedEnv.ok, true);
  assert.equal(mergedEnv.data.outcome, "merged");
  const gcMergedPid = Number(readFileSync(grandchildPidMerged, "utf8").trim());
  assert.ok(Number.isInteger(gcMergedPid) && gcMergedPid > 0);
  assert.throws(
    () => process.kill(gcMergedPid, 0),
    (error: NodeJS.ErrnoException) => error.code === "ESRCH",
  );

  // Case 2: wall-clock timeout terminates wrapper + grandchild process group
  const timedOut = runCli(
    ["pr-event-filter", "--pr", PR_URL, "--until", "checks", "--timeout", "1s", "--json"],
    { pathOverride: pathEnv },
  );
  assert.equal(timedOut.status, 1, timedOut.stdout + timedOut.stderr);
  const timeoutEnv = JSON.parse(timedOut.stdout) as {
    ok: boolean;
    data: { outcome: string };
    error: { code: string };
  };
  assert.equal(timeoutEnv.ok, false);
  assert.equal(timeoutEnv.data.outcome, "timeout");
  assert.equal(timeoutEnv.error.code, "PR_EVENT_FILTER_TIMEOUT");
  const gcTimeoutPid = Number(readFileSync(grandchildPidTimeout, "utf8").trim());
  assert.ok(Number.isInteger(gcTimeoutPid) && gcTimeoutPid > 0);
  assert.throws(
    () => process.kill(gcTimeoutPid, 0),
    (error: NodeJS.ErrnoException) => error.code === "ESRCH",
  );
});

void test("R2-3: stalled gh api behind non-exec bash wrapper exits promptly on timeout in live and stdin modes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pr-event-filter-stalled-api-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const liveApiPidFile = join(dir, "live-api.pid");
  const stdinApiPidFile = join(dir, "stdin-api.pid");
  const modeMarkerFile = join(dir, "mode.txt");

  const realGh = writeExecutable(
    dir,
    "stalled-gh.mjs",
    `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "event" && args[1] === "listen") {
  process.stderr.write("Listening for events.\\n");
  setInterval(() => {}, 60000);
} else if (args[0] === "api" && args[1] === "graphql") {
  const mode = fs.readFileSync(${JSON.stringify(modeMarkerFile)}, "utf8").trim();
  const pidPath = mode === "stdin" ? ${JSON.stringify(stdinApiPidFile)} : ${JSON.stringify(liveApiPidFile)};
  fs.writeFileSync(pidPath, String(process.pid));
  // Stall indefinitely while keeping stdout/stderr open unless process group is killed.
  setInterval(() => {}, 60000);
}
`,
  );

  // Non-exec bash wrapper: child is bash, grandchild is node running stalled-gh.mjs!
  writeExecutable(
    dir,
    "gh",
    `#!/usr/bin/env bash
"${process.execPath}" "${realGh}" "$@"
rc=$?
exit $rc
`,
  );

  const pathEnv = `${dir}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`;

  // Live mode: attach triggers stalled gh api graphql, 1s timeout aborts & kills grandchild group.
  writeFileSync(modeMarkerFile, "live", "utf8");
  const liveRes = runCli(
    ["pr-event-filter", "--pr", PR_URL, "--until", "checks", "--timeout", "1s", "--json"],
    { pathOverride: pathEnv },
  );
  assert.equal(liveRes.status, 1, liveRes.stdout + liveRes.stderr);
  const liveEnv = JSON.parse(liveRes.stdout) as {
    ok: boolean;
    data: { outcome: string };
    error: { code: string };
  };
  assert.equal(liveEnv.ok, false);
  assert.equal(liveEnv.data.outcome, "timeout");
  assert.equal(liveEnv.error.code, "PR_EVENT_FILTER_TIMEOUT");
  const liveApiPid = Number(readFileSync(liveApiPidFile, "utf8").trim());
  assert.ok(Number.isInteger(liveApiPid) && liveApiPid > 0);
  assert.throws(
    () => process.kill(liveApiPid, 0),
    (error: NodeJS.ErrnoException) => error.code === "ESRCH",
  );

  // Stdin hydration mode: thin event triggers stalled gh api graphql, 1s timeout aborts & kills grandchild group.
  writeFileSync(modeMarkerFile, "stdin", "utf8");
  const stdinRes = runCli(
    ["pr-event-filter", "--stdin", "--pr", PR_URL, "--timeout", "1s", "--json"],
    {
      pathOverride: pathEnv,
      input:
        JSON.stringify({
          type: "com.github.pull_request.state.changed.v1",
          data: { api_url: "https://api.github.com/repos/octocat/hello-world/pulls/123" },
        }) + "\n",
    },
  );
  assert.equal(stdinRes.status, 1, stdinRes.stdout + stdinRes.stderr);
  const stdinEnv = JSON.parse(stdinRes.stdout) as {
    ok: boolean;
    data: { outcome: string };
    error: { code: string };
  };
  assert.equal(stdinEnv.ok, false);
  assert.equal(stdinEnv.data.outcome, "timeout");
  assert.equal(stdinEnv.error.code, "PR_EVENT_FILTER_TIMEOUT");
  const stdinApiPid = Number(readFileSync(stdinApiPidFile, "utf8").trim());
  assert.ok(Number.isInteger(stdinApiPid) && stdinApiPid > 0);
  assert.throws(
    () => process.kill(stdinApiPid, 0),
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
  assert.equal(
    timeoutEnv.data.action,
    `swarmready pr-event-filter --pr ${PR_URL} --until merged --timeout 2s`,
  );
});
