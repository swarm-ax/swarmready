import { execFileSync, spawn as launch, type SpawnOptions } from "node:child_process";
import {
  accessSync,
  constants,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  gitProgram,
  gitSelectionActive,
  programPath,
  requireProgram,
  resolveProgram,
  withGitSelection,
  type GitProgram,
} from "../worktree/git-program.ts";
import {
  inspectGit as readGit,
  inspectGithub as readGithub,
  inspectRemote as readRemote,
} from "../worktree/git.ts";
import { isTmpPath } from "../worktree/lock-dir.ts";

export { default as childProcess, execFileSync, spawn } from "node:child_process";
export type { SpawnSyncOptions, SpawnSyncReturns } from "node:child_process";

// Fixtures that exercise durable registries or receipts still need a persistent filesystem.
export function persistentFixtureRoot(): string {
  for (const candidate of [process.env.RUNNER_TEMP, tmpdir(), "/var/tmp"]) {
    if (candidate === undefined || candidate === "") continue;
    try {
      const root = realpathSync(candidate);
      if (isTmpPath(candidate) || isTmpPath(root) || !statSync(root).isDirectory()) continue;
      if (process.platform === "linux") {
        const type = statfsSync(root).type >>> 0;
        if (type === 0x01021994 || type === 0x858458f6) continue; // tmpfs, ramfs
      }
      accessSync(root, constants.W_OK | constants.X_OK);
      return root;
    } catch {
      // Try the next root.
    }
  }
  throw new Error(
    "Set RUNNER_TEMP to a writable directory on a persistent filesystem outside /tmp.",
  );
}

export function lockFixtureRoot(): string {
  const temp = tmpdir();
  const root = realpathSync(temp);
  return isTmpPath(temp) || isTmpPath(root) ? persistentFixtureRoot() : root;
}

interface GitTemplate {
  initArgs?: readonly string[];
  commit?: {
    message: string;
    email?: string;
    files?: Readonly<
      Record<string, string | { content: string; mode: number } | { symlink: string }>
    >;
  };
}

export const missingAdminGitTemplate = {
  commit: {
    message: "initial",
    files: {
      "dir/file": "hello",
      exec: { content: "run", mode: 0o755 },
      ".gitignore": "*.tmp\n.env\ncache/\n",
      ".gitattributes": "lines text eol=crlf\n",
      lines: "hello\n",
      link: { symlink: "dir/file" },
    },
  },
} as const satisfies GitTemplate;

const gitTemplates = new WeakMap<GitTemplate, string>();
let gitTemplateRoot: string | undefined;

function initializeGitTemplate(
  directory: string,
  { initArgs = ["-b", "main"], commit }: GitTemplate,
) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", ...initArgs);
  if (commit === undefined) return;
  for (const [name, entry] of Object.entries(commit.files ?? {})) {
    const path = join(directory, name);
    mkdirSync(dirname(path), { recursive: true });
    if (typeof entry === "string") writeFileSync(path, entry);
    else if ("symlink" in entry) symlinkSync(entry.symlink, path);
    else writeFileSync(path, entry.content, { mode: entry.mode });
  }
  if (commit.files !== undefined) git("add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    `user.email=${commit.email ?? "fixture@localhost"}`,
    "commit",
    "--allow-empty",
    "-qm",
    commit.message,
  );
}

// Reuse a module-level template definition. The test registers cleanup for
// its absent destination before restoring it. Add remotes and linked worktrees
// to the restored copy, since their configuration can record absolute paths.
export function restoreGitTemplate(destination: string, template: GitTemplate): void {
  let source = gitTemplates.get(template);
  if (source === undefined) {
    if (gitTemplateRoot === undefined) {
      const root = mkdtempSync(join(tmpdir(), "swarmready-git-templates-"));
      process.once("exit", () => rmSync(root, { recursive: true, force: true }));
      gitTemplateRoot = root;
    }
    source = mkdtempSync(join(gitTemplateRoot, "repo-"));
    try {
      initializeGitTemplate(source, template);
    } catch (error) {
      rmSync(source, { recursive: true, force: true });
      throw error;
    }
    gitTemplates.set(template, source);
  }
  cpSync(source, destination, {
    recursive: true,
    verbatimSymlinks: true,
    force: false,
    errorOnExist: true,
  });
}

function cpuCapacity(): number {
  let capacity = availableParallelism();
  const cgroupRoot = "/sys/fs/cgroup";
  let current = cgroupRoot;
  try {
    const entry = readFileSync("/proc/self/cgroup", "utf8")
      .split("\n")
      .find((line) => line.startsWith("0::/"));
    if (entry !== undefined) {
      const relative = entry.slice(4);
      if (relative !== "" && !relative.split("/").includes(".."))
        current = join(cgroupRoot, relative);
    }
  } catch {
    // Fall back to the root cgroup when /proc/self/cgroup is unavailable.
  }
  while (current === cgroupRoot || current.startsWith(cgroupRoot + "/")) {
    try {
      const [quota, period] = readFileSync(join(current, "cpu.max"), "utf8").trim().split(/\s+/u);
      if (quota !== "max" && Number(quota) > 0 && Number(period) > 0)
        capacity = Math.min(capacity, Math.max(1, Math.ceil(Number(quota) / Number(period))));
    } catch {
      // Skip cgroup levels without a readable cpu.max file.
    }
    if (current === cgroupRoot) break;
    current = dirname(current);
  }
  return capacity;
}

export function adaptiveTestTimeout(baseMs: number): number {
  let pressure: string;
  try {
    pressure = readFileSync("/proc/pressure/cpu", "utf8");
  } catch {
    return baseMs;
  }
  const stalled = Number(/^some avg10=(\d+(?:\.\d+)?)\s/mu.exec(pressure)?.[1]);
  const [load = 0] = loadavg();
  // Load also includes I/O wait on Linux. Require recent CPU stalls and a
  // runnable load above the available capacity before giving fixtures more time.
  if (!(stalled >= 10 && stalled <= 100 && load > cpuCapacity())) return baseMs;
  return baseMs + Math.floor(baseMs * Math.min(stalled / 50, 1));
}

// Tests in one file that own their fixtures run concurrently only when the host
// has headroom beyond `node --test`'s own file-level parallelism. On small
// runners (such as 4-vCPU CI workers), nested concurrency starves bounded
// process-scan and socket deadlines in sibling tests.
export const fixtureConcurrency =
  cpuCapacity() > 4 ? Math.max(2, Math.min(4, Math.floor(cpuCapacity() / 2))) : 1;

export interface ChildResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

// Asynchronous spawnSync: stdin is an empty pipe and the result keeps the same
// fields, so concurrent tests can wait for children without blocking each other.
export function spawnChild(
  command: string,
  args: readonly string[],
  options: Omit<SpawnOptions, "stdio"> = {},
): Promise<ChildResult> {
  return new Promise((resolve) => {
    let stdout = "",
      stderr = "";
    const child = launch(command, args, { ...options, stdio: "pipe" });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.once("error", (error) => resolve({ status: null, signal: null, stdout, stderr, error }));
    child.once("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
    child.stdin.end();
  });
}

// Asynchronous execFileSync: resolves with stdout, rejects on a failed launch or exit.
export async function execChild(
  command: string,
  args: readonly string[],
  options: Omit<SpawnOptions, "stdio"> = {},
): Promise<string> {
  const result = await spawnChild(command, args, options);
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0)
    throw Object.assign(
      new Error(`Command failed: ${command} ${args.join(" ")}\n${result.stderr}`),
      result,
    );
  return result.stdout;
}

export function inspectGit(cwd: string, args: string[], ceiling?: string): Promise<Buffer> {
  return withTestGit((git) => readGit(requireProgram(git), cwd, args, ceiling));
}

export function inspectRemote(cwd: string, args: string[], timeout: number): Promise<Buffer> {
  return withTestGit((git) => readRemote(requireProgram(git), cwd, args, timeout));
}

export async function inspectGithub(args: string[], timeout: number): Promise<string> {
  return readGithub(requireProgram(await resolveProgram("gh")), args, timeout);
}

export { gitProgram as pickGit, resolveProgram as pickProgram } from "../worktree/git-program.ts";

// A Git handle is valid only inside its pass. Launch inside the callback: it
// joins the running pass, confirmed or not, or starts one when none is running.
export async function withTestGit<T>(
  run: (git: GitProgram | undefined) => T | Promise<T>,
): Promise<T> {
  if (gitSelectionActive()) return run(gitProgram());
  return withGitSelection(() => run(gitProgram()));
}

export function testGitPath(): Promise<string | undefined> {
  return withTestGit((git) => (git === undefined ? undefined : programPath(git)));
}
