import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  unlinkSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";

import { shellQuote } from "../shared/output.ts";
import type { ResolvedProgram } from "./git-program.ts";
import {
  flockFd,
  nativeCloseOnExec,
  nativeLockFd,
  resolveFlock,
  type FlockOutcome,
} from "./git.ts";
import {
  closeOnExec,
  currentUid,
  defaultLockDir,
  ensureLockDirectory,
  verifyLockDirectory,
  type DirectoryCheck,
  type DirectoryCheckOptions,
} from "./lock-dir.ts";
import type { AdmissionHold, AdmissionKey, AdmissionLockProvider } from "./platform.ts";

// Default monotonic admission wait budget (D_admit) for Pass 2 and rank-2 locks.
export const defaultAdmitBudgetMs = 5000;
// Default age threshold before opportunistic GC unlinks idle lock files.
export const defaultAdmissionGcMaxAgeMs = 24 * 60 * 60 * 1000;
const backoffStepsMs = [25, 50, 100] as const;
const lockFilePattern = /^[012]-[0-9a-f]{64}\.lock$/u;
const maxRelockAttempts = 8;

export class AdmissionUnavailableError extends Error {
  readonly reason = "admission-unavailable" as const;
  readonly next: string;
  constructor(message: string, next: string) {
    super(message);
    this.name = "AdmissionUnavailableError";
    this.next = next;
  }
}

export function pathAdmissionKey(
  scope: Buffer | string,
  canonicalTarget: Buffer | string,
): AdmissionKey {
  return {
    rank: 0,
    scope: Buffer.isBuffer(scope) ? scope : Buffer.from(scope),
    key: Buffer.isBuffer(canonicalTarget) ? canonicalTarget : Buffer.from(canonicalTarget),
  };
}

export function adminAdmissionKey(
  scope: Buffer | string,
  canonicalAdmin: Buffer | string,
): AdmissionKey {
  return {
    rank: 1,
    scope: Buffer.isBuffer(scope) ? scope : Buffer.from(scope),
    key: Buffer.isBuffer(canonicalAdmin) ? canonicalAdmin : Buffer.from(canonicalAdmin),
  };
}

export function resourcePoolAdmissionKey(
  scope: Buffer | string,
  poolKey: Buffer | string,
): AdmissionKey {
  return {
    rank: 2,
    scope: Buffer.isBuffer(scope) ? scope : Buffer.from(scope),
    key: Buffer.isBuffer(poolKey) ? poolKey : Buffer.from(poolKey),
  };
}

// Strict global total order: (rank, canonical_scope_bytes, canonical_key_bytes) bytewise.
export function compareAdmissionKeys(a: AdmissionKey, b: AdmissionKey): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  const scopeOrder = Buffer.compare(a.scope, b.scope);
  if (scopeOrder !== 0) return scopeOrder;
  return Buffer.compare(a.key, b.key);
}

export function sortAdmissionKeys(keys: readonly AdmissionKey[]): AdmissionKey[] {
  const sorted = [...keys].sort(compareAdmissionKeys);
  const unique: AdmissionKey[] = [];
  for (const item of sorted) {
    const previous = unique[unique.length - 1];
    if (previous !== undefined && compareAdmissionKeys(previous, item) === 0) continue;
    unique.push(item);
  }
  return unique;
}

export function admissionLockFilename(key: AdmissionKey): string {
  const digest = createHash("sha256")
    .update(key.scope)
    .update(Buffer.from([0]))
    .update(key.key)
    .digest("hex");
  return String(key.rank) + "-" + digest + ".lock";
}

export function admissionLockPath(lockDir: string, key: AdmissionKey): string {
  return join(lockDir, admissionLockFilename(key));
}

export function admissionTimeoutDiagnostic(lockDir: string, keys: readonly AdmissionKey[]): string {
  const sorted = sortAdmissionKeys(keys);
  return "fuser -v " + sorted.map((key) => shellQuote(admissionLockPath(lockDir, key))).join(" ");
}

interface HeldLock {
  readonly key: AdmissionKey;
  readonly path: string;
  readonly fd: number;
  readonly dev: bigint;
  readonly ino: bigint;
}

interface HoldState {
  readonly mode: "shared" | "exclusive";
  readonly id: string;
  readonly locks: readonly HeldLock[];
  released: boolean;
}

const activeHoldStates = new WeakMap<AdmissionHold, HoldState>();

// Return the per-acquisition random holdId for a live AdmissionHold, or
// undefined once released or for an unrecognized hold object.
export function holdId(hold: AdmissionHold): string | undefined {
  const state = activeHoldStates.get(hold);
  if (state === undefined || state.released) return undefined;
  return state.id;
}

export type FlockRunner = (
  program: ResolvedProgram,
  fd: number,
  mode: "shared" | "exclusive",
) => Promise<FlockOutcome>;

function admissionFlock(run: FlockRunner = flockFd) {
  // scriptc's numeric fs flags depend on lowering. Confirm the actual FD
  // flag before any spawn can inherit this open description implicitly.
  return async (
    program: ResolvedProgram | "native",
    fd: number,
    mode: "shared" | "exclusive",
    path: string,
  ): Promise<FlockOutcome | "changed"> => {
    if (program === "native") return nativeLockFd(fd, path, mode);
    return process.argv[0] === "scriptc" && !nativeCloseOnExec(fd)
      ? Promise.resolve("error")
      : run(program, fd, mode);
  };
}

export interface LinuxAdmissionOptions {
  readonly lockDir?: string;
  readonly flock?: ResolvedProgram | "native" | null;
  readonly flockRunner?: FlockRunner;
  readonly monotonic?: () => number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly gcMaxAgeMs?: number;
  readonly dirCheck?: DirectoryCheckOptions;
}

export type LinuxAdmissionLockProvider = RetireAdmissionProvider;

export interface RetireAdmissionProvider extends AdmissionLockProvider {
  readonly lockDir: string | undefined;
  diagnoseDirectory(dir: string): DirectoryCheck;
  lockPaths(hold: AdmissionHold): readonly string[];
  holdId?(hold: AdmissionHold): string | undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function closeFdsReverse(locks: readonly HeldLock[]): void {
  for (let i = locks.length - 1; i >= 0; i--) {
    const item = locks[i];
    if (item === undefined) continue;
    try {
      closeSync(item.fd);
    } catch {
      // Ignore already closed descriptors.
    }
  }
}

function validLockFileStat(stat: BigIntStats, uid: number): boolean {
  return stat.isFile() && stat.uid === BigInt(uid) && (stat.mode & 0o077n) === 0n;
}

// Member views can omit exclusive verification. The Linux provider itself
// always supplies it, backed by the private state of its own acquisitions.
interface LinuxAdmissionProvider extends LinuxAdmissionLockProvider {
  verifyHeldExclusive(hold: AdmissionHold, requiredKeys: readonly AdmissionKey[]): Promise<boolean>;
}

export function createLinuxAdmissionProvider(
  options: LinuxAdmissionOptions = {},
): LinuxAdmissionProvider {
  const holds = new WeakMap<AdmissionHold, HoldState>();
  const monotonic = options.monotonic ?? (() => performance.now());
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const gcMaxAgeMs = options.gcMaxAgeMs ?? defaultAdmissionGcMaxAgeMs;
  const runFlock = admissionFlock(options.flockRunner);
  const dirCheckOptions = options.dirCheck ?? {};
  const euid = dirCheckOptions.euid ?? currentUid;

  function resolveDir(): string {
    const dir = options.lockDir ?? defaultLockDir();
    if (dir === undefined)
      throw new AdmissionUnavailableError(
        "Cannot determine admission lock directory without XDG_STATE_HOME or HOME.",
        "Set XDG_STATE_HOME to an owned 0700 directory on a local filesystem outside /tmp.",
      );
    return dir;
  }

  function requireFlock(): ResolvedProgram | "native" {
    const program = options.flock === undefined ? resolveFlock() : (options.flock ?? undefined);
    if (program === undefined)
      throw new AdmissionUnavailableError(
        "flock is not available at /usr/bin/flock or /bin/flock.",
        "Install util-linux so /usr/bin/flock is available, then retry.",
      );
    return program;
  }

  function requireValidDir(dir: string): string {
    const check = ensureLockDirectory(dir, dirCheckOptions);
    if (!check.ok) throw new AdmissionUnavailableError(check.detail, check.next);
    return check.canonical;
  }

  async function acquireOne(
    flock: ResolvedProgram | "native",
    lockPath: string,
    key: AdmissionKey,
    mode: "shared" | "exclusive",
  ): Promise<
    { readonly status: "acquired"; readonly lock: HeldLock } | { readonly status: "busy" }
  > {
    const uid = euid();
    if (uid === undefined)
      throw new AdmissionUnavailableError(
        "Cannot determine effective user id for admission lock.",
        "Run on a POSIX environment with an effective user id.",
      );
    const openFlags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | closeOnExec;
    for (let attempt = 0; attempt < maxRelockAttempts; attempt++) {
      let fd: number;
      try {
        fd = openSync(lockPath, openFlags, 0o600);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ELOOP")
          throw new AdmissionUnavailableError(
            "Admission lock file " + lockPath + " must not be a symlink.",
            "Remove the symlink at " + shellQuote(lockPath) + " and retry.",
          );
        throw new AdmissionUnavailableError(
          "Cannot open admission lock file " + lockPath + ".",
          "Verify permissions on " + shellQuote(lockPath) + " and retry.",
        );
      }
      let opened: BigIntStats;
      try {
        opened = fstatSync(fd, { bigint: true });
      } catch {
        closeSync(fd);
        throw new AdmissionUnavailableError(
          "Cannot stat admission lock file " + lockPath + ".",
          "Verify permissions on " + shellQuote(lockPath) + " and retry.",
        );
      }
      if (!validLockFileStat(opened, uid)) {
        closeSync(fd);
        throw new AdmissionUnavailableError(
          "Admission lock file " + lockPath + " has unsafe owner, type or mode.",
          "Remove or fix " + shellQuote(lockPath) + " so it is an owned 0600 regular file.",
        );
      }
      const outcome = await runFlock(flock, fd, mode, lockPath);
      if (outcome === "changed") {
        closeSync(fd);
        continue;
      }
      if (outcome === "busy") {
        closeSync(fd);
        return { status: "busy" };
      }
      if (outcome !== "ok") {
        closeSync(fd);
        throw new AdmissionUnavailableError(
          "flock failed on " + lockPath + ".",
          "Verify the lock directory is writable on a local filesystem with flock support.",
        );
      }
      let listed: BigIntStats;
      try {
        listed = lstatSync(lockPath, { bigint: true });
      } catch (error) {
        closeSync(fd);
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw new AdmissionUnavailableError(
          "Cannot verify admission lock file " + lockPath + ".",
          "Verify permissions on " + shellQuote(lockPath) + " and retry.",
        );
      }
      let verified: BigIntStats;
      try {
        verified = fstatSync(fd, { bigint: true });
      } catch {
        closeSync(fd);
        throw new AdmissionUnavailableError(
          "Cannot verify admission lock descriptor for " + lockPath + ".",
          "Retry admission.",
        );
      }
      if (!validLockFileStat(verified, uid) || !validLockFileStat(listed, uid)) {
        closeSync(fd);
        throw new AdmissionUnavailableError(
          "Admission lock file " + lockPath + " has unsafe owner, type or mode.",
          "Remove or fix " + shellQuote(lockPath) + " so it is an owned 0600 regular file.",
        );
      }
      if (verified.dev === listed.dev && verified.ino === listed.ino)
        return {
          status: "acquired",
          lock: { key, path: lockPath, fd, dev: verified.dev, ino: verified.ino },
        };
      // Unlinked and recreated between open and flock; close and retry.
      closeSync(fd);
    }
    return { status: "busy" };
  }

  async function tryAcquireAll(
    flock: ResolvedProgram | "native",
    dir: string,
    sortedKeys: readonly AdmissionKey[],
    mode: "shared" | "exclusive",
  ): Promise<HeldLock[] | undefined> {
    const acquired: HeldLock[] = [];
    try {
      for (const key of sortedKeys) {
        const result = await acquireOne(flock, admissionLockPath(dir, key), key, mode);
        if (result.status === "busy") {
          closeFdsReverse(acquired);
          return undefined;
        }
        acquired.push(result.lock);
      }
      return acquired;
    } catch (error) {
      closeFdsReverse(acquired);
      throw error;
    }
  }

  function verifyHeld(hold: AdmissionHold): Promise<boolean> {
    const state = holds.get(hold);
    if (state === undefined || state.released) return Promise.resolve(false);
    const uid = euid();
    if (uid === undefined) return Promise.resolve(false);
    for (const lock of state.locks) {
      try {
        const opened = fstatSync(lock.fd, { bigint: true });
        const listed = lstatSync(lock.path, { bigint: true });
        if (
          !validLockFileStat(opened, uid) ||
          !validLockFileStat(listed, uid) ||
          opened.dev !== lock.dev ||
          opened.ino !== lock.ino ||
          listed.dev !== lock.dev ||
          listed.ino !== lock.ino
        )
          return Promise.resolve(false);
      } catch {
        return Promise.resolve(false);
      }
    }
    return Promise.resolve(true);
  }

  return {
    get lockDir() {
      return options.lockDir ?? defaultLockDir();
    },

    diagnoseDirectory(dir: string): DirectoryCheck {
      return verifyLockDirectory(dir, dirCheckOptions);
    },

    verifyDirectory(dir: string): Promise<boolean> {
      return Promise.resolve(verifyLockDirectory(dir, dirCheckOptions).ok);
    },

    async acquire(
      keys: readonly AdmissionKey[],
      mode: "shared" | "exclusive",
      deadline: number,
    ): Promise<AdmissionHold | undefined> {
      const sorted = sortAdmissionKeys(keys);
      // Snapshot the bytes before the first await. Public hold keys and their
      // buffers remain caller-owned and cannot establish lock coverage.
      const privateKeys = sorted.map(({ rank, scope, key }) => ({
        rank,
        scope: Buffer.from(scope),
        key: Buffer.from(key),
      }));
      const dir = requireValidDir(resolveDir());
      const flock = requireFlock();
      let step = 0;
      for (;;) {
        const locks = await tryAcquireAll(flock, dir, privateKeys, mode);
        if (locks !== undefined) {
          const id = randomBytes(32).toString("hex");
          const state: HoldState = { id, mode, locks, released: false };
          const hold: AdmissionHold = Object.freeze<AdmissionHold>({
            keys: Object.freeze([...sorted]),
            get holdId(): string | undefined {
              return holdId(hold);
            },
          });
          holds.set(hold, state);
          activeHoldStates.set(hold, state);
          return hold;
        }
        const remaining = deadline - monotonic();
        if (remaining <= 0) return undefined;
        const delay = Math.min(
          backoffStepsMs[Math.min(step, backoffStepsMs.length - 1)] ?? 100,
          remaining,
        );
        step++;
        await sleep(delay);
      }
    },

    verifyHeld,

    verifyHeldExclusive(hold, requiredKeys) {
      const state = holds.get(hold);
      if (
        state === undefined ||
        state.released ||
        state.mode !== "exclusive" ||
        requiredKeys.length === 0 ||
        !requiredKeys.every((key) =>
          state.locks.some((lock) => compareAdmissionKeys(lock.key, key) === 0),
        )
      ) {
        return Promise.resolve(false);
      }
      return verifyHeld(hold);
    },

    mutatorFds(hold: AdmissionHold): readonly number[] {
      const state = holds.get(hold);
      if (state === undefined || state.released) return [];
      return state.locks.map((lock) => lock.fd);
    },

    lockPaths(hold: AdmissionHold): readonly string[] {
      const state = holds.get(hold);
      if (state === undefined || state.released) return [];
      return state.locks.map((lock) => lock.path);
    },

    holdId(hold: AdmissionHold): string | undefined {
      const state = holds.get(hold);
      if (state === undefined || state.released) return undefined;
      return state.id;
    },

    release(hold: AdmissionHold): Promise<void> {
      const state = holds.get(hold);
      if (state === undefined || state.released) return Promise.resolve();
      state.released = true;
      activeHoldStates.delete(hold);
      closeFdsReverse(state.locks);
      return Promise.resolve();
    },

    async gc(dir: string): Promise<void> {
      const check = verifyLockDirectory(dir, dirCheckOptions);
      if (!check.ok) return;
      const flock = options.flock === undefined ? resolveFlock() : (options.flock ?? undefined);
      if (flock === undefined) return;
      const uid = euid();
      if (uid === undefined) return;
      const gcLockPath = join(check.canonical, ".gc.lock");
      const openFlags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | closeOnExec;
      let gcFd: number;
      try {
        gcFd = openSync(gcLockPath, openFlags, 0o600);
      } catch {
        return;
      }
      try {
        const gcOutcome = await runFlock(flock, gcFd, "exclusive", gcLockPath);
        if (gcOutcome !== "ok") return;
        let entries: string[];
        try {
          entries = readdirSync(check.canonical);
        } catch {
          return;
        }
        const current = now();
        for (const name of entries) {
          // Never GC .gc.lock or witness/.
          if (name === ".gc.lock" || name === "witness" || !lockFilePattern.test(name)) continue;
          const filePath = join(check.canonical, name);
          let info: ReturnType<typeof lstatSync>;
          try {
            info = lstatSync(filePath);
          } catch {
            continue;
          }
          if (!info.isFile() || info.uid !== uid || current - info.mtimeMs <= gcMaxAgeMs) continue;
          let fd: number;
          try {
            fd = openSync(filePath, constants.O_RDWR | constants.O_NOFOLLOW | closeOnExec);
          } catch {
            continue;
          }
          try {
            const outcome = await runFlock(flock, fd, "exclusive", filePath);
            if (outcome !== "ok") continue;
            const opened = fstatSync(fd, { bigint: true });
            const listed = lstatSync(filePath, { bigint: true });
            if (
              opened.isFile() &&
              listed.isFile() &&
              opened.dev === listed.dev &&
              opened.ino === listed.ino &&
              opened.uid === BigInt(uid)
            ) {
              try {
                unlinkSync(filePath);
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
              }
            }
          } catch {
            // Skip entries that vanish or cannot be unlinked.
          } finally {
            closeSync(fd);
          }
        }
      } finally {
        closeSync(gcFd);
      }
    },
  };
}

export interface AdmissionGroup<T> {
  readonly id: string;
  readonly item: T;
  readonly keys: readonly AdmissionKey[];
}

export interface AdmittedGroup<T> {
  readonly group: AdmissionGroup<T>;
  readonly hold: AdmissionHold;
}

export interface TimedOutGroup<T> {
  readonly group: AdmissionGroup<T>;
  readonly reason: "admission-timeout";
  readonly diagnostic: string;
}

export interface BatchAdmissionOptions<T> {
  readonly mode?: "shared" | "exclusive";
  readonly admitBudgetMs?: number;
  readonly monotonic?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onPass1?: (admitted: readonly AdmittedGroup<T>[]) => Promise<void>;
  readonly onPass2?: (admitted: readonly AdmittedGroup<T>[]) => Promise<void>;
}

export interface BatchAdmissionResult<T> {
  readonly pass1Ids: readonly string[];
  readonly pass2Ids: readonly string[];
  readonly timedOut: readonly TimedOutGroup<T>[];
}

function compareGroups<T>(a: AdmissionGroup<T>, b: AdmissionGroup<T>): number {
  const ka = sortAdmissionKeys(a.keys);
  const kb = sortAdmissionKeys(b.keys);
  const len = Math.min(ka.length, kb.length);
  for (let i = 0; i < len; i++) {
    const left = ka[i];
    const right = kb[i];
    if (left === undefined || right === undefined) break;
    const cmp = compareAdmissionKeys(left, right);
    if (cmp !== 0) return cmp;
  }
  if (ka.length !== kb.length) return ka.length - kb.length;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

async function releaseAll<T>(
  provider: AdmissionLockProvider,
  admitted: readonly AdmittedGroup<T>[],
): Promise<void> {
  for (let i = admitted.length - 1; i >= 0; i--) {
    const entry = admitted[i];
    if (entry !== undefined) await provider.release(entry.hold);
  }
}

// Two-pass non-blocking batch admission with D_admit (5 s default).
// Pass 1 attempts every independent group non-blocking in global total order;
// free groups run immediately while contended groups hold zero locks.
// Pass 2 starts the D_admit monotonic timer strictly AFTER Pass 1 completes,
// retrying contended groups with 25 -> 50 -> 100 ms backoff holding zero locks
// during backoff so AB-BA deadlocks are impossible.
export async function admitBatch<T>(
  provider: AdmissionLockProvider & { readonly lockDir?: string | undefined },
  groups: readonly AdmissionGroup<T>[],
  options: BatchAdmissionOptions<T> = {},
): Promise<BatchAdmissionResult<T>> {
  const mode = options.mode ?? "exclusive";
  const admitBudgetMs = options.admitBudgetMs ?? defaultAdmitBudgetMs;
  const monotonic = options.monotonic ?? (() => performance.now());
  const sleep = options.sleep ?? defaultSleep;
  const ordered = [...groups].sort(compareGroups);

  // Pass 1: immediate non-blocking attempt per group.
  const pass1: AdmittedGroup<T>[] = [];
  const contended: AdmissionGroup<T>[] = [];
  try {
    for (const group of ordered) {
      const hold = await provider.acquire(group.keys, mode, monotonic());
      if (hold !== undefined) pass1.push({ group, hold });
      else contended.push(group);
    }
    if (pass1.length > 0 && options.onPass1 !== undefined) await options.onPass1(pass1);
  } finally {
    await releaseAll(provider, pass1);
  }

  const pass1Ids = pass1.map(({ group }) => group.id);
  if (contended.length === 0) return { pass1Ids, pass2Ids: [], timedOut: [] };

  // Pass 2: start D_admit monotonic timer at the end of Pass 1.
  const deadline = monotonic() + admitBudgetMs;
  let step = 0;
  let pass2: AdmittedGroup<T>[] = [];
  let stillBusy: AdmissionGroup<T>[] = contended;

  try {
    for (;;) {
      const acquired: AdmittedGroup<T>[] = [];
      const busy: AdmissionGroup<T>[] = [];
      try {
        for (const group of contended) {
          const hold = await provider.acquire(group.keys, mode, monotonic());
          if (hold !== undefined) acquired.push({ group, hold });
          else busy.push(group);
        }
      } catch (error) {
        await releaseAll(provider, acquired);
        throw error;
      }

      const remaining = deadline - monotonic();
      if (busy.length === 0 || remaining <= 0) {
        pass2 = acquired;
        stillBusy = busy;
        break;
      }
      // Hold zero locks while backing off so concurrent batches cannot AB-BA deadlock.
      await releaseAll(provider, acquired);
      const delay = Math.min(
        backoffStepsMs[Math.min(step, backoffStepsMs.length - 1)] ?? 100,
        remaining,
      );
      step++;
      await sleep(delay);
    }

    if (pass2.length > 0 && options.onPass2 !== undefined) await options.onPass2(pass2);
  } finally {
    await releaseAll(provider, pass2);
  }

  return {
    pass1Ids,
    pass2Ids: pass2.map(({ group }) => group.id),
    timedOut: stillBusy.map((group) => ({
      group,
      reason: "admission-timeout",
      diagnostic: admissionTimeoutDiagnostic(provider.lockDir ?? "", group.keys),
    })),
  };
}

export type AdmissionProbeResult = "busy" | "free" | "unknown";

export interface AdmissionProbeOptions {
  readonly lockDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly flock?: ResolvedProgram | "native" | null;
  readonly flockRunner?: FlockRunner;
  readonly dirCheck?: DirectoryCheckOptions;
}

// F24: read-only, non-blocking probe checking whether any exclusive admission
// holder is currently active on `keys`. Never creates directories or lock files,
// never blocks, and returns "unknown" when flock or the lock dir is unusable.
export async function probeAdmissionHeld(
  keys: readonly AdmissionKey[],
  options: AdmissionProbeOptions = {},
): Promise<AdmissionProbeResult> {
  if (keys.length === 0) return "free";
  const dir = options.lockDir ?? defaultLockDir(options.env);
  if (dir === undefined) return "unknown";
  const dirCheckOptions = options.dirCheck ?? {};
  const check = verifyLockDirectory(dir, dirCheckOptions);
  if (!check.ok) return check.code === "missing" ? "free" : "unknown";
  const flock = options.flock === undefined ? resolveFlock() : (options.flock ?? undefined);
  if (flock === undefined) return "unknown";
  const euid = dirCheckOptions.euid ?? currentUid;
  const uid = euid();
  if (uid === undefined) return "unknown";
  const runFlock = admissionFlock(options.flockRunner);
  const openFlags =
    constants.O_RDONLY |
    constants.O_NOFOLLOW |
    closeOnExec |
    (flock === "native" ? constants.O_NONBLOCK : 0);
  const sorted = sortAdmissionKeys(keys);
  let sawError = false;
  for (const key of sorted) {
    const filePath = admissionLockPath(check.canonical, key);
    let fd: number;
    try {
      fd = openSync(filePath, openFlags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      sawError = true;
      continue;
    }
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!validLockFileStat(opened, uid)) {
        sawError = true;
        continue;
      }
      const outcome = await runFlock(flock, fd, "shared", filePath);
      if (outcome === "busy") return "busy";
      if (outcome !== "ok") sawError = true;
    } catch {
      sawError = true;
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore descriptor close errors during probe cleanup.
      }
    }
  }
  return sawError ? "unknown" : "free";
}

// Acquire a rank-2 resource-pool lock with bounded backoff up to D_admit (O14).
export async function acquireResourcePool(
  provider: AdmissionLockProvider & { readonly lockDir?: string | undefined },
  poolKey: AdmissionKey,
  options: {
    readonly admitBudgetMs?: number;
    readonly monotonic?: () => number;
  } = {},
): Promise<
  | { readonly ok: true; readonly hold: AdmissionHold }
  | { readonly ok: false; readonly reason: "admission-timeout"; readonly diagnostic: string }
> {
  if (poolKey.rank !== 2) throw new Error("Resource pool lock must use rank 2.");
  const monotonic = options.monotonic ?? (() => performance.now());
  const deadline = monotonic() + (options.admitBudgetMs ?? defaultAdmitBudgetMs);
  const hold = await provider.acquire([poolKey], "exclusive", deadline);
  if (hold !== undefined) return { ok: true, hold };
  return {
    ok: false,
    reason: "admission-timeout",
    diagnostic: admissionTimeoutDiagnostic(provider.lockDir ?? "", [poolKey]),
  };
}
