import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { runCommand, runCommandAsync } from "../../../tools/git.ts";

interface InventoryRow {
  path: string;
  verdict: string;
  reason: string;
  next: string;
}

// Run the packaged or standalone binary with Git and the launcher utilities
// on PATH. The direct Node reference uses the same PATH and repository.
export async function inventorySmoke(native: string, nodeCli: string): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "inventory-smoke-"));
  try {
    const path = join(root, "bin");
    const home = join(root, "home");
    mkdirSync(path);
    mkdirSync(home);
    for (const tool of ["git", "dirname", "sed"]) {
      const file = runCommand(
        "/bin/sh",
        ["-c", 'command -v "$1"', "inventory", tool],
        root,
      ).stdout.trim();
      assert.ok(isAbsolute(file), "Put " + tool + " on an absolute PATH entry.");
      symlinkSync(file, join(path, tool));
    }
    const env = {
      HOME: home,
      XDG_STATE_HOME: join(root, "state"),
      PATH: path,
      LC_ALL: "C",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const repo = join(root, "repo");
    const topic = join(root, "topic 雨");
    function command(executable: string, args: string[], environment: Record<string, string>) {
      const entries = Object.entries(environment).map(([name, value]) => name + "=" + value);
      return runCommandAsync(
        "/usr/bin/env",
        ["-i", ...entries, "AGENT_EVIDENCE_ROOT_WITHIN=" + root, executable, ...args],
        root,
        15000,
      );
    }
    async function git(...args: string[]): Promise<string> {
      const result = await command(join(path, "git"), args, env);
      assert.equal(result.status, 0, "git " + args.join(" ") + "\n" + result.stderr);
      return result.stdout;
    }
    await git("init", "-q", "-b", "main", repo);
    await git(
      "-C",
      repo,
      "-c",
      "user.name=T",
      "-c",
      "user.email=test@localhost",
      "commit",
      "-qm",
      "init",
      "--allow-empty",
    );
    await git("-C", repo, "worktree", "add", "-q", "--detach", topic);
    const admin = (await git("-C", topic, "rev-parse", "--absolute-git-dir")).trimEnd();
    const args = [
      "worktree",
      "inventory",
      "--repo-dir",
      repo,
      "--default-branch",
      "main",
      "--ownership",
      "none",
      "--min-idle-hours",
      "0",
      "--json",
    ];
    const inventoryEnv = {
      ...env,
      // Linux declines observation with a nonlocal runtime. Darwin reports
      // an incomplete view from its own scanner.
      ...(process.platform === "linux" ? { DOCKER_HOST: "tcp://127.0.0.1" } : {}),
      GIT_DIR: join(root, "foreign-git-dir"),
    };
    async function run(executable: string, prefix: string[], label: string) {
      const result = await command(executable, [...prefix, ...args], inventoryEnv);
      assert.equal(result.status, 0, label + "\n" + result.stdout + result.stderr);
      assert.equal(result.stderr, "", label);
      const envelope = JSON.parse(result.stdout) as { ok: boolean; data: InventoryRow[] };
      assert.equal(envelope.ok, true, label);
      assert.equal(envelope.data.length, 2, label);
      return envelope;
    }
    async function compare(scenario: string, checkout: string, reason: string, next: RegExp) {
      const reference = await run(process.execPath, [nodeCli], "Node " + scenario);
      const actual = await run(native, [], "Native " + scenario);
      assert.deepEqual(actual, reference, scenario);
      const row = actual.data.find((row) => row.path === checkout);
      assert.ok(row, scenario + " missing " + checkout);
      assert.equal(row.verdict, "keep", scenario);
      assert.equal(row.reason, reason, scenario);
      assert.match(row.next, next, scenario);
    }
    await compare(
      "verified linked identity and incomplete observation",
      topic,
      "unknown-checkout-process",
      /lsof -nP \+D/u,
    );
    const dot = join(topic, ".git");
    writeFileSync(dot, "gitdir: " + join(admin, "missing") + "\n");
    await compare(
      "missing admin",
      topic,
      "unreadable-git-identity",
      /rev-parse --absolute-git-dir/u,
    );
    const foreign = join(root, "foreign");
    await git("init", "-q", "-b", "main", foreign);
    writeFileSync(dot, "gitdir: " + join(foreign, ".git") + "\n");
    await compare(
      "foreign admin",
      topic,
      "unreadable-git-identity",
      /rev-parse --absolute-git-dir/u,
    );

    // Inject byte-exact registration data without creating a filename that
    // the filesystem on the runner may reject.
    const rawPath = Buffer.concat([Buffer.from(topic + "-"), Buffer.from([0xff])]);
    writeFileSync(join(admin, "gitdir"), Buffer.concat([rawPath, Buffer.from("/.git\n")]));
    await compare(
      "non-UTF-8 registration",
      "bytes:" + rawPath.toString("hex"),
      "non-utf8-registration",
      /worktree list --porcelain -z \| od -An -tx1/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [native, node] = process.argv.slice(2);
  assert.ok(
    native !== undefined && node !== undefined,
    "Pass the native launcher and the Node CLI path.",
  );
  await inventorySmoke(resolve(native), resolve(node));
}
