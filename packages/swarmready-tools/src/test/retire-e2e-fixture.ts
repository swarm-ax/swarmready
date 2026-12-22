import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";
import { type TestContext } from "node:test";

import type { Forge, Observation } from "../worktree/forge.ts";
import { createLinuxProcessMountProvider } from "../worktree/process-mount.ts";
import { type RetireEnvironment, type RetireRuntimeOverrides } from "../worktree/retire.ts";
import { childProcess, persistentFixtureRoot, restoreGitTemplate } from "./worktree-process.ts";

export const cliPath = join(import.meta.dirname, "../cli.ts");
const { execFileSync } = childProcess;
const repoTemplate = {
  commit: { message: "init", email: "test@localhost", files: { "README.md": "hello\n" } },
};
const remoteTemplate = { initArgs: ["--bare", "-b", "main"] };

export const baseEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
delete baseEnv.SWARMREADY_NODE;
delete baseEnv.SWARMREADY_PACKAGE_ROOT;
delete baseEnv.SWARMREADY_LAUNCHER_NODE;

const baseMountinfo = [
  "20 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
  "21 20 0:4 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
].join("\n");

export function first<T>(items: readonly T[], label?: string): T {
  const item = items[0];
  assert.ok(item !== undefined, label ?? "expected at least one item");
  return item;
}

export function idleProcessMount(): ReturnType<typeof createLinuxProcessMountProvider> {
  return createLinuxProcessMountProvider({
    readMountinfo: () => baseMountinfo,
    processSource: () => ({
      paths: [],
      complete: true,
      partial: false,
      match: () => ({ active: false, exposed: false }),
    }),
  });
}

function ageRecursive(dir: string, past: Date): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) ageRecursive(full, past);
    else utimesSync(full, past, past);
  }
  utimesSync(dir, past, past);
}

export function ageTree(rootDir: string, adminDir: string, ageHours = 48): void {
  const past = new Date(Date.now() - ageHours * 3600 * 1000);
  ageRecursive(rootDir, past);
  ageRecursive(adminDir, past);
}

export interface RepoFixture {
  readonly root: string;
  readonly remote: string;
  readonly repo: string;
  readonly common: string;
  readonly head: string;
  readonly lockDir: string;
  readonly journalDir: string;
  readonly advisoryDir: string;
  readonly configDir: string;
  readonly env: RetireEnvironment;
  git(cwd: string, ...args: string[]): string;
  addDetached(name: string, ref?: string): { target: string; admin: string };
  addBranch(name: string, branch: string): { target: string; admin: string; head: string };
  baseFlags(extra?: string[]): string[];
  baseOverrides(extra?: Partial<RetireRuntimeOverrides>): RetireRuntimeOverrides;
}

export function makeFixture(t: TestContext): RepoFixture {
  const root = realpathSync(mkdtempSync(join(persistentFixtureRoot(), "w6s5-2-e2e-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, "origin.git");
  const repo = join(root, "repo");
  const lockDir = join(root, "locks");
  const journalDir = join(root, "journal");
  const advisoryDir = join(root, "state", "swarmready");
  const configDir = join(root, "config", "swarmready");
  mkdirSync(lockDir, { mode: 0o700 });
  mkdirSync(journalDir, { mode: 0o700 });
  mkdirSync(advisoryDir, { recursive: true, mode: 0o700 });
  mkdirSync(configDir, { recursive: true, mode: 0o700 });

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, env: baseEnv, encoding: "utf8" }).trim();

  restoreGitTemplate(remote, remoteTemplate);
  restoreGitTemplate(repo, repoTemplate);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "-u", "origin", "main");
  const head = git(repo, "rev-parse", "HEAD");
  const common = realpathSync(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"));

  const env: RetireEnvironment = {
    platform: "linux",
    runtime: { argv0: process.execPath, versions: { node: process.versions.node } },
    execPath: process.execPath,
    cwd: repo,
    script: cliPath,
    packageRoot: undefined,
    launcherNode: undefined,
    env: {
      ...baseEnv,
      XDG_STATE_HOME: join(root, "state"),
      XDG_CONFIG_HOME: join(root, "config"),
    },
  };

  const addDetached = (name: string, ref = "HEAD") => {
    const wt = join(root, name);
    git(repo, "worktree", "add", "-q", "--detach", wt, ref);
    const target = realpathSync(wt);
    const admin = realpathSync(git(target, "rev-parse", "--absolute-git-dir"));
    ageTree(target, admin);
    return { target, admin };
  };

  const addBranch = (name: string, branch: string) => {
    const wt = join(root, name);
    git(repo, "worktree", "add", "-q", "-b", branch, wt, "HEAD");
    const target = realpathSync(wt);
    const admin = realpathSync(git(target, "rev-parse", "--absolute-git-dir"));
    git(target, "push", "-q", "-u", "origin", branch);
    const bHead = git(target, "rev-parse", "HEAD");
    ageTree(target, admin);
    return { target, admin, head: bHead };
  };

  const baseFlags = (extra: string[] = []) => [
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
    ...extra,
  ];

  const baseOverrides = (extra: Partial<RetireRuntimeOverrides> = {}): RetireRuntimeOverrides => ({
    processMount: idleProcessMount(),
    lockDir,
    journalDir,
    advisoryDir,
    ...extra,
  });

  return {
    root,
    remote,
    repo,
    common,
    head,
    lockDir,
    journalDir,
    advisoryDir,
    configDir,
    env,
    git,
    addDetached,
    addBranch,
    baseFlags,
    baseOverrides,
  };
}

export function makeMergedForge(
  repository: string,
  pullsByBranch: Record<
    string,
    {
      head: string;
      state?: "open" | "merged" | "closed";
      labels?: string[];
      labelsComplete?: boolean;
      complete?: boolean;
      observedAt?: number;
      expiresAt?: number;
      upstream?: "present" | "deleted" | "unknown";
    }
  >,
  nowFn: () => number = Date.now,
): { forge: Forge; calls: string[] } {
  const calls: string[] = [];
  const forge: Forge = {
    repository,
    maxAgeMs: 60_000,
    now: nowFn,
    lookup(branch: string): Observation {
      calls.push(branch);
      const spec = pullsByBranch[branch];
      const t = nowFn();
      if (spec === undefined) {
        return {
          pulls: [],
          complete: true,
          observedAt: t,
          expiresAt: t + 60_000,
          upstream: "present",
        };
      }
      return {
        pulls: [
          {
            number: 42,
            repository,
            branch,
            state: spec.state ?? "merged",
            head: spec.head,
            labels: spec.labels ?? [],
            labelsComplete: spec.labelsComplete ?? true,
          },
        ],
        complete: spec.complete ?? true,
        observedAt: spec.observedAt ?? t,
        expiresAt: spec.expiresAt ?? t + 60_000,
        upstream: spec.upstream ?? "present",
      };
    },
  };
  return { forge, calls };
}
