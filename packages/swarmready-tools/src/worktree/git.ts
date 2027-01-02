import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { constants as osConstants } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";

import { readOptional } from "../shared/files.ts";
import { shellQuote } from "../shared/output.ts";
import {
  absoluteSearchPath,
  flockProgram,
  gitProgramPath,
  inspectionPath,
  nodeProgram,
  scannerProgram,
  programPath,
  runtimeProgram,
  shellProgram,
  type GitProgram,
  type ResolvedProgram,
} from "./git-program.ts";
import {
  identityFlag,
  peerGitFlag,
  workerFileLimit,
  writeIdentityBatch,
} from "./identity-worker.ts";
import type { SuperviseOptions } from "./supervise-process.ts";
import {
  StalledWitnessError,
  withoutWitnessContext,
  type HelperWitnessLaunch,
} from "./witness-context.ts";

const settings = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "status.showUntrackedFiles=normal",
  "-c",
  "credential.interactive=false",
];
// Checkout inspection reads no attribute, exclude or stat preference from outside the repository.
const checkoutSettings = [
  "-c",
  "core.excludesFile=/dev/null",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "core.ignoreCase=false",
  "-c",
  "core.trustctime=true",
  "-c",
  "core.checkStat=default",
];
export const inspectionTimeout = 2000;

export class InspectionTimeoutError extends Error {
  readonly reason = "inspection-timeout" as const;
  constructor(message = "Inspection failed or exceeded its deadline") {
    super(message);
    this.name = "InspectionTimeoutError";
  }
}
export function isInspectionTimeout(error: unknown): boolean {
  return (
    error instanceof InspectionTimeoutError ||
    (error instanceof StalledWitnessError && error.witnessPath !== undefined)
  );
}
const limit = 16 * 1024 * 1024;
const stderrLimit = 64 * 1024;
// Frame and result flags in native/posix-proc.h.
const nativeStrictStderr = 1;
const nativeInput = 2;
const nativeConfigured = 8 | 16;
const nativeOverflowGrace = 32;
const nativeWitnessFile = 64;
const nativeTimedOut = 1;
const nativeReaped = 2;
const nativeSignalFailed = 4;
const nativeOverflowResult = 8;
const groupGraceMs = 200;

declare function __srProcStart(spec: Buffer, input: Buffer): number;
declare function __srProcPid(handle: number): number;
declare function __srProcStep(handle: number, meta: Buffer): number;
declare function __srProcReadStdout(handle: number, dst: Buffer, offset: number): number;
declare function __srProcReadStderr(handle: number, dst: Buffer, offset: number): number;
declare function __srProcCancel(handle: number): number;
declare function __srProcReapOnly(handle: number): number;
declare function __srProcClose(handle: number): void;
declare function __srProcReap(): number;
declare function __srProcKillAll(): void;
declare function __srLockFd(fd: number, exclusive: number, path: Buffer): number;
declare function __srFdCloexec(fd: number): number;
declare function __srProcessGroup(pid: number): number;

export function nativeCloseOnExec(fd: number): boolean {
  return __srFdCloexec(fd) === 1;
}

export function isDarwinLoaderEnvKey(key: string): boolean {
  return key.startsWith("DYLD_");
}

// Ignore repositories inherited from hooks. Only identity checks and credential
// reads need the caller's Git configuration.
function callerEnvironment() {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env))
    if (!key.startsWith("GIT_")) env[key] = value;
  env.PATH = absoluteSearchPath(env.PATH ?? "");
  return env;
}

function gitCallerEnvironment(): NodeJS.ProcessEnv {
  const env = callerEnvironment();
  for (const key of Object.keys(env)) {
    if (isDarwinLoaderEnvKey(key)) delete env[key];
  }
  return env;
}
// No Git, SSH or credential call may prompt.
const promptless = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "false",
  SSH_ASKPASS: "false",
  SSH_ASKPASS_REQUIRE: "never",
  GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o UpdateHostKeys=no",
};
// The transport runs outside the repository and reads no configuration. Its
// nested credential fill restores the caller's global, XDG and system files,
// so checkout isolation (an XDG_CONFIG_HOME override, for example) belongs in
// environment() only.
const transportSettings = {
  ...promptless,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
function environment(readConfig: boolean, ceiling?: string): NodeJS.ProcessEnv {
  const env = gitCallerEnvironment();
  if (!readConfig) {
    env.XDG_CONFIG_HOME = "/dev/null";
    env.GIT_ATTR_NOSYSTEM = "1";
    env.GIT_CONFIG_GLOBAL = "/dev/null";
    env.GIT_CONFIG_NOSYSTEM = "1";
  }
  if (ceiling !== undefined) env.GIT_CEILING_DIRECTORIES = ceiling;
  return {
    ...env,
    // Match config keys bytewise so invalid UTF-8 cannot hide a filter driver.
    LC_ALL: "C",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_GRAFT_FILE: "/dev/null",
    ...promptless,
  };
}

export type GitInspection = (
  cwd: string,
  args: string[],
  ceiling?: string,
) => Buffer | Promise<Buffer>;
export type RemoteLookup = (cwd: string, args: string[], timeout: number) => Promise<Buffer>;
export type DiscoveryQuery = "registrations" | "common-dir" | "origin-url";

export const pinnedGitSettings: readonly string[] = [...settings, ...checkoutSettings];

// Exact pinned environment entries emitted by pinnedGitEnvironment() (without ceiling).
export const pinnedGitEnvDefaults: Readonly<Record<string, string>> = {
  XDG_CONFIG_HOME: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  LC_ALL: "C",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: "/dev/null",
  ...promptless,
};

export function pinnedGitEnvironment(ceiling?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = environment(false, ceiling);
  delete env.LD_PRELOAD;
  delete env.LD_LIBRARY_PATH;
  delete env.LD_AUDIT;
  delete env.GCONV_PATH;
  delete env.LD_DEBUG_OUTPUT;
  delete env.HOSTALIASES;
  return env;
}

// ceiling: Git does not look in or above this directory for a repository.
export function inspectGit(
  program: GitProgram,
  cwd: string,
  args: string[],
  ceiling?: string,
  timeoutMs = inspectionTimeout,
): Promise<Buffer> {
  return inspectGitInput(program, cwd, args, "", ceiling, timeoutMs);
}
export function inspectGitInput(
  program: GitProgram,
  cwd: string,
  args: string[],
  input: string | Buffer,
  ceiling?: string,
  timeoutMs = inspectionTimeout,
): Promise<Buffer> {
  return readGit(program, cwd, args, input, false, ceiling, timeoutMs);
}

export async function discoverGit(
  program: GitProgram | undefined,
  repo: string,
  caller: string,
  query: DiscoveryQuery,
  runner?: GitInspection,
): Promise<Buffer> {
  const args =
    query === "registrations"
      ? ["worktree", "list", "--porcelain", "-z"]
      : query === "origin-url"
        ? ["config", "--get", "remote.origin.url"]
        : ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  if (runner !== undefined) return runner(repo, args);
  if (program !== undefined && query !== "origin-url") return inspectGit(program, repo, args);
  const env = environment(false);
  if (program === undefined && (env.PATH ?? "") === "")
    throw new Error("Unconfirmed Git lookup has no absolute PATH entries");
  // Resolve unconfirmed Git from the caller's cwd. Git config exits 1 for an absent key.
  const command =
    query === "origin-url" ? '"$@"; code=$?; [ "$code" = 1 ] || exit "$code"' : 'exec "$@"';
  return run(
    shellProgram(),
    [
      "-c",
      command,
      "git",
      program === undefined ? "git" : gitProgramPath(program),
      ...settings,
      ...checkoutSettings,
      "-C",
      repo,
      ...args,
    ],
    inspectionTimeout,
    env,
    caller,
  );
}

// The parent of a physical checkout. Git splits the variable on colons.
export function checkoutCeiling(target: string): string {
  const parent = dirname(target);
  if (!isAbsolute(target) || parent === target || parent.includes(":"))
    throw new Error("No Git ceiling above " + target);
  return parent;
}

export function superviseNode(
  node: ResolvedProgram,
  source: string,
  data: string[],
  timeout = inspectionTimeout,
): Promise<Buffer> {
  return run(
    shellProgram(),
    [
      "-c",
      'exec /usr/bin/env -i -- LC_ALL=C "$@"',
      "identity",
      programPath(node),
      "-e",
      source,
      "--",
      ...data,
    ],
    timeout,
    { LC_ALL: "C" },
    "/",
    { rejectStderr: true },
  );
}

export function superviseIdentity(
  node: ResolvedProgram | undefined,
  git: GitProgram,
  source: string,
  data: string[],
  timeout = inspectionTimeout,
): Promise<Buffer> {
  const args = [Buffer.from(gitProgramPath(git)).toString("hex"), ...data];
  if (process.argv[0] === "scriptc") return superviseNativeWorker(identityFlag, args, timeout);
  if (node === undefined) return Promise.reject(new Error("No Node runtime"));
  return superviseNode(node, source, args, timeout);
}

function superviseNativeWorker(
  flag: typeof identityFlag | typeof peerGitFlag,
  data: string[],
  timeout: number,
): Promise<Buffer> {
  return run(runtimeProgram(), [flag, ...data], timeout, { LC_ALL: "C" }, "/", {
    rejectStderr: true,
  });
}

// The parent resolves Git and supervises this worker. Keep the nested Git
// process in the worker's group and give it only the inspection environment.
export function writeNativeIdentity(args: string[]): void {
  writeIdentityBatch(args, {
    stat: (path) => statSync(path, { bigint: true }),
    realpath: (path) => realpathSync.native(path, { encoding: "buffer" }),
    gitAdmin(program, cwd, timeout) {
      const result = spawnSync(
        program,
        ["--no-optional-locks", "rev-parse", "--absolute-git-dir"],
        {
          cwd,
          env: { LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
          timeout,
          killSignal: "SIGKILL",
          maxBuffer: 65536,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT")
        return undefined;
      const output = result.stdout;
      if (
        result.error !== undefined ||
        result.status !== 0 ||
        result.signal !== null ||
        result.stderr.length !== 0 ||
        output.length <= 1 ||
        output[output.length - 1] !== 10
      )
        throw new Error("Could not resolve the Git admin directory");
      return output.subarray(0, output.length - 1);
    },
  });
}

export function transportConfig(program: GitProgram, cwd: string, args: string[]): Promise<Buffer> {
  return readGit(program, cwd, args, "", true);
}

async function readGit(
  program: GitProgram,
  cwd: string,
  args: string[],
  input: string | Buffer,
  transport: boolean,
  ceiling?: string,
  timeoutMs = inspectionTimeout,
) {
  gitProgramPath(program);
  const inputBuffer =
    typeof input === "string"
      ? input.length > 0
        ? Buffer.from(input)
        : undefined
      : input.length > 0
        ? input
        : undefined;
  return run(
    program,
    [...settings, ...checkoutSettings, ...args],
    timeoutMs,
    environment(transport, ceiling),
    cwd,
    {
      ...(inputBuffer === undefined ? {} : { input: inputBuffer }),
      rejectStderr: args.includes("--ignored"),
    },
  );
}

const groups = new Set<number>();

function killGroup(pid: number, verify = false) {
  if (!groups.delete(pid)) return false;
  let alive = false;
  try {
    if (verify) {
      process.kill(-pid, 0);
      alive = true;
    }
    process.kill(-pid, "SIGKILL");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return alive;
  }
}

function killGroups() {
  if (process.argv[0] === "scriptc") __srProcKillAll();
  for (const pid of groups) {
    try {
      killGroup(pid);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
      console.error(
        "Process group " + pid + " survived (" + code + "). Stop it with: kill -s KILL -- -" + pid,
      );
    }
  }
}

// Concurrent observers and the CLI share one set of handlers.
let protections = 0;
let uninstall: () => void;
// SIGHUP arrives when the terminal or SSH session closes. A transport has no
// deadline of its own once the CLI is gone.
export function protectTransports(): () => void {
  if (protections++ === 0) uninstall = installHandlers();
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (--protections === 0) uninstall();
  };
}
function installHandlers() {
  const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => {
    function stop() {
      killGroups();
      process.kill(process.pid, signal);
    }
    process.once(signal, stop);
    return [signal, stop] as const;
  });
  process.once("exit", killGroups);
  return () => {
    for (const [signal, stop] of handlers) process.off(signal, stop);
    process.off("exit", killGroups);
  };
}

// Keep the supervisor contract unchanged. Each argument array belongs to one
// launch. Never expose environment values through the command line.
interface Launch {
  env: NodeJS.ProcessEnv;
  diagnostic?: string;
}
const launches = new WeakMap<string[], Launch>();
async function run(
  program: ResolvedProgram,
  args: string[],
  timeout: number,
  env: NodeJS.ProcessEnv,
  cwd = "/",
  options?: SuperviseOptions,
  native = process.argv[0] === "scriptc",
) {
  const path = programPath(program);
  // chdir and exec can themselves fault on a stalled mount before spawn
  // returns. Do both in a local shell after its parent has regained control.
  const direct = (path === process.execPath || path === "/bin/sh") && cwd === "/";
  const argv = direct
    ? [...args]
    : [
        "-c",
        'CDPATH=; cd -P -- "$1" || exit 1; shift; exec "$@"',
        "inspection",
        isAbsolute(cwd) ? cwd : process.cwd() + "/" + cwd,
        path,
        ...args,
      ];
  const launch: Launch = { env };
  // Only status needs a diagnostic to distinguish a failed clean filter.
  if (args.includes("status") && options !== undefined) launch.diagnostic = "";
  launches.set(argv, launch);
  const { superviseProcessResult } = await import("./supervise-process.ts");
  const result = await superviseProcessResult(
    direct ? program : shellProgram(),
    argv,
    timeout,
    native,
    options,
  );
  if (!result.ok) {
    if (result.kind === "blocked" && result.witnessPath !== undefined)
      throw new StalledWitnessError(
        result.scope,
        result.witnessPath,
        result.diagnostic ?? "Opaque I/O blocked by stalled witness for " + result.scope + ".",
      );
    if (result.kind === "timeout") throw new InspectionTimeoutError();
    throw new Error(
      launch.diagnostic !== undefined && launch.diagnostic !== ""
        ? launch.diagnostic
        : "Inspection failed",
    );
  }
  return result.output;
}

export async function adapter(
  program: ResolvedProgram,
  args: string[],
  timeout: number,
  native = process.argv[0] === "scriptc",
): Promise<unknown> {
  const deadline = performance.now() + timeout;
  const result = await withoutWitnessContext(() =>
    run(
      program,
      args,
      deadline - performance.now(),
      { ...callerEnvironment(), GIT_OPTIONAL_LOCKS: "0" },
      process.cwd(),
      undefined,
      native,
    ),
  );
  const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(result));
  if (performance.now() >= deadline) throw new Error("Ownership inspection exceeded its deadline");
  return parsed;
}

export const ioFlag = "--worktree-read";
type Read =
  | "mounts"
  | "program"
  | "record"
  | "real"
  | "storage"
  | "identity"
  | "paths"
  | "inodes"
  | "lstat-batch"
  | "canonical-target"
  | "checkout-admin";

export type CheckoutAdminResult =
  | { readonly ok: true; readonly admin: Buffer }
  | { readonly ok: false; readonly kind: "broken"; readonly code: string }
  | { readonly ok: false; readonly kind: "unknown"; readonly code: string };

export type PathStatResult =
  | { readonly status: "missing" }
  | {
      readonly status: "present";
      readonly kind: "dir" | "file" | "symlink" | "other";
      readonly dev: string;
      readonly ino: string;
      readonly birthtimeNs: string;
    }
  | { readonly status: "error"; readonly code: string };

export type CanonicalTargetResult =
  | { readonly ok: true; readonly canonical: Buffer; readonly existed: boolean }
  | { readonly ok: false; readonly code: string };

// Node runs this same function inline. Keep its dependencies limited to the
// injected builtins so source and compiled workers need no module loader.
function readOutside([op, path, search]: string[]): string {
  if (path === undefined || path === "") throw new Error("Missing inspection path");
  if (op === "program") {
    for (const dir of path.includes("/") ? [""] : (search ?? "").split(":")) {
      const candidate = path.includes("/") ? path : dir + "/" + path;
      if (!isAbsolute(path.includes("/") ? path : dir)) break;
      try {
        accessSync(candidate, constants.X_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch (error) {
        if (
          !["ENOENT", "ENOTDIR", "EACCES", "ELOOP"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          throw error;
      }
    }
    return "";
  }
  if (op === "mounts") return readFileSync("/proc/self/mountinfo", "latin1");
  if (op === "lstat-batch") {
    const hexPaths: unknown = JSON.parse(path);
    if (!Array.isArray(hexPaths)) throw new Error("Invalid path list");
    const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return JSON.stringify(
      hexPaths.map((item: unknown) => {
        if (
          typeof item !== "string" ||
          item.length === 0 ||
          item.length % 2 !== 0 ||
          !/^[0-9a-f]+$/iu.test(item)
        )
          throw new Error("Invalid hex path");
        const raw = Buffer.from(item, "hex");
        let textPath: string;
        try {
          textPath = utf8Decoder.decode(raw);
          if (!Buffer.from(textPath, "utf8").equals(raw))
            return { status: "error", code: "EINVAL" };
        } catch {
          return { status: "error", code: "EINVAL" };
        }
        try {
          const stat = lstatSync(textPath, { bigint: true });
          const kind = stat.isDirectory()
            ? "dir"
            : stat.isFile()
              ? "file"
              : stat.isSymbolicLink()
                ? "symlink"
                : "other";
          return {
            status: "present",
            kind,
            dev: String(stat.dev),
            ino: String(stat.ino),
            birthtimeNs: String(stat.birthtimeNs),
          };
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
          if (code === "ENOENT") return { status: "missing" };
          return { status: "error", code };
        }
      }),
    );
  }
  if (op === "canonical-target") {
    if (path.length === 0 || path.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(path))
      throw new Error("Invalid hex path");
    const raw = Buffer.from(path, "hex");
    if (raw.length === 0 || raw[0] !== 0x2f || raw.includes(0))
      return JSON.stringify({ ok: false, code: "EINVAL" });
    const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let textPath: string;
    try {
      textPath = utf8Decoder.decode(raw);
      if (!Buffer.from(textPath, "utf8").equals(raw))
        return JSON.stringify({ ok: false, code: "EINVAL" });
    } catch {
      return JSON.stringify({ ok: false, code: "EINVAL" });
    }
    try {
      const resolved = realpathSync.native(textPath, { encoding: "buffer" });
      return JSON.stringify({ ok: true, canonicalHex: resolved.toString("hex"), existed: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
      if (code !== "ENOENT") return JSON.stringify({ ok: false, code });
      // F23: canonicalize an ENOENT target as realpath(dirname) + basename.
      let end = textPath.length;
      while (end > 1 && textPath[end - 1] === "/") end--;
      if (end <= 1) return JSON.stringify({ ok: false, code: "ENOENT" });
      const trimmed = textPath.slice(0, end);
      const slash = trimmed.lastIndexOf("/");
      if (slash < 0) return JSON.stringify({ ok: false, code: "EINVAL" });
      const baseText = trimmed.slice(slash + 1);
      if (baseText === "" || baseText === "." || baseText === "..")
        return JSON.stringify({ ok: false, code: "EINVAL" });
      const dirText = slash === 0 ? "/" : trimmed.slice(0, slash);
      try {
        const realDir = realpathSync.native(dirText, { encoding: "buffer" });
        const baseBuf = Buffer.from(baseText, "utf8");
        const combined =
          realDir.length === 1 && realDir[0] === 0x2f
            ? Buffer.concat([realDir, baseBuf])
            : Buffer.concat([realDir, Buffer.from([0x2f]), baseBuf]);
        return JSON.stringify({
          ok: true,
          canonicalHex: combined.toString("hex"),
          existed: false,
        });
      } catch (parentError) {
        const parentCode = (parentError as NodeJS.ErrnoException).code ?? "UNKNOWN";
        return JSON.stringify({ ok: false, code: parentCode });
      }
    }
  }
  if (op === "checkout-admin") {
    if (path.length === 0 || path.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(path))
      throw new Error("Invalid hex path");
    const raw = Buffer.from(path, "hex");
    if (raw.length === 0 || raw[0] !== 0x2f || raw.includes(0))
      return JSON.stringify({ ok: false, kind: "unknown", code: "EINVAL" });
    const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let textPath: string;
    try {
      textPath = utf8Decoder.decode(raw);
      if (!Buffer.from(textPath, "utf8").equals(raw))
        return JSON.stringify({ ok: false, kind: "unknown", code: "EINVAL" });
    } catch {
      return JSON.stringify({ ok: false, kind: "unknown", code: "EINVAL" });
    }
    const gitEntry = textPath === "/" ? "/.git" : textPath + "/.git";
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(gitEntry);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
      if (code === "ENOENT" || code === "ENOTDIR")
        return JSON.stringify({ ok: false, kind: "broken", code });
      return JSON.stringify({ ok: false, kind: "unknown", code });
    }
    if (!stat.isFile()) return JSON.stringify({ ok: false, kind: "broken", code: "EINVAL" });
    if (stat.size <= 0 || stat.size > 1048576)
      return JSON.stringify({ ok: false, kind: "broken", code: "EINVAL" });
    let data: Buffer;
    try {
      data = readFileSync(gitEntry);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
      if (code === "ENOENT") return JSON.stringify({ ok: false, kind: "broken", code });
      return JSON.stringify({ ok: false, kind: "unknown", code });
    }
    let end = data.length;
    while (end > 0 && (data[end - 1] === 10 || data[end - 1] === 13)) end--;
    const prefix = Buffer.from("gitdir: ");
    if (end <= prefix.length || !data.subarray(0, prefix.length).equals(prefix))
      return JSON.stringify({ ok: false, kind: "broken", code: "EINVAL" });
    const targetBytes = data.subarray(prefix.length, end);
    if (targetBytes.includes(0))
      return JSON.stringify({ ok: false, kind: "broken", code: "EINVAL" });
    let gitdirText: string;
    try {
      gitdirText = utf8Decoder.decode(targetBytes);
      if (!Buffer.from(gitdirText, "utf8").equals(targetBytes))
        return JSON.stringify({ ok: false, kind: "unknown", code: "EINVAL" });
    } catch {
      return JSON.stringify({ ok: false, kind: "unknown", code: "EINVAL" });
    }
    const resolvedInput = isAbsolute(gitdirText) ? gitdirText : resolve(textPath, gitdirText);
    try {
      const realAdmin = realpathSync.native(resolvedInput, { encoding: "buffer" });
      return JSON.stringify({ ok: true, adminHex: realAdmin.toString("hex") });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
      if (code === "ENOENT" || code === "ENOTDIR")
        return JSON.stringify({ ok: false, kind: "broken", code });
      return JSON.stringify({ ok: false, kind: "unknown", code });
    }
  }
  if (op === "paths" || op === "inodes") {
    const paths: unknown = JSON.parse(path);
    if (!Array.isArray(paths)) throw new Error("Invalid path list");
    return JSON.stringify(
      paths.map((item: unknown) => {
        if (typeof item !== "string") throw new Error("Invalid path");
        try {
          return readOutside([op === "paths" ? "real" : "identity", item]);
        } catch {
          return null;
        }
      }),
    );
  }
  if (op === "real")
    return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(
      realpathSync.native(path, { encoding: "buffer" }),
    );
  if (op === "identity") {
    const current = statSync(path, { bigint: true });
    return String(current.dev) + ":" + String(current.ino);
  }
  if (op !== "storage") throw new Error("Unknown inspection");
  const tail: string[] = [];
  let parent = path;
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    tail.unshift(basename(parent));
    parent = dirname(parent);
  }
  return resolve(realpathSync(parent), ...tail);
}
export function writeOutside(args: string[]): void {
  if (args[1] === undefined || args[1] === "") throw new Error("Missing inspection path");
  const result = args[0] === "record" ? (readOptional(args[1]) ?? "") : readOutside(args);
  process.stdout.write(JSON.stringify(result));
}
function reader(): string {
  return `"use strict";
const {accessSync, constants, lstatSync, readFileSync, realpathSync, statSync}=require("node:fs");
const {basename, dirname, isAbsolute, resolve}=require("node:path");
const writeOutside=${Function.prototype.toString.call(readOutside)};
const [url,op,path,search]=process.argv.slice(1);
if(op==="record"){
  const file=new URL(url.endsWith(".ts")?"../shared/files.ts":"../shared/files.js",url);
  import(file).then(({readOptional})=>process.stdout.write(JSON.stringify(readOptional(path)??"")));
}else{
  process.stdout.write(JSON.stringify(writeOutside([op,path,search])));
}`;
}
export async function outside(
  op: Read,
  path: string,
  search = "",
  timeoutMs = inspectionTimeout,
): Promise<string> {
  const data = [op, path, search];
  const args =
    process.argv[0] === "scriptc"
      ? [ioFlag, ...data]
      : ["-e", reader(), "--", import.meta.url, ...data];
  const bytes = await run(runtimeProgram(), args, timeoutMs, { LC_ALL: "C" });
  const value: unknown = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
  if (typeof value !== "string") throw new Error("Invalid inspection result");
  return value;
}

export class EvidenceProofTimeoutError extends Error {
  constructor(message = "Evidence proof inspection exceeded its deadline") {
    super(message);
    this.name = "EvidenceProofTimeoutError";
  }
}

const evidenceProofWorker =
  "const [url, payload] = process.argv.slice(1);" +
  'const file = new URL(url.endsWith(".ts") ? "../evidence/proof-worker.ts" : "../evidence/proof-worker.js", url);' +
  "import(file).then(({ writeEvidenceProof }) => writeEvidenceProof([payload]));";

function anchorRelativeBoundary(boundary: string): string {
  if (boundary === "" || isAbsolute(boundary)) return boundary;
  try {
    const cwd = process.cwd();
    return cwd === "/" ? "/" + boundary : cwd + "/" + boundary;
  } catch {
    // Fail closed if the parent cwd cannot be resolved instead of widening to "/".
    return "";
  }
}

export async function evidenceProofQuery(
  requestJson: string,
  root: string,
  timeoutMs = inspectionTimeout,
): Promise<unknown> {
  if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) throw new EvidenceProofTimeoutError();
  const bounded = Math.min(Math.floor(timeoutMs), 2147483647);
  if (bounded < 1) throw new EvidenceProofTimeoutError();
  const args =
    process.argv[0] === "scriptc"
      ? ["--worktree-evidence-proof", requestJson]
      : ["-e", evidenceProofWorker, "--", import.meta.url, requestJson];
  const env: NodeJS.ProcessEnv = {
    ...callerEnvironment(),
    LC_ALL: "C",
    GIT_OPTIONAL_LOCKS: "0",
    AGENT_EVIDENCE_ROOT: root,
  };
  if (env.AGENT_EVIDENCE_ROOT_WITHIN !== undefined)
    env.AGENT_EVIDENCE_ROOT_WITHIN = anchorRelativeBoundary(env.AGENT_EVIDENCE_ROOT_WITHIN);
  const deadline = performance.now() + bounded;
  let bytes: Buffer;
  try {
    bytes = await run(runtimeProgram(), args, bounded, env, "/", { keepLockEnv: true });
  } catch (error) {
    if (error instanceof InspectionTimeoutError || performance.now() >= deadline)
      throw new EvidenceProofTimeoutError();
    throw error;
  }
  const parsed: unknown = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("Invalid evidence proof response");
  return parsed;
}

export async function outsideBatch(
  op: "paths" | "inodes",
  paths: string[],
  timeoutMs = inspectionTimeout,
): Promise<(string | null)[]> {
  const result: unknown = JSON.parse(await outside(op, JSON.stringify(paths), "", timeoutMs));
  if (
    !Array.isArray(result) ||
    result.length !== paths.length ||
    result.some((v: unknown) => v !== null && typeof v !== "string")
  )
    throw new Error("Incomplete path inspection");
  return result as (string | null)[];
}

function isPathStatResult(value: unknown): value is PathStatResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (item.status === "missing") return true;
  if (item.status === "error") return typeof item.code === "string";
  return (
    item.status === "present" &&
    (item.kind === "dir" ||
      item.kind === "file" ||
      item.kind === "symlink" ||
      item.kind === "other") &&
    typeof item.dev === "string" &&
    typeof item.ino === "string" &&
    typeof item.birthtimeNs === "string"
  );
}

// Node-only raw-byte workers preserve arbitrary non-UTF-8 OS path bytes (O19)
// while running inside superviseNode (bounded + stall-witnessed, F25).
const lstatBatchWorker = String.raw`"use strict";
const { lstatSync } = require("node:fs");
const results = process.argv.slice(1).map((hex) => {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(hex))
    throw new Error("Invalid hex path");
  const raw = Buffer.from(hex, "hex");
  try {
    const stat = lstatSync(raw, { bigint: true });
    const kind = stat.isDirectory()
      ? "dir"
      : stat.isFile()
        ? "file"
        : stat.isSymbolicLink()
          ? "symlink"
          : "other";
    return {
      status: "present",
      kind,
      dev: String(stat.dev),
      ino: String(stat.ino),
      birthtimeNs: String(stat.birthtimeNs),
    };
  } catch (error) {
    const code = (error && error.code) || "UNKNOWN";
    if (code === "ENOENT") return { status: "missing" };
    return { status: "error", code: String(code) };
  }
});
process.stdout.write(JSON.stringify(results));
`;

const canonicalTargetWorker = String.raw`"use strict";
const { realpathSync } = require("node:fs");
const hex = process.argv[1] || "";
if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(hex))
  throw new Error("Invalid hex path");
const raw = Buffer.from(hex, "hex");
if (raw.length === 0 || raw[0] !== 0x2f || raw.includes(0)) {
  process.stdout.write(JSON.stringify({ ok: false, code: "EINVAL" }));
  process.exit(0);
}
try {
  const resolved = realpathSync.native(raw, { encoding: "buffer" });
  process.stdout.write(JSON.stringify({ ok: true, canonicalHex: resolved.toString("hex"), existed: true }));
} catch (error) {
  const code = (error && error.code) || "UNKNOWN";
  if (code !== "ENOENT") {
    process.stdout.write(JSON.stringify({ ok: false, code: String(code) }));
    process.exit(0);
  }
  let end = raw.length;
  while (end > 1 && raw[end - 1] === 0x2f) end--;
  if (end <= 1) {
    process.stdout.write(JSON.stringify({ ok: false, code: "ENOENT" }));
    process.exit(0);
  }
  const trimmed = raw.subarray(0, end);
  const slash = trimmed.lastIndexOf(0x2f);
  if (slash < 0) {
    process.stdout.write(JSON.stringify({ ok: false, code: "EINVAL" }));
    process.exit(0);
  }
  const baseBuf = trimmed.subarray(slash + 1);
  if (
    baseBuf.length === 0 ||
    (baseBuf.length === 1 && baseBuf[0] === 0x2e) ||
    (baseBuf.length === 2 && baseBuf[0] === 0x2e && baseBuf[1] === 0x2e)
  ) {
    process.stdout.write(JSON.stringify({ ok: false, code: "EINVAL" }));
    process.exit(0);
  }
  const dirBuf = slash === 0 ? Buffer.from([0x2f]) : trimmed.subarray(0, slash);
  try {
    const realDir = realpathSync.native(dirBuf, { encoding: "buffer" });
    const combined =
      realDir.length === 1 && realDir[0] === 0x2f
        ? Buffer.concat([realDir, baseBuf])
        : Buffer.concat([realDir, Buffer.from([0x2f]), baseBuf]);
    process.stdout.write(JSON.stringify({ ok: true, canonicalHex: combined.toString("hex"), existed: false }));
  } catch (parentError) {
    const parentCode = (parentError && parentError.code) || "UNKNOWN";
    process.stdout.write(JSON.stringify({ ok: false, code: String(parentCode) }));
  }
}
`;

const checkoutAdminWorker = String.raw`"use strict";
const { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } = require("node:fs");
const hex = process.argv[1] || "";
if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(hex))
  throw new Error("Invalid hex path");
const raw = Buffer.from(hex, "hex");
if (raw.length === 0 || raw[0] !== 0x2f || raw.includes(0)) {
  process.stdout.write(JSON.stringify({ ok: false, kind: "unknown", code: "EINVAL" }));
  process.exit(0);
}
const gitEntry =
  raw.length === 1 && raw[0] === 0x2f
    ? Buffer.from("/.git")
    : Buffer.concat([raw, Buffer.from("/.git")]);
let listed;
try {
  listed = lstatSync(gitEntry);
} catch (error) {
  const code = (error && error.code) || "UNKNOWN";
  const kind = code === "ENOENT" || code === "ENOTDIR" ? "broken" : "unknown";
  process.stdout.write(JSON.stringify({ ok: false, kind, code: String(code) }));
  process.exit(0);
}
if (!listed.isFile() || listed.size <= 0 || listed.size > 1048576) {
  process.stdout.write(JSON.stringify({ ok: false, kind: "broken", code: "EINVAL" }));
  process.exit(0);
}
let fd;
try {
  fd = openSync(gitEntry, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
} catch (error) {
  const code = (error && error.code) || "UNKNOWN";
  const kind = code === "ENOENT" || code === "ELOOP" ? "broken" : "unknown";
  process.stdout.write(JSON.stringify({ ok: false, kind, code: String(code) }));
  process.exit(0);
}
let data;
try {
  const opened = fstatSync(fd);
  if (!opened.isFile() || opened.size <= 0 || opened.size > 1048576) {
    process.stdout.write(JSON.stringify({ ok: false, kind: "broken", code: "EINVAL" }));
    process.exit(0);
  }
  const buf = Buffer.alloc(opened.size + 1);
  let len = 0;
  for (;;) {
    const n = readSync(fd, buf, len, buf.length - len, null);
    if (n === 0) break;
    len += n;
    if (len > opened.size) {
      process.stdout.write(JSON.stringify({ ok: false, kind: "unknown", code: "EAGAIN" }));
      process.exit(0);
    }
  }
  data = buf.subarray(0, len);
} catch (error) {
  const code = (error && error.code) || "UNKNOWN";
  process.stdout.write(JSON.stringify({ ok: false, kind: "unknown", code: String(code) }));
  process.exit(0);
} finally {
  try {
    closeSync(fd);
  } catch {}
}
let end = data.length;
while (end > 0 && (data[end - 1] === 10 || data[end - 1] === 13)) end--;
const prefix = Buffer.from("gitdir: ");
if (end <= prefix.length || !data.subarray(0, prefix.length).equals(prefix)) {
  process.stdout.write(JSON.stringify({ ok: false, kind: "broken", code: "EINVAL" }));
  process.exit(0);
}
const targetBytes = data.subarray(prefix.length, end);
if (targetBytes.length === 0 || targetBytes.includes(0)) {
  process.stdout.write(JSON.stringify({ ok: false, kind: "broken", code: "EINVAL" }));
  process.exit(0);
}
const resolvedInput =
  targetBytes[0] === 0x2f
    ? targetBytes
    : raw.length === 1 && raw[0] === 0x2f
      ? Buffer.concat([raw, targetBytes])
      : Buffer.concat([raw, Buffer.from([0x2f]), targetBytes]);
try {
  const realAdmin = realpathSync.native(resolvedInput, { encoding: "buffer" });
  process.stdout.write(JSON.stringify({ ok: true, adminHex: realAdmin.toString("hex") }));
} catch (error) {
  const code = (error && error.code) || "UNKNOWN";
  const kind = code === "ENOENT" || code === "ENOTDIR" ? "broken" : "unknown";
  process.stdout.write(JSON.stringify({ ok: false, kind, code: String(code) }));
}
`;

// F24 + F25: resolve one checkout's canonical admin directory from its .git
// pointer in a bounded, witnessed helper without depending on peer registrations.
export async function outsideCheckoutAdmin(
  canonicalTarget: Buffer,
  timeoutMs = inspectionTimeout,
): Promise<CheckoutAdminResult> {
  const hex = canonicalTarget.toString("hex");
  const node = nodeProgram();
  const raw =
    node !== undefined
      ? new TextDecoder("utf8", { fatal: true }).decode(
          await superviseNode(node, checkoutAdminWorker, [hex], timeoutMs),
        )
      : await outside("checkout-admin", hex, "", timeoutMs);
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("Invalid checkout admin result");
  const item = parsed as Record<string, unknown>;
  if (
    item.ok === true &&
    typeof item.adminHex === "string" &&
    item.adminHex.length > 0 &&
    item.adminHex.length % 2 === 0 &&
    /^[0-9a-f]+$/u.test(item.adminHex)
  )
    return { ok: true, admin: Buffer.from(item.adminHex, "hex") };
  if (
    item.ok === false &&
    (item.kind === "broken" || item.kind === "unknown") &&
    typeof item.code === "string"
  )
    return { ok: false, kind: item.kind, code: item.code };
  throw new Error("Invalid checkout admin result");
}

// F25: run journal lstat calls in a bounded, witnessed helper process so a
// stalled mount cannot hang inventory or recovery checks. Raw bytes preserve
// non-UTF-8 paths (O19).
export async function outsideLstatBatch(
  paths: readonly Buffer[],
  timeoutMs = inspectionTimeout,
): Promise<PathStatResult[]> {
  if (paths.length === 0) return [];
  const hexPaths = paths.map((item) => item.toString("hex"));
  const node = nodeProgram();
  const raw =
    node !== undefined
      ? new TextDecoder("utf8", { fatal: true }).decode(
          await superviseNode(node, lstatBatchWorker, hexPaths, timeoutMs),
        )
      : await outside("lstat-batch", JSON.stringify(hexPaths), "", timeoutMs);
  const result: unknown = JSON.parse(raw);
  if (
    !Array.isArray(result) ||
    result.length !== paths.length ||
    !result.every((item) => isPathStatResult(item))
  )
    throw new Error("Incomplete lstat inspection");
  return result;
}

// F23 + F25 + O19: canonicalize a target path in a bounded, witnessed helper,
// falling back to realpath(dirname) + basename on ENOENT with raw byte safety.
export async function outsideCanonicalTarget(
  rawTarget: Buffer,
  timeoutMs = inspectionTimeout,
): Promise<CanonicalTargetResult> {
  const hex = rawTarget.toString("hex");
  const node = nodeProgram();
  const raw =
    node !== undefined
      ? new TextDecoder("utf8", { fatal: true }).decode(
          await superviseNode(node, canonicalTargetWorker, [hex], timeoutMs),
        )
      : await outside("canonical-target", hex, "", timeoutMs);
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("Invalid canonical target result");
  const item = parsed as Record<string, unknown>;
  if (
    item.ok === true &&
    typeof item.canonicalHex === "string" &&
    item.canonicalHex.length > 0 &&
    item.canonicalHex.length % 2 === 0 &&
    /^[0-9a-f]+$/u.test(item.canonicalHex) &&
    typeof item.existed === "boolean"
  )
    return {
      ok: true,
      canonical: Buffer.from(item.canonicalHex, "hex"),
      existed: item.existed,
    };
  if (item.ok === false && typeof item.code === "string") return { ok: false, code: item.code };
  throw new Error("Invalid canonical target result");
}

function transport(
  program: ResolvedProgram,
  args: string[],
  cwd: string,
  timeout: number,
  env: NodeJS.ProcessEnv,
) {
  return withoutWitnessContext(() => run(program, args, timeout, env, cwd));
}
function remoteSettings(program: string): string[] {
  // Only the nested get operation may see configured credential helpers.
  // Remove the outer helper override first so fill cannot invoke itself.
  const getOnly =
    'credential.helper=!f() { if test "$1" = get; then env -u GIT_CONFIG_PARAMETERS -u GIT_CONFIG_COUNT -u GIT_CONFIG_GLOBAL -u GIT_CONFIG_NOSYSTEM ' +
    shellQuote(program) +
    " -c credential.interactive=false credential fill; else cat >/dev/null; fi; }; f";
  // Always send the URL path. The nested fill drops it unless the caller set
  // credential.useHttpPath, which the outer Git cannot read.
  return ["-c", "credential.helper=", "-c", getOnly, "-c", "credential.useHttpPath=true"];
}

export function remoteCommand(args: string[]): string {
  return [
    ...Object.entries(transportSettings).map(([key, value]) => key + "=" + shellQuote(value)),
    "git -C /",
    ...[...remoteSettings("git"), ...args].map(shellQuote),
  ].join(" ");
}

export async function inspectRemote(
  program: GitProgram,
  cwd: string,
  args: string[],
  timeout: number,
): Promise<Buffer> {
  return transport(
    program,
    [...settings, ...remoteSettings(gitProgramPath(program)), ...args],
    cwd,
    timeout,
    {
      ...gitCallerEnvironment(),
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1",
      ...transportSettings,
    },
  );
}
export async function inspectGithub(
  program: ResolvedProgram,
  args: string[],
  timeout: number,
): Promise<string> {
  // gh reads its authentication state from the caller's HOME and XDG_CONFIG_HOME.
  return (
    await transport(program, args, "/", timeout, {
      ...callerEnvironment(),
      GIT_TERMINAL_PROMPT: "0",
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
    })
  ).toString();
}

// Only the supervised process scanner resolves container paths here. Keep
// the original filesystem error code for the socket diagnostic.
export function scanRealpath(path: string): string {
  return realpathSync.native(path);
}

// Only the supervised process scanner uses synchronous system tools.
export function scanTool(
  name: Parameters<typeof scannerProgram>[0],
  args: string[],
  timeout: number,
): ReturnType<typeof observe> {
  return observe(scannerProgram(name), args, timeout);
}

export function observe(
  exe: ResolvedProgram,
  args: string[],
  timeout: number,
): { pid: number; output: string } {
  const result = spawnSync(programPath(exe), args, {
    killSignal: "SIGKILL",
    timeout,
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: limit,
    env: { ...callerEnvironment(), GIT_OPTIONAL_LOCKS: "0" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Inspection command failed");
  return {
    pid: result.pid,
    output: new TextDecoder("utf8", { fatal: true }).decode(result.stdout),
  };
}

// Resolve flock strictly from fixed system locations, never PATH.
export function resolveFlock(
  candidates: readonly ("/usr/bin/flock" | "/bin/flock")[] = ["/usr/bin/flock", "/bin/flock"],
): ResolvedProgram | undefined {
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return flockProgram(candidate);
    } catch {
      // Try the next fixed path.
    }
  }
  return undefined;
}

export type FlockOutcome = "ok" | "busy" | "error";

// Borrow a fresh descriptor. On error the caller must close it, since the
// directory entry can change between flock and the final identity check.
export function nativeLockFd(
  fd: number,
  path: string,
  mode: "shared" | "exclusive",
): FlockOutcome | "changed" {
  if (!Number.isInteger(fd) || fd < 3 || fd > 2147483647) return "error";
  const result = __srLockFd(fd, mode === "exclusive" ? 1 : 0, Buffer.from(path + "\0"));
  // The linked ABI returns negative target errno. ENOENT and EAGAIN
  // distinguish cleanup races from hard failures after flock.
  if (result === -2 || result === (process.platform === "darwin" ? -35 : -11)) return "changed";
  return result === 0 ? "ok" : result === 1 ? "busy" : "error";
}

// Run a non-blocking flock(2) operation against an already-open descriptor
// passed on fd 1 so the 3-slot stdio tuple works in both Node and scriptc.
export function flockFd(
  program: ResolvedProgram,
  fd: number,
  mode: "shared" | "exclusive",
  timeoutMs = inspectionTimeout,
): Promise<FlockOutcome> {
  const path = programPath(program);
  if (!Number.isInteger(fd) || fd < 0 || !(timeoutMs > 0) || timeoutMs > 2147483647)
    return Promise.resolve("error");
  const args = mode === "shared" ? ["-s", "-n", "1"] : ["-n", "1"];
  return new Promise<FlockOutcome>((resolve) => {
    let settled = false;
    let child: ChildProcess;
    try {
      child = spawn(path, args, {
        cwd: "/",
        env: { LC_ALL: "C" },
        stdio: ["ignore", fd, "ignore"],
      });
    } catch {
      resolve("error");
      return;
    }
    const finish = (outcome: FlockOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already exited child.
      }
      child.unref();
      finish("error");
    }, timeoutMs);
    child.once("error", () => finish("error"));
    child.once("exit", (code, signal) => {
      if (signal !== null) finish("error");
      else if (code === 0) finish("ok");
      else if (code === 1) finish("busy");
      else finish("error");
    });
  });
}

type ObserverWitness = HelperWitnessLaunch & { readonly keepLockEnv?: boolean };

export interface NativeConfiguredCommand {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly overflowLimit?: number;
}

function observerLaunch(executable: ResolvedProgram, args: string[], witness?: ObserverWitness) {
  const path = programPath(executable);
  const baseEnv = launches.get(args)?.env ?? { LC_ALL: "C", PATH: inspectionPath };
  if (witness?.program === "native") {
    const env = { ...baseEnv };
    delete env.SWARMREADY_WITNESS_LOCK;
    return { path, args, env };
  }
  const env =
    witness?.keepLockEnv === true ? { ...baseEnv, SWARMREADY_WITNESS_LOCK: witness.file } : baseEnv;
  return witness === undefined
    ? { path, args, env }
    : { path: programPath(witness.program), args: [...witness.args, path, ...args], env };
}

function processFrame(
  launch: { path: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string },
  {
    flags = 0,
    tail = 0,
    stdoutLimit = limit,
    lockFds,
    witnessFile,
  }: {
    flags?: number;
    tail?: number;
    stdoutLimit?: number;
    lockFds?: readonly number[];
    witnessFile?: string | undefined;
  },
): Buffer {
  const entries: string[] = [];
  for (const [name, value] of Object.entries(launch.env))
    if (value !== undefined) entries.push(name + "=" + value);
  const strings = [
    launch.cwd,
    launch.path,
    ...(witnessFile === undefined ? [] : [witnessFile]),
    launch.path,
    ...launch.args,
    ...entries,
  ];
  const fields: { value: string; bytes: number }[] = [];
  const fdCount = lockFds?.length ?? 0;
  let size = 36 + 4 * fdCount;
  for (const value of strings) {
    if (value.includes("\0")) throw new Error("Process argument contains NUL");
    const bytes = Buffer.byteLength(value);
    size += 5 + bytes;
    if (size > 1024 * 1024) throw new Error("Process arguments exceed 1 MiB");
    fields.push({ value, bytes });
  }
  const frame = Buffer.alloc(size);
  // See native/posix-proc.h for the frame and result layout.
  frame.writeUInt32LE(lockFds === undefined ? 0 : 1, 0);
  frame.writeUInt32LE(flags, 4);
  frame.writeInt32LE(-1, 8);
  frame.writeUInt32LE(stdoutLimit, 12);
  frame.writeUInt32LE(tail, 16);
  frame.writeUInt32LE(fdCount, 24);
  frame.writeUInt32LE(1 + launch.args.length, 28);
  frame.writeUInt32LE(entries.length, 32);
  let offset = 36;
  if (lockFds !== undefined) {
    for (const fd of lockFds) {
      frame.writeUInt32LE(fd, offset);
      offset += 4;
    }
  }
  for (const field of fields) {
    const { value, bytes } = field;
    frame.writeUInt32LE(1 + bytes, offset);
    frame.write(value, offset + 4, bytes);
    offset += 5 + bytes;
  }
  return frame;
}

let reapTimer: ReturnType<typeof setTimeout> | undefined;

function reapTransports(): void {
  if (__srProcReap() === 0 || reapTimer !== undefined) return;
  reapTimer = setTimeout(() => {
    reapTimer = undefined;
    reapTransports();
  }, 25);
  reapTimer.unref();
}

async function nativeGroupSurvived(
  handle: number,
  pid: number,
  meta: Buffer,
  deadline: number,
  groupAlive?: (pgid: number) => boolean,
): Promise<boolean> {
  for (;;) {
    if (__srProcStep(handle, meta) !== 0) throw new Error("Cannot poll native process group.");
    const flags = meta.readUInt32LE(4);
    const reaped = (flags & nativeReaped) !== 0;
    const alive = !reaped || (groupAlive?.(pid) ?? scanNativeGroup(pid, deadline) !== "clear");
    if (!alive && (flags & nativeSignalFailed) === 0) return false;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return true;
    await new Promise<void>((resume) => setTimeout(resume, Math.min(10, remaining)));
  }
}

export async function superviseNativeObserver(
  executable: ResolvedProgram,
  args: string[],
  deadline: number,
  options: {
    input?: Buffer | undefined;
    rejectStderr: boolean;
    witness?: ObserverWitness;
    configured?: NativeConfiguredCommand;
  },
): Promise<{ output?: Buffer; pid?: number; timedOut: boolean }> {
  let handle = 0;
  let pid: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let settled = false;
  const cleanup = protectTransports();
  try {
    const launch = launches.get(args);
    const { configured } = options;
    const witnessFile =
      configured === undefined && options.witness?.program !== "native"
        ? undefined
        : options.witness?.file;
    const flags =
      (options.rejectStderr ? nativeStrictStderr : 0) |
      (options.input === undefined ? 0 : nativeInput);
    const plan =
      configured === undefined
        ? observerLaunch(executable, args, options.witness)
        : { path: programPath(executable), args, env: configured.env };
    const frame = processFrame(
      { ...plan, cwd: configured?.cwd ?? "/" },
      {
        flags:
          flags |
          (configured === undefined ? 0 : nativeConfigured) |
          (configured?.overflowLimit === undefined ? 0 : nativeOverflowGrace) |
          (witnessFile === undefined ? 0 : nativeWitnessFile),
        tail: launch?.diagnostic === undefined ? 0 : stderrLimit,
        stdoutLimit: configured?.overflowLimit ?? limit,
        witnessFile,
      },
    );
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) return { timedOut: true };
    frame.writeUInt32LE(remaining, 20);
    const meta = Buffer.alloc(32);
    handle = __srProcStart(frame, options.input ?? Buffer.alloc(0));
    if (handle < 1)
      return {
        timedOut:
          handle === (process.platform === "darwin" ? -60 : -110) || performance.now() >= deadline,
      };
    pid = __srProcPid(handle);
    let idle = 0;
    while (performance.now() < deadline) {
      if (__srProcStep(handle, meta) !== 0) {
        settled = performance.now() < deadline;
        break;
      }
      const state = meta.readUInt32LE(0);
      if (state !== 0) {
        const resultFlags = meta.readUInt32LE(4);
        timedOut = (resultFlags & nativeTimedOut) !== 0;
        if (launch?.diagnostic !== undefined) {
          const tail = Buffer.alloc(meta.readUInt32LE(24));
          if (__srProcReadStderr(handle, tail, 0) === tail.length)
            launch.diagnostic = tail.toString();
        }
        const overflow = state === 1 && (resultFlags & nativeOverflowResult) !== 0;
        if (
          overflow &&
          (await nativeGroupSurvived(
            handle,
            pid,
            meta,
            Math.min(deadline, performance.now() + groupGraceMs),
          ))
        ) {
          settled = !timedOut && performance.now() < deadline;
          break;
        }
        if (
          state === 1 &&
          (overflow || (meta.readInt32LE(8) === 0 && meta.readUInt32LE(12) === 0))
        ) {
          const output = Buffer.alloc(meta.readUInt32LE(20));
          if (__srProcReadStdout(handle, output, 0) === output.length) {
            if (performance.now() < deadline) return { output, pid, timedOut: false };
            timedOut = true;
          } else {
            settled = !timedOut;
          }
          break;
        }
        settled = !timedOut;
        break;
      }
      const progress = meta.readUInt32LE(28) !== 0;
      idle = progress ? 0 : idle < 2 ? idle + 1 : idle === 2 ? 5 : 10;
      await new Promise<void>((resume) => {
        timer = setTimeout(resume, Math.min(idle, Math.max(0, deadline - performance.now())));
      });
    }
  } catch {
    // The observer cannot certify a partial result.
    if (handle < 1) settled = true;
  } finally {
    clearTimeout(timer);
    if (handle > 0) {
      if (performance.now() >= deadline) __srProcCancel(handle);
      __srProcClose(handle);
    }
    if (process.argv[0] === "scriptc") reapTransports();
    cleanup();
  }
  return {
    ...(pid === undefined ? {} : { pid }),
    timedOut: timedOut || (!settled && performance.now() >= deadline),
  };
}

export function launchObserver(
  executable: ResolvedProgram,
  args: string[],
  output: "pipe",
  input = false,
  rejectStderr = false,
  witness?: ObserverWitness,
): { child: ChildProcess; stop: () => boolean } {
  const launch = launches.get(args);
  if (witness?.program === "native")
    throw new Error("Native witness requires the linked supervisor.");
  const { path: spawnPath, args: spawnArgs, env } = observerLaunch(executable, args, witness);
  let child: ChildProcess;
  if (input) {
    child = rejectStderr
      ? spawn(spawnPath, spawnArgs, {
          cwd: "/",
          env,
          detached: true,
          stdio: ["pipe", output, "pipe"],
        })
      : spawn(spawnPath, spawnArgs, {
          cwd: "/",
          env,
          detached: true,
          stdio: ["pipe", output, "ignore"],
        });
  } else
    child =
      rejectStderr || launch?.diagnostic !== undefined
        ? spawn(spawnPath, spawnArgs, {
            cwd: "/",
            env,
            detached: true,
            stdio: ["ignore", output, "pipe"],
          })
        : spawn(spawnPath, spawnArgs, {
            cwd: "/",
            env,
            detached: true,
            stdio: ["ignore", output, "ignore"],
          });
  if (launch?.diagnostic !== undefined) {
    child.stderr?.on("error", () => {
      launch.diagnostic = "";
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      launch.diagnostic = ((launch.diagnostic ?? "") + chunk.toString()).slice(-65536);
    });
  }
  const pid = child.pid;
  if (pid !== undefined && pid > 1) groups.add(pid);
  return { child, stop: () => pid !== undefined && killGroup(pid) };
}

export type PeerGitEntry =
  | {
      readonly status: "file";
      readonly dev: string;
      readonly ino: string;
      readonly size: number;
      readonly mode: number;
      readonly contentHex: string;
    }
  | {
      readonly status: "dir" | "symlink" | "other";
      readonly dev: string;
      readonly ino: string;
      readonly mode: number;
    }
  | { readonly status: "missing" }
  | { readonly status: "error"; readonly code: string };

const peerGitSnapshotWorker = String.raw`"use strict";
const { closeSync, constants, fstatSync, lstatSync, openSync, readSync } = require("node:fs");
const results = process.argv.slice(1).map((hex) => {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(hex))
    throw new Error("Invalid hex path");
  const raw = Buffer.from(hex, "hex");
  const gitEntry =
    raw.length === 1 && raw[0] === 0x2f
      ? Buffer.from("/.git")
      : Buffer.concat([raw, Buffer.from("/.git")]);
  let st;
  try {
    st = lstatSync(gitEntry, { bigint: true });
  } catch (error) {
    const code = (error && error.code) || "UNKNOWN";
    if (code === "ENOENT") return { status: "missing" };
    return { status: "error", code: String(code) };
  }
  if (!st.isFile()) {
    const status = st.isDirectory() ? "dir" : st.isSymbolicLink() ? "symlink" : "other";
    return { status, dev: String(st.dev), ino: String(st.ino), mode: Number(st.mode) };
  }
  if (st.size > 1048576n) return { status: "error", code: "EFBIG" };
  let fd;
  try {
    fd = openSync(gitEntry, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino || opened.size > 1048576n)
      return { status: "error", code: "EAGAIN" };
    const size = Number(opened.size);
    const buf = Buffer.alloc(size + 1);
    let len = 0;
    for (;;) {
      const n = readSync(fd, buf, len, buf.length - len, null);
      if (n === 0) break;
      len += n;
      if (len > size) return { status: "error", code: "EAGAIN" };
    }
    return {
      status: "file",
      dev: String(opened.dev),
      ino: String(opened.ino),
      size: len,
      mode: Number(opened.mode),
      contentHex: buf.subarray(0, len).toString("hex"),
    };
  } catch (error) {
    return { status: "error", code: String((error && error.code) || "UNKNOWN") };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
});
process.stdout.write(JSON.stringify(results));
`;

function isPeerGitEntry(value: unknown): value is PeerGitEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (item.status === "missing") return true;
  if (item.status === "error")
    return typeof item.code === "string" && /^[A-Z][A-Z0-9_]*$/u.test(item.code);
  const decimal = /^(?:0|[1-9][0-9]*)$/u;
  if (
    typeof item.dev !== "string" ||
    !decimal.test(item.dev) ||
    typeof item.ino !== "string" ||
    !decimal.test(item.ino) ||
    typeof item.mode !== "number" ||
    !Number.isInteger(item.mode) ||
    item.mode < 0 ||
    item.mode > 0o177777
  )
    return false;
  if (item.status === "dir" || item.status === "symlink" || item.status === "other") return true;
  return (
    item.status === "file" &&
    typeof item.size === "number" &&
    Number.isInteger(item.size) &&
    item.size >= 0 &&
    item.size <= workerFileLimit &&
    typeof item.contentHex === "string" &&
    item.contentHex.length === 2 * item.size &&
    /^[0-9a-f]*$/u.test(item.contentHex)
  );
}

// O9 + F5: capture lstat + raw .git bytes of every peer registration in one
// bounded, witnessed worker for Step 5 baseline and Step 6.3 swap check.
export async function peerGitSnapshot(
  rawPaths: readonly Buffer[],
  timeoutMs = inspectionTimeout,
): Promise<PeerGitEntry[]> {
  if (rawPaths.length === 0) return [];
  const node = nodeProgram();
  const native = process.argv[0] === "scriptc";
  const hexPaths = rawPaths.map((p) => p.toString("hex"));
  let output: Buffer;
  if (native) output = await superviseNativeWorker(peerGitFlag, hexPaths, timeoutMs);
  else if (node !== undefined)
    output = await superviseNode(node, peerGitSnapshotWorker, hexPaths, timeoutMs);
  else throw new Error("Peer .git snapshot requires Node.js");
  const parsed: unknown = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(output));
  if (
    !Array.isArray(parsed) ||
    parsed.length !== rawPaths.length ||
    !parsed.every((item) => isPeerGitEntry(item)) ||
    (native && parsed.some((item: PeerGitEntry) => item.status === "error"))
  )
    throw new Error("Incomplete peer .git snapshot");
  return parsed;
}

export interface MutatorOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly lockFds?: readonly number[];
  readonly timeoutMs: number;
  readonly groupAlive?: (pgid: number) => boolean;
  readonly graceMs?: number;
}

export interface MutatorResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly groupSurvived: boolean;
  readonly stderrTail: string;
}

export interface GroupProbeDeps {
  readonly kill?: (pid: number, signal: 0) => boolean;
  readonly readdir?: (path: string) => string[];
  readonly readFile?: (path: string, encoding: "latin1") => string;
  readonly readMountinfo?: () => string;
  readonly platform?: NodeJS.Platform;
  readonly deadline?: number;
  readonly processGroup?: (pid: number) => number;
}

function parseProcStatStateAndPgrp(raw: string): { state: string; pgrp: number } | undefined {
  const closeParen = raw.lastIndexOf(")");
  if (closeParen < 0) return undefined;
  const rest = raw.slice(closeParen + 1).trim();
  const fields = rest.split(/\s+/u);
  const state = fields[0];
  const pgrpStr = fields[2];
  if (state === undefined || state.length !== 1 || pgrpStr === undefined || !/^\d+$/u.test(pgrpStr))
    return undefined;
  const pgrp = Number(pgrpStr);
  // Linux kernel threads can have group 0. They cannot belong to this group.
  if (!Number.isSafeInteger(pgrp)) return undefined;
  return { state, pgrp };
}

// Check /proc/self/mountinfo to determine whether /proc hides peer processes
// (e.g. hidepid=1, hidepid=2, hidepid=invisible, hidepid=noaccess, or unreadable
// /proc/self/mountinfo). Fails closed (returns true) on any unreadable, missing,
// or ambiguous /proc mount entry.
function procHidesPeers(readMountinfo: () => string): boolean {
  let info: string;
  try {
    info = readMountinfo();
  } catch {
    return true;
  }
  const mounts = info.split("\n").filter((line) => line.split(" ")[4] === "/proc");
  if (mounts.length !== 1) return true;
  const line = mounts[0] ?? "";
  const sep = line.indexOf(" - ");
  if (sep < 0) return true;
  const before = line.slice(0, sep).split(" ");
  // O-r2-1: require a root /proc mount (fields[3] === "/") so a non-root bind
  // mount at /proc cannot mask hidepid.
  if (before[3] !== "/") return true;
  const after = line.slice(sep + 3).split(" ");
  if (after[0] !== "proc") return true;
  const mountOpts = (before[5] ?? "").split(",");
  const superOpts = (after[2] ?? "").split(",");
  for (const option of [...mountOpts, ...superOpts]) {
    if (option.startsWith("hidepid=") && option !== "hidepid=off" && option !== "hidepid=0")
      return true;
  }
  return false;
}

function probeGroupPresence(
  pgid: number,
  kill: NonNullable<GroupProbeDeps["kill"]> = (target, signal) => process.kill(target, signal),
): "absent" | "present" | "unknown" {
  if (!Number.isInteger(pgid) || pgid <= 1) return "unknown";
  try {
    kill(-pgid, 0);
    return "present";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "absent" : "unknown";
  }
}

type GroupScan = "clear" | "busy" | "unverified-mount";

// F31: Ignore Z/X members only after verifying full proc visibility. Any
// uncertainty counts as busy for callers of groupHasLiveMembers.
function scanGroup(pgid: number, deps: GroupProbeDeps): GroupScan {
  if (!Number.isInteger(pgid) || pgid <= 1) return "clear";
  const checkPgrp = () => probeGroupPresence(pgid, deps.kill);
  const initial = checkPgrp();
  if (initial === "absent") return "clear";
  if (initial === "unknown") return "busy";

  const plat = deps.platform ?? process.platform;
  if (plat !== "linux") return "busy";
  const deadline = deps.deadline ?? Infinity;
  if (performance.now() >= deadline) return "busy";

  const readDir = deps.readdir ?? ((p: string) => readdirSync(p));
  const readText = deps.readFile ?? ((p: string, enc: "latin1") => readFileSync(p, enc));
  const readMountinfo =
    deps.readMountinfo ?? (() => readFileSync("/proc/self/mountinfo", "latin1"));
  let entries: string[];
  try {
    entries = readDir("/proc");
  } catch {
    return "busy";
  }

  let sawDeadMember = false;
  for (const entry of entries) {
    if (performance.now() >= deadline) return "busy";
    if (!/^\d+$/u.test(entry)) continue;
    // The pinned leader makes a group presence check succeed even without
    // peers. Use getpgid to exclude unrelated processes before reading stat.
    const pid = Number(entry);
    const group = pid > 0 && pid <= 2147483647 ? deps.processGroup?.(pid) : undefined;
    if (group === -1 || (group !== undefined && group >= 0 && group !== pgid)) continue;
    let raw: string;
    try {
      raw = readText("/proc/" + entry + "/stat", "latin1");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") continue;
      return "busy";
    }
    const parsed = parseProcStatStateAndPgrp(raw);
    if (parsed === undefined) {
      if (group !== undefined && deps.processGroup?.(pid) === -1) continue;
      return "busy";
    }
    if (parsed.pgrp !== pgid) continue;
    if (parsed.state === "Z" || parsed.state === "X" || parsed.state === "x") {
      sawDeadMember = true;
      continue;
    }
    return "busy";
  }

  if (!sawDeadMember || performance.now() >= deadline)
    return checkPgrp() === "absent" ? "clear" : "busy";
  if (!procHidesPeers(readMountinfo)) return "clear";
  const after = checkPgrp();
  if (after === "absent") return "clear";
  return after === "present" ? "unverified-mount" : "busy";
}

export function groupHasLiveMembers(pgid: number, deps: GroupProbeDeps = {}): boolean {
  return scanGroup(pgid, deps) !== "clear";
}

function scanNativeGroup(pgid: number, deadline: number): GroupScan {
  return scanGroup(pgid, { deadline, processGroup: (pid) => __srProcessGroup(pid) });
}

function signalGroupSigkill(pgid: number): boolean {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
  }
  return true;
}

function mutatorFailure(
  stderrTail: string,
  groupSurvived = false,
  timedOut = false,
): MutatorResult {
  return { ok: false, exitCode: null, signal: null, timedOut, groupSurvived, stderrTail };
}

async function nativeReapOnlyOutcome(
  handle: number,
  pid: number,
  meta: Buffer,
  graceMs: number,
): Promise<{ clean: boolean; groupSurvived: boolean }> {
  if (__srProcReapOnly(handle) !== 0) throw new Error("Cannot reap native mutator.");
  let firstProbeClean: boolean | undefined;
  // The group check runs after waitpid. Later probes can clear survival only.
  const groupSurvived = await nativeGroupSurvived(
    handle,
    pid,
    meta,
    performance.now() + graceMs,
    (pgid) => {
      const present = probeGroupPresence(pgid) !== "absent";
      firstProbeClean ??= !present && (meta.readUInt32LE(4) & nativeSignalFailed) === 0;
      return present;
    },
  );
  return { clean: firstProbeClean === true, groupSurvived };
}

async function superviseNativeMutator(
  path: string,
  args: string[],
  options: MutatorOptions,
  fds: readonly number[],
  graceMs: number,
): Promise<MutatorResult> {
  const deadline = performance.now() + options.timeoutMs;
  const cleanup = protectTransports();
  let handle = 0;
  let timedOut = false;
  try {
    const frame = processFrame(
      { path, args, cwd: options.cwd, env: options.env },
      {
        tail: stderrLimit,
        stdoutLimit: 0,
        lockFds: fds,
      },
    );
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) return mutatorFailure("Mutator deadline expired.", false, true);
    frame.writeUInt32LE(remaining, 20);
    handle = __srProcStart(frame, Buffer.alloc(0));
    if (handle <= 0) return mutatorFailure("Cannot launch native mutator (errno " + -handle + ").");
    const pid = __srProcPid(handle);
    const meta = Buffer.alloc(32);
    const step = (): void => {
      if (__srProcStep(handle, meta) !== 0) throw new Error("Cannot poll native mutator.");
    };
    let idle = 0;
    step();
    while (meta.readUInt32LE(0) === 0 && performance.now() < deadline) {
      idle = meta.readUInt32LE(28) !== 0 ? 0 : Math.min(10, idle + 2);
      await new Promise<void>((resume) => {
        setTimeout(resume, Math.min(idle, Math.max(0, deadline - performance.now())));
      });
      step();
    }
    const finish = meta.readUInt32LE(0) === 1;
    timedOut = (meta.readUInt32LE(4) & nativeTimedOut) !== 0 || performance.now() >= deadline;
    // Linux can look for live peers while the helper keeps the leader pinned.
    let beforeCleanup: GroupScan = "clear";
    if (finish && !timedOut && process.platform === "linux") {
      const live = options.groupAlive?.(pid);
      beforeCleanup = live === undefined ? scanNativeGroup(pid, deadline) : live ? "busy" : "clear";
    }
    timedOut ||= performance.now() >= deadline;
    const cleanExit =
      finish && !timedOut && meta.readInt32LE(8) === 0 && meta.readUInt32LE(12) === 0;
    let groupClean = beforeCleanup !== "busy";
    let groupSurvived: boolean;
    if (cleanExit && beforeCleanup === "unverified-mount") {
      const outcome = await nativeReapOnlyOutcome(handle, pid, meta, graceMs);
      groupClean = outcome.clean;
      groupSurvived = outcome.groupSurvived;
    } else {
      if (__srProcCancel(handle) !== 0) throw new Error("Cannot terminate native mutator.");
      const afterCleanup =
        beforeCleanup === "unverified-mount"
          ? (pgid: number) => probeGroupPresence(pgid) !== "absent"
          : options.groupAlive;
      groupSurvived = await nativeGroupSurvived(
        handle,
        pid,
        meta,
        performance.now() + graceMs,
        afterCleanup,
      );
    }
    const tail = Buffer.alloc(meta.readUInt32LE(24));
    if (__srProcReadStderr(handle, tail, 0) !== tail.length)
      throw new Error("Cannot read native mutator stderr.");
    const code = meta.readInt32LE(8);
    const signum = meta.readUInt32LE(12);
    let signal: NodeJS.Signals | null = null;
    if (signum !== 0) {
      for (const [name, value] of Object.entries(osConstants.signals))
        if (signum === value) {
          signal = name as NodeJS.Signals;
          break;
        }
    }
    const error = meta.readInt32LE(16);
    return {
      ok: finish && !timedOut && groupClean && !groupSurvived && code === 0 && signum === 0,
      exitCode: code === -1 ? null : code,
      signal,
      timedOut,
      groupSurvived,
      stderrTail:
        tail.length === 0 && error !== 0 && !timedOut
          ? "Native mutator failed (errno " + error + ")."
          : tail.toString(),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return mutatorFailure(message, handle > 0, timedOut);
  } finally {
    if (handle > 0) __srProcClose(handle);
    reapTransports();
    cleanup();
  }
}

// Step 4 release and Step 7 removal inherit only the candidate's admission
// lock FDs. Both supervisors bound the group cleanup before releasing locks.
export async function superviseMutator(
  executable: ResolvedProgram,
  args: string[],
  options: MutatorOptions,
): Promise<MutatorResult> {
  const path = programPath(executable);
  const probeAlive = options.groupAlive ?? ((pgid: number) => groupHasLiveMembers(pgid));
  const graceMs =
    options.graceMs !== undefined && Number.isFinite(options.graceMs) && options.graceMs >= 0
      ? options.graceMs
      : groupGraceMs;
  if (
    process.versions.bun !== undefined ||
    !(options.timeoutMs > 0) ||
    options.timeoutMs > 2147483647
  )
    return mutatorFailure(
      "Mutator supervisor requires Node.js or the native build and a valid timeout.",
    );

  const fds = options.lockFds ?? [];
  for (const fd of fds)
    if (!Number.isInteger(fd) || fd < 0) return mutatorFailure("Invalid lock fd.");
  if (process.argv[0] === "scriptc") {
    if (fds.length > 16) return mutatorFailure("Native mutators support at most 16 lock fds.");
    if (fds.some((fd) => fd < 3 || fd > 2147483647))
      return mutatorFailure("Invalid native lock fd.");
    return superviseNativeMutator(path, args, options, fds, graceMs);
  }

  // Keep scriptc static analysis clean by using a 3-slot literal tuple when no
  // extra FDs are passed, and passing lock FDs via stdio array on Node.js.
  const spawnOptions = {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"] as ("ignore" | "pipe" | number)[],
  };
  for (const fd of fds) spawnOptions.stdio.push(fd);

  const cleanup = protectTransports();
  return new Promise<MutatorResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(path, args, spawnOptions);
    } catch (error) {
      cleanup();
      resolve(mutatorFailure(error instanceof Error ? error.message : String(error)));
      return;
    }
    const pid = child.pid;
    if (pid !== undefined && pid > 1) groups.add(pid);

    let settled = false;
    let killing = false;
    let exited = false;
    let timedOut = false;
    let pollTimer: NodeJS.Timeout | undefined;
    let checkGrace: (() => void) | undefined;
    let stderrTail = "";
    const stderrLimit = 65536;

    child.stdout?.on("error", () => undefined);
    child.stdout?.resume();
    child.stderr?.on("error", () => undefined);
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-stderrLimit);
    });

    const finalize = (
      ok: boolean,
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      groupSurvived: boolean,
    ) => {
      if (settled) return;
      settled = true;
      checkGrace = undefined;
      clearTimeout(timer);
      if (pollTimer !== undefined) {
        clearTimeout(pollTimer);
        pollTimer = undefined;
      }
      if (pid !== undefined && pid > 1) groups.delete(pid);
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (!exited) child.unref();
      cleanup();
      resolve({ ok, exitCode, signal, timedOut, groupSurvived, stderrTail });
    };

    const killAndVerify = (
      wasTimeout: boolean,
      exitCode: number | null,
      signal: NodeJS.Signals | null,
    ) => {
      if (settled || killing) return;
      killing = true;
      if (pid === undefined || pid <= 1) {
        finalize(!wasTimeout && exitCode === 0 && signal === null, exitCode, signal, false);
        return;
      }
      // Decide survival via kernel process-group probe (never `groups` set membership),
      // so leader-dies-first descendants cannot bypass survival detection (F19).
      const aliveBefore = probeAlive(pid);
      if (aliveBefore || wasTimeout) {
        if (!signalGroupSigkill(pid)) {
          finalize(false, exitCode, signal, true);
          return;
        }
      }
      if (!wasTimeout && !aliveBefore) {
        finalize(exitCode === 0 && signal === null, exitCode, signal, false);
        return;
      }
      // Bounded grace to let the kernel reap killed group members (including awaiting
      // leader exit without blocking on D-state) and never treating Z-only zombies as live (F31).
      const waitStart = performance.now();
      const poll = () => {
        if (settled) return;
        if (pollTimer !== undefined) {
          clearTimeout(pollTimer);
          pollTimer = undefined;
        }
        const alive = probeAlive(pid);
        if (!alive && exited) {
          finalize(false, exitCode, signal, false);
          return;
        }
        if (performance.now() - waitStart >= graceMs) {
          finalize(false, exitCode, signal, alive);
          return;
        }
        pollTimer = setTimeout(poll, 10);
      };
      checkGrace = poll;
      poll();
    };

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      killAndVerify(true, null, "SIGKILL");
    }, options.timeoutMs);

    child.once("error", (error) => {
      stderrTail = (stderrTail + (stderrTail ? "\n" : "") + error.message).slice(-stderrLimit);
      killAndVerify(timedOut, null, null);
    });

    child.once("exit", (code, signal) => {
      exited = true;
      if (killing) {
        checkGrace?.();
        return;
      }
      killAndVerify(false, code, signal);
    });
  });
}

export interface SetupCommandOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly graceMs?: number;
  readonly maxOutputBytes?: number;
  readonly captureMode?: "head" | "tail";
}

export interface SetupCommandResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly groupSurvived: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly error?: string;
}

// Node-only supervised argv launcher for worktree setup commands and toolchain
// probes. Never invokes a shell; enforces monotonic timeout and process-group
// kill with bounded grace via the same kernel probe as superviseMutator.
export async function superviseSetupCommand(
  executable: ResolvedProgram,
  args: string[],
  options: SetupCommandOptions,
): Promise<SetupCommandResult> {
  const path = programPath(executable);
  const graceMs =
    options.graceMs !== undefined && Number.isFinite(options.graceMs) && options.graceMs >= 0
      ? options.graceMs
      : 200;
  const maxBytes =
    options.maxOutputBytes !== undefined &&
    Number.isSafeInteger(options.maxOutputBytes) &&
    options.maxOutputBytes > 0
      ? options.maxOutputBytes
      : 1024 * 1024;
  const captureMode = options.captureMode ?? "tail";
  const fail = (error: string): SetupCommandResult => ({
    ok: false,
    exitCode: null,
    signal: null,
    timedOut: false,
    groupSurvived: false,
    stdout: "",
    stderr: "",
    truncated: false,
    error,
  });
  if (
    process.argv[0] === "scriptc" ||
    process.versions.bun !== undefined ||
    !(options.timeoutMs > 0) ||
    options.timeoutMs > 2147483647
  ) {
    return fail("Setup command supervisor requires Node.js and a valid timeout.");
  }

  const cleanup = protectTransports();
  return new Promise<SetupCommandResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(path, args, {
        cwd: options.cwd,
        env: options.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      cleanup();
      resolve(fail(error instanceof Error ? error.message : String(error)));
      return;
    }
    const pid = child.pid;
    if (pid !== undefined && pid > 1) groups.add(pid);

    let settled = false;
    let killing = false;
    let exited = false;
    let timedOut = false;
    let truncated = false;
    let spawnError: string | undefined;
    let pollTimer: NodeJS.Timeout | undefined;
    let checkGrace: (() => void) | undefined;
    let outChunks: Buffer[] = [];
    let outBytes = 0;
    let errChunks: Buffer[] = [];
    let errBytes = 0;
    let outEnded = child.stdout === null;
    let errEnded = child.stderr === null;
    let drainTimer: NodeJS.Timeout | undefined;
    let pendingDrain: (() => void) | undefined;

    const append = (which: "out" | "err", chunk: Buffer) => {
      if (chunk.length === 0) return;
      if (captureMode === "head") {
        const cur = which === "out" ? outBytes : errBytes;
        const remaining = maxBytes - cur;
        if (remaining <= 0) {
          truncated = true;
          return;
        }
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        if (chunk.length > remaining) truncated = true;
        if (which === "out") {
          outChunks.push(slice);
          outBytes += slice.length;
        } else {
          errChunks.push(slice);
          errBytes += slice.length;
        }
        return;
      }
      const chunks = which === "out" ? outChunks : errChunks;
      chunks.push(chunk);
      let total = (which === "out" ? outBytes : errBytes) + chunk.length;
      if (total > maxBytes) {
        truncated = true;
        const merged = Buffer.concat(chunks);
        const tail = merged.subarray(merged.length - maxBytes);
        if (which === "out") {
          outChunks = [tail];
          outBytes = tail.length;
        } else {
          errChunks = [tail];
          errBytes = tail.length;
        }
      } else if (which === "out") {
        outBytes = total;
      } else {
        errBytes = total;
      }
    };

    const onStreamEnd = (which: "out" | "err") => {
      if (which === "out") outEnded = true;
      else errEnded = true;
      if (outEnded && errEnded && pendingDrain !== undefined) {
        const done = pendingDrain;
        pendingDrain = undefined;
        if (drainTimer !== undefined) {
          clearTimeout(drainTimer);
          drainTimer = undefined;
        }
        done();
      }
    };

    child.stdout?.on("error", () => onStreamEnd("out"));
    child.stdout?.on("data", (chunk: Buffer) => append("out", chunk));
    child.stdout?.once("end", () => onStreamEnd("out"));
    child.stderr?.on("error", () => onStreamEnd("err"));
    child.stderr?.on("data", (chunk: Buffer) => append("err", chunk));
    child.stderr?.once("end", () => onStreamEnd("err"));

    const finalize = (
      ok: boolean,
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      groupSurvived: boolean,
    ) => {
      if (settled) return;
      settled = true;
      checkGrace = undefined;
      pendingDrain = undefined;
      clearTimeout(timer);
      if (drainTimer !== undefined) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
      if (pollTimer !== undefined) {
        clearTimeout(pollTimer);
        pollTimer = undefined;
      }
      if (pid !== undefined && pid > 1) groups.delete(pid);
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (!exited) child.unref();
      cleanup();
      resolve({
        ok,
        exitCode,
        signal,
        timedOut,
        groupSurvived,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        truncated,
        ...(spawnError !== undefined ? { error: spawnError } : {}),
      });
    };

    const drainAndFinalize = (
      ok: boolean,
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      groupSurvived: boolean,
    ) => {
      if (outEnded && errEnded) {
        finalize(ok, exitCode, signal, groupSurvived);
        return;
      }
      pendingDrain = () => finalize(ok, exitCode, signal, groupSurvived);
      drainTimer = setTimeout(() => {
        if (pendingDrain !== undefined) {
          const done = pendingDrain;
          pendingDrain = undefined;
          done();
        }
      }, graceMs);
    };

    const killAndVerify = (
      wasTimeout: boolean,
      exitCode: number | null,
      signal: NodeJS.Signals | null,
    ) => {
      if (settled || killing) return;
      killing = true;
      if (pid === undefined || pid <= 1) {
        const ok = !wasTimeout && exitCode === 0 && signal === null;
        if (wasTimeout) finalize(ok, exitCode, signal, false);
        else drainAndFinalize(ok, exitCode, signal, false);
        return;
      }
      const aliveBefore = groupHasLiveMembers(pid);
      if (aliveBefore || wasTimeout) {
        if (!signalGroupSigkill(pid)) {
          finalize(false, exitCode, signal, true);
          return;
        }
      }
      if (!wasTimeout && !aliveBefore) {
        drainAndFinalize(exitCode === 0 && signal === null, exitCode, signal, false);
        return;
      }
      const waitStart = performance.now();
      const poll = () => {
        if (settled) return;
        if (pollTimer !== undefined) {
          clearTimeout(pollTimer);
          pollTimer = undefined;
        }
        const alive = groupHasLiveMembers(pid);
        if (!alive && exited) {
          if (wasTimeout) finalize(false, exitCode, signal, false);
          else drainAndFinalize(false, exitCode, signal, false);
          return;
        }
        if (performance.now() - waitStart >= graceMs) {
          finalize(false, exitCode, signal, alive);
          return;
        }
        pollTimer = setTimeout(poll, 10);
      };
      checkGrace = poll;
      poll();
    };

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      killAndVerify(true, null, "SIGKILL");
    }, options.timeoutMs);

    child.once("error", (error) => {
      spawnError = error.message;
      killAndVerify(timedOut, null, null);
    });

    child.once("exit", (code, signal) => {
      exited = true;
      if (killing) {
        checkGrace?.();
        return;
      }
      killAndVerify(false, code, signal);
    });
  });
}
