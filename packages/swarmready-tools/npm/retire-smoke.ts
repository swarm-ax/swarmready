import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { isAbsolute, join, resolve } from "node:path";

import { runCommand, runCommandAsync } from "../../../tools/git.ts";

type Scenario = "preview" | "apply" | "auto" | "active" | "revalidation";
type Row = { verdict: string; reason: string; path: string; mutated?: boolean };

// Recreate the repository for each invocation. Fix the commit identity and
// timestamps so only the private fixture root differs between reports.
async function exercise(command: string[], scenario: Scenario) {
  const root = mkdtempSync(join(realpathSync("/var/tmp"), "retire-smoke-"));
  const repo = join(root, "repo");
  const topic = join(root, "topic");
  const bin = join(root, "bin");
  const config = join(root, "preferences");
  let scans = 0;
  const socket = join(root, "runtime.sock");
  const server = createServer((req, res) => {
    if (req.url === "/containers/json") {
      scans++;
      res.end(scans === 1 ? "[]" : '[{"Id":"new"}]');
    } else if (req.url === "/containers/new/json") {
      res.end(JSON.stringify({ Mounts: [{ Type: "bind", Source: topic }] }));
    } else res.writeHead(404).end();
  });
  let fd: number | undefined;
  try {
    mkdirSync(bin);
    for (const name of ["git", "dirname", "sed"]) {
      const path = runCommand(
        "/bin/sh",
        ["-c", 'command -v "$1"', "retire", name],
        root,
      ).stdout.trim();
      assert.ok(isAbsolute(path), name);
      symlinkSync(path, join(bin, name));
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
          "git",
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
    writeFileSync(config, JSON.stringify({ retire: "auto", autoRetireEnabled: true }), {
      mode: 0o600,
    });
    if (scenario === "active") fd = openSync(join(topic, ".git"), "r");
    if (scenario === "revalidation") {
      await new Promise<void>((ready, reject) =>
        server.once("error", reject).listen(socket, ready),
      );
      env.push("DOCKER_HOST=unix://" + socket);
    }
    const flags =
      scenario === "preview"
        ? ["--detached"]
        : scenario === "auto"
          ? ["--detached", "--mode", "auto"]
          : ["--apply", "--path", topic];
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
    assert.equal(result.status, 0, scenario + " " + result.stdout + result.stderr);
    assert.equal(result.stderr, "");
    const report = JSON.parse(result.stdout) as { ok: boolean; data: Row[] };
    assert.equal(report.ok, true);
    assert.equal(report.data.length, 1);
    const row = report.data[0];
    assert.ok(row && row.path === topic, result.stdout);
    const incomplete = row.reason === "unknown-checkout-process";
    if (scenario === "active") assert.equal(row.reason, "checkout-process", result.stdout);
    else if (incomplete) assert.notEqual(process.env.SWARMREADY_REQUIRE_RETIRE, "1", result.stdout);
    else if (scenario === "revalidation") {
      assert.ok(scans >= 2, result.stdout);
      assert.equal(row.reason, "container-mount", result.stdout);
    } else assert.equal(row.reason, scenario === "preview" ? "eligible" : "retired", result.stdout);
    const removed = !incomplete && (scenario === "apply" || scenario === "auto");
    assert.equal(row.verdict, removed ? "retired" : row.reason === "eligible" ? "retire" : "keep");
    if (scenario !== "preview") assert.equal(row.mutated, removed);
    assert.equal(existsSync(topic), !removed);
    assert.equal(existsSync(admin), !removed);
    const registrations = git("worktree", "list", "--porcelain");
    assert.equal(registrations.includes("worktree " + topic + "\n"), !removed);
    assert.ok(registrations.startsWith("worktree " + repo + "\n"));
    return JSON.stringify({ report, registrations }).replaceAll(root, "<root>");
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (server.listening) await new Promise<void>((done) => server.close(() => done()));
    rmSync(root, { recursive: true, force: true });
  }
}

export async function retireSmoke(native: string, nodeCli: string): Promise<void> {
  if (process.platform !== "linux") return;
  for (const scenario of ["preview", "apply", "auto", "active", "revalidation"] as const) {
    const expected = await exercise([process.execPath, nodeCli], scenario);
    assert.equal(await exercise([native], scenario), expected, scenario);
  }
}

if (import.meta.main) {
  const [native, nodeCli] = process.argv.slice(2);
  assert.ok(
    native !== undefined && nodeCli !== undefined,
    "Pass the native launcher and Node CLI path.",
  );
  await retireSmoke(resolve(native), resolve(nodeCli));
}
