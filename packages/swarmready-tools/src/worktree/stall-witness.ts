import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { basename, join } from "node:path";

import { shellQuote } from "../shared/output.ts";
import type { ResolvedProgram } from "./git-program.ts";
import { flockFd, nativeLockFd, resolveFlock, type FlockOutcome } from "./git.ts";
import {
  closeOnExec,
  defaultWitnessDir,
  ensureLockDirectory,
  verifyLockDirectory,
  type DirectoryCheckOptions,
} from "./lock-dir.ts";
import type { StallState, StallWitnessProvider } from "./platform.ts";
import {
  noopStallWitness,
  runWithWitnessContext,
  type ActiveWitnessContext,
} from "./witness-context.ts";

// Default post-SIGKILL grace period and poll interval (B8).
export const defaultWitnessGraceMs = 200;
export const defaultWitnessPollMs = 15;
// F32: busy active-* files older than helper cap plus grace are promoted to stalled-*.
export const defaultStaleBusyMaxAgeMs = 10_000;
// Free active-* files already probed past helper cap plus grace are unlinked
// on the same pass so orphaned witnesses are not re-probed repeatedly (N3).
export const defaultStaleFreeMaxAgeMs = defaultStaleBusyMaxAgeMs;

const scopePattern = /^[a-z]+-[0-9a-z]+$/u;
const numericPattern = /^\d+$/u;
let witnessSequence = 0;

function hashBytes(input: string | Buffer): string {
  return createHash("sha256")
    .update(Buffer.isBuffer(input) ? input : Buffer.from(input))
    .digest("hex");
}

// Per-repo witness scope once canonical common-dir is known (F14).
export function repoWitnessScope(canonicalCommon: string | Buffer): string {
  return "repo-" + hashBytes(canonicalCommon);
}

// Global witness scope for supervised process and container scans (F14).
export const procWitnessScope = "proc-global";

// F34: witness scopes for helpers that run before canonical common-dir is known.
export function discoverWitnessScope(repoPath: string | Buffer): string {
  return "discover-" + hashBytes(repoPath);
}

export function configWitnessScope(configPath: string | Buffer): string {
  return "config-" + hashBytes(configPath);
}

export function pathWitnessScope(searchPath: string | Buffer): string {
  return "path-" + hashBytes(searchPath);
}

export function isValidWitnessScope(scope: string): boolean {
  return scopePattern.test(scope);
}

export class StalledWitnessError extends Error {
  readonly reason = "inspection-timeout" as const;
  readonly scope: string;
  readonly witnessPath: string | undefined;
  readonly diagnostic: string;
  constructor(scope: string, witnessPath: string | undefined, diagnostic: string) {
    super("Opaque I/O blocked by stalled witness for " + scope + ".");
    this.name = "StalledWitnessError";
    this.scope = scope;
    this.witnessPath = witnessPath;
    this.diagnostic = diagnostic;
  }
}

export interface ParsedProcStat {
  readonly state: string;
  readonly ppid: number;
  readonly pgrp: number;
}

// Parse /proc/<pid>/stat safely even when comm contains spaces or ')'.
export function parseProcStat(content: string): ParsedProcStat | undefined {
  const closeParen = content.lastIndexOf(") ");
  if (closeParen < 0) return undefined;
  const fields = content
    .slice(closeParen + 2)
    .trim()
    .split(" ");
  const state = fields[0];
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  if (
    state === undefined ||
    state.length !== 1 ||
    !Number.isInteger(ppid) ||
    !Number.isInteger(pgrp)
  )
    return undefined;
  return { state, ppid, pgrp };
}

// F33: return PIDs/TIDs in process group `pgid` currently in uninterruptible
// sleep (state 'D'). Healthy large-heap processes releasing memory in exit_mm
// stay in R/S and are never reported here.
export function processGroupDStatePids(pgid: number, procRoot = "/proc"): number[] {
  if (!Number.isInteger(pgid) || pgid <= 1) return [];
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return [];
  }
  const found = new Set<number>();
  for (const name of entries) {
    if (!numericPattern.test(name)) continue;
    const pid = Number(name);
    let parsed: ParsedProcStat | undefined;
    try {
      parsed = parseProcStat(readFileSync(join(procRoot, name, "stat"), "latin1"));
    } catch {
      continue;
    }
    if (parsed === undefined || parsed.pgrp !== pgid) continue;
    if (parsed.state === "D") found.add(pid);
    let tasks: string[];
    try {
      tasks = readdirSync(join(procRoot, name, "task"));
    } catch {
      continue;
    }
    for (const tidName of tasks) {
      if (!numericPattern.test(tidName)) continue;
      try {
        const taskStat = parseProcStat(
          readFileSync(join(procRoot, name, "task", tidName, "stat"), "latin1"),
        );
        if (taskStat?.state === "D") found.add(Number(tidName));
      } catch {
        // Task exited concurrently.
      }
    }
  }
  return [...found].sort((a, b) => a - b);
}

// Best-effort lookup of our own PIDs holding an open descriptor on `targetPath`
// so the stalled diagnostic can include concrete PIDs without placeholders.
function findHolderPids(targetPath: string, procRoot = "/proc"): number[] {
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return [];
  }
  const pids = new Set<number>();
  for (const name of entries) {
    if (!numericPattern.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    let fds: string[];
    try {
      fds = readdirSync(join(procRoot, name, "fd"));
    } catch {
      continue;
    }
    for (const fdName of fds) {
      try {
        if (readlinkSync(join(procRoot, name, "fd", fdName)) === targetPath) {
          pids.add(pid);
          break;
        }
      } catch {
        // Descriptor vanished or unreadable.
      }
    }
  }
  return [...pids].sort((a, b) => a - b);
}

export function witnessDiagnostic(witnessPath: string, pids: readonly number[] = []): string {
  const base = "fuser -v " + shellQuote(witnessPath);
  if (pids.length === 0) return base;
  return base + "; ps -o pid,stat,wchan -p " + pids.join(",");
}

export type WitnessFlockRunner = (
  program: ResolvedProgram,
  fd: number,
  mode: "shared" | "exclusive",
) => Promise<FlockOutcome>;

export type TimeoutOutcome =
  | { readonly action: "gone" }
  | { readonly action: "unlinked" }
  | { readonly action: "renamed"; readonly stalledPath: string; readonly dPids: readonly number[] }
  | { readonly action: "kept-active" }
  | { readonly action: "skipped" };

export interface StallProbeDetail {
  readonly state: StallState;
  readonly witnessPath?: string;
  readonly diagnostic?: string;
}

export interface GcResult {
  readonly unlinked: number;
  readonly promoted: number;
}

export interface LinuxStallWitnessOptions {
  readonly witnessDir?: string;
  readonly flock?: ResolvedProgram | "native" | null;
  readonly flockRunner?: WitnessFlockRunner;
  readonly graceMs?: number;
  readonly pollMs?: number;
  readonly staleBusyMaxAgeMs?: number;
  readonly staleFreeMaxAgeMs?: number;
  readonly now?: () => number;
  readonly monotonic?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly degradeOnError?: boolean;
  readonly procRoot?: string;
  readonly dStatePidsForGroup?: (pgid: number) => readonly number[];
  readonly dirCheck?: DirectoryCheckOptions;
}

export interface LinuxStallWitnessProvider extends StallWitnessProvider {
  readonly witnessDir: string | undefined;
  probeStalledDetail(scope: string): Promise<StallProbeDetail>;
  handleActiveTimeout(
    scope: string,
    activePath: string,
    pgid: number | undefined,
  ): Promise<TimeoutOutcome>;
  gcStaleActiveDetail(scope: string): Promise<GcResult>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function sameInode(fd: number, filePath: string): boolean {
  try {
    const opened = fstatSync(fd, { bigint: true });
    const listed = lstatSync(filePath, { bigint: true });
    return (
      opened.isFile() && listed.isFile() && opened.dev === listed.dev && opened.ino === listed.ino
    );
  } catch {
    return false;
  }
}

function unlinkIfSame(filePath: string, fd: number): boolean {
  if (!sameInode(fd, filePath)) return false;
  try {
    unlinkSync(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function stalledPathFor(activePath: string): string | undefined {
  const name = basename(activePath);
  if (!name.startsWith("active-")) return undefined;
  return join(activePath.slice(0, activePath.length - name.length), "stalled-" + name.slice(7));
}

export function createLinuxStallWitness(
  options: LinuxStallWitnessOptions = {},
): LinuxStallWitnessProvider {
  const runFlock: WitnessFlockRunner = options.flockRunner ?? flockFd;
  const graceMs = options.graceMs ?? defaultWitnessGraceMs;
  const pollMs = options.pollMs ?? defaultWitnessPollMs;
  const staleBusyMaxAgeMs = options.staleBusyMaxAgeMs ?? defaultStaleBusyMaxAgeMs;
  const staleFreeMaxAgeMs = options.staleFreeMaxAgeMs ?? defaultStaleFreeMaxAgeMs;
  const now = options.now ?? (() => Date.now());
  const monotonic = options.monotonic ?? (() => performance.now());
  const sleep = options.sleep ?? defaultSleep;
  const degradeOnError = options.degradeOnError ?? false;
  const procRoot = options.procRoot ?? "/proc";
  const dStatePidsForGroup =
    options.dStatePidsForGroup ?? ((pgid: number) => processGroupDStatePids(pgid, procRoot));
  const dirCheckOptions = options.dirCheck ?? {};
  // Track the latest active helper per scope for direct handleTimeout(scope) callers.
  const latestActive = new Map<
    string,
    { readonly file: string; readonly pgid: number | undefined }
  >();

  function getFlock(): ResolvedProgram | "native" | undefined {
    return options.flock === undefined ? resolveFlock() : (options.flock ?? undefined);
  }

  function resolveVerifiedDir(create: boolean): string | undefined {
    const dir = options.witnessDir ?? defaultWitnessDir();
    if (dir === undefined) return undefined;
    const check = create
      ? ensureLockDirectory(dir, dirCheckOptions)
      : verifyLockDirectory(dir, dirCheckOptions);
    return check.ok ? check.canonical : undefined;
  }

  // Open without O_CREAT or symlink follow and probe ONLY with LOCK_SH|LOCK_NB.
  async function sharedProbe(
    flock: ResolvedProgram | "native",
    filePath: string,
  ): Promise<
    | { readonly status: "gone" }
    | { readonly status: "busy"; readonly fd: number }
    | { readonly status: "free"; readonly fd: number }
    | { readonly status: "error" }
  > {
    let fd: number;
    try {
      fd = openSync(
        filePath,
        constants.O_RDONLY |
          constants.O_NOFOLLOW |
          closeOnExec |
          (flock === "native" ? constants.O_NONBLOCK : 0),
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || (flock !== "native" && code === "ELOOP")) return { status: "gone" };
      return { status: "error" };
    }
    const outcome =
      flock === "native"
        ? nativeLockFd(fd, filePath, "shared")
        : await runFlock(flock, fd, "shared");
    if (outcome === "changed") {
      closeSync(fd);
      try {
        lstatSync(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "gone" };
      }
      return { status: "error" };
    }
    if (outcome === "ok") return { status: "free", fd };
    if (outcome === "busy") return { status: "busy", fd };
    closeSync(fd);
    return { status: "error" };
  }

  async function probeStalledDetail(scope: string): Promise<StallProbeDetail> {
    if (!isValidWitnessScope(scope))
      return degradeOnError ? { state: "clear" } : { state: "unknown" };
    const flock = getFlock();
    const dir = resolveVerifiedDir(false);
    if (flock === undefined || dir === undefined)
      return degradeOnError ? { state: "clear" } : { state: "unknown" };
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return degradeOnError ? { state: "clear" } : { state: "unknown" };
    }
    const prefix = "stalled-" + scope + "-";
    for (const name of entries) {
      if (!name.startsWith(prefix) || !name.endsWith(".lock")) continue;
      const filePath = join(dir, name);
      const probe = await sharedProbe(flock, filePath);
      if (probe.status === "gone") continue;
      if (probe.status === "error")
        return degradeOnError ? { state: "clear" } : { state: "unknown" };
      if (probe.status === "busy") {
        closeSync(probe.fd);
        const pids = flock === "native" ? [] : findHolderPids(filePath, procRoot);
        return {
          state: "stalled",
          witnessPath: filePath,
          diagnostic:
            flock === "native" ? "lsof " + shellQuote(filePath) : witnessDiagnostic(filePath, pids),
        };
      }
      // Free: holder died. Clean up via fstat === lstat without ever taking LOCK_EX.
      try {
        unlinkIfSame(filePath, probe.fd);
      } catch {
        // Ignore concurrent cleanup errors.
      } finally {
        closeSync(probe.fd);
      }
    }
    return { state: "clear" };
  }

  async function gcStaleActiveDetail(scope: string): Promise<GcResult> {
    const all = scope === "*" || scope === "";
    if (!all && !isValidWitnessScope(scope)) return { unlinked: 0, promoted: 0 };
    const flock = getFlock();
    const dir = resolveVerifiedDir(false);
    if (flock === undefined || dir === undefined) return { unlinked: 0, promoted: 0 };
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return { unlinked: 0, promoted: 0 };
    }
    const prefix = all ? "active-" : "active-" + scope + "-";
    const current = now();
    let unlinked = 0;
    let promoted = 0;
    for (const name of entries) {
      if (!name.startsWith(prefix) || !name.endsWith(".lock")) continue;
      const filePath = join(dir, name);
      let info: ReturnType<typeof lstatSync>;
      try {
        info = lstatSync(filePath);
      } catch {
        continue;
      }
      if (!info.isFile()) continue;
      const ageMs = current - info.mtimeMs;
      if (ageMs <= staleBusyMaxAgeMs && ageMs <= staleFreeMaxAgeMs) continue;
      const probe = await sharedProbe(flock, filePath);
      if (probe.status === "gone" || probe.status === "error") continue;
      try {
        if (probe.status === "busy") {
          // F32: busy active-* older than helper cap + grace (crashed parent)
          // is promoted to stalled-* so the next run does not relaunch into the stall.
          if (ageMs > staleBusyMaxAgeMs && sameInode(probe.fd, filePath)) {
            const target = stalledPathFor(filePath);
            if (target !== undefined) {
              try {
                renameSync(filePath, target);
                promoted++;
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
              }
            }
          }
        } else if (ageMs > staleFreeMaxAgeMs) {
          if (unlinkIfSame(filePath, probe.fd)) unlinked++;
        }
      } catch {
        // Skip entries that vanish or cannot be updated concurrently.
      } finally {
        closeSync(probe.fd);
      }
    }
    return { unlinked, promoted };
  }

  async function handleActiveTimeout(
    _scope: string,
    activePath: string,
    pgid: number | undefined,
  ): Promise<TimeoutOutcome> {
    const flock = getFlock();
    if (flock === undefined) return { action: "skipped" };
    const start = monotonic();
    for (;;) {
      const probe = await sharedProbe(flock, activePath);
      if (probe.status === "gone") return { action: "gone" };
      if (probe.status === "error") return { action: "skipped" };
      if (probe.status === "free") {
        try {
          unlinkIfSame(activePath, probe.fd);
        } catch {
          // Ignore concurrent unlink.
        } finally {
          closeSync(probe.fd);
        }
        return { action: "unlinked" };
      }
      closeSync(probe.fd);
      const elapsed = monotonic() - start;
      if (elapsed >= graceMs) break;
      await sleep(Math.min(pollMs, graceMs - elapsed));
    }

    // F33: rename to stalled-* ONLY when a member of the helper's process group
    // is in state 'D'. Healthy large-heap processes still releasing memory in
    // exit_mm stay in R/S and must not trigger a false stall.
    // Darwin has no procfs D-state check. A surviving lock after grace blocks reuse.
    const dPids = flock === "native" || pgid === undefined ? [] : [...dStatePidsForGroup(pgid)];
    const finalProbe = await sharedProbe(flock, activePath);
    if (finalProbe.status === "gone") return { action: "gone" };
    if (finalProbe.status === "error") return { action: "skipped" };
    if (finalProbe.status === "free") {
      try {
        unlinkIfSame(activePath, finalProbe.fd);
      } catch {
        // Ignore concurrent unlink.
      } finally {
        closeSync(finalProbe.fd);
      }
      return { action: "unlinked" };
    }
    try {
      if (flock !== "native" && dPids.length === 0) return { action: "kept-active" };
      if (!sameInode(finalProbe.fd, activePath)) return { action: "gone" };
      const target = stalledPathFor(activePath);
      if (target === undefined) return { action: "skipped" };
      try {
        renameSync(activePath, target);
        return { action: "renamed", stalledPath: target, dPids };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { action: "gone" };
        return { action: "skipped" };
      }
    } finally {
      closeSync(finalProbe.fd);
    }
  }

  async function cleanupCompletedActive(activePath: string): Promise<void> {
    const flock = getFlock();
    if (flock === undefined) return;
    const probe = await sharedProbe(flock, activePath);
    if (probe.status === "gone" || probe.status === "error") return;
    try {
      if (probe.status === "free") unlinkIfSame(activePath, probe.fd);
    } catch {
      // Ignore concurrent cleanup.
    } finally {
      closeSync(probe.fd);
    }
  }

  function createActiveFile(dir: string, scope: string): string | undefined {
    const suffix = randomBytes(4).toString("hex");
    const name =
      "active-" +
      scope +
      "-" +
      String(process.pid) +
      "-" +
      String(++witnessSequence) +
      "-" +
      suffix +
      ".lock";
    const filePath = join(dir, name);
    try {
      const fd = openSync(
        filePath,
        constants.O_CREAT |
          constants.O_EXCL |
          constants.O_RDWR |
          constants.O_NOFOLLOW |
          closeOnExec,
        0o600,
      );
      closeSync(fd);
      return filePath;
    } catch {
      return undefined;
    }
  }

  const provider: LinuxStallWitnessProvider = {
    get witnessDir() {
      return options.witnessDir ?? defaultWitnessDir();
    },

    probeStalledDetail,

    async probeStalled(scope: string): Promise<StallState> {
      return (await probeStalledDetail(scope)).state;
    },

    gcStaleActiveDetail,

    async gcStaleActive(scope: string): Promise<void> {
      await gcStaleActiveDetail(scope);
    },

    handleActiveTimeout,

    async handleTimeout(scope: string): Promise<void> {
      const active = latestActive.get(scope);
      if (active !== undefined) {
        latestActive.delete(scope);
        await handleActiveTimeout(scope, active.file, active.pgid);
        return;
      }
      await gcStaleActiveDetail(scope);
    },

    async wrapHelper<T>(scope: string, run: () => Promise<T>): Promise<T> {
      if (!isValidWitnessScope(scope)) {
        if (degradeOnError) return run();
        throw new StalledWitnessError(scope, undefined, "Invalid stall witness scope.");
      }
      const flock = getFlock();
      const dir = resolveVerifiedDir(true);
      if (flock === undefined || dir === undefined) {
        if (degradeOnError) return run();
        throw new StalledWitnessError(
          scope,
          undefined,
          "Stall witness directory or flock is unavailable.",
        );
      }
      await gcStaleActiveDetail(scope);
      const probe = await probeStalledDetail(scope);
      if (probe.state === "stalled")
        throw new StalledWitnessError(
          scope,
          probe.witnessPath,
          probe.diagnostic ?? "fuser -v " + shellQuote(probe.witnessPath ?? dir),
        );
      if (probe.state === "unknown" && !degradeOnError)
        throw new StalledWitnessError(scope, undefined, "Stall witness probe failed.");

      const context: ActiveWitnessContext = {
        scope,
        async prepareHelper(helperScope) {
          const check = await probeStalledDetail(helperScope);
          if (check.state === "stalled") return { action: "blocked", diagnostic: check.diagnostic };
          if (check.state === "unknown")
            return degradeOnError
              ? { action: "bypass" }
              : { action: "blocked", diagnostic: undefined };
          const currentFlock = getFlock();
          const currentDir = resolveVerifiedDir(false);
          if (currentFlock === undefined || currentDir === undefined)
            return degradeOnError
              ? { action: "bypass" }
              : { action: "blocked", diagnostic: undefined };
          const file = createActiveFile(currentDir, helperScope);
          if (file === undefined)
            return degradeOnError
              ? { action: "bypass" }
              : { action: "blocked", diagnostic: undefined };
          latestActive.set(helperScope, { file, pgid: undefined });
          return {
            action: "launch",
            launch: { program: currentFlock, args: ["-n", "-F", "--", file], file },
          };
        },
        async finishHelper(helperScope, file, timedOut, pid) {
          latestActive.set(helperScope, { file, pgid: pid });
          if (timedOut) {
            await handleActiveTimeout(helperScope, file, pid);
          } else {
            await cleanupCompletedActive(file);
          }
          if (latestActive.get(helperScope)?.file === file) latestActive.delete(helperScope);
        },
      };

      return runWithWitnessContext(context, run);
    },
  };

  return provider;
}

export interface InventoryWitnessResolution {
  readonly degraded: boolean;
  readonly reason?: string;
  readonly provider: StallWitnessProvider;
}

export interface InventoryWitnessOptions {
  readonly platform?: NodeJS.Platform;
  readonly witnessDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly flock?: ResolvedProgram | null;
  readonly dirCheck?: DirectoryCheckOptions;
  readonly witnessOptions?: Omit<
    LinuxStallWitnessOptions,
    "witnessDir" | "flock" | "degradeOnError" | "dirCheck"
  >;
}

// F34: inventory degrades to a no-op stall witness when not on Linux, when
// flock is missing, OR when the witness directory is unusable (wrong owner,
// wrong mode, symlink, /tmp, NFS/FUSE/non-local FS, or read-only).
export function resolveInventoryStallWitness(
  options: InventoryWitnessOptions = {},
): InventoryWitnessResolution {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux")
    return {
      degraded: true,
      reason: "platform:" + platform,
      provider: noopStallWitness,
    };
  const flock = options.flock === undefined ? resolveFlock() : (options.flock ?? undefined);
  if (flock === undefined)
    return {
      degraded: true,
      reason: "flock-missing",
      provider: noopStallWitness,
    };
  const dir = options.witnessDir ?? defaultWitnessDir(undefined, options.env);
  if (dir === undefined)
    return {
      degraded: true,
      reason: "witness-dir-unset",
      provider: noopStallWitness,
    };
  const check = ensureLockDirectory(dir, options.dirCheck);
  if (!check.ok)
    return {
      degraded: true,
      reason: "witness-dir-" + check.code,
      provider: noopStallWitness,
    };
  return {
    degraded: false,
    provider: createLinuxStallWitness({
      ...options.witnessOptions,
      witnessDir: check.canonical,
      flock,
      degradeOnError: true,
      ...(options.dirCheck === undefined ? {} : { dirCheck: options.dirCheck }),
    }),
  };
}

export function inventoryStallWitness(options?: InventoryWitnessOptions): StallWitnessProvider {
  return resolveInventoryStallWitness(options).provider;
}
