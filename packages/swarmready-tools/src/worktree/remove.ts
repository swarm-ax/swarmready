import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { shellQuote } from "../shared/output.ts";
import type { LinuxAdmissionLockProvider } from "./admission.ts";
import { containerNext } from "./containers.ts";
import { launchDarwinRemoval } from "./darwin-launch.ts";
import { gitProgramPath, type GitProgram } from "./git-program.ts";
import {
  inspectGit,
  isDarwinLoaderEnvKey,
  pinnedGitEnvDefaults,
  pinnedGitSettings,
  superviseMutator,
  type PathStatResult,
} from "./git.ts";
import {
  builtInRecoveryCommand,
  commitTerminalRecord,
  defaultJournalDir,
  dispatchRecordPath,
  displayPathBytes,
  hexToPathBytes,
  utf8PathBytes,
  withExcludedDirs,
  type DispatchRecord,
  type RecoveryBranchKey,
} from "./journal.ts";
import { closeOnExec, type DirectoryCheckOptions } from "./lock-dir.ts";
import { nestedMountNext, type Table } from "./mounts.ts";
import type { AdmissionHold } from "./platform.ts";
import type { LinuxProcessMountProvider } from "./process-mount.ts";
import { classifyDispatchState } from "./recovery.ts";
import { registrations } from "./registrations.ts";
import { hasUserinfo } from "./remote-url.ts";
import { defaultCommitBudgetMs } from "./revalidation.ts";
import type { Step7LaunchPayload } from "./seal.ts";

export const defaultPostBudgetMs = 2000;

const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface RemoveCandidateOptions {
  readonly repo: string;
  readonly common: string;
  readonly program: GitProgram;
  readonly payload: Step7LaunchPayload;
  readonly dispatchRecord: DispatchRecord;
  readonly baselineMountTable: Table;
  readonly admission: LinuxAdmissionLockProvider;
  readonly hold: AdmissionHold;
  readonly processMount: LinuxProcessMountProvider;
  readonly processAllowlist?: string[] | undefined;
  readonly journalDir?: string;
  readonly journalDirCheck?: DirectoryCheckOptions;
  readonly commitBudgetMs?: number;
  readonly postBudgetMs?: number;
  readonly retryCommand: string;
  readonly recoveryCommand?: string;
  readonly listCommand?: string;
  readonly now?: () => number;
  readonly monotonic?: () => number;
  readonly groupAlive?: (pgid: number) => boolean;
  readonly graceMs?: number;
  readonly lstatPath?: (path: string) => PathStatResult;
  readonly onEvent?: (event: string) => void | Promise<void>;
}

export type RemoveCandidateResult =
  | {
      readonly ok: true;
      readonly verdict: "retired";
      readonly reason: "retired";
      readonly next: string;
      readonly exitCode: 0;
      readonly mutated: true;
      readonly completedPath: string;
    }
  | {
      readonly ok: false;
      readonly verdict: "keep";
      readonly reason:
        | "remove-failed"
        | "record-failed"
        | "container-mount"
        | "nested-mount"
        | "checkout-process"
        | "unknown-checkout-process";
      readonly next: string;
      readonly exitCode: 0 | 1;
      readonly mutated: boolean;
      readonly batchHalted?: true;
      readonly branch?: 1 | 2 | 3 | 4 | "superseded";
      readonly detail: string;
    };

function defaultLstatPath(filePath: string): PathStatResult {
  let st: BigIntStats;
  try {
    st = lstatSync(filePath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
    if (code === "ENOENT") return { status: "missing" };
    return { status: "error", code };
  }
  const kind = st.isDirectory()
    ? "dir"
    : st.isFile()
      ? "file"
      : st.isSymbolicLink()
        ? "symlink"
        : "other";
  return {
    status: "present",
    kind,
    dev: String(st.dev),
    ino: String(st.ino),
    birthtimeNs: String(st.birthtimeNs),
  };
}

function readGitPointerMatchesAdmin(target: string, expectedAdmin: string): boolean {
  const gitFile = join(target, ".git");
  let fd: number;
  try {
    fd = openSync(
      gitFile,
      constants.O_RDONLY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        (process.platform === "linux" ? closeOnExec : 0),
    );
  } catch {
    return false;
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.size <= 0n || st.size > 65536n) return false;
    const size = Number(st.size);
    const buf = Buffer.alloc(size + 1);
    let len = 0;
    for (;;) {
      const n = readSync(fd, buf, len, buf.length - len, null);
      if (n === 0) break;
      len += n;
      if (len > size) return false;
    }
    const text = utf8Fatal.decode(buf.subarray(0, len)).replace(/\r?\n$/u, "");
    if (!text.startsWith("gitdir: ")) return false;
    const dest = text.slice(8);
    if (dest === "" || dest.includes("\0")) return false;
    const resolved = isAbsolute(dest) ? resolve(dest) : resolve(target, dest);
    return resolved === expectedAdmin;
  } catch {
    return false;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error.
    }
  }
}

function isCanonicalAbsolutePath(p: string): boolean {
  if (!isAbsolute(p) || p.includes("\0")) return false;
  if (p.length > 1 && p.endsWith("/")) return false;
  if (p === "/") return true;
  for (const seg of p.slice(1).split("/")) {
    if (seg === "" || seg === "." || seg === "..") return false;
  }
  return true;
}

// Verify that no existing component of `p` is a symlink or non-directory (no-follow lstat).
// When requireExisting is true (F-r2-2: common dir), ENOENT fails closed pre-spawn.
function checkNoSymlinkDirPath(
  p: string,
  label: string,
  requireExisting = false,
): string | undefined {
  if (p === "/") return undefined;
  let cur = "";
  for (const seg of p.slice(1).split("/")) {
    cur += "/" + seg;
    let st: BigIntStats;
    try {
      st = lstatSync(cur, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT")
        return requireExisting ? "Step 7 " + label + " does not exist: " + cur : undefined;
      return "Step 7 " + label + " cannot be lstat'd (" + (code ?? "UNKNOWN") + "): " + cur;
    }
    if (st.isSymbolicLink())
      return "Step 7 " + label + " must not be or traverse a symlink: " + cur;
    if (!st.isDirectory()) return "Step 7 " + label + " must be a directory: " + cur;
  }
  return undefined;
}

// Allowlist for `-c <entry>` overrides emitted by readTreeConfig() (F-r2-3):
// only exact tree-config.ts keys (.clean=, .process=, .required=false) with
// printable non-control driver names (allowing 0x20 space, rejecting < 0x20,
// 0x7f, C1/non-ASCII, whitespace-only, and '=').
function isAllowedStep7ConfigOverride(entry: string): boolean {
  if (entry.includes("\0") || entry.includes("\n") || entry.includes("\r")) return false;
  const eq = entry.indexOf("=");
  if (eq <= 0) return false;
  const key = entry.slice(0, eq);
  const val = entry.slice(eq + 1);
  if (!key.startsWith("filter.")) return false;
  const lastDot = key.lastIndexOf(".");
  if (lastDot <= "filter.".length) return false;
  const driver = key.slice("filter.".length, lastDot);
  if (driver.trim() === "" || !/^[\x20-\x7e]+$/u.test(driver) || driver.includes("=")) return false;
  const varName = key.slice(lastDot + 1);
  if (varName === "clean" || varName === "process") return val === "";
  if (varName === "required") return val === "false";
  return false;
}

function sanitizeStderrTail(raw: string): string {
  if (raw === "") return "";
  if (hasUserinfo(raw)) return "[redacted: contains URL userinfo]";
  let out = "";
  let inSpace = true;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    // Strip ANSI CSI (ESC '[' ... 0x40..0x7e) and C1 CSI (0x9b ... 0x40..0x7e) (O-r2-3).
    if ((code === 0x1b && raw.charCodeAt(i + 1) === 0x5b) || code === 0x9b) {
      i += code === 0x1b ? 2 : 1;
      while (i < raw.length) {
        const b = raw.charCodeAt(i);
        if (b >= 0x40 && b <= 0x7e) break;
        i++;
      }
      continue;
    }
    // Strip OSC sequences (ESC ']' or C1 0x9d ... BEL / ESC '\' / C1 ST 0x9c) (O-r2-3).
    if ((code === 0x1b && raw.charCodeAt(i + 1) === 0x5d) || code === 0x9d) {
      i += code === 0x1b ? 2 : 1;
      while (i < raw.length) {
        const b = raw.charCodeAt(i);
        if (b === 0x07 || b === 0x9c) break;
        if (b === 0x1b && raw.charCodeAt(i + 1) === 0x5c) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      if (!inSpace) {
        out += " ";
        inSpace = true;
      }
      continue;
    }
    out += raw[i] ?? "";
    inSpace = false;
  }
  const cleaned = out.trim();
  if (cleaned === "") return "";
  if (hasUserinfo(cleaned)) return "[redacted: contains URL userinfo]";
  return cleaned.length > 512 ? cleaned.slice(0, 512) + "..." : cleaned;
}

const blockedLoaderEnvKeys = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "GCONV_PATH",
  "LD_DEBUG_OUTPUT",
  "HOSTALIASES",
]);

// F-r2-1: take a single flat snapshot of payload (primitive strings for argv,
// own enumerable string entries into a null-prototype object for env, flat
// numeric lockFds) ONCE before validation so getters or prototype chains cannot
// cause an in-process TOCTOU between validateStep7Payload() and superviseMutator().
function snapshotStep7Payload(
  raw: Step7LaunchPayload,
):
  | { readonly ok: true; readonly snapshot: Step7LaunchPayload }
  | { readonly ok: false; readonly error: string } {
  const cwd = raw.cwd;
  const canonicalTarget = raw.canonicalTarget;
  const canonicalAdmin = raw.canonicalAdmin;
  const headOid = raw.headOid;
  const branch = raw.branch;
  const attemptId = raw.attemptId;
  const rawArgv: unknown = raw.argv;
  const rawEnv: unknown = raw.env;
  const rawLockFds: unknown = raw.lockFds;

  if (
    typeof cwd !== "string" ||
    typeof canonicalTarget !== "string" ||
    typeof canonicalAdmin !== "string" ||
    typeof headOid !== "string" ||
    (branch !== null && typeof branch !== "string") ||
    typeof attemptId !== "string"
  )
    return { ok: false, error: "Step 7 payload metadata must contain primitive strings." };

  if (!Array.isArray(rawArgv)) return { ok: false, error: "Step 7 argv must be an array." };
  const argvLen = rawArgv.length;
  const argv: string[] = [];
  for (let i = 0; i < argvLen; i++) {
    if (!Object.hasOwn(rawArgv, i))
      return { ok: false, error: "Step 7 argv must not be sparse or inherit elements." };
    const token: unknown = rawArgv[i];
    if (typeof token !== "string")
      return { ok: false, error: "Step 7 argv entries must be primitive strings." };
    argv.push(token);
  }

  if (!Array.isArray(rawLockFds)) return { ok: false, error: "Step 7 lockFds must be an array." };
  const lockFds: number[] = [];
  for (let i = 0; i < rawLockFds.length; i++) {
    if (!Object.hasOwn(rawLockFds, i))
      return { ok: false, error: "Step 7 lockFds must not be sparse." };
    const fd: unknown = rawLockFds[i];
    if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0)
      return { ok: false, error: "Step 7 lockFds must contain non-negative integer FDs." };
    lockFds.push(fd);
  }

  if (typeof rawEnv !== "object" || rawEnv === null || Array.isArray(rawEnv))
    return { ok: false, error: "Step 7 env must be a plain object." };
  const envRecord = rawEnv as Record<string, unknown>;
  const proto: unknown = Object.getPrototypeOf(envRecord);
  if (proto !== null && proto !== Object.prototype)
    return { ok: false, error: "Step 7 env must not have a custom prototype." };
  if (proto === Object.prototype) {
    for (const key in envRecord) {
      if (!Object.hasOwn(envRecord, key))
        return { ok: false, error: "Step 7 env must not inherit prototype property: " + key };
    }
  }
  const env = Object.create(null) as NodeJS.ProcessEnv;
  for (const key of Object.keys(envRecord)) {
    const val: unknown = envRecord[key];
    if (val === undefined) continue;
    if (typeof val !== "string")
      return { ok: false, error: "Step 7 env value must be a primitive string: " + key };
    env[key] = val;
  }

  return {
    ok: true,
    snapshot: {
      cwd,
      argv,
      env,
      lockFds,
      canonicalTarget,
      canonicalAdmin,
      headOid,
      branch,
      attemptId,
    },
  };
}

function validateStep7Payload(
  payload: Step7LaunchPayload,
  common: string,
  dispatch: DispatchRecord,
): string | undefined {
  if (!isCanonicalAbsolutePath(common))
    return "Step 7 canonical common dir must be a normalized absolute path.";
  if (!isCanonicalAbsolutePath(payload.canonicalTarget))
    return "Step 7 canonical target must be a normalized absolute path.";
  if (!isCanonicalAbsolutePath(payload.canonicalAdmin))
    return "Step 7 canonical admin dir must be a normalized absolute path.";
  if (payload.cwd !== common) return "Step 7 payload cwd does not match canonical common dir.";
  if (payload.lockFds.length < 2)
    return "Step 7 payload must carry candidate [pathLockFd, adminLockFd].";

  const targetBytes = hexToPathBytes(dispatch.canonicalTargetHex);
  const adminBytes = hexToPathBytes(dispatch.canonicalAdminHex);
  if (
    targetBytes === undefined ||
    adminBytes === undefined ||
    !targetBytes.equals(utf8PathBytes(payload.canonicalTarget)) ||
    !adminBytes.equals(utf8PathBytes(payload.canonicalAdmin))
  )
    return "Step 7 payload paths do not match dispatch record.";

  // F-r2-2: require common to exist as a real non-symlink directory pre-spawn.
  const commonPathErr = checkNoSymlinkDirPath(common, "common dir", true);
  if (commonPathErr !== undefined) return commonPathErr;
  const targetPathErr = checkNoSymlinkDirPath(payload.canonicalTarget, "canonicalTarget");
  if (targetPathErr !== undefined) return targetPathErr;
  const adminPathErr = checkNoSymlinkDirPath(payload.canonicalAdmin, "canonicalAdmin");
  if (adminPathErr !== undefined) return adminPathErr;

  // Require exact suffix: `worktree remove -- <canonicalTarget>`.
  const cmdStart = payload.argv.length - 4;
  if (
    cmdStart < pinnedGitSettings.length ||
    payload.argv[cmdStart] !== "worktree" ||
    payload.argv[cmdStart + 1] !== "remove" ||
    payload.argv[cmdStart + 2] !== "--" ||
    payload.argv[cmdStart + 3] !== payload.canonicalTarget
  )
    return "Step 7 argv must invoke unforced 'worktree remove -- <canonical-target>'.";

  // Require exact pinnedGitSettings prefix in exact order.
  for (let i = 0; i < pinnedGitSettings.length; i++) {
    if (payload.argv[i] !== pinnedGitSettings[i])
      return "Step 7 argv must start with exact pinnedGitSettings.";
  }

  // Strict allowlist between pinnedGitSettings and `worktree remove -- <target>`:
  // only allowed treeConfig `-c filter.*` overrides, exactly one `-C <common>`,
  // and exactly one `--git-dir=<common>`.
  const gitDirFlag = "--git-dir=" + common;
  let dashCCount = 0;
  let gitDirCount = 0;
  for (let i = pinnedGitSettings.length; i < cmdStart;) {
    const token = payload.argv[i];
    if (token === "-c") {
      if (i + 1 >= cmdStart) return "Step 7 argv has dangling -c flag.";
      const entry = payload.argv[i + 1];
      if (entry === undefined || !isAllowedStep7ConfigOverride(entry))
        return "Step 7 argv contains disallowed -c override: " + String(entry);
      i += 2;
      continue;
    }
    if (token === "-C") {
      if (i + 1 >= cmdStart || payload.argv[i + 1] !== common)
        return "Step 7 argv -C target must match canonical common dir.";
      dashCCount++;
      i += 2;
      continue;
    }
    if (token === gitDirFlag) {
      gitDirCount++;
      i += 1;
      continue;
    }
    return "Step 7 argv contains disallowed token: " + String(token);
  }
  if (dashCCount !== 1) return "Step 7 argv must pass exactly one -C <canonical-common>.";
  if (gitDirCount !== 1) return "Step 7 argv must pass exactly one --git-dir=<canonical-common>.";

  // Strict env allowlist: reject dynamic loader overrides (F-r2-1), any GIT_* key
  // outside pinnedGitEnvironment(), and verify all pinned defaults remain intact.
  for (const [key, value] of Object.entries(payload.env)) {
    if (value === undefined) continue;
    if (blockedLoaderEnvKeys.has(key) || isDarwinLoaderEnvKey(key))
      return "Step 7 env contains disallowed loader variable: " + key;
    if (key.startsWith("GIT_") && !(key in pinnedGitEnvDefaults))
      return "Step 7 env contains disallowed GIT_* variable: " + key;
  }
  for (const [key, expected] of Object.entries(pinnedGitEnvDefaults)) {
    if (payload.env[key] !== expected)
      return "Step 7 env missing or modified pinned variable: " + key;
  }

  return undefined;
}

function branchKeyFor(branch: 1 | 2 | 3 | 4 | "superseded"): RecoveryBranchKey {
  if (branch === 1) return "branch1";
  if (branch === 2) return "branch2";
  if (branch === 3) return "branch3";
  if (branch === 4) return "branch4";
  return "superseded";
}

// Step 7 executor (design v5 §7.1–7.3, B13, B14, F19, F29 7.3, F31):
// Launches unforced `git -C <common> --git-dir=<common> ... worktree remove -- <target>`
// under superviseMutator, enforces F19 surviving-mutator batch halt without LOCK_UN,
// runs post-Git mountinfo diff #6 (B14) after worktree list and immediately before in-process
// lstat (F29 7.3), classifies failures via B13, and commits durable `completed` BEFORE
// releasing candidate admission locks in reverse order.
export async function removeCandidate(
  options: RemoveCandidateOptions,
): Promise<RemoveCandidateResult> {
  const now = options.now ?? Date.now;
  const monotonic = options.monotonic ?? (() => performance.now());
  const commitBudgetMs = options.commitBudgetMs ?? defaultCommitBudgetMs;
  const postBudgetMs = options.postBudgetMs ?? defaultPostBudgetMs;
  const lstatPath = options.lstatPath ?? defaultLstatPath;
  const { dispatchRecord } = options;

  // F-r2-1: take a single flat snapshot of payload ONCE before any validation or spawn.
  const snapRes = snapshotStep7Payload(options.payload);
  const fallbackTarget = hexToPathBytes(dispatchRecord.canonicalTargetHex);
  const fallbackAdmin = hexToPathBytes(dispatchRecord.canonicalAdminHex);
  const canonicalTargetBytes = snapRes.ok
    ? utf8PathBytes(snapRes.snapshot.canonicalTarget)
    : (fallbackTarget ?? Buffer.alloc(0));
  const canonicalAdminStr = snapRes.ok
    ? snapRes.snapshot.canonicalAdmin
    : (fallbackAdmin?.toString("utf8") ?? "");
  const commonBytes = utf8PathBytes(options.common);
  const rawTargetBytes = hexToPathBytes(dispatchRecord.rawTargetHex) ?? canonicalTargetBytes;
  const rawTargetLatin1 = rawTargetBytes.toString("latin1");
  const journalBase = options.journalDir ?? defaultJournalDir();
  const dispatchPath =
    journalBase !== undefined
      ? dispatchRecordPath(journalBase, commonBytes, canonicalTargetBytes)
      : canonicalTargetBytes.toString("utf8");

  const rawListNext =
    options.listCommand ?? "git -C " + shellQuote(options.repo) + " worktree list --porcelain";
  const safeListNext = hasUserinfo(rawListNext) ? "swarmready help worktree" : rawListNext;
  const safeRetryNext = hasUserinfo(options.retryCommand)
    ? "swarmready help worktree"
    : options.retryCommand;
  const targetDisplay = displayPathBytes(canonicalTargetBytes);
  const recoveryNext = (branch: RecoveryBranchKey): string =>
    builtInRecoveryCommand({
      journalPath: dispatchPath,
      branch,
      ...(targetDisplay.valid
        ? { targetPath: targetDisplay.display, targetUtf8Valid: true }
        : { targetUtf8Valid: false }),
      ...(options.recoveryCommand === undefined ? {} : { configuredH: options.recoveryCommand }),
    });
  const journalDirCheck = withExcludedDirs(options.journalDirCheck, [
    ...(snapRes.ok ? [snapRes.snapshot.canonicalTarget, snapRes.snapshot.canonicalAdmin] : []),
    ...(canonicalAdminStr !== "" ? [canonicalAdminStr] : []),
  ]);

  const abortPreSpawn = async (
    recordReason: string,
    failureDetail: string,
    outcome?: {
      readonly reason:
        | "remove-failed"
        | "container-mount"
        | "nested-mount"
        | "checkout-process"
        | "unknown-checkout-process";
      readonly next: string;
      readonly exitCode: 0 | 1;
    },
  ): Promise<RemoveCandidateResult> => {
    if (journalBase === undefined) {
      await options.admission.release(options.hold);
      return {
        ok: false,
        verdict: "keep",
        reason: "record-failed",
        next: recoveryNext("branch1"),
        exitCode: 1,
        mutated: false,
        batchHalted: true,
        detail: "Journal directory unavailable to record aborted dispatch.",
      };
    }
    const committed = commitTerminalRecord(journalBase, dispatchRecord, "aborted", recordReason, {
      resolvedAt: new Date(now()).toISOString(),
      dirCheck: journalDirCheck,
    });
    if (!committed.ok) {
      await options.admission.release(options.hold);
      return {
        ok: false,
        verdict: "keep",
        reason: "record-failed",
        next: recoveryNext("branch1"),
        exitCode: 1,
        mutated: false,
        batchHalted: true,
        detail: committed.detail,
      };
    }
    await options.admission.release(options.hold);
    return {
      ok: false,
      verdict: "keep",
      reason: outcome?.reason ?? "remove-failed",
      next: outcome?.next ?? safeRetryNext,
      exitCode: outcome?.exitCode ?? 1,
      mutated: false,
      detail: failureDetail,
    };
  };

  // Pre-spawn guards: verify active Git handle and strict Step 7 payload allowlist
  // (using ONLY the single flat snapshot) before spawning Git.
  try {
    gitProgramPath(options.program);
  } catch (error) {
    return abortPreSpawn(
      "Rejected inactive or non-Git handle before Step 7 spawn.",
      error instanceof Error ? error.message : String(error),
    );
  }

  if (!snapRes.ok) {
    return abortPreSpawn(snapRes.error, snapRes.error);
  }
  const payload = snapRes.snapshot;

  const payloadProblem = validateStep7Payload(payload, options.common, dispatchRecord);
  if (payloadProblem !== undefined) {
    return abortPreSpawn(payloadProblem, payloadProblem);
  }

  // A bind can change after seal without changing host mountinfo.
  if (options.processMount.hasMountExceptions === true) {
    const { canonicalTarget: target, canonicalAdmin: admin } = payload;
    const procNext = "lsof -nP +D " + shellQuote(target);
    const scanThrew = () => {
      const detail = "Pre-removal process scan threw before removal.";
      return abortPreSpawn(detail, detail, {
        reason: "unknown-checkout-process",
        next: procNext + " # pre-removal process scan failed",
        exitCode: 0,
      });
    };
    let scan: Awaited<ReturnType<typeof options.processMount.scanBatchWithSnapshot>>;
    try {
      scan = await options.processMount.scanBatchWithSnapshot(
        [{ target, admin }],
        options.processAllowlist,
      );
    } catch {
      return scanThrew();
    }
    if (scan.mountTable === undefined) {
      const detail = "Pre-removal mountinfo snapshot unavailable.";
      return abortPreSpawn(detail, detail, {
        reason: "unknown-checkout-process",
        next: procNext + " # Unreadable or invalid /proc/self/mountinfo",
        exitCode: 0,
      });
    }
    if (scan.view.failure !== undefined) {
      const detail = "Pre-removal process scan failed: " + scan.view.failure;
      return abortPreSpawn(detail, detail, {
        reason: "unknown-checkout-process",
        next: procNext + " # " + scan.view.failure,
        exitCode: 0,
      });
    }
    let match: ReturnType<NonNullable<typeof scan.view.match>> | undefined;
    try {
      match = scan.view.match?.(target, options.processAllowlist, admin);
    } catch {
      return scanThrew();
    }
    if (match === undefined) {
      const detail = "Pre-removal process scan returned no match.";
      return abortPreSpawn(detail, detail, {
        reason: "unknown-checkout-process",
        next: procNext + " # missing process scan match",
        exitCode: 0,
      });
    }
    if (match.nested !== undefined) {
      const detail = "Nested mount before removal.";
      return abortPreSpawn(detail, detail, {
        reason: "nested-mount",
        next: nestedMountNext(match.nested),
        exitCode: 0,
      });
    }
    if (match.container === true) {
      const detail = "Container mount before removal.";
      return abortPreSpawn(detail, detail, {
        reason: "container-mount",
        next: containerNext(match.containerMounts),
        exitCode: 0,
      });
    }
    if (match.active === true) {
      const detail = "Active process holds checkout before removal.";
      return abortPreSpawn(detail, detail, {
        reason: "checkout-process",
        next: procNext,
        exitCode: 0,
      });
    }
    if (match.uncertain !== undefined) {
      const detail = "Uncertain process or container mount before removal.";
      return abortPreSpawn(detail, detail, {
        reason: "unknown-checkout-process",
        next: procNext + " # " + JSON.stringify(match.uncertain),
        exitCode: 0,
      });
    }
    if (scan.view.partial !== false) {
      const detail = "Incomplete process scan before removal.";
      return abortPreSpawn(detail, detail, {
        reason: "unknown-checkout-process",
        next: procNext,
        exitCode: 0,
      });
    }
  }
  // Step 7.1: Launch unforced `git worktree remove` under superviseMutator.
  const commitDeadline = monotonic() + commitBudgetMs;
  await options.onEvent?.("mutator:spawn");
  const launch = (lockFds: readonly number[], timeoutMs = commitBudgetMs) =>
    superviseMutator(options.program, [...payload.argv], {
      cwd: payload.cwd,
      env: payload.env,
      lockFds,
      timeoutMs,
      ...(options.groupAlive === undefined ? {} : { groupAlive: options.groupAlive }),
      ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }),
    });
  const mutResult =
    process.platform === "darwin"
      ? await launchDarwinRemoval(options, payload, commitDeadline, monotonic, launch)
      : await launch(payload.lockFds);
  if (!mutResult)
    return abortPreSpawn(
      "Darwin launch verification failed.",
      "Cannot confirm the APFS checkout, visible processes or locks.",
    );
  const exitedBeforeCommitDeadline = monotonic() < commitDeadline;

  // Step 7.2 (F19): Surviving mutator group after SIGKILL.
  // Close parent's copies of candidate lock FDs WITHOUT LOCK_UN so the surviving
  // process keeps flock(2) held, retain remove-dispatched, and halt remaining batch.
  if (mutResult.groupSurvived) {
    await options.admission.release(options.hold);
    return {
      ok: false,
      verdict: "keep",
      reason: "remove-failed",
      next: recoveryNext("branch4"),
      exitCode: 1,
      mutated: true,
      batchHalted: true,
      branch: 4,
      detail:
        "Mutator process group survived SIGKILL (F19); locks left held by survivor and batch halted.",
    };
  }

  // Confirmed dead mutator group. Start D_post budget for verification/classification.
  const postDeadline = monotonic() + postBudgetMs;
  const remainingPost = (): number => Math.floor(postDeadline - monotonic());

  const runPostWorktreeList = async (): Promise<
    | { readonly ok: true; readonly registered: boolean }
    | { readonly ok: false; readonly detail: string }
  > => {
    const cap = remainingPost();
    if (!(cap > 0)) return { ok: false, detail: "D_post expired before worktree list" };
    await options.onEvent?.("post:worktree-list");
    try {
      const rawList = await inspectGit(
        options.program,
        options.common,
        ["--git-dir=" + options.common, "worktree", "list", "--porcelain", "-z"],
        undefined,
        cap,
      );
      if (!(monotonic() < postDeadline))
        return { ok: false, detail: "D_post expired during worktree list" };
      const entries = registrations(rawList);
      const registered = entries.some(
        (e) => e.raw === rawTargetLatin1 || e.path === payload.canonicalTarget,
      );
      return { ok: true, registered };
    } catch (error) {
      return {
        ok: false,
        detail:
          "Post-removal worktree list failed: " +
          (error instanceof Error ? error.message : String(error)),
      };
    }
  };

  // B14 + F29 7.3: post-Git mountinfo diff #6 runs AFTER worktree list and
  // IMMEDIATELY BEFORE any in-process lstat.
  const runPostDiff6 = async (): Promise<
    { readonly ok: true } | { readonly ok: false; readonly detail: string }
  > => {
    if (!(monotonic() < postDeadline))
      return { ok: false, detail: "D_post expired before diff #6" };
    await options.onEvent?.("post:diff6");
    let afterTable: Table;
    try {
      afterTable = options.processMount.readAnchored
        ? await options.processMount.readAnchored(true, postDeadline)
        : options.processMount.readMountSnapshot();
    } catch (error) {
      return {
        ok: false,
        detail:
          "Post-removal mountinfo unreadable: " +
          (error instanceof Error ? error.message : String(error)),
      };
    }
    const diff = options.processMount.diffDetailed(
      options.baselineMountTable,
      afterTable,
      { target: payload.canonicalTarget, admin: payload.canonicalAdmin },
      "post-git",
    );
    if (diff.status !== "unchanged") {
      return {
        ok: false,
        detail:
          diff.status === "nested-mount"
            ? "Nested mount detected at diff #6: " + diff.mountpoint
            : "Mount changed at diff #6: " + diff.detail,
      };
    }
    return { ok: true };
  };

  const classifyPostFailure = async (
    registered: boolean,
    failDetail: string,
  ): Promise<RemoveCandidateResult> => {
    const diffRes = await runPostDiff6();
    if (!diffRes.ok) {
      await options.admission.release(options.hold);
      return {
        ok: false,
        verdict: "keep",
        reason: "remove-failed",
        next: recoveryNext("branch4"),
        exitCode: 1,
        mutated: true,
        branch: 4,
        detail: diffRes.detail + " (" + failDetail + ")",
      };
    }
    if (!(monotonic() < postDeadline)) {
      await options.admission.release(options.hold);
      return {
        ok: false,
        verdict: "keep",
        reason: "remove-failed",
        next: recoveryNext("branch4"),
        exitCode: 1,
        mutated: true,
        branch: 4,
        detail: "D_post expired before post-failure lstat (" + failDetail + ")",
      };
    }
    await options.onEvent?.("post:lstat");
    const targetStat = lstatPath(payload.canonicalTarget);
    const gitFileStat = lstatPath(join(payload.canonicalTarget, ".git"));
    const adminStat = lstatPath(payload.canonicalAdmin);
    const liveAdminMatchesRecorded =
      registered &&
      targetStat.status === "present" &&
      targetStat.kind === "dir" &&
      gitFileStat.status === "present" &&
      gitFileStat.kind === "file"
        ? readGitPointerMatchesAdmin(payload.canonicalTarget, payload.canonicalAdmin)
        : false;

    const classification = classifyDispatchState({
      record: dispatchRecord,
      registered,
      targetStat,
      gitFileStat,
      recordedAdminStat: adminStat,
      liveAdminMatchesRecorded,
    });

    if (classification.branch === 1) {
      if (journalBase === undefined) {
        await options.admission.release(options.hold);
        return {
          ok: false,
          verdict: "keep",
          reason: "record-failed",
          next: recoveryNext("branch1"),
          exitCode: 1,
          mutated: true,
          batchHalted: true,
          branch: 1,
          detail: "Journal directory unavailable to record aborted dispatch.",
        };
      }
      if (!(monotonic() < postDeadline)) {
        await options.admission.release(options.hold);
        return {
          ok: false,
          verdict: "keep",
          reason: "remove-failed",
          next: recoveryNext("branch4"),
          exitCode: 1,
          mutated: true,
          branch: 4,
          detail: "D_post expired before aborted dispatch commit (" + failDetail + ")",
        };
      }
      await options.onEvent?.("post:commit-terminal");
      const committed = commitTerminalRecord(
        journalBase,
        dispatchRecord,
        "aborted",
        "Git worktree remove failed with intact checkout: " + failDetail,
        { resolvedAt: new Date(now()).toISOString(), dirCheck: journalDirCheck },
      );
      if (!committed.ok) {
        await options.admission.release(options.hold);
        return {
          ok: false,
          verdict: "keep",
          reason: "record-failed",
          next: recoveryNext("branch1"),
          exitCode: 1,
          mutated: true,
          batchHalted: true,
          branch: 1,
          detail: committed.detail,
        };
      }
      await options.onEvent?.("post:release-locks");
      await options.admission.release(options.hold);
      return {
        ok: false,
        verdict: "keep",
        reason: "remove-failed",
        next: safeRetryNext,
        exitCode: 1,
        mutated: true,
        branch: 1,
        detail: failDetail,
      };
    }

    // Branches 2, 3, 4, or superseded after failed/timed-out removal: retain remove-dispatched -> H.
    await options.admission.release(options.hold);
    return {
      ok: false,
      verdict: "keep",
      reason: "remove-failed",
      next: recoveryNext(branchKeyFor(classification.branch)),
      exitCode: 1,
      mutated: true,
      branch: classification.branch,
      detail: classification.detail + " (" + failDetail + ")",
    };
  };

  const cleanGitExit =
    mutResult.ok &&
    mutResult.exitCode === 0 &&
    mutResult.signal === null &&
    !mutResult.timedOut &&
    exitedBeforeCommitDeadline;

  const listRes = await runPostWorktreeList();
  if (!listRes.ok) {
    await options.admission.release(options.hold);
    return {
      ok: false,
      verdict: "keep",
      reason: "remove-failed",
      next: recoveryNext("branch4"),
      exitCode: 1,
      mutated: true,
      branch: 4,
      detail: listRes.detail,
    };
  }

  if (!cleanGitExit) {
    const safeStderr = sanitizeStderrTail(mutResult.stderrTail);
    const failDetail = mutResult.timedOut
      ? "git worktree remove exceeded D_commit"
      : !exitedBeforeCommitDeadline
        ? "git worktree remove finished at or past D_commit"
        : "git worktree remove failed (exit=" +
          String(mutResult.exitCode) +
          ", signal=" +
          String(mutResult.signal) +
          (safeStderr !== "" ? ", stderr=" + safeStderr : "") +
          ")";
    return classifyPostFailure(listRes.registered, failDetail);
  }

  // Exit 0 strictly before D_commit, yet registration still exists -> classify via B13.
  if (listRes.registered) {
    return classifyPostFailure(true, "git worktree remove exited 0 but registration still exists");
  }

  // Step 7.3.2: diff #6 (post-Git variant, B14) AFTER worktree list and IMMEDIATELY BEFORE lstat (F29 7.3).
  const diff6 = await runPostDiff6();
  if (!diff6.ok) {
    await options.admission.release(options.hold);
    return {
      ok: false,
      verdict: "keep",
      reason: "remove-failed",
      next: recoveryNext("branch4"),
      exitCode: 1,
      mutated: true,
      branch: 4,
      detail: diff6.detail,
    };
  }

  if (!(monotonic() < postDeadline)) {
    await options.admission.release(options.hold);
    return {
      ok: false,
      verdict: "keep",
      reason: "remove-failed",
      next: recoveryNext("branch4"),
      exitCode: 1,
      mutated: true,
      branch: 4,
      detail: "D_post expired before post-removal lstat",
    };
  }

  await options.onEvent?.("post:lstat");
  const adminStat = lstatPath(payload.canonicalAdmin);
  const targetStat = lstatPath(payload.canonicalTarget);
  if (adminStat.status !== "missing" || targetStat.status !== "missing") {
    const branch = targetStat.status === "present" ? 3 : 4;
    await options.admission.release(options.hold);
    return {
      ok: false,
      verdict: "keep",
      reason: "remove-failed",
      next: recoveryNext(branch === 3 ? "branch3" : "branch4"),
      exitCode: 1,
      mutated: true,
      branch,
      detail:
        "Post-removal lstat expected ENOENT for target and admin (target=" +
        targetStat.status +
        ", admin=" +
        adminStat.status +
        ").",
    };
  }

  // If attached (branch !== null), prove local branch still exists.
  if (payload.branch !== null) {
    const refCap = remainingPost();
    if (!(refCap > 0)) {
      await options.admission.release(options.hold);
      return {
        ok: false,
        verdict: "keep",
        reason: "remove-failed",
        next: recoveryNext("branch4"),
        exitCode: 1,
        mutated: true,
        branch: 4,
        detail: "D_post expired before branch verification.",
      };
    }
    await options.onEvent?.("post:show-ref");
    try {
      await inspectGit(
        options.program,
        options.common,
        [
          "--git-dir=" + options.common,
          "show-ref",
          "--verify",
          "--quiet",
          "refs/heads/" + payload.branch,
        ],
        undefined,
        refCap,
      );
    } catch (error) {
      await options.admission.release(options.hold);
      return {
        ok: false,
        verdict: "keep",
        reason: "remove-failed",
        next: recoveryNext("branch4"),
        exitCode: 1,
        mutated: true,
        branch: 4,
        detail:
          "Post-removal branch verification failed for refs/heads/" +
          payload.branch +
          ": " +
          (error instanceof Error ? error.message : String(error)),
      };
    }
    if (!(monotonic() < postDeadline)) {
      await options.admission.release(options.hold);
      return {
        ok: false,
        verdict: "keep",
        reason: "remove-failed",
        next: recoveryNext("branch4"),
        exitCode: 1,
        mutated: true,
        branch: 4,
        detail: "D_post expired during branch verification.",
      };
    }
  }

  // Step 7.3.3: Commit durable `completed` terminal record BEFORE releasing locks!
  if (journalBase === undefined) {
    await options.admission.release(options.hold);
    return {
      ok: false,
      verdict: "keep",
      reason: "record-failed",
      next: recoveryNext("branch2"),
      exitCode: 1,
      mutated: true,
      batchHalted: true,
      detail: "Journal directory unavailable to commit completed record.",
    };
  }
  if (!(monotonic() < postDeadline)) {
    await options.admission.release(options.hold);
    return {
      ok: false,
      verdict: "keep",
      reason: "remove-failed",
      next: recoveryNext("branch4"),
      exitCode: 1,
      mutated: true,
      branch: 4,
      detail: "D_post expired before committing completed record.",
    };
  }

  await options.onEvent?.("post:commit-terminal");
  const committed = commitTerminalRecord(
    journalBase,
    dispatchRecord,
    "completed",
    "Worktree removed and verified in Step 7.",
    { resolvedAt: new Date(now()).toISOString(), dirCheck: journalDirCheck },
  );
  if (!committed.ok) {
    await options.admission.release(options.hold);
    return {
      ok: false,
      verdict: "keep",
      reason: "record-failed",
      next: recoveryNext("branch2"),
      exitCode: 1,
      mutated: true,
      batchHalted: true,
      detail: committed.detail,
    };
  }

  // Only AFTER durable `completed` sync and dispatch removal, release locks in reverse order.
  await options.onEvent?.("post:release-locks");
  await options.admission.release(options.hold);

  return {
    ok: true,
    verdict: "retired",
    reason: "retired",
    next: safeListNext,
    exitCode: 0,
    mutated: true,
    completedPath: committed.path,
  };
}
