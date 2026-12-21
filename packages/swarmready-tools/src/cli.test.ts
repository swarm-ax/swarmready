import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runCommand } from "../../../tools/git.ts";
import { pruneEntry } from "./evidence/prune-entry.ts";
import { gitContext, spawnGitSync, ToolError } from "./shared/index.ts";
import { envelope, sanitizeLegacyLine, sanitizeLine, toolError } from "./shared/output.ts";
import { codes } from "./tools/evidence.ts";

function cli(...args: string[]) {
  return runCommand(process.execPath, ["cli.ts", ...args], import.meta.dirname);
}

function run(entry: string, ...args: string[]) {
  const result = runCommand(process.execPath, [entry, ...args], import.meta.dirname);
  return [result.status, result.stdout, result.stderr];
}

void test("tool help and compact schema agree", () => {
  const schema = cli("schema");
  assert.equal(schema.status, 0, schema.stderr);
  const { tools } = JSON.parse(schema.stdout) as { tools: { name: string }[] };
  assert.ok(tools.length > 0);
  for (const tool of tools) {
    assert.ok(Buffer.byteLength(JSON.stringify(tool)) < 1024);
    const help = cli("help", tool.name, "--json");
    assert.equal(help.status, 0, help.stderr);
    assert.deepEqual(JSON.parse(help.stdout), {
      schema: 1,
      ok: true,
      command: "swarmready help " + tool.name,
      warnings: [],
      data: tool,
      error: null,
    });
  }
});

void test("failure is one human line or an actionable JSON envelope", () => {
  const human = cli("unknown\n\u001b[31mtool");
  assert.equal(human.status, 2);
  assert.equal(human.stdout, "");
  assert.match(
    human.stderr,
    /^USAGE Unknown tool unknown tool\. List the tools with swarmready schema\.\n$/u,
  );
  const result = cli("evidence", "put", "--json");
  assert.equal(result.status, 2);
  assert.equal(result.stderr, "");
  const { command, error } = JSON.parse(result.stdout) as {
    command: string;
    error: { code: string; nextAction: string };
  };
  assert.equal(command, "swarmready evidence put");
  assert.equal(error.code, "EVIDENCE_USAGE");
  assert.match(error.nextAction, /swarmready help evidence/u);
});

// The closed error codes that docs/evidence-store.md promises.
const contract = readFileSync(join(import.meta.dirname, "../../../docs/evidence-store.md"), "utf8");
const evidenceCodes = new Set(
  Array.from(
    /export type EvidenceErrorCode =([^;]+);/u.exec(contract)?.[1]?.matchAll(/"(\w+)"/gu) ?? [],
    (match) => match[1],
  ),
);

void test("the evidence CLI reports every shared runtime code as a closed evidence code", () => {
  const dir = join(import.meta.dirname, "shared");
  const thrown = new Set(["COMMAND_FAILED"]);
  for (const file of readdirSync(dir).filter((name) => !name.endsWith(".test.ts")))
    for (const match of readFileSync(join(dir, file), "utf8").matchAll(
      /new ToolError\(\s*"(\w+)"/gu,
    ))
      thrown.add(match[1] ?? "");
  assert.ok(thrown.has("LOCK_BUSY") && thrown.has("EVIDENCE_IN_PROGRESS"));
  assert.ok(evidenceCodes.has("EVIDENCE_IO") && evidenceCodes.has("EVIDENCE_LOCK_TIMEOUT"));
  for (const code of thrown) {
    const mapped = toolError(new ToolError(code, "message", "next"), codes);
    assert.ok(evidenceCodes.has(mapped.code), code + " maps to " + mapped.code);
    assert.deepEqual([mapped.message, mapped.nextAction], ["message", "next"]);
  }
  assert.equal(
    toolError(new ToolError("LOCK_BUSY", "m", "n"), codes).code,
    "EVIDENCE_LOCK_TIMEOUT",
  );
  const unexpected = toolError(new TypeError("broken"), codes);
  assert.deepEqual([unexpected.code, unexpected.message], ["EVIDENCE_IO", "broken"]);
  assert.match(unexpected.nextAction, /issues\/new/u);
});

void test("Git metadata resolves the worktree and absolute common directory", () => {
  const context = gitContext(import.meta.dirname);
  assert.match(context.commonDir, /^\//u);
  assert.match(context.head, /^[a-f0-9]{40,64}$/u);
  assert.ok(import.meta.dirname.startsWith(context.topLevel + "/"));
});

void test("aliases run their tool through a dedicated entry or a registered link name", (t) => {
  for (const args of [["--help"], ["--help", "--json"], ["put", "--json"]])
    assert.deepEqual(run("aliases/evidence.ts", ...args), run("cli.ts", "evidence", ...args));
  // Native binaries see the link name; an unregistered suffix is not an alias.
  const dir = mkdtempSync(join(tmpdir(), "alias-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["swarmready-evidence", "swarmready-linux-x64"])
    symlinkSync(join(import.meta.dirname, "cli.ts"), join(dir, name));
  assert.deepEqual(
    run(join(dir, "swarmready-evidence"), "--help", "--json"),
    run("cli.ts", "evidence", "--help", "--json"),
  );
  assert.deepEqual(run(join(dir, "swarmready-linux-x64"), "--help"), run("cli.ts", "--help"));
});

void test("detached maintenance uses the native executable or the package bin", () => {
  assert.deepEqual(pruneEntry("scriptc", "/bin/swarmready"), ["/bin/swarmready"]);
  assert.deepEqual(pruneEntry("node", "/bin/node"), [
    "/bin/node",
    join(import.meta.dirname, "cli.js"),
  ]);
});

void test("short -h flag matches --help for listing, tools, json, and aliases", () => {
  assert.deepEqual(cli("-h").stdout, cli("--help").stdout);
  assert.equal(cli("-h").status, 0);
  assert.equal(cli("-h").stderr, "");
  assert.deepEqual(run("cli.ts", "evidence", "-h"), run("cli.ts", "evidence", "--help"));
  assert.deepEqual(
    run("cli.ts", "evidence", "-h", "--json"),
    run("cli.ts", "evidence", "--help", "--json"),
  );
  assert.deepEqual(run("cli.ts", "worktree", "-h"), run("cli.ts", "worktree", "--help"));
  assert.deepEqual(run("aliases/evidence.ts", "-h"), run("cli.ts", "evidence", "--help"));

  // -h as an option value and --help after -- must never be intercepted as help.
  const evidenceBranch = cli(
    "evidence",
    "list",
    "--repo",
    "fixture/fixture",
    "--branch",
    "-h",
    "--json",
  );
  assert.equal(evidenceBranch.status, 0, evidenceBranch.stderr);
  assert.equal(
    (JSON.parse(evidenceBranch.stdout) as { command: string }).command,
    "swarmready evidence list",
  );
  const worktreeDir = cli("worktree", "inventory", "--repo-dir", "-h", "--json");
  assert.equal(worktreeDir.status, 1, worktreeDir.stderr);
  const worktreeJson = JSON.parse(worktreeDir.stdout) as {
    command: string;
    error: { code: string };
  };
  assert.equal(worktreeJson.command, "swarmready worktree inventory");
  assert.equal(worktreeJson.error.code, "WORKTREE_DISCOVERY");
  const afterDoubleDash = cli("evidence", "--", "--help", "--json");
  assert.equal(afterDoubleDash.status, 2, afterDoubleDash.stderr);
  assert.equal(
    (JSON.parse(afterDoubleDash.stdout) as { command: string }).command,
    "swarmready evidence",
  );
});

function runToolResult(
  argv: string[],
  build: string,
): { status: number | null; stdout: string; stderr: string } {
  const source = [
    'const { registry } = await import(new URL("./registry.generated.ts", process.argv[1]));',
    'const { ToolResult, ToolError } = await import(new URL("./shared/output.ts", process.argv[1]));',
    'const { main } = await import(new URL("./main.ts", process.argv[1]));',
    'const target = registry.find((t) => t.schema.name === "evidence");',
    `target.run = () => (${build});`,
    `await main(${JSON.stringify(argv)});`,
  ].join("\n");
  return runCommand(process.execPath, ["-e", source, import.meta.url], import.meta.dirname);
}

void test("ToolResult optional fields preserve legacy human output and standard JSON envelopes", () => {
  // null human emits zero bytes in human mode, standard v1 envelope with --json.
  const silentNull = runToolResult(["evidence"], "new ToolResult({ verdict: 'allow' }, null)");
  assert.deepEqual([silentNull.status, silentNull.stdout, silentNull.stderr], [0, "", ""]);
  const silentNullJson = runToolResult(
    ["evidence", "--json"],
    "new ToolResult({ verdict: 'allow' }, null)",
  );
  assert.equal(silentNullJson.status, 0);
  assert.equal(silentNullJson.stderr, "");
  assert.deepEqual(JSON.parse(silentNullJson.stdout), {
    schema: 1,
    ok: true,
    command: "swarmready evidence",
    data: { verdict: "allow" },
    warnings: [],
    error: null,
  });

  // empty string with silent: true emits zero bytes; without silent keeps newline.
  const silentEmpty = runToolResult(
    ["evidence"],
    "new ToolResult({ ok: true }, '', null, [], { silent: true })",
  );
  assert.deepEqual([silentEmpty.status, silentEmpty.stdout, silentEmpty.stderr], [0, "", ""]);
  const loudEmpty = runToolResult(["evidence"], "new ToolResult({ ok: true }, '')");
  assert.deepEqual([loudEmpty.status, loudEmpty.stdout, loudEmpty.stderr], [0, "\n", ""]);
  const silentText = runToolResult(
    ["evidence"],
    "new ToolResult({ ok: true }, 'ignored', null, [], { silent: true })",
  );
  assert.deepEqual([silentText.status, silentText.stdout, silentText.stderr], [0, "", ""]);

  // stderr alongside stdout with exit 0 (ci-classify contract) vs --json envelope.
  const dual = runToolResult(
    ["evidence"],
    "new ToolResult({ summary: 'done' }, '{\"summary\":\"done\"}', null, [], { stderr: ['done\\nline'] })",
  );
  assert.deepEqual(
    [dual.status, dual.stdout, dual.stderr],
    [0, '{"summary":"done"}\n', "done line\n"],
  );
  const dualJson = runToolResult(
    ["evidence", "--json"],
    "new ToolResult({ summary: 'done' }, '{\"summary\":\"done\"}', null, [], { stderr: ['done'] })",
  );
  assert.equal(dualJson.status, 0);
  assert.equal(dualJson.stderr, "");
  assert.equal((JSON.parse(dualJson.stdout) as { ok: boolean }).ok, true);

  // Explicit exitCode 1 with error: null (hotspots --blocking contract) vs --json envelope.
  const blocking = runToolResult(
    ["evidence"],
    "new ToolResult({ findings: ['a'] }, 'line1\\nline2', null, [], { exitCode: 1 })",
  );
  assert.deepEqual([blocking.status, blocking.stdout, blocking.stderr], [1, "line1\nline2\n", ""]);
  const blockingJson = runToolResult(
    ["evidence", "--json"],
    "new ToolResult({ findings: ['a'] }, 'line1\\nline2', null, [], { exitCode: 1 })",
  );
  assert.equal(blockingJson.status, 0);
  assert.equal(blockingJson.stderr, "");
  assert.equal((JSON.parse(blockingJson.stdout) as { ok: boolean }).ok, true);

  // Dual stdout + stderr with error and exitCode 1 (config-ratchet contract).
  const ratchet = runToolResult(
    ["evidence"],
    "new ToolResult({ regressed: 1 }, 'applied', new ToolError('RATCHET_FAIL', 'Regressed.', 'Fix.'), [], { stderr: ['reg1', 'reg2'], exitCode: 1 })",
  );
  assert.deepEqual(
    [ratchet.status, ratchet.stdout, ratchet.stderr],
    [1, "applied\n", "reg1\nreg2\n"],
  );
  const ratchetJson = runToolResult(
    ["evidence", "--json"],
    "new ToolResult({ regressed: 1 }, 'applied', new ToolError('RATCHET_FAIL', 'Regressed.', 'Fix.'), [], { stderr: ['reg1', 'reg2'], exitCode: 1 })",
  );
  assert.equal(ratchetJson.status, 1);
  assert.equal(ratchetJson.stderr, "");
  assert.equal((JSON.parse(ratchetJson.stdout) as { ok: boolean }).ok, false);

  // rawHumanError emits raw message without code or nextAction (agent-guard contract).
  const rawErr = runToolResult(
    ["evidence"],
    "new ToolResult({ verdict: 'block' }, null, new ToolError('AGENT_GUARD_BLOCKED', 'Blocked command.', 'Use safe form.'), [], { exitCode: 2, rawHumanError: true })",
  );
  assert.deepEqual([rawErr.status, rawErr.stdout, rawErr.stderr], [2, "", "Blocked command.\n"]);
  const rawErrJson = runToolResult(
    ["evidence", "--json"],
    "new ToolResult({ verdict: 'block' }, null, new ToolError('AGENT_GUARD_BLOCKED', 'Blocked command.', 'Use safe form.'), [], { exitCode: 2, rawHumanError: true })",
  );
  assert.equal(rawErrJson.status, 1);
  assert.equal(rawErrJson.stderr, "");
  assert.deepEqual(JSON.parse(rawErrJson.stdout), {
    schema: 1,
    ok: false,
    command: "swarmready evidence",
    data: { verdict: "block" },
    warnings: [],
    error: {
      code: "AGENT_GUARD_BLOCKED",
      message: "Blocked command.",
      nextAction: "Use safe form.",
    },
  });

  // Default error without rawHumanError keeps code + message + nextAction.
  const stdErr = runToolResult(
    ["evidence"],
    "new ToolResult({ ok: false }, 'ignored', new ToolError('SOME_FAIL', 'Failed.', 'Retry.'))",
  );
  assert.deepEqual(
    [stdErr.status, stdErr.stdout, stdErr.stderr],
    [1, "", "SOME_FAIL Failed. Retry.\n"],
  );

  // rawHumanError and stderr[] redact URL userinfo and neutralize control chars.
  const dirty =
    "fail http://user:s3cret@localhost/path \x07bel \x08bs \r\nline \u2028sep \u2029para";
  for (const [label, build] of [
    [
      "rawHumanError",
      `new ToolResult({ verdict: 'block' }, null, new ToolError('AGENT_GUARD_BLOCKED', ${JSON.stringify(dirty)}, 'Next.'), [], { exitCode: 2, rawHumanError: true })`,
    ],
    [
      "stderr[]",
      `new ToolResult({ ok: false }, null, null, [], { stderr: [${JSON.stringify(dirty)}] })`,
    ],
  ] as const) {
    const res = runToolResult(["evidence"], build);
    assert.equal(res.stdout, "", label);
    assert.ok(res.stderr.endsWith("\n"), label);
    assert.equal(res.stderr.slice(0, -1).includes("\n"), false, label);
    assert.ok(!res.stderr.includes("s3cret"), label + " leaked userinfo: " + res.stderr);
    assert.ok(res.stderr.includes("<redacted-url>"), label + " missing redaction marker");
    for (const ch of ["\x07", "\x08", "\r", "\u2028", "\u2029"]) {
      assert.ok(!res.stderr.includes(ch), label + " leaked control char");
    }
  }

  // Existing sanitizeLine matches origin/main: strips VT codes and collapses CR/LF,
  // preserving literal \t, \u2028, and \u2029 (e.g. repo\t@fixture, evidence extract paths).
  assert.equal(sanitizeLine("repo\t@fixture\r\n\u001b[31mnext"), "repo\t@fixture next");
  assert.equal(sanitizeLine("/tmp/a\tb\u2028c\u2029d"), "/tmp/a\tb\u2028c\u2029d");

  const existingHuman = runToolResult(
    ["evidence"],
    "new ToolResult({ ok: true }, '/tmp/a\\tb\\u2028c\\u2029d', null, [{ code: 'W', message: 'repo\\t@fixture' }])",
  );
  assert.deepEqual(
    [existingHuman.status, existingHuman.stdout, existingHuman.stderr],
    [0, "/tmp/a\tb\u2028c\u2029d\n", "W repo\t@fixture\n"],
  );
  const existingErr = runToolResult(
    ["evidence"],
    "new ToolResult({ ok: false }, null, new ToolError('WORKTREE_ERR', 'Check repo\\t@fixture', 'Run git -C repo\\t@fixture status'))",
  );
  assert.deepEqual(
    [existingErr.status, existingErr.stdout, existingErr.stderr],
    [1, "", "WORKTREE_ERR Check repo\t@fixture Run git -C repo\t@fixture status\n"],
  );

  // Control char inside URL authority still triggers full redaction fallback.
  const ctrlUrl = sanitizeLegacyLine("http://user:s3cret\x07@localhost/path");
  assert.ok(!ctrlUrl.includes("s3cret"), ctrlUrl);
  assert.equal(ctrlUrl, "<redacted>");

  // v1 JSON envelope always preserves the "data" key when data is undefined.
  const undefEnvelope = JSON.parse(JSON.stringify(envelope("swarmready test", undefined))) as {
    data: unknown;
  };
  assert.equal(Object.hasOwn(undefEnvelope, "data"), true);
  assert.equal(undefEnvelope.data, null);
});

void test("spawnGitSync runs git, forwards stdin, reports non-zero status, and surfaces missing binary", () => {
  const versionDefault = spawnGitSync(["--version"]);
  assert.equal(versionDefault.status, 0);
  assert.equal(versionDefault.errorCode, undefined);
  assert.match(versionDefault.stdout, /^git version /u);

  const versionTimeout = spawnGitSync(["--version"], { timeout: 5000 });
  assert.equal(versionTimeout.status, 0);
  assert.equal(versionTimeout.errorCode, undefined);

  const versionMaxBuffer = spawnGitSync(["--version"], { maxBuffer: 1024 * 1024 });
  assert.equal(versionMaxBuffer.status, 0);
  assert.equal(versionMaxBuffer.errorCode, undefined);

  const versionExplicitUndefined = spawnGitSync(["--version"], {
    cwd: undefined,
    input: undefined,
    maxBuffer: undefined,
    timeout: undefined,
  });
  assert.equal(versionExplicitUndefined.status, 0);
  assert.equal(versionExplicitUndefined.errorCode, undefined);

  const ok = spawnGitSync(["rev-parse", "--is-inside-work-tree"], { cwd: import.meta.dirname });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.trim(), "true");
  assert.equal(ok.errorCode, undefined);

  const hashed = spawnGitSync(["hash-object", "--stdin"], {
    cwd: import.meta.dirname,
    input: "hello\n",
  });
  assert.equal(hashed.status, 0);
  assert.equal(hashed.stdout.trim(), "ce013625030ba8dba906f756967f9e9ca394464a");

  const missingRef = spawnGitSync(["rev-parse", "--verify", "refs/heads/__definitely_missing__"], {
    cwd: import.meta.dirname,
  });
  assert.notEqual(missingRef.status, 0);
  assert.equal(missingRef.errorCode, undefined);
  assert.ok(missingRef.stderr.length > 0);

  const noGit = spawnGitSync(["--version"], {
    env: {
      PATH: "",
      AGENT_EVIDENCE_ROOT_WITHIN: process.env.AGENT_EVIDENCE_ROOT_WITHIN ?? tmpdir(),
    },
  });
  assert.equal(noGit.status, null);
  assert.equal(noGit.errorCode, "ENOENT");
  assert.equal(noGit.stdout, "");
  assert.equal(noGit.stderr, "");
});
