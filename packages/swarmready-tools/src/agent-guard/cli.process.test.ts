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
  void test(`${invocation.name}: allows a shell read with silent output`, () => {
    const result = run(invocation, payload("gh pr checks 12"));
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  });

  void test(`${invocation.name}: blocks with one human diagnostic and a replacement command`, () => {
    const result = run(invocation, payload("pkill node; killall node"));
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim().split("\n").length, 1);
    assert.ok(result.stderr.includes("kill <recorded-pid>"));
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

  void test(`${invocation.name}: rejects malformed stdin in human mode`, () => {
    const result = run(invocation, "{");
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim().split("\n").length, 1);
    assert.ok(result.stderr.includes("pass the PreToolUse JSON payload on stdin"));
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
      [
        `pkill -f http://user:s3cret${"a".repeat(80)}@localhost/path`,
        "<redacted-url>",
        ["s3cret", "user:"],
      ],
      ["pkill -f user:p@ss@localhost/path", "<redacted>", ["p@ss", "user:"]],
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

void test("help does not block on stdin", () => {
  for (const invocation of invocations) {
    const result = run(invocation, "", ["--help"]);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout) as { name: string };
    assert.equal(parsed.name, "agent-guard");
  }
});
