import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { childProcess } from "../test/worktree-process.ts";
import { runtimeProbe, runtimeSentinel } from "./runtime.ts";

const cliPath = join(import.meta.dirname, "../cli.ts");
const { spawnSync } = childProcess;
const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
delete env.SWARMREADY_NODE;
delete env.SWARMREADY_PACKAGE_ROOT;
delete env.SWARMREADY_LAUNCHER_NODE;

function nonTmpRoot(): string {
  const state = process.env.XDG_STATE_HOME;
  if (state !== undefined && state !== "" && !state.startsWith("/tmp")) {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    return state;
  }
  const fallback = join(homedir(), ".local", "state");
  mkdirSync(fallback, { recursive: true, mode: 0o700 });
  return fallback;
}

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "retire-")));
  const stateHome = realpathSync(mkdtempSync(join(nonTmpRoot(), "retire-state-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  });
  const childEnv: NodeJS.ProcessEnv = { ...env, XDG_STATE_HOME: stateHome };
  const repo = join(root, "repo a");
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { env: childEnv, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q", "-b", "main", repo);
  git(
    "-C",
    repo,
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@localhost",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "i",
  );
  git("-C", repo, "worktree", "add", "-q", "--detach", join(root, "topic"));
  return { root, repo, childEnv };
}

type Envelope = {
  ok: boolean;
  data: { reason: string; next: string; verdict: string; message: string }[];
  error: { code: string; message: string; nextAction: string } | null;
};
function cli(childEnv: NodeJS.ProcessEnv, preloads: string[], ...args: string[]) {
  const imports = preloads.flatMap((name) => [
    "--import",
    new URL("../test/" + name + ".ts", import.meta.url).href,
  ]);
  const result = spawnSync(process.execPath, [...imports, cliPath, "worktree", ...args], {
    env: childEnv,
    encoding: "utf8",
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}
const parse = (stdout: string) => JSON.parse(stdout) as Envelope;

void test("unconfigured missing path keeps exit zero on preview and apply", (t) => {
  const { repo, root, childEnv } = fixture(t);
  for (const flags of [[], ["--apply"]]) {
    const result = cli(
      childEnv,
      ["idle-process"],
      "retire",
      "--repo-dir",
      repo,
      ...flags,
      "--path",
      join(root, "missing"),
      "--json",
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const envelope = parse(result.stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.error, null);
    assert.deepEqual(
      envelope.data.map((row) => row.reason),
      ["registration-missing"],
    );
  }
});

void test("retire on Linux Node.js previews read-only by default and keeps with missing policy", (t) => {
  const { repo, root, childEnv } = fixture(t);
  const result = cli(childEnv, ["idle-process"], "retire", "--repo-dir", repo, "--json");
  assert.equal(result.status, 0, result.stderr);
  const envelope = parse(result.stdout);
  assert.equal(envelope.ok, true);
  assert.equal(envelope.error, null);
  assert.equal(envelope.data.length, 2);
  for (const row of envelope.data) assert.equal(row.verdict, "keep");
  const inventory = cli(childEnv, ["idle-process"], "inventory", "--repo-dir", repo, "--json");
  assert.equal(inventory.status, 0, inventory.stderr);
  assert.equal(parse(inventory.stdout).data.length, 2);
  assert.ok(realpathSync(join(root, "topic")));
  const usage = cli(childEnv, [], "retire", "--apply");
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /^WORKTREE_USAGE /u);
  const human = cli(childEnv, ["idle-process"], "retire", "--repo-dir", repo);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /^keep /u);
  const strict = cli(
    childEnv,
    ["idle-process"],
    "retire",
    "--repo-dir",
    repo,
    "--process-visibility",
    "strict",
    "--json",
  );
  assert.equal(strict.status, 0, strict.stderr);
  assert.deepEqual(parse(strict.stdout), envelope);

  const scoped = cli(
    childEnv,
    [],
    "retire",
    "--repo-dir",
    repo,
    "--process-visibility",
    "same-uid-visible",
    "--user-config",
    join(root, "missing.json"),
    "--json",
  );
  assert.equal(scoped.status, 2, scoped.stderr);
  assert.equal(parse(scoped.stdout).error?.code, "WORKTREE_USAGE");
  assert.match(parse(scoped.stdout).error?.nextAction ?? "", /--process-visibility strict/u);
  const invalid = cli(childEnv, [], "retire", "--process-visibility", "--help", "--json");
  assert.equal(invalid.status, 2, invalid.stderr);
  assert.equal(parse(invalid.stdout).error?.code, "WORKTREE_USAGE");
});

void test("macOS retire keeps with platform-unsupported and inventory still works", (t) => {
  const { root, repo, childEnv } = fixture(t);
  const config = join(root, "owner.json");
  writeFileSync(
    config,
    JSON.stringify({
      retire: "auto",
      autoRetireEnabled: true,
      darwinProcessVisibility: "same-uid-visible",
    }),
    { mode: 0o600 },
  );
  for (const preloads of [["darwin-platform"], ["darwin-platform", "bun-runtime"]]) {
    const result = cli(childEnv, preloads, "retire", "--repo-dir", repo, "--path", "/x", "--json");
    assert.equal(result.status, 1, result.stderr);
    const [row] = parse(result.stdout).data;
    assert.equal(row?.reason, "platform-unsupported");
    // The next command is inventory, and it runs on macOS.
    assert.equal(row.next, "swarmready worktree inventory --repo-dir '" + repo + "' --json");
    const optedIn = cli(
      childEnv,
      preloads,
      "retire",
      "--repo-dir",
      repo,
      "--mode",
      "auto",
      "--process-visibility",
      "same-uid-visible",
      "--user-config",
      config,
      "--json",
    );
    assert.equal(optedIn.status, result.status, optedIn.stderr);
    assert.deepEqual(parse(optedIn.stdout), parse(result.stdout));
    const inventory = cli(
      childEnv,
      [...preloads, "idle-process"],
      "inventory",
      "--repo-dir",
      repo,
      "--json",
    );
    assert.equal(inventory.status, 0, inventory.stderr);
    const rows = parse(inventory.stdout).data;
    assert.equal(rows.length, 2);
    for (const entry of rows) assert.equal(entry.verdict, "keep");
  }
});

void test("runtime-unsupported names the script and its next command advances", (t) => {
  const { repo, childEnv } = fixture(t);
  const result = cli(childEnv, ["bun-runtime"], "retire", "--repo-dir", repo, "--json");
  assert.equal(result.status, 1, result.stderr);
  const [row] = parse(result.stdout).data;
  assert.equal(row?.reason, "runtime-unsupported");
  assert.ok(row.message.includes("found Bun 1.4.3 at " + process.execPath + "."), row.message);
  assert.ok(row.next.includes(cliPath), row.next);
  // Without SWARMREADY_NODE the shell names what is missing instead of looping.
  const unset = spawnSync("/bin/sh", ["-c", row.next], { env: childEnv, encoding: "utf8" });
  assert.notEqual(unset.status, 0);
  assert.match(unset.stderr, /SWARMREADY_NODE: Node\.js 22\.17\.0 or later/u);
  // With a supported Node.js it reaches the Linux retire path (bulk preview with missing policy).
  const advanced = spawnSync("/bin/sh", ["-c", row.next], {
    env: { ...childEnv, SWARMREADY_NODE: process.execPath },
    encoding: "utf8",
  });
  assert.equal(advanced.status, 0, advanced.stderr);
  assert.equal(parse(advanced.stdout).data[0]?.verdict, "keep");
  assert.equal(parse(advanced.stdout).data[0]?.reason, "primary-checkout");
});

void test("a real Node.js prints the probe sentinel through a pipe", () => {
  const result = spawnSync(process.execPath, ["-e", runtimeProbe], { env, encoding: "utf8" });
  assert.deepEqual([result.status, result.stdout], [0, runtimeSentinel]);
  // Bun behind a node name prints its version and exits 1 instead.
  const bun = spawnSync(
    process.execPath,
    ["--import", new URL("../test/bun-runtime.ts", import.meta.url).href, "-e", runtimeProbe],
    { env, encoding: "utf8" },
  );
  assert.deepEqual([bun.status, bun.stdout], [1, "Bun 1.4.3"]);
});
