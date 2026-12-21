import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const alias = fileURLToPath(new URL("../aliases/agent-guard.ts", import.meta.url));

const invocations = [
  { name: "multicall", entry: cli, prefix: ["agent-guard"] },
  { name: "alias", entry: alias, prefix: [] },
] as const;

function payload(command: string, toolName = "Bash", hookEventName = "PreToolUse"): string {
  return JSON.stringify({
    hook_event_name: hookEventName,
    tool_name: toolName,
    tool_input: { command },
  });
}

function run(
  invocation: (typeof invocations)[number],
  input: string,
  extraArgs: readonly string[] = [],
  pollOverride = "",
  timeout?: number,
) {
  const result = spawnSync(
    process.execPath,
    [invocation.entry, ...invocation.prefix, ...extraArgs],
    {
      encoding: "utf8",
      input,
      env: { ...process.env, SWARMREADY_GITHUB_POLL: pollOverride },
      ...(timeout === undefined ? {} : { timeout }),
    },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  return result;
}

for (const invocation of invocations) {
  void test(`${invocation.name}: allows shell reads and ignores other tools or events`, () => {
    for (const input of [
      payload("gh pr checks 12"),
      payload("pkill node", "apply_patch"),
      payload("pkill node", "Bash", "PostToolUse"),
    ]) {
      const result = run(invocation, input);
      assert.equal(result.status, 0);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "");
    }
  });

  void test(`${invocation.name}: blocks one line per call with a replacement command`, () => {
    for (const [command, fix] of [
      ["pkill node; killall node", "kill <recorded-pid>"],
      ["gh run watch", "gh pr checks <pr> once"],
    ] as const) {
      const result = run(invocation, payload(command));
      assert.equal(result.status, 2);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr.trim().split("\n").length, 1);
      assert.ok(result.stderr.includes(fix));
    }
  });

  void test(`${invocation.name}: accepts the polling opt-in only from the hook environment`, () => {
    assert.equal(run(invocation, payload("gh run watch"), [], "user-requested").status, 0);
    assert.equal(
      run(invocation, payload("gh run watch; kill -9 -1"), [], "user-requested").status,
      2,
    );
    assert.equal(
      run(invocation, payload("SWARMREADY_GITHUB_POLL=user-requested gh run watch")).status,
      2,
    );
  });

  void test(`${invocation.name}: recommends an allowed bounded GitHub watch`, () => {
    const blocked = run(invocation, payload("gh run watch 123 --exit-status"));
    assert.equal(blocked.status, 2);
    assert.equal(blocked.stdout, "");
    assert.ok(blocked.stderr.includes("timeout <seconds> gh run watch <id> --exit-status"));
    const allowed = run(invocation, payload("timeout 60 gh run watch 123 --exit-status"));
    assert.equal(allowed.status, 0);
    assert.equal(allowed.stdout, "");
    assert.equal(allowed.stderr, "");
  });

  void test(`${invocation.name}: reports malformed Bash hook input`, () => {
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
      const result = run(invocation, input);
      assert.equal(result.status, 2);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr.trim().split("\n").length, 1);
      assert.ok(result.stderr.includes(diagnostic));
    }
  });

  void test(`${invocation.name}: block diagnostics identify, normalize, and bound the segment`, () => {
    for (const [command, segment] of [
      ["echo safe; pkill -x sleep", "pkill -x sleep"],
      ["while true; do gh pr checks 12; done", "gh pr checks 12"],
    ] as const) {
      const result = run(invocation, payload(command));
      assert.equal(result.status, 2);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.includes(JSON.stringify(segment)), result.stderr);
      assert.equal(result.stderr.split("\n").length, 2);
    }
    const long = run(invocation, payload(`pkill '${"x".repeat(100)}\n\u001b[31m'`));
    assert.equal(long.status, 2);
    assert.equal(long.stdout, "");
    assert.equal(long.stderr.split("\n").length, 2);
    assert.ok(long.stderr.includes('…"'), long.stderr);
    assert.ok(!long.stderr.includes("\u001b"));
    assert.ok(long.stderr.length < 250);
  });

  void test(`${invocation.name}: --json emits v1 Envelope with silent stderr`, () => {
    const allowed = run(invocation, payload("gh pr checks 12"), ["--json"]);
    assert.equal(allowed.status, 0);
    assert.equal(allowed.stderr, "");
    assert.deepEqual(JSON.parse(allowed.stdout), {
      schema: 1,
      ok: true,
      command: "swarmready agent-guard",
      data: { verdict: "allow", segment: "" },
      warnings: [],
      error: null,
    });

    const blocked = run(invocation, payload("pkill node"), ["--json"]);
    assert.equal(blocked.status, 1);
    assert.equal(blocked.stderr, "");
    const blockedEnv = JSON.parse(blocked.stdout) as {
      schema: number;
      ok: boolean;
      command: string;
      data: { verdict: string; segment: string };
      warnings: unknown[];
      error: { code: string; message: string; nextAction: string };
    };
    assert.equal(blockedEnv.schema, 1);
    assert.equal(blockedEnv.ok, false);
    assert.equal(blockedEnv.command, "swarmready agent-guard");
    assert.deepEqual(blockedEnv.data, { verdict: "process", segment: "pkill node" });
    assert.deepEqual(blockedEnv.warnings, []);
    assert.equal(blockedEnv.error.code, "AGENT_GUARD_BLOCKED");
    assert.match(blockedEnv.error.message, /^Blocked "pkill node"\. Shared host:/u);

    const malformed = run(invocation, "{", ["--json"]);
    assert.equal(malformed.status, 2);
    assert.equal(malformed.stderr, "");
    const malformedEnv = JSON.parse(malformed.stdout) as {
      ok: boolean;
      command: string;
      error: { code: string; message: string };
    };
    assert.equal(malformedEnv.ok, false);
    assert.equal(malformedEnv.command, "swarmready agent-guard");
    assert.equal(malformedEnv.error.code, "AGENT_GUARD_USAGE");
    assert.match(malformedEnv.error.message, /pass the PreToolUse JSON payload on stdin/u);
  });

  void test(`${invocation.name}: redacts URL credentials before truncating in human and --json modes`, () => {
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
      [
        "pkill -f '.http:\t//user:samplepass@localhost/path'",
        "<redacted>",
        ["samplepass", "user:"],
      ],
      [
        'pkill -f "curl (//)?(user:samplepass@localhost/path)"',
        "<redacted>",
        ["samplepass", "user:"],
      ],
    ] as const) {
      const human = run(invocation, payload(command));
      assert.equal(human.status, 2);
      assert.equal(human.stdout, "");
      assert.equal(human.stderr.trim().split("\n").length, 1);
      for (const secret of leaked) assert.ok(!human.stderr.includes(secret), human.stderr);
      assert.ok(human.stderr.includes(marker), human.stderr);

      const json = run(invocation, payload(command), ["--json"]);
      assert.equal(json.status, 1);
      assert.equal(json.stderr, "");
      const env = JSON.parse(json.stdout) as {
        ok: boolean;
        data: { verdict: string; segment: string };
        error: { code: string; message: string };
      };
      assert.equal(env.ok, false);
      assert.equal(env.data.verdict, "process");
      assert.equal(env.error.code, "AGENT_GUARD_BLOCKED");
      for (const secret of leaked) {
        assert.ok(!env.data.segment.includes(secret), env.data.segment);
        assert.ok(!env.error.message.includes(secret), env.error.message);
      }
      assert.ok(env.data.segment.includes(marker), env.data.segment);
      assert.equal(human.stderr.trimEnd(), env.error.message);
    }

    const sshRemote = ["git", "github.com:org/repo"].join("@");
    for (const [command, expected] of [
      [`pkill -f ${sshRemote}`, sshRemote],
      ["pkill -f host:8080", "host:8080"],
      ["pkill -f localhost:8080/pkg@1.0.0", "localhost:8080/pkg@1.0.0"],
    ] as const) {
      const human = run(invocation, payload(command));
      assert.equal(human.status, 2);
      assert.ok(human.stderr.includes(expected), human.stderr);
      assert.ok(!human.stderr.includes("<redacted"), human.stderr);

      const json = run(invocation, payload(command), ["--json"]);
      assert.equal(json.status, 1);
      const env = JSON.parse(json.stdout) as {
        data: { segment: string };
        error: { message: string };
      };
      assert.ok(env.data.segment.includes(expected), env.data.segment);
      assert.ok(!env.data.segment.includes("<redacted"), env.data.segment);
      assert.equal(human.stderr.trimEnd(), env.error.message);
    }
  });

  void test(`${invocation.name}: stays linear on a 64000-character argument without colons`, () => {
    // Subprocess timeout guards against quadratic backtracking without a flaky wall-clock assertion.
    const result = run(invocation, payload(`pkill -f ${"a".repeat(64_000)}`), [], "", 2000);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes('…"'), result.stderr);
  });

  void test(`${invocation.name}: stays linear on 64000-character @-heavy arguments`, () => {
    const noColon = run(invocation, payload(`pkill -f ${"a@".repeat(32_000)} x:y`), [], "", 2000);
    assert.equal(noColon.status, 2);
    assert.equal(noColon.stdout, "");
    assert.ok(noColon.stderr.includes('…"'), noColon.stderr);

    const withColon = run(invocation, payload(`pkill -f a:b${"@".repeat(32_000)}`), [], "", 2000);
    assert.equal(withColon.status, 2);
    assert.equal(withColon.stdout, "");
    assert.ok(withColon.stderr.includes("<redacted>"), withColon.stderr);
    assert.ok(!withColon.stderr.includes("a:b"), withColon.stderr);
  });
}

void test("allows scoped signals and bounded reads while blocking broad targets and polling", () => {
  const invocation = invocations[0];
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
    assert.equal(run(invocation, payload(command)).status, 0, command);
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
  ])
    assert.equal(run(invocation, payload(command)).status, 2, command);
});

void test("help does not block on stdin", () => {
  for (const invocation of invocations) {
    const result = run(invocation, "", ["--help"]);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout) as { name: string };
    assert.equal(parsed.name, "agent-guard");
  }
});
