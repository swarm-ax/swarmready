import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { restoreScan, scanBatch, type View } from "../worktree/observation.ts";
import { createLinuxProcessMountProvider } from "../worktree/process-mount.ts";
import {
  retire,
  retireEnvironment,
  type RetireRow,
  type RetireResult,
} from "../worktree/retire.ts";
import { execFileSync } from "./worktree-process.ts";

export function processFixture(t: TestContext): {
  root: string;
  target: string;
  config: string;
  untrusted: string;
  preview: (
    source: () => View,
    flags?: string[],
    socket?: string,
  ) => Promise<{ row: RetireRow; warnings: RetireResult["warnings"] }>;
} {
  const configured = process.env.XDG_STATE_HOME;
  // Admission and stall witnesses require a private directory outside /tmp.
  const state =
    configured !== undefined && configured !== "" && !configured.startsWith("/tmp")
      ? configured
      : join(homedir(), ".local", "state");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const root = mkdtempSync(join(state, "proc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo"),
    remote = join(root, "origin.git"),
    target = join(root, "topic");
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    XDG_CONFIG_HOME: root,
    XDG_STATE_HOME: root,
    SWARMREADY_CONTAINERS: "none",
    SWARMREADY_PROCESS_ALLOWLIST: "custom",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  git("init", "--bare", "-q", "-b", "main", remote);
  git("init", "-q", "-b", "main", repo);
  git(
    "-C",
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@localhost",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  );
  git("-C", repo, "remote", "add", "origin", remote);
  git("-C", repo, "push", "-qu", "origin", "main");
  git("-C", repo, "worktree", "add", "-q", "--detach", target);
  const past = new Date(Date.now() - 48 * 3600000);
  function age(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) age(path);
      else utimesSync(path, past, past);
    }
    utimesSync(dir, past, past);
  }
  age(target);
  age(git("-C", target, "rev-parse", "--absolute-git-dir"));
  const lockDir = join(root, "locks"),
    journalDir = join(root, "journal");
  for (const dir of [lockDir, journalDir]) mkdirSync(dir, { mode: 0o700 });
  const config = join(root, "user.json"),
    untrusted = join(repo, "worktree.json");
  writeFileSync(untrusted, JSON.stringify({ containers: "none", processAllowlist: ["custom"] }), {
    mode: 0o600,
  });
  async function preview(
    source: () => View,
    flags: string[] = [],
    socket = join(root, "absent.sock"),
  ) {
    const base = createLinuxProcessMountProvider();
    const result = await retire(
      [
        "--repo-dir",
        repo,
        "--default-branch",
        "main",
        "--ownership",
        "none",
        "--min-idle-hours",
        "1",
        "--trusted-remote",
        "origin=" + remote,
        "--unknown-ignored-bytes",
        "1024",
        "--classify-command",
        "echo classify",
        "--export-command",
        "echo export",
        ...flags,
      ],
      true,
      { ...retireEnvironment(), cwd: repo, env },
      {
        lockDir,
        journalDir,
        advisoryDir: root,
        processMount: {
          ...base,
          async scanBatchWithSnapshot(candidates, allow, options) {
            const targets = candidates.flatMap((c) => (c.target === undefined ? [] : [c.target]));
            const scan = await scanBatch(
              targets,
              allow,
              process.pid,
              [],
              options?.containersConfig === "none" ? [] : [socket],
              source,
              options?.containerMountAllowlist,
            );
            return {
              view: restoreScan(targets, scan),
              observedAt: performance.now(),
              mountTable: base.readMountSnapshot(),
            };
          },
        },
      },
    );
    const row = result.rows.find((r) => r.path === target) ?? result.rows[0];
    assert.ok(row);
    return { row, warnings: result.warnings };
  }
  return { preview, config, untrusted, root, target };
}
