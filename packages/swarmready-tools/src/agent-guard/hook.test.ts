import assert from "node:assert/strict";
import { test } from "node:test";

import { resultEnvelope, sanitizeLegacyLine, ToolResult } from "../shared/output.ts";
import { evaluateAgentGuard } from "../tools/agent-guard.ts";

function payload(command: string, toolName = "Bash", hookEventName = "PreToolUse"): string {
  return JSON.stringify({
    hook_event_name: hookEventName,
    tool_name: toolName,
    tool_input: { command },
  });
}

function blockedDiagnostic(result: ToolResult): string {
  assert.equal(result.exitCode, 2);
  assert.equal(result.human, null);
  assert.deepEqual(result.stderr, []);
  assert.equal(result.rawHumanError, true);
  assert.ok(result.error);
  return sanitizeLegacyLine(result.error.message);
}

void test("allows shell reads and ignores other tools or events", () => {
  for (const input of [
    payload("gh pr checks 12"),
    payload("pkill node", "apply_patch"),
    payload("pkill node", "Bash", "PostToolUse"),
  ]) {
    assert.deepEqual(
      evaluateAgentGuard(input, false),
      new ToolResult({ verdict: "allow", segment: "" }),
    );
  }
});

void test("blocks one line per call with a replacement command", () => {
  for (const [command, fix] of [
    ["pkill node; killall node", "kill <recorded-pid>"],
    ["gh run watch", "gh pr checks <pr> once"],
  ] as const) {
    const result = blockedDiagnostic(evaluateAgentGuard(payload(command), false));
    assert.equal(result.trim().split("\n").length, 1);
    assert.ok(result.includes(fix));
  }
});

void test("recommends an allowed bounded GitHub watch", () => {
  const blocked = blockedDiagnostic(
    evaluateAgentGuard(payload("gh run watch 123 --exit-status"), false),
  );
  assert.ok(blocked.includes("timeout <seconds> gh run watch <id> --exit-status"));
  assert.deepEqual(
    evaluateAgentGuard(payload("timeout 60 gh run watch 123 --exit-status"), false),
    new ToolResult({ verdict: "allow", segment: "" }),
  );
});

void test("reports malformed Bash hook input", () => {
  for (const [input, diagnostic] of [
    ["", "pass the PreToolUse JSON payload on stdin"],
    ["{", "pass the PreToolUse JSON payload on stdin"],
    [`\uFEFF${payload("echo safe")}`, "pass the PreToolUse JSON payload on stdin"],
    ['{"hook_event_name":"PreToolUse","tool_name":"Bash"}', "configure Bash PreToolUse"],
    [
      '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":42}}',
      "configure Bash PreToolUse",
    ],
  ] as const) {
    const result = blockedDiagnostic(evaluateAgentGuard(input, false));
    assert.equal(result.trim().split("\n").length, 1);
    assert.ok(result.includes(diagnostic));
  }
});

void test("block diagnostics identify, normalize, and bound the segment", () => {
  for (const [command, segment] of [
    ["echo safe; pkill -x sleep", "pkill -x sleep"],
    ["while true; do gh pr checks 12; done", "gh pr checks 12"],
  ] as const) {
    const result = blockedDiagnostic(evaluateAgentGuard(payload(command), false));
    assert.ok(result.includes(JSON.stringify(segment)), result);
    assert.equal(result.split("\n").length, 1);
  }
  const long = blockedDiagnostic(
    evaluateAgentGuard(payload(`pkill '${"x".repeat(100)}\n\u001b[31m'`), false),
  );
  assert.equal(long.split("\n").length, 1);
  assert.ok(long.includes('…"'), long);
  assert.ok(!long.includes("\u001b"));
  assert.ok(long.length + 1 < 250);
});

void test("redacts credentials before truncating the segment and diagnostic", () => {
  for (const [command, marker, leaked] of [
    ["pkill -f http://user:s3cret@localhost/path", "<redacted-url>", ["s3cret", "user:"]],
    [
      `pkill -f http://user:s3cret${"a".repeat(80)}@localhost/path`,
      "<redacted-url>",
      ["s3cret", "user:"],
    ],
    ["pkill -f http:\t//user:s3cret@localhost/path", "<redacted-url>", ["s3cret", "user:"]],
    [
      `pkill -f http:\t//user:s3cret${"a".repeat(80)}@localhost/path`,
      "<redacted-url>",
      ["s3cret", "user:"],
    ],
    ['pkill -f "https:\n//user:s3cret@localhost/path"', "<redacted-url>", ["s3cret", "user:"]],
    ['pkill -f "curl user:s3cret@localhost/path"', "<redacted>", ["s3cret", "user:"]],
    [
      `pkill -f "curl user:s3cret${"a".repeat(80)}@localhost/path"`,
      "<redacted>",
      ["s3cret", "user:"],
    ],
    ["pkill -f user:p@ss@localhost/path", "<redacted>", ["p@ss", "user:"]],
    ["pkill -f 'user:a;b@localhost/path'", "<redacted>", ["a;b", "user:"]],
    ["pkill -f user:a\\;b@localhost/path", "<redacted>", ["a;b", "user:"]],
    ['pkill -f "curl user:a;b@localhost/path"', "<redacted>", ["a;b", "user:"]],
    ["pkill -f 'a:b;c:d@host/path'", "<redacted>", ["a:b", "c:d"]],
    ["pkill -f 'user:s3cret@host;next'", "<redacted>", ["s3cret", "user:"]],
    ["pkill -f 'foo;user:s3cret@host'", "<redacted>", ["s3cret", "user:"]],
    ["pkill -f 'user:sample&value@localhost/path'", "<redacted>", ["sample&value", "user:"]],
    ["pkill -f 'user:a(b)@localhost/path'", "<redacted>", ["a(b)", "user:"]],
    ["pkill -f 'user:a!b$c*d+e,f=g@localhost/path'", "<redacted>", ["a!b$c*d+e,f=g", "user:"]],
    ["pkill -f 'user:samplepass@localhost/pkg@1.0.0'", "<redacted>", ["samplepass", "user:"]],
    ["pkill -f '//user:samplepass@localhost/path'", "<redacted>", ["samplepass", "user:"]],
    ["pkill -f '//user:páss@localhost/path'", "<redacted>", ["páss", "user:"]],
    ["pkill -f '//user:p🔑ss@localhost/path'", "<redacted>", ["p🔑ss", "user:"]],
    ["pkill -f 'user:samplepass@localhost?next=a@b'", "<redacted>", ["samplepass", "user:"]],
    ["pkill -f 'user:samplepass@localhost#a@b'", "<redacted>", ["samplepass", "user:"]],
    ["pkill -f '.http:\t//user:samplepass@localhost/path'", "<redacted>", ["samplepass", "user:"]],
    [
      'pkill -f "curl (//)?(user:samplepass@localhost/path)"',
      "<redacted>",
      ["samplepass", "user:"],
    ],
  ] as const) {
    const result = evaluateAgentGuard(payload(command), false);
    const human = blockedDiagnostic(result);
    const env = resultEnvelope("swarmready agent-guard", result);
    assert.ok(env.error);
    const data = env.data as { verdict: string; segment: string };
    assert.equal(human.trim().split("\n").length, 1);
    for (const secret of leaked) assert.ok(!human.includes(secret), human);
    assert.ok(human.includes(marker), human);
    assert.equal(env.ok, false);
    assert.equal(data.verdict, "process");
    assert.equal(env.error.code, "AGENT_GUARD_BLOCKED");
    for (const secret of leaked) {
      assert.ok(!data.segment.includes(secret), data.segment);
      assert.ok(!env.error.message.includes(secret), env.error.message);
    }
    assert.ok(data.segment.includes(marker), data.segment);
    assert.equal(human, env.error.message);
  }

  const sshRemote = ["git", "github.com:org/repo"].join("@");
  for (const [command, expected] of [
    [`pkill -f ${sshRemote}`, sshRemote],
    ["pkill -f host:8080", "host:8080"],
    ["pkill -f localhost:8080/pkg@1.0.0", "localhost:8080/pkg@1.0.0"],
  ] as const) {
    const result = evaluateAgentGuard(payload(command), false);
    const human = blockedDiagnostic(result);
    const env = resultEnvelope("swarmready agent-guard", result);
    assert.ok(env.error);
    const data = env.data as { segment: string };
    assert.ok(human.includes(expected), human);
    assert.ok(!human.includes("<redacted"), human);
    assert.ok(data.segment.includes(expected), data.segment);
    assert.ok(!data.segment.includes("<redacted"), data.segment);
    assert.equal(human, env.error.message);
  }
});

void test("allows scoped signals and bounded reads while blocking broad targets and polling", () => {
  for (const command of [
    "pkill -P $$",
    "pgrep -P $$ | xargs kill",
    "for p in $(pgrep -P $$); do kill $p; done",
    "pgrep -P $$ | while read p; do kill $p; done",
    "setsid node server.js",
    "stdbuf -oL pnpm test",
    "pgrep -P $$ | xargs kill -9",
    "pgrep -P $$ | xargs kill -s TERM",
    "kill $(pgrep -P $$)",
    "kill -- $(pgrep -P $$)",
    "kill -9 $(pgrep --parent $$)",
    "kill 0",
    "kill -TERM 0",
    "kill -- -$$",
    "trap 'kill 0' EXIT",
    "kill -s TERM -- -$(ps -o pgid= $PID)",
    "kill -s TERM -- -$(ps -o pgid= -p $PID)",
    "while [ $i -lt 3 ]; do gh pr view 1; i=$((i+1)); done",
  ])
    assert.deepEqual(
      evaluateAgentGuard(payload(command), false),
      new ToolResult({ verdict: "allow", segment: "" }),
      command,
    );
  for (const command of [
    "pkill -P 1",
    "for p in $(pgrep node); do kill $p; done",
    'pgrep node | while IFS= read -r p; do kill -9 "$p"; done',
    "setsid pkill node",
    "stdbuf -oL killall node",
    "ionice -c3 -n7 pkill node",
    "doas -u root pkill node",
    "busybox kill -9 -1",
    "pkill node",
    "killall node",
    "kill -9 -1",
    "kill -9 $(pgrep -P 1)",
    "ps aux | xargs kill",
    "pgrep -P 1 | xargs kill",
    "pgrep -P 1 | xargs kill -9",
    "pgrep -P $$ | xargs kill -- -1",
    "kill $(pgrep node)",
    "kill -s TERM -- -$(ps aux | grep node)",
    "while true; do gh pr view 1; done",
    "while [ $i -lt 3 ]; do gh pr view 1; sleep 5; i=$((i+1)); done",
    "while [ $i -lt 3 ]; do gh pr view 1; done",
  ]) {
    const result = evaluateAgentGuard(payload(command), false);
    assert.equal(result.exitCode, 2, command);
    assert.equal(result.error?.code, "AGENT_GUARD_BLOCKED", command);
  }
});
