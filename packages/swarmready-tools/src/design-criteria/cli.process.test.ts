import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { runCommand } from "../../../../tools/git.ts";

const json = (stdout: string) =>
  JSON.parse(stdout) as {
    schema: number;
    command: string;
    data: { criteria: { id: string }[]; created: boolean };
    error: { code: string };
  };

void test("design-criteria CLI validates designs, Git inputs and edit hooks", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "design-criteria-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const entry = join(import.meta.dirname, "../cli.ts");
  const cli = (args: string[], input?: string) =>
    runCommand(process.execPath, [entry, ...args], cwd, input);
  function run(args: string[], input?: string) {
    const flags = args[0] === "init" ? [] : ["--no-user-config"];
    return cli(["design-criteria", ...args, ...flags], input);
  }
  function git(...args: string[]) {
    const result = runCommand("git", args, cwd);
    assert.equal(result.status, 0, result.stderr);
  }
  const quiet = { status: 0, stdout: "", stderr: "" };
  const schema = json(cli(["help", "design-criteria", "--json"]).stdout).data;
  assert.ok(Buffer.byteLength(JSON.stringify(schema)) < 1024);
  const shown = run(["show", "--id", "agent-friendly", "--json"]);
  assert.equal(shown.stderr, "");
  const envelope = json(shown.stdout);
  assert.equal(envelope.schema, 1);
  assert.equal(envelope.command, "swarmready design-criteria show");
  assert.equal(envelope.data.criteria[0]?.id, "agent-friendly");
  const file = "docs/designs/line\nbreak.md";
  mkdirSync(join(cwd, dirname(file)), { recursive: true });
  const scaffold = run(["scaffold"]).stdout;
  const valid = scaffold.replace(
    /<met, gap, or na> \| <evidence or reason>/gu,
    (_, offset) => "met | Evidence from an automated test at offset " + offset,
  );
  writeFileSync(join(cwd, file), valid);
  assert.deepEqual(run(["check", file]), quiet);
  assert.deepEqual(run(["check", "--stdin", "--filename", file], valid), quiet);
  const invalid = run(["check", "--stdin"], scaffold);
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, "");
  assert.equal(invalid.stderr.trimEnd().split("\n").length, 11);
  assert.match(invalid.stderr.trimEnd(), /\naction: [^\n]+$/u);
  const missing = run(["check", "--staged", "--stdin"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /DESIGN_CRITERIA_USAGE[^\n]*\naction:/u);
  for (const flags of [
    ["show", "--id", "agent-friendly", "--id", "no-friction"],
    ["show", "--config", "one.json", "--config", "two.json"],
    ["check", "--changed-from", "HEAD", "--changed-from", "HEAD"],
    ["check", "--stdin", "--stdin"],
    ["show", "--id", "", "--id", "agent-friendly"],
  ]) {
    const result = run(flags, "");
    assert.equal(result.status, 2);
    assert.match(result.stderr, /DESIGN_CRITERIA_USAGE[^\n]*\naction:/u);
  }
  const config = run(["show", "--config", "missing.json", "--json"]);
  assert.equal(config.status, 2);
  assert.equal(config.stderr, "");
  assert.equal(json(config.stdout).error.code, "DESIGN_CRITERIA_CONFIG");
  assert.equal(run(["scaffold", "--missing", file]).stdout, "");
  const configPath = join(cwd, ".swarmready/design-criteria.json");
  assert.equal(json(run(["init", "--json"]).stdout).data.created, true);
  writeFileSync(configPath, '{"schemaVersion":1,"hookPaths":["draft.md"]}');
  assert.equal(json(run(["init", "--json"]).stdout).data.created, false);
  git("init", "--quiet");
  git("add", "--", file);
  git("config", "user.name", "Tester");
  git("config", "user.email", "test@example");
  git("commit", "--quiet", "-m", "fixture");
  writeFileSync(join(cwd, "notes.md"), "notes");
  git("add", "notes.md");
  assert.deepEqual(run(["check", "--changed-from", "HEAD"]), quiet);
  writeFileSync(join(cwd, file), "Incomplete");
  assert.equal(run(["check", "--changed-from", "HEAD"]).status, 1);
  assert.deepEqual(run(["check", "--staged"]), quiet);
  git("add", "--", file);
  writeFileSync(join(cwd, file), valid);
  assert.equal(run(["check", "--staged"]).status, 1);
  writeFileSync(join(cwd, file), Buffer.concat([Buffer.from(valid), Buffer.from([0x80, 0xff])]));
  git("add", "--", file);
  const badEncoding = run(["check", "--staged"]);
  assert.equal(badEncoding.status, 2);
  assert.match(badEncoding.stderr, /DESIGN_CRITERIA_USAGE[^\n]*\naction:/u);
  writeFileSync(join(cwd, file), valid);
  writeFileSync(join(cwd, "draft.md"), "Incomplete");
  const event = { hook_event_name: "PostToolUse", tool_name: "MultiEdit" };
  assert.deepEqual(run(["hook"], JSON.stringify({ ...event, path: "notes.md" })), quiet);
  assert.deepEqual(
    run(["hook"], JSON.stringify({ ...event, tool_input: { file_path: file } })),
    quiet,
  );
  const payload = JSON.stringify({ ...event, file_path: "draft.md" });
  const blocked = run(["hook"], payload);
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr.trimEnd(), /\naction: [^\n]+$/u);
  const advisory = run(["hook", "--advisory", "--json"], payload);
  assert.equal(advisory.status, 0);
  assert.equal(advisory.stderr, "");
  assert.equal(json(advisory.stdout).error.code, "DESIGN_CRITERIA_INCOMPLETE");
  const externalDir = mkdtempSync(join(tmpdir(), "design-criteria-external-"));
  t.after(() => rmSync(externalDir, { recursive: true, force: true }));
  const external = join(externalDir, "draft.md");
  writeFileSync(external, "Incomplete");
  const externalEvent = JSON.stringify({ ...event, path: external });
  const relativeOnly = { schemaVersion: 1, designPaths: ["**/*.md"] };
  writeFileSync(configPath, JSON.stringify(relativeOnly));
  assert.deepEqual(run(["hook", "--repo-dir", cwd], externalEvent), quiet);
  writeFileSync(configPath, JSON.stringify({ ...relativeOnly, hookPaths: [external] }));
  assert.equal(run(["hook", "--repo-dir", cwd], externalEvent).status, 2);

  for (const target of ["missing.md", "notes.md", null]) {
    rmSync(configPath, { recursive: true });
    if (target === null) mkdirSync(configPath);
    else symlinkSync(join(cwd, target), configPath);
    const result = run(["init"]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /DESIGN_CRITERIA_CONFIG[^\n]*\naction:/u);
  }
});
