import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { runCommand, runCommandAsync } from "../../../tools/git.ts";

type Scenario = "preview" | "apply" | "auto" | "active" | "revalidation";
type Row = { verdict: string; reason: string; path: string; mutated?: boolean };

// Recreate the repository for each invocation. Fix the commit identity and
// timestamps so only the private fixture root differs between reports.
async function exercise(command: string[], scenario: Scenario, strict: boolean) {
  const root = mkdtempSync(join(realpathSync("/var/tmp"), "retire-smoke-"));
  const repo = join(root, "repo");
  const topic = join(root, "topic");
  const bin = join(root, "bin");
  const config = join(root, "preferences");
  const baseline = join(root, "baseline-status");
  const tracked = join(topic, "tracked.txt");
  let fd: number | undefined;
  try {
    mkdirSync(bin);
    let gitPath = "";
    for (const name of ["git", "dirname", "sed"]) {
      const path = runCommand(
        "/bin/sh",
        ["-c", 'command -v "$1"', "retire", name],
        root,
      ).stdout.trim();
      assert.ok(isAbsolute(path), name);
      if (name === "git") gitPath = path;
      else symlinkSync(path, join(bin, name));
    }
    const env = [
      "-i",
      "PATH=" + bin,
      "HOME=" + root,
      "XDG_STATE_HOME=" + join(root, "state"),
      "GIT_CONFIG_GLOBAL=/dev/null",
      "GIT_CONFIG_NOSYSTEM=1",
      "LC_ALL=C",
      "AGENT_EVIDENCE_ROOT_WITHIN=" + root,
    ];
    function git(...args: string[]) {
      const result = runCommand(
        "/usr/bin/env",
        [
          ...env,
          "GIT_AUTHOR_DATE=2020-01-01T00:00:00Z",
          "GIT_COMMITTER_DATE=2020-01-01T00:00:00Z",
          gitPath,
          "-C",
          repo,
          ...args,
        ],
        root,
      );
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    }
    mkdirSync(repo);
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "tracked.txt"), "clean\n");
    git("add", "tracked.txt");
    git(
      "-c",
      "user.name=T",
      "-c",
      "user.email=test@localhost",
      "commit",
      "-qm",
      "init",
      "--allow-empty",
    );
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("worktree", "add", "-q", "--detach", topic);
    const admin = git("-C", topic, "rev-parse", "--absolute-git-dir");
    writeFileSync(
      config,
      JSON.stringify({ retire: "auto", autoRetireEnabled: true, containers: "none" }),
      { mode: 0o600 },
    );
    if (scenario === "active") fd = openSync(join(topic, ".git"), "r");
    if (scenario === "revalidation") {
      // The first status sees a clean checkout. Change it just before the
      // next status so the retire command must notice the edit on recheck.
      const quote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'";
      writeFileSync(
        join(bin, "git"),
        [
          "#!/bin/sh",
          "for arg do",
          '  if [ "$arg" = status ]; then',
          `    if [ -f ${quote(baseline)} ]; then`,
          `      printf '%s\\n' changed > ${quote(tracked)} || exit 1`,
          "    else",
          `      : > ${quote(baseline)} || exit 1`,
          "    fi",
          "    break",
          "  fi",
          "done",
          `exec ${quote(gitPath)} "$@"`,
          "",
        ].join("\n"),
        { mode: 0o700 },
      );
    } else symlinkSync(gitPath, join(bin, "git"));
    const flags =
      scenario === "preview"
        ? ["--detached"]
        : scenario === "auto"
          ? ["--detached", "--mode", "auto"]
          : ["--apply", "--path", topic];
    const start = performance.now();
    const result = await runCommandAsync(
      "/usr/bin/env",
      [
        ...env,
        ...command,
        "worktree",
        "retire",
        "--repo-dir",
        repo,
        "--default-branch",
        "main",
        "--ownership",
        "none",
        "--min-idle-hours",
        "0",
        "--remote-reachability",
        "local-tracking",
        "--user-config",
        config,
        ...flags,
        "--json",
      ],
      root,
      30000,
    );
    if (strict) {
      const scans = join(root, "scans");
      console.log(
        scenario,
        "scanner [ms, exit]",
        existsSync(scans) ? readFileSync(scans, "utf8") : "no result",
        "CLI ms",
        Math.round(performance.now() - start),
      );
    }
    assert.equal(result.status, 0, scenario + " " + result.stdout + result.stderr);
    assert.equal(result.stderr, "");
    const report = JSON.parse(result.stdout) as { ok: boolean; data: Row[] };
    assert.equal(report.ok, true);
    assert.equal(report.data.length, 1);
    const row = report.data[0];
    assert.ok(row && row.path === topic, result.stdout);
    if (scenario === "active") assert.equal(row.reason, "checkout-process", result.stdout);
    else if (!strict) assert.equal(row.reason, "unknown-checkout-process", result.stdout);
    else if (scenario === "revalidation") {
      assert.equal(readFileSync(tracked, "utf8"), "changed\n");
      assert.equal(row.reason, "tracked-edits", result.stdout);
    } else assert.equal(row.reason, scenario === "preview" ? "eligible" : "retired", result.stdout);
    const removed = strict && (scenario === "apply" || scenario === "auto");
    assert.equal(row.verdict, removed ? "retired" : row.reason === "eligible" ? "retire" : "keep");
    if (scenario !== "preview") assert.equal(row.mutated, removed);
    assert.equal(existsSync(topic), !removed);
    assert.equal(existsSync(admin), !removed);
    const registrations = git("worktree", "list", "--porcelain");
    assert.equal(registrations.includes("worktree " + topic + "\n"), !removed);
    assert.ok(registrations.startsWith("worktree " + repo + "\n"));
    console.log(
      scenario,
      row.reason,
      removed ? "removed and unregistered" : "registered",
      Math.round(performance.now() - start),
      "ms",
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(root, { recursive: true, force: true });
  }
}

const mode = process.argv[2];
assert.ok(mode === "strict" || mode === "unprivileged", "Pass strict or unprivileged.");
const strict = mode === "strict";
assert.equal(process.platform, "linux");
assert.equal(process.getuid?.() === 0, strict);
const command = strict
  ? [
      process.execPath,
      "--import",
      resolve(import.meta.dirname, "retire-vm/observe.ts"),
      resolve(import.meta.dirname, "../dist/cli.js"),
    ]
  : [process.execPath, resolve(import.meta.dirname, "../src/cli.ts")];
for (const scenario of ["preview", "apply", "auto", "active", "revalidation"] as const) {
  if (!strict && scenario === "revalidation") continue;
  try {
    await exercise(command, scenario, strict);
  } catch (error) {
    console.error(scenario, error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
