import { execFileSync, spawnSync } from "node:child_process";

export interface SpawnGitOptions {
  cwd?: string | undefined;
  env?: Record<string, string> | undefined;
  input?: string | undefined;
  maxBuffer?: number | undefined;
  timeout?: number | undefined;
}

export interface SpawnGitResult {
  status: number | null;
  stdout: string;
  stderr: string;
  errorCode?: string | undefined;
  errorMessage?: string | undefined;
}

export function spawnGitSync(
  args: readonly string[],
  options: SpawnGitOptions = {},
): SpawnGitResult {
  const env: Record<string, string> = {};
  if (options.env !== undefined) {
    for (const [key, value] of Object.entries(options.env)) env[key] = value;
  } else {
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
  }
  // scriptc 0.5.2 requires an inline options literal and throws TypeError when
  // spawnSync receives keys set to undefined.
  const cwd = options.cwd ?? process.cwd();
  const maxBuffer = options.maxBuffer ?? 1024 * 1024;
  const result =
    options.input !== undefined
      ? options.timeout !== undefined
        ? spawnSync("git", [...args], {
            encoding: "utf8",
            cwd,
            env,
            input: options.input,
            maxBuffer,
            timeout: options.timeout,
          })
        : spawnSync("git", [...args], {
            encoding: "utf8",
            cwd,
            env,
            input: options.input,
            maxBuffer,
          })
      : options.timeout !== undefined
        ? spawnSync("git", [...args], {
            encoding: "utf8",
            cwd,
            env,
            maxBuffer,
            timeout: options.timeout,
          })
        : spawnSync("git", [...args], {
            encoding: "utf8",
            cwd,
            env,
            maxBuffer,
          });
  const error = result.error as NodeJS.ErrnoException | undefined;
  const errorCode = error !== undefined && typeof error.code === "string" ? error.code : undefined;
  const errorMessage = error !== undefined && error.message !== "" ? error.message : undefined;
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    errorCode,
    errorMessage,
  };
}

export function readGitBytes(args: readonly string[], cwd: string, maxBuffer: number): Buffer {
  return execFileSync("git", [...args], { cwd, maxBuffer, stdio: ["ignore", "pipe", "pipe"] });
}

export function gitContext(cwd: string): {
  topLevel: string;
  commonDir: string;
  branch: string | null;
  head: string;
} {
  function git(...args: string[]): string {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    }).replace(/\n$/u, "");
  }
  return {
    topLevel: git("rev-parse", "--show-toplevel"),
    commonDir: git("rev-parse", "--path-format=absolute", "--git-common-dir"),
    branch: git("branch", "--show-current") || null,
    head: git("rev-parse", "HEAD"),
  };
}

export function originUrl(cwd: string): string | undefined {
  try {
    return execFileSync("git", ["remote", "get-url", "origin"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

export function worktreePaths(cwd: string): string[] {
  return execFileSync("git", ["worktree", "list", "--porcelain", "-z"], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
    .split("\0")
    .filter((field) => field.startsWith("worktree "))
    .map((field) => field.slice(9));
}
