import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runCommand } from "../../../../tools/git.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const alias = fileURLToPath(new URL("../aliases/ci-classify.ts", import.meta.url));

const invocations = [
  { name: "multicall", entry: cli, prefix: ["ci-classify"] },
  { name: "alias", entry: alias, prefix: [] },
] as const;

const usage = "Usage: swarmready-ci-classify [--complete] [--signatures FILE.json] JOB.log ...";

const infrastructure = {
  classification: "infrastructure",
  complete: true,
  signatures: ["npm-connection"],
  testIds: [],
  summary: "CI failure: infrastructure (1 matching signatures, 0 test IDs).",
};

const intermittent = {
  classification: "intermittent-test",
  complete: true,
  signatures: ["flaky-retry"],
  testIds: ["tests/cart.test.ts::loads-cart"],
  summary: "CI failure: intermittent-test (1 matching signatures, 1 test IDs).",
};

async function fixture(t: TestContext): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "swarmready-tools-ci-classify-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(
    join(cwd, "npm.log"),
    "##[group]Run npm ci\n##[endgroup]\nnpm error code ECONNRESET\n##[error]Process completed with exit code 1.\n",
  );
  await writeFile(
    join(cwd, "flaky.log"),
    "##[group]Run pnpm test\n##[endgroup]\n(retry) [flaky] tests/cart.test.ts::loads-cart passed on retry\n##[error]Process completed with exit code 1.\n",
  );
  await writeFile(
    join(cwd, "signatures.json"),
    JSON.stringify([
      {
        id: "flaky-retry",
        classification: "intermittent-test",
        pattern: String.raw`^(\(retry\)) [[(]flaky[\])] (?<=\] )(?<testId>\S+) passed on retry$`,
      },
    ]),
  );
  await writeFile(join(cwd, "invalid.json"), JSON.stringify({ id: "x" }));
  await writeFile(join(cwd, "binary.log"), Buffer.from([0xff, 0xfe, 0x0a]));
  return cwd;
}

function envelope(data: unknown, error: unknown = null) {
  return {
    schema: 1,
    ok: error === null,
    command: "swarmready ci-classify",
    data,
    warnings: [],
    error,
  };
}

await test("ci-classify writes the raw result and summary, or a v1 envelope with --json", async (t) => {
  const cwd = await fixture(t);
  for (const invocation of invocations) {
    const check = (args: string[]) =>
      runCommand(process.execPath, [invocation.entry, ...invocation.prefix, ...args], cwd);

    const human = check(["--complete", "npm.log"]);
    assert.equal(human.status, 0, `${invocation.name}: ${human.stderr}`);
    assert.equal(human.stdout, JSON.stringify(infrastructure) + "\n");
    assert.equal(human.stderr, infrastructure.summary + "\n");

    const json = check(["--complete", "npm.log", "--json"]);
    assert.equal(json.status, 0, `${invocation.name}: ${json.stderr}`);
    assert.equal(json.stderr, "");
    assert.deepEqual(JSON.parse(json.stdout), envelope(infrastructure));

    const custom = check(["--complete", "--signatures", "signatures.json", "flaky.log"]);
    assert.equal(custom.status, 0, `${invocation.name}: ${custom.stderr}`);
    assert.deepEqual(JSON.parse(custom.stdout), intermittent);
    assert.equal(custom.stderr, intermittent.summary + "\n");
    const customJson = check([
      "--json",
      "--complete",
      "--signatures",
      "signatures.json",
      "flaky.log",
    ]);
    assert.deepEqual(
      [customJson.status, customJson.stderr, JSON.parse(customJson.stdout)],
      [0, "", envelope(intermittent)],
    );

    // Without --complete, or with an unreadable or invalid UTF-8 log, the sample is incomplete.
    for (const args of [
      ["npm.log"],
      ["--complete", "npm.log", "missing.log"],
      ["--complete", "binary.log"],
    ]) {
      const partial = check(args);
      assert.equal(partial.status, 0, `${invocation.name} ${args.join(" ")}: ${partial.stderr}`);
      assert.deepEqual(JSON.parse(partial.stdout), {
        classification: "functional-defect",
        complete: false,
        signatures: [],
        testIds: [],
        summary: "CI failure: functional-defect (incomplete sample, 0 test IDs).",
      });
    }
  }
});

await test("ci-classify reports errors as one stderr line, or a v1 error envelope with --json", async (t) => {
  const cwd = await fixture(t);
  const failures = [
    {
      args: ["--bogus", "npm.log"],
      code: "CI_CLASSIFY_USAGE",
      line: /^Unknown option '--bogus'\. [^\n]*\. Usage: swarmready-ci-classify [^\n]*\n$/u,
    },
    {
      args: ["--signatures", "absent.json", "npm.log"],
      code: "CI_CLASSIFY_CONFIG",
      line: /^Cannot read absent\.json: ENOENT[^\n]* Usage: swarmready-ci-classify [^\n]*\n$/u,
    },
    {
      args: ["--signatures", "invalid.json", "npm.log"],
      code: "CI_CLASSIFY_CONFIG",
      line: /^Provide a JSON array of CI recovery signatures\. Usage: swarmready-ci-classify [^\n]*\n$/u,
    },
  ];
  for (const invocation of invocations) {
    const check = (args: string[]) =>
      runCommand(process.execPath, [invocation.entry, ...invocation.prefix, ...args], cwd);
    for (const { args, code, line } of failures) {
      const human = check(args);
      assert.equal(human.status, 1, `${invocation.name} ${args.join(" ")}: ${human.stderr}`);
      assert.equal(human.stdout, "");
      assert.match(human.stderr, line);

      const json = check([...args, "--json"]);
      assert.equal(json.status, 2, `${invocation.name} ${args.join(" ")}: ${json.stderr}`);
      assert.equal(json.stderr, "");
      const parsed = JSON.parse(json.stdout) as ReturnType<typeof envelope>;
      assert.deepEqual({ ...parsed, error: null }, { ...envelope(null), ok: false });
      assert.deepEqual(Object.keys(parsed.error as object), ["code", "message", "nextAction"]);
      assert.equal((parsed.error as { code: string }).code, code);
      assert.equal((parsed.error as { nextAction: string }).nextAction, usage);
    }
  }
});

await test("ci-classify redacts URL userinfo and strips terminal controls from error details", async (t) => {
  const cwd = await fixture(t);
  const secret = "s3cret";
  const cases = [
    {
      path: "https://user:s3cret@host/sig.json",
      message: /^Cannot read <redacted-url> ENOENT[^\n]*<redacted-url>\.?$/u,
    },
    {
      path: "\u001b[31mred\u001b[0m-\u0007bell\bback\u2028line\u2029para.json",
      message: /^Cannot read red- bell back line para\.json: ENOENT[^\n]*$/u,
    },
    // A control inside the URL authority hides the userinfo from the URL pattern,
    // so the whole detail is redacted but the usage line survives.
    { path: "http://user:s3cret\u0007@host/sig.json", message: /^<redacted>\.$/u },
  ];
  for (const invocation of invocations) {
    const check = (args: string[]) =>
      runCommand(process.execPath, [invocation.entry, ...invocation.prefix, ...args], cwd);
    for (const { path, message } of cases) {
      const label = `${invocation.name} ${JSON.stringify(path)}`;
      const human = check(["--signatures", path, "npm.log"]);
      assert.equal(human.status, 1, `${label}: ${human.stderr}`);
      assert.equal(human.stdout, "");
      assert.ok(human.stderr.endsWith(" " + usage + "\n"), `${label}: ${human.stderr}`);
      assert.equal(human.stderr.split("\n").length, 2, `${label}: ${human.stderr}`);
      assert.doesNotMatch(human.stderr, /[\p{Cc}\u2028\u2029](?!$)/u, label);
      assert.ok(!human.stderr.includes(secret), `${label}: ${human.stderr}`);
      assert.match(human.stderr.slice(0, -(" " + usage + "\n").length), message, label);

      const json = check(["--signatures", path, "npm.log", "--json"]);
      assert.equal(json.status, 2, `${label}: ${json.stderr}`);
      assert.equal(json.stderr, "");
      const error = (JSON.parse(json.stdout) as { error: { code: string; message: string } }).error;
      assert.equal(error.code, "CI_CLASSIFY_CONFIG");
      assert.match(error.message, message, label);
      assert.doesNotMatch(error.message, /[\p{Cc}\u2028\u2029]/u, label);
      assert.ok(!error.message.includes(secret), `${label}: ${error.message}`);
    }
  }
});

await test("ci-classify help names the tool and its flags", async (t) => {
  const cwd = await fixture(t);
  for (const invocation of invocations) {
    const help = runCommand(
      process.execPath,
      [invocation.entry, ...invocation.prefix, "--help", "--json"],
      cwd,
    );
    assert.equal(help.status, 0, help.stderr);
    assert.equal(help.stderr, "");
    const parsed = JSON.parse(help.stdout) as { command: string; data: { name: string } };
    assert.equal(parsed.command, "swarmready help ci-classify");
    assert.equal(parsed.data.name, "ci-classify");
    assert.ok(Buffer.byteLength(JSON.stringify(parsed.data)) < 1024);
  }
});
