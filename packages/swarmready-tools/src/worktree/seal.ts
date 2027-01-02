import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { isAbsolute, join } from "node:path";

import { shellQuote } from "../shared/output.ts";
import { holdId, type LinuxAdmissionLockProvider } from "./admission.ts";
import { containerNext } from "./containers.ts";
import {
  defaultProcessScanBudgetMs,
  type CandidateEligibility,
  type PeerGitBaseline,
} from "./eligibility.ts";
import {
  exported,
  exportedSet,
  withNeededUntil,
  type CheckoutEvidenceCandidate,
} from "./export-proof.ts";
import { checkRemovabilityRoot, unremovableNext } from "./gates/tree-walk.ts";
import { gitBlobHash, parseGitIndex } from "./git-index.ts";
import { gitProgram, requireProgram } from "./git-program.ts";
import {
  checkoutCeiling,
  inspectGit,
  inspectGitInput,
  inspectionTimeout,
  InspectionTimeoutError,
  peerGitSnapshot,
  pinnedGitEnvironment,
  pinnedGitSettings,
  type PeerGitEntry,
} from "./git.ts";
import {
  capturePeerAdminFingerprint,
  lookupIdentities,
  resolveIdentities,
} from "./identity-batch.ts";
import {
  commitTerminalRecord,
  defaultJournalDir,
  displayPathBytes,
  latin1PathBytes,
  pathBytesToHex,
  utf8PathBytes,
  withExcludedDirs,
  writeDispatchRecord,
  type CheckoutPins,
  type DispatchRecord,
  type InodePin,
} from "./journal.ts";
import { closeOnExec, type DirectoryCheckOptions } from "./lock-dir.ts";
import { nestedMountNext, type Table } from "./mounts.ts";
import { uncertainTag, type LinuxProcessVisibility } from "./observation.ts";
import type { AdmissionHold } from "./platform.ts";
import type { LinuxProcessMountProvider } from "./process-mount.ts";
import {
  ignoredPolicyDigest,
  persistRecoveryRecord,
  type IgnoredEntryMeta,
} from "./recovery-record.ts";
import { registrations } from "./registrations.ts";
import { defaultCommitBudgetMs, defaultSealBudgetMs } from "./revalidation.ts";
import { StalledWitnessError } from "./stall-witness.ts";
import { readUserRetireConfig } from "./user-config.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const maxPeerSnapshotCapMs = 5000;

export interface Step7LaunchPayload {
  readonly cwd: string;
  readonly argv: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly lockFds: readonly number[];
  readonly canonicalTarget: string;
  readonly canonicalAdmin: string;
  readonly headOid: string;
  readonly branch: string | null;
  readonly attemptId: string;
}

export const linuxVisibilityConsentNext =
  'Set linuxProcessVisibility to "same-uid-visible" in trusted user configuration or use --process-visibility strict.';

export interface SealCandidateOptions {
  readonly candidateIndex: number;
  readonly repo: string;
  readonly common: string;
  readonly candidate: CandidateEligibility;
  readonly pins: CheckoutPins;
  readonly baselineMountTable: Table;
  readonly processScanObservedAt: number;
  readonly peerGitBaseline: PeerGitBaseline;
  readonly releasedAt: number;
  readonly generation?: string;
  readonly attemptId?: string;
  readonly admission: LinuxAdmissionLockProvider;
  readonly hold: AdmissionHold;
  readonly processMount: LinuxProcessMountProvider;
  readonly processVisibility?: LinuxProcessVisibility;
  readonly processAllowlist?: string[];
  readonly step5IndexDigest?: string;
  readonly journalDir?: string;
  readonly journalDirCheck?: DirectoryCheckOptions;
  readonly userConfigPath?: string;
  readonly preferenceCommand?: string;
  readonly automatic?: boolean;
  readonly sealBudgetMs?: number;
  readonly processScanBudgetMs?: number;
  readonly commitBudgetMs?: number;
  readonly peerSnapshot?: (
    rawPaths: readonly Buffer[],
    timeoutMs: number,
  ) => Promise<PeerGitEntry[]>;
  readonly monotonic?: () => number;
  readonly now?: () => number;
  readonly retryCommand: string;
  readonly recoveryCommand: string;
  readonly exportCommand: string;
  // Optional diagnostic hook recording exact diff/read/helper sequence (F29).
  readonly onEvent?: (event: string) => void;
}

export type SealCandidateResult =
  | {
      readonly ok: true;
      readonly payload: Step7LaunchPayload;
      readonly dispatchRecord: DispatchRecord;
      readonly recoveryRecordPath: string;
      readonly recoveryRecordDigest: string;
      readonly dispatchPath: string;
      readonly finalMountTable: Table;
      readonly peerGitBaseline?: PeerGitBaseline;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly next: string;
      readonly detail: string;
      readonly batchHalted?: boolean;
    };

export function readRegularBounded(
  filePath: string,
  maxBytes: number,
  monotonic: () => number,
  deadlineMs: number,
):
  | { readonly ok: true; readonly data: Buffer; readonly stat: BigIntStats }
  | { readonly ok: false; readonly timedOut: boolean } {
  let fd: number;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec,
    );
  } catch {
    return { ok: false, timedOut: false };
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(maxBytes)) return { ok: false, timedOut: false };
    const expectedSize = Number(stat.size);
    const buf = Buffer.alloc(expectedSize + 1);
    let len = 0;
    for (;;) {
      if (monotonic() >= deadlineMs) return { ok: false, timedOut: true };
      const n = readSync(fd, buf, len, buf.length - len, null);
      if (n === 0) break;
      len += n;
      if (len > expectedSize) return { ok: false, timedOut: false };
    }
    if (len !== expectedSize) return { ok: false, timedOut: false };
    return { ok: true, data: buf.subarray(0, len), stat };
  } catch {
    return { ok: false, timedOut: false };
  } finally {
    closeSync(fd);
  }
}

// Compute a bounded SHA-256 snapshot of admin/index at Step 5 for Step 6.2 comparison.
export function hashIndexSnapshot(admin: string): string | undefined {
  const res = readRegularBounded(
    join(admin, "index"),
    64 * 1024 * 1024,
    () => 0,
    Number.POSITIVE_INFINITY,
  );
  if (!res.ok) return undefined;
  return createHash("sha256").update(res.data).digest("hex");
}

interface HeadTreeEntry {
  readonly mode: number;
  readonly type: string;
  readonly oid: string;
  readonly size?: bigint;
}

function normalizeGitMode(mode: number): number {
  const type = mode & 0o170000;
  if (type === 0o120000) return 0o120000;
  if (type === 0o160000) return 0o160000;
  return (mode & 0o111) !== 0 ? 0o100755 : 0o100644;
}

export function parseLsTreeZ(raw: Buffer):
  | { readonly ok: true; readonly entries: Map<string, HeadTreeEntry> }
  | {
      readonly ok: false;
      readonly reason: "nested-repository" | "inspection-incomplete";
      readonly detail: string;
    } {
  const entries = new Map<string, HeadTreeEntry>();
  if (raw.length === 0) return { ok: true, entries };
  let text: string;
  try {
    text = utf8.decode(raw);
  } catch {
    return {
      ok: false,
      reason: "inspection-incomplete",
      detail: "non-UTF-8 ls-tree output at 6.2",
    };
  }
  const records = text.split("\0");
  if (records[records.length - 1] !== "") {
    return {
      ok: false,
      reason: "inspection-incomplete",
      detail: "unterminated ls-tree output at 6.2",
    };
  }
  records.pop();
  for (const rec of records) {
    const tab = rec.indexOf("\t");
    if (tab <= 0) {
      return {
        ok: false,
        reason: "inspection-incomplete",
        detail: "malformed ls-tree record at 6.2",
      };
    }
    const meta = rec.slice(0, tab).trim().split(/\s+/u);
    const relPath = rec.slice(tab + 1);
    if ((meta.length !== 3 && meta.length !== 4) || relPath === "") {
      return {
        ok: false,
        reason: "inspection-incomplete",
        detail: "malformed ls-tree metadata at 6.2",
      };
    }
    const modeStr = meta[0] ?? "";
    const type = meta[1] ?? "";
    const oid = meta[2] ?? "";
    const sizeStr = meta[3];
    if (!/^[0-7]{6}$/u.test(modeStr) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid)) {
      return {
        ok: false,
        reason: "inspection-incomplete",
        detail: "invalid ls-tree mode or oid at 6.2",
      };
    }
    const mode = Number.parseInt(modeStr, 8);
    if (type === "commit" || (mode & 0o170000) === 0o160000) {
      return {
        ok: false,
        reason: "nested-repository",
        detail: "gitlink in HEAD tree at 6.2: " + relPath,
      };
    }
    if (type !== "blob") {
      return {
        ok: false,
        reason: "inspection-incomplete",
        detail: "unexpected HEAD tree type at 6.2: " + type,
      };
    }
    let size: bigint | undefined;
    if (sizeStr !== undefined) {
      if (!/^\d+$/u.test(sizeStr)) {
        return {
          ok: false,
          reason: "inspection-incomplete",
          detail: "invalid ls-tree size at 6.2",
        };
      }
      size = BigInt(sizeStr);
    }
    entries.set(relPath, {
      mode: normalizeGitMode(mode),
      type,
      oid,
      ...(size === undefined ? {} : { size }),
    });
  }
  return { ok: true, entries };
}

function verifyLooseWorktreeRefs(
  admin: string,
  expectedNames: ReadonlySet<string>,
  monotonic: () => number,
  deadlineMs: number,
): boolean {
  const dirOpenFlags =
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | closeOnExec;
  const fileOpenFlags =
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec;

  function statOptional(path: string): BigIntStats | undefined {
    try {
      return lstatSync(path, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  function walkDir(dirPath: string, expectedSt: BigIntStats, prefix: string): void {
    if (monotonic() >= deadlineMs) throw new Error("seal expired");
    const fd = openSync(dirPath, dirOpenFlags);
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isDirectory() || opened.dev !== expectedSt.dev || opened.ino !== expectedSt.ino) {
        throw new Error("worktree refs directory changed");
      }
      const base = process.platform === "linux" ? "/proc/self/fd/" + fd : dirPath;
      for (const raw of readdirSync(base, { encoding: "buffer" })) {
        if (monotonic() >= deadlineMs) throw new Error("seal expired");
        const name = utf8.decode(raw);
        const childPath = base + "/" + name;
        const refName = prefix + "/" + name;
        const childSt = lstatSync(childPath, { bigint: true });
        if (childSt.dev !== opened.dev) throw new Error("worktree refs mount crossing");
        if (childSt.isDirectory()) {
          walkDir(childPath, childSt, refName);
        } else if (childSt.isFile()) {
          if (!expectedNames.has(refName)) throw new Error("unlisted loose worktree ref");
          const fileFd = openSync(childPath, fileOpenFlags);
          try {
            const fileSt = fstatSync(fileFd, { bigint: true });
            if (!fileSt.isFile() || fileSt.dev !== childSt.dev || fileSt.ino !== childSt.ino) {
              throw new Error("loose worktree ref changed");
            }
          } finally {
            closeSync(fileFd);
          }
        } else {
          throw new Error("non-regular entry in refs/worktree");
        }
      }
    } finally {
      closeSync(fd);
    }
  }

  try {
    const refsPath = join(admin, "refs");
    const refsSt = statOptional(refsPath);
    if (refsSt === undefined) return true;
    if (!refsSt.isDirectory()) return false;
    const refsFd = openSync(refsPath, dirOpenFlags);
    try {
      const openedRefs = fstatSync(refsFd, { bigint: true });
      if (
        !openedRefs.isDirectory() ||
        openedRefs.dev !== refsSt.dev ||
        openedRefs.ino !== refsSt.ino
      ) {
        return false;
      }
      const wtPath =
        process.platform === "linux"
          ? "/proc/self/fd/" + refsFd + "/worktree"
          : join(refsPath, "worktree");
      const wtSt = statOptional(wtPath);
      if (wtSt === undefined) return true;
      if (!wtSt.isDirectory() || wtSt.dev !== openedRefs.dev) return false;
      walkDir(wtPath, wtSt, "refs/worktree");
      return true;
    } finally {
      closeSync(refsFd);
    }
  } catch {
    return false;
  }
}

function peerEntryEquals(a: PeerGitEntry, b: PeerGitEntry): boolean {
  if (a.status !== b.status) return false;
  if (a.status === "missing") return true;
  if (a.status === "error" && b.status === "error") return a.code === b.code;
  if (a.status === "file" && b.status === "file") {
    return (
      a.dev === b.dev &&
      a.ino === b.ino &&
      a.size === b.size &&
      a.mode === b.mode &&
      a.contentHex === b.contentHex
    );
  }
  if (
    (a.status === "dir" || a.status === "symlink" || a.status === "other") &&
    (b.status === "dir" || b.status === "symlink" || b.status === "other")
  ) {
    return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode;
  }
  return false;
}

function peerPointsToAdmin(entry: PeerGitEntry, peerRaw: Buffer, candidateAdmin: string): boolean {
  if (entry.status !== "file") return false;
  const text = Buffer.from(entry.contentHex, "hex")
    .toString("utf8")
    .replace(/\r?\n$/u, "");
  if (!text.startsWith("gitdir: ")) return false;
  const rawDest = text.slice(8);
  const resolved = isAbsolute(rawDest) ? rawDest : join(peerRaw.toString("utf8"), rawDest);
  return resolved === candidateAdmin || resolved.startsWith(candidateAdmin + "/");
}

function isEnoent(path: string): boolean {
  try {
    lstatSync(path, { bigint: true });
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function strictSingleLineSeal(data: Buffer): string | undefined {
  if (data.includes(0) || data.includes(13)) return undefined;
  let text: string;
  try {
    text = utf8.decode(data);
  } catch {
    return undefined;
  }
  const line = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (line.length === 0 || line.includes("\n")) return undefined;
  return line;
}

function isValidFastHeadRef(data: Buffer, oidLen: number): boolean {
  const line = strictSingleLineSeal(data);
  if (line === undefined) return false;
  if (line.length === oidLen && /^[0-9a-f]+$/u.test(line)) return true;
  if (!line.startsWith("ref: ")) return false;
  const ref = line.slice(5);
  if (!/^refs\/[A-Za-z0-9._/@+-]+$/u.test(ref)) return false;
  if (
    ref.includes("..") ||
    ref.includes("//") ||
    ref.includes("/.") ||
    ref.includes(".lock/") ||
    ref.includes("@{") ||
    ref.endsWith("/") ||
    ref.endsWith(".") ||
    ref.endsWith(".lock")
  )
    return false;
  return true;
}

function resolvesToPeerGit(peerAdmin: string, rawGitdir: string, peerTarget: string): boolean {
  const expected = join(peerTarget, ".git");
  if (rawGitdir === expected) return true;
  const resolved = isAbsolute(rawGitdir) ? rawGitdir : join(peerAdmin, rawGitdir);
  return resolved === expected;
}

function isUnchangedLinkedPeerAdminHealthy(
  common: string,
  peerTarget: string,
  peerAdmin: string,
  oidLen: number,
  monotonic: () => number,
  deadlineMs: number,
): boolean {
  if (monotonic() >= deadlineMs) return false;
  try {
    const adminSt = lstatSync(peerAdmin, { bigint: true });
    if (!adminSt.isDirectory()) return false;
    const headRead = readRegularBounded(
      join(peerAdmin, "HEAD"),
      1024 * 1024,
      monotonic,
      deadlineMs,
    );
    if (!headRead.ok || headRead.data.length === 0 || !isValidFastHeadRef(headRead.data, oidLen))
      return false;
    const commonRead = readRegularBounded(
      join(peerAdmin, "commondir"),
      1024 * 1024,
      monotonic,
      deadlineMs,
    );
    if (!commonRead.ok || commonRead.data.length === 0) return false;
    const rawCommon = strictSingleLineSeal(commonRead.data);
    if (rawCommon === undefined) return false;
    const resolvedCommon = isAbsolute(rawCommon) ? rawCommon : join(peerAdmin, rawCommon);
    if (resolvedCommon !== common) return false;
    const gitdirRead = readRegularBounded(
      join(peerAdmin, "gitdir"),
      1024 * 1024,
      monotonic,
      deadlineMs,
    );
    if (!gitdirRead.ok || gitdirRead.data.length === 0) return false;
    const rawGitdir = strictSingleLineSeal(gitdirRead.data);
    if (rawGitdir === undefined || !resolvesToPeerGit(peerAdmin, rawGitdir, peerTarget))
      return false;
    if (!isEnoent(join(peerAdmin, "config.worktree"))) return false;
    if (!isEnoent(join(peerAdmin, "reftable"))) return false;
    return true;
  } catch {
    return false;
  }
}

function isUnchangedPrimaryHealthy(
  common: string,
  oidLen: number,
  monotonic: () => number,
  deadlineMs: number,
): boolean {
  if (monotonic() >= deadlineMs) return false;
  try {
    if (!lstatSync(join(common, "objects"), { bigint: true }).isDirectory()) return false;
    if (!lstatSync(join(common, "refs"), { bigint: true }).isDirectory()) return false;
    if (!isEnoent(join(common, "reftable"))) return false;
    if (!isEnoent(join(common, "config.worktree"))) return false;
    const headRead = readRegularBounded(join(common, "HEAD"), 1024 * 1024, monotonic, deadlineMs);
    return headRead.ok && headRead.data.length > 0 && isValidFastHeadRef(headRead.data, oidLen);
  } catch {
    return false;
  }
}

function parseLinkedGitdirRelative(
  contentHex: string,
  peerTarget: string,
  common: string,
): string | undefined {
  const data = Buffer.from(contentHex, "hex");
  const line = strictSingleLineSeal(data);
  if (line === undefined || !line.startsWith("gitdir: ")) return undefined;
  const rawDest = line.slice(8);
  const dest = isAbsolute(rawDest) ? rawDest : join(peerTarget, rawDest);
  const prefix = common + "/worktrees/";
  if (!dest.startsWith(prefix)) return undefined;
  const name = dest.slice(prefix.length);
  if (name === "" || name === "." || name === ".." || name.includes("/")) return undefined;
  return dest;
}

// Fast-path for Step 6.4 refs/worktree/: skip git for-each-ref only when
// refStorage === "files" (<common>/refs is a dir, reftable absent) and
// <common>/packed-refs, <admin>/packed-refs, and <admin>/refs/worktree all return ENOENT.
function canSkipWorktreeRefsLookup(common: string, admin: string): boolean {
  try {
    const commonRefs = lstatSync(join(common, "refs"), { bigint: true });
    if (!commonRefs.isDirectory()) return false;
    if (!isEnoent(join(common, "reftable"))) return false;
    if (!isEnoent(join(admin, "reftable"))) return false;
    if (!isEnoent(join(common, "packed-refs"))) return false;
    if (!isEnoent(join(admin, "packed-refs"))) return false;
    const adminRefsPath = join(admin, "refs");
    let adminRefs: BigIntStats;
    try {
      adminRefs = lstatSync(adminRefsPath, { bigint: true });
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    if (!adminRefs.isDirectory()) return false;
    return isEnoent(join(adminRefsPath, "worktree"));
  } catch {
    return false;
  }
}

interface RefChainSnapshot {
  readonly gitFile: string;
  readonly adminGitdir: string;
  readonly adminCommondir: string;
  readonly adminHead: string;
  readonly resolvedOid: string;
  readonly targetPin: InodePin;
  readonly gitFilePin: InodePin;
  readonly adminPin: InodePin;
}

function statPin(path: string, expectedKind: "dir" | "file"): InodePin | undefined {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path, { bigint: true });
  } catch {
    return undefined;
  }
  if (expectedKind === "dir" && !st.isDirectory()) return undefined;
  if (expectedKind === "file" && !st.isFile()) return undefined;
  return {
    dev: String(st.dev),
    ino: String(st.ino),
    birthtimeNs: String(st.birthtimeNs),
  };
}

function pinSame(a: InodePin, b: InodePin): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function readSmallText(filePath: string, maxBytes = 65536): string | undefined {
  let fd: number;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec,
    );
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return undefined;
    const buf = Buffer.alloc(st.size);
    let len = 0;
    while (len < st.size) {
      const n = readSync(fd, buf, len, st.size - len, null);
      if (n === 0) break;
      len += n;
    }
    return utf8.decode(buf.subarray(0, len));
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

// Resolve loose + packed-refs chain read-only; fail closed on reftable/unknown layout.
function resolveRefChain(
  common: string,
  admin: string,
  headText: string,
): { readonly ok: true; readonly oid: string } | { readonly ok: false; readonly reason: string } {
  // Fail closed on reftable repository layout.
  if (lstatSync(join(common, "reftable"), { throwIfNoEntry: false }) !== undefined)
    return { ok: false, reason: "reftable layout unsupported" };
  let current = headText.trim();
  for (let hop = 0; hop < 8; hop++) {
    if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(current)) return { ok: true, oid: current };
    if (!current.startsWith("ref: ")) return { ok: false, reason: "unrecognized HEAD ref format" };
    const refName = current.slice(5).trim();
    if (
      !refName ||
      refName.startsWith("/") ||
      refName.includes("..") ||
      refName.includes("\0") ||
      refName.includes("\\")
    )
      return { ok: false, reason: "unsafe ref name" };
    const looseAdmin = readSmallText(join(admin, refName));
    if (looseAdmin !== undefined) {
      current = looseAdmin.trim();
      continue;
    }
    const looseCommon = readSmallText(join(common, refName));
    if (looseCommon !== undefined) {
      current = looseCommon.trim();
      continue;
    }
    // Fall back to packed-refs in common.
    const packed = readSmallText(join(common, "packed-refs"), 16 * 1024 * 1024);
    if (packed === undefined) return { ok: false, reason: "missing ref " + refName };
    let matchedOid: string | undefined;
    for (const line of packed.split("\n")) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const space = line.indexOf(" ");
      if (space <= 0) continue;
      const oid = line.slice(0, space);
      const name = line.slice(space + 1).trim();
      if (name === refName) {
        matchedOid = oid;
        break;
      }
    }
    if (matchedOid === undefined) return { ok: false, reason: "ref not found in packed-refs" };
    current = matchedOid;
  }
  return { ok: false, reason: "symbolic ref chain exceeded max hops" };
}

function readCandidateBracketSnapshot(
  target: string,
  admin: string,
  common: string,
):
  | { readonly ok: true; readonly snap: RefChainSnapshot }
  | { readonly ok: false; readonly reason: string } {
  const targetPin = statPin(target, "dir");
  const gitFilePin = statPin(join(target, ".git"), "file");
  const adminPin = statPin(admin, "dir");
  if (!targetPin || !gitFilePin || !adminPin)
    return { ok: false, reason: "missing or changed target/.git/admin pin" };
  const gitFile = readSmallText(join(target, ".git"));
  const adminGitdir = readSmallText(join(admin, "gitdir"));
  const adminCommondir = readSmallText(join(admin, "commondir"));
  const adminHead = readSmallText(join(admin, "HEAD"));
  if (
    gitFile === undefined ||
    adminGitdir === undefined ||
    adminCommondir === undefined ||
    adminHead === undefined
  )
    return { ok: false, reason: "unreadable git identity metadata files" };
  const resolved = resolveRefChain(common, admin, adminHead);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    snap: {
      gitFile: gitFile.trim(),
      adminGitdir: adminGitdir.trim(),
      adminCommondir: adminCommondir.trim(),
      adminHead: adminHead.trim(),
      resolvedOid: resolved.oid,
      targetPin,
      gitFilePin,
      adminPin,
    },
  };
}

function snapshotsMatch(
  a: RefChainSnapshot,
  b: RefChainSnapshot,
  expectedPins: CheckoutPins,
): boolean {
  return (
    a.gitFile === b.gitFile &&
    a.adminGitdir === b.adminGitdir &&
    a.adminCommondir === b.adminCommondir &&
    a.adminHead === b.adminHead &&
    a.resolvedOid === b.resolvedOid &&
    pinSame(a.targetPin, b.targetPin) &&
    pinSame(a.gitFilePin, b.gitFilePin) &&
    pinSame(a.adminPin, b.adminPin) &&
    pinSame(a.targetPin, expectedPins.target) &&
    pinSame(a.gitFilePin, expectedPins.gitFile) &&
    pinSame(a.adminPin, expectedPins.admin)
  );
}

function editsNextCommand(target: string, overrides: readonly string[]): string {
  const baseCommand = ["git", "-C", shellQuote(target), ...overrides.map(shellQuote)].join(" ");
  return (
    "GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 " +
    baseCommand +
    " -c core.ignoreCase=false -c core.trustctime=true -c core.checkStat=default -c core.excludesFile=/dev/null -c core.attributesFile=/dev/null --no-optional-locks -c status.showUntrackedFiles=normal -c core.fsmonitor=false status --porcelain --untracked-files=all"
  );
}

function hasAttributesFile(paths: readonly string[]): boolean | undefined {
  for (const path of paths) {
    try {
      if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
    }
  }
  return false;
}

export function effectiveSealBudgetMs(
  hasMountExceptions: boolean,
  sealBudgetMs?: number,
  processScanBudgetMs?: number,
): number {
  if (sealBudgetMs !== undefined && sealBudgetMs !== defaultSealBudgetMs) return sealBudgetMs;
  if (!hasMountExceptions) return defaultSealBudgetMs;
  const rawProcessScanBudgetMs = processScanBudgetMs ?? defaultProcessScanBudgetMs;
  const headroomMs =
    Number.isFinite(rawProcessScanBudgetMs) && rawProcessScanBudgetMs > 0
      ? rawProcessScanBudgetMs
      : 0;
  return defaultSealBudgetMs + headroomMs;
}

// Step 6: seal the final observation per candidate within D_seal (5,000 ms).
// Covers 6.0a, 6.0b (F21 + F28), 6.1 (F9), 6.2 (nsec index + O3 hash-object + F15),
// 6.3 (F5 + O9 + F29 diff-immediately-before-read), 6.4 (F11 + O10 compact record),
// and 6.5 (F12 verifyHeld -> remove-dispatched -> final diff #5, F16b).
export async function sealCandidate(options: SealCandidateOptions): Promise<SealCandidateResult> {
  const monotonic = options.monotonic ?? (() => performance.now());
  const now = options.now ?? Date.now;
  const sealBudgetMs = effectiveSealBudgetMs(
    options.processMount.hasMountExceptions === true,
    options.sealBudgetMs,
    options.processScanBudgetMs,
  );
  const commitBudgetMs = options.commitBudgetMs ?? defaultCommitBudgetMs;
  const deadlineMs = monotonic() + sealBudgetMs;
  const remainingCap = () =>
    Math.min(inspectionTimeout, Math.max(0, Math.floor(deadlineMs - monotonic())));
  const listNext = "git -C " + shellQuote(options.repo) + " worktree list --porcelain";

  const target = options.candidate.target;
  const admin = options.candidate.admin;
  const ctx = options.candidate.context;
  const entry = options.candidate.entry;
  if (
    target === undefined ||
    admin === undefined ||
    options.candidate.decision.verdict !== "pass"
  ) {
    return {
      ok: false,
      reason: "checkout-changed",
      next: listNext,
      detail: "candidate did not pass Step 5 eligibility",
    };
  }
  const program = gitProgram();
  if (program === undefined) {
    return {
      ok: false,
      reason: "unreadable-git-identity",
      next: listNext,
      detail: "active Git selection missing during Step 6",
    };
  }
  const procNext = "lsof -nP +D " + shellQuote(target);
  let baseline = options.baselineMountTable;

  const readAnchored = options.processMount.readAnchored;
  const runDiff = (
    label: string,
    anchored: Table | undefined,
  ):
    | { readonly ok: true; readonly table: Table }
    | {
        readonly ok: false;
        readonly reason: string;
        readonly next: string;
        readonly detail: string;
        readonly batchHalted?: boolean;
      } => {
    options.onEvent?.("diff:" + label);
    let current: Table;
    try {
      if (readAnchored && !anchored) throw new Error("Missing APFS evidence.");
      current = anchored ?? options.processMount.readMountSnapshot();
    } catch {
      return {
        ok: false,
        reason: "unknown-checkout-process",
        next: options.processMount.readAnchored
          ? options.retryCommand
          : procNext + " # Unreadable /proc/self/mountinfo",
        detail: "Cannot verify mounts at " + label,
      };
    }
    const diff = options.processMount.diffDetailed(baseline, current, { target, admin }, "pre-git");
    if (diff.status === "nested-mount") {
      return {
        ok: false,
        reason: "nested-mount",
        next: diff.next,
        detail: "nested mount detected at " + label,
      };
    }
    if (diff.status === "mount-changed") {
      return {
        ok: false,
        reason: "mount-changed",
        next: options.retryCommand,
        detail: diff.detail + " at " + label,
      };
    }
    return { ok: true, table: current };
  };

  // --- Step 6.0a: Early mountinfo diff #1 ---
  const diff1 = runDiff(
    "6.0a",
    readAnchored ? await readAnchored(false, deadlineMs).catch(() => undefined) : undefined,
  );
  if (!diff1.ok) return diff1;
  if (monotonic() >= deadlineMs) {
    return {
      ok: false,
      reason: "inspection-timeout",
      next: options.retryCommand,
      detail: "D_seal expired at 6.0a",
    };
  }

  // --- Step 6.0b: Per-candidate process/container/privacy re-scan (F21 + F28) ---
  if (
    options.processMount.hasMountExceptions === true ||
    options.candidateIndex > 0 ||
    monotonic() - options.processScanObservedAt > 1000
  ) {
    options.onEvent?.("helper:6.0b-scan");
    const scan = await options.processMount.scanBatchWithSnapshot(
      [{ target, admin }],
      options.processAllowlist,
      {
        deadlineMs,
        ...(options.processVisibility === undefined
          ? {}
          : { processVisibility: options.processVisibility }),
      },
    );
    if (scan.mountTable === undefined || scan.view.failure !== undefined) {
      return {
        ok: false,
        reason: "unknown-checkout-process",
        next: procNext + (scan.view.failure === undefined ? "" : " # " + scan.view.failure),
        detail: "Step 6.0b process/mount scan failed",
      };
    }
    // F28: diff the freshly scanned mountinfo against baseline BEFORE adopting it!
    options.onEvent?.("diff:6.0b-adopt");
    const adoptDiff = options.processMount.diffDetailed(
      baseline,
      scan.mountTable,
      { target, admin },
      "pre-git",
    );
    if (adoptDiff.status === "nested-mount") {
      return {
        ok: false,
        reason: "nested-mount",
        next: adoptDiff.next,
        detail: "nested mount detected during Step 6.0b scan",
      };
    }
    if (adoptDiff.status === "mount-changed") {
      return {
        ok: false,
        reason: "mount-changed",
        next: options.retryCommand,
        detail: adoptDiff.detail + " (F28 before baseline adoption)",
      };
    }
    if (scan.view.match !== undefined) {
      const m = scan.view.match(target, options.processAllowlist, admin);
      if (m.nested !== undefined)
        return {
          ok: false,
          reason: "nested-mount",
          next: nestedMountNext(m.nested),
          detail: "6.0b nested mount",
        };
      if (m.container === true)
        return {
          ok: false,
          reason: "container-mount",
          next: containerNext(m.containerMounts),
          detail: "6.0b container mount",
        };
      if (m.active)
        return {
          ok: false,
          reason: "checkout-process",
          next: procNext,
          detail: "6.0b active process",
        };
      if (m.uncertain !== undefined || scan.view.partial !== false) {
        const suffix =
          m.uncertain !== undefined
            ? " # " + uncertainTag(m)
            : scan.view.partialReason === undefined
              ? ""
              : " # " + scan.view.partialReason;
        return {
          ok: false,
          reason: "unknown-checkout-process",
          next: procNext + suffix,
          detail: "6.0b incomplete scan",
        };
      }
    } else if (!scan.view.complete) {
      return {
        ok: false,
        reason: "unknown-checkout-process",
        next:
          procNext + (scan.view.partialReason === undefined ? "" : " # " + scan.view.partialReason),
        detail: "6.0b incomplete scan",
      };
    }
    baseline = scan.mountTable;
  }

  // --- Step 6.1: Live user preference, global auto switch & in-memory freshness (F9) ---
  const pref = await readUserRetireConfig({
    ...(options.userConfigPath === undefined ? {} : { configPath: options.userConfigPath }),
    ...(options.preferenceCommand === undefined
      ? {}
      : { preferenceCommand: options.preferenceCommand }),
    excludedRoots: [options.repo, target, admin, options.common],
  });
  if (pref.status === "disabled") {
    return {
      ok: false,
      reason: pref.reason,
      next: pref.next,
      detail: "user retirement disabled at 6.1",
    };
  }
  if (pref.status === "unknown") {
    return { ok: false, reason: pref.reason, next: pref.next, detail: pref.detail };
  }
  if (
    options.processVisibility === "same-uid-visible" &&
    pref.linuxProcessVisibility !== "same-uid-visible"
  )
    return {
      ok: false,
      reason: "unverified-policy",
      next: linuxVisibilityConsentNext,
      detail: "Missing Linux same-UID process inspection consent at Step 6.1.",
    };
  if (options.processMount.readAnchored && pref.darwinProcessVisibility !== "same-uid-visible")
    return {
      ok: false,
      reason: "unverified-policy",
      next: "swarmready help worktree",
      detail: "Missing owner consent for visible same-UID inspection.",
    };
  if (options.automatic === true) {
    if (pref.autoRetireEnabled === false) {
      return {
        ok: false,
        reason: "automatic-retirement-opt-out",
        next: options.retryCommand,
        detail: "global automatic switch disabled at 6.1 (F9)",
      };
    }
    if (pref.autoRetireEnabled !== true) {
      return {
        ok: false,
        reason: "unverified-policy",
        next: "swarmready help worktree",
        detail: "global automatic switch missing at 6.1",
      };
    }
  }
  const own = ctx.ownership.inspect({ entry, target, admin, pins: ctx.pins });
  if (own.state !== "clear") {
    return {
      ok: false,
      reason: own.state + "-orchestration-owner",
      next: own.next,
      detail: "ownership no longer clear at 6.1",
    };
  }
  const currentNow = now();
  if (entry.branch !== null && ctx.forgeObservation !== undefined) {
    const f = ctx.forgeObservation;
    if (
      f.observedAt < options.releasedAt ||
      f.observedAt > currentNow ||
      currentNow >= f.expiresAt ||
      currentNow - f.observedAt > f.maxAgeMs
    ) {
      return {
        ok: false,
        reason: options.automatic === true ? "automatic-retirement-opt-out" : "unknown-pr",
        next: options.retryCommand,
        detail: "Step 5 forge observation expired before 6.1",
      };
    }
  }
  if (ctx.options.proof !== undefined) {
    if (ctx.options.proof.neededUntil <= currentNow + commitBudgetMs) {
      return {
        ok: false,
        reason: "evidence-export-proof",
        next: options.exportCommand,
        detail: "evidence pin horizon does not cover D_commit at 6.1",
      };
    }
  }

  // --- Step 6.2: HEAD tree read -> mountinfo diff #2 -> Nanosecond index verification & F15 recheck ---
  const overrides = ctx.treeConfig?.overrides ?? [];
  const lsTreeCap = remainingCap();
  if (lsTreeCap <= 0) {
    return {
      ok: false,
      reason: "inspection-timeout",
      next: options.retryCommand,
      detail: "D_seal expired before 6.2 ls-tree",
    };
  }
  const lsTreeStart = monotonic();
  let headTreeRaw: Buffer;
  try {
    headTreeRaw = await inspectGit(
      requireProgram(program),
      options.common,
      ["--git-dir=" + options.common, "ls-tree", "-r", "-l", "-z", entry.head],
      undefined,
      lsTreeCap,
    );
  } catch (error) {
    if (
      error instanceof StalledWitnessError ||
      monotonic() >= deadlineMs ||
      monotonic() - lsTreeStart >= lsTreeCap - 10
    ) {
      return {
        ok: false,
        reason: "inspection-timeout",
        next: options.retryCommand,
        detail: "ls-tree timed out at 6.2",
      };
    }
    return {
      ok: false,
      reason: "inspection-incomplete",
      next: options.retryCommand,
      detail: "ls-tree failed at 6.2",
    };
  }
  const parsedHeadTree = parseLsTreeZ(headTreeRaw);
  if (!parsedHeadTree.ok) {
    return {
      ok: false,
      reason: parsedHeadTree.reason,
      next: options.retryCommand,
      detail: parsedHeadTree.detail,
    };
  }
  const headEntries = parsedHeadTree.entries;

  const attrNormalizedPaths = new Set<string>();
  const localAttrs =
    headEntries.size > 0 &&
    (overrides.length > 0 ||
      hasAttributesFile([
        join(admin, "info", "attributes"),
        join(options.common, "info", "attributes"),
        join(target, ".gitattributes"),
      ]));
  if (localAttrs === undefined) {
    return {
      ok: false,
      reason: "inspection-incomplete",
      next: options.retryCommand,
      detail: "cannot inspect gitattributes at 6.2",
    };
  }
  const mayHaveFilterAttrs =
    localAttrs ||
    [...headEntries.keys()].some(
      (path) => path === ".gitattributes" || path.endsWith("/.gitattributes"),
    );
  if (mayHaveFilterAttrs) {
    if (readSmallText(join(target, ".git")) === undefined) {
      return {
        ok: false,
        reason: "checkout-changed",
        next: listNext,
        detail: "unreadable checkout .git file before 6.2 check-attr",
      };
    }
    const attrCap = remainingCap();
    if (attrCap <= 0) {
      return {
        ok: false,
        reason: "inspection-timeout",
        next: options.retryCommand,
        detail: "D_seal expired before 6.2 check-attr",
      };
    }
    const attrStart = monotonic();
    const blobPaths = [...headEntries.entries()]
      .filter(([, meta]) => meta.mode !== 0o120000)
      .map(([path]) => path);
    if (blobPaths.length > 0) {
      try {
        const attrRaw = await inspectGitInput(
          requireProgram(program),
          target,
          [...overrides, "check-attr", "-z", "--stdin", "filter", "ident", "working-tree-encoding"],
          blobPaths.join("\0") + "\0",
          checkoutCeiling(target),
          attrCap,
        );
        const tokens = utf8.decode(attrRaw).split("\0");
        if (tokens.pop() !== "" || tokens.length % 3 !== 0) {
          return {
            ok: false,
            reason: "inspection-incomplete",
            next: options.retryCommand,
            detail: "malformed check-attr output at 6.2",
          };
        }
        for (let i = 0; i < tokens.length; i += 3) {
          const path = tokens[i];
          const value = tokens[i + 2];
          if (
            path !== undefined &&
            value !== undefined &&
            value !== "unspecified" &&
            value !== "unset"
          ) {
            attrNormalizedPaths.add(path);
          }
        }
      } catch (error) {
        if (
          error instanceof StalledWitnessError ||
          monotonic() >= deadlineMs ||
          monotonic() - attrStart >= attrCap - 10
        ) {
          return {
            ok: false,
            reason: "inspection-timeout",
            next: options.retryCommand,
            detail: "check-attr timed out at 6.2",
          };
        }
        return {
          ok: false,
          reason: "inspection-incomplete",
          next: options.retryCommand,
          detail: "check-attr failed at 6.2",
        };
      }
    }
  }

  const diff2 = runDiff(
    "6.2",
    readAnchored ? await readAnchored(false, deadlineMs).catch(() => undefined) : undefined,
  );
  if (!diff2.ok) return diff2;
  if (monotonic() >= deadlineMs) {
    return {
      ok: false,
      reason: "inspection-timeout",
      next: options.retryCommand,
      detail: "D_seal expired at 6.2",
    };
  }
  const sparseConfigured = ctx.treeConfig?.sparse === true;
  let sparsePatterns: string[] | undefined;
  if (sparseConfigured) {
    const sparsePatternsRaw = readSmallText(join(admin, "info", "sparse-checkout"), 1024 * 1024);
    if (sparsePatternsRaw === undefined || sparsePatternsRaw.trim() === "") {
      return {
        ok: false,
        reason: "inspection-incomplete",
        next: options.retryCommand,
        detail: "unreadable or empty sparse-checkout config at 6.2",
      };
    }
    sparsePatterns = sparsePatternsRaw.split("\n").filter((line) => line.trim() !== "");
  }
  const normalizedBlobs = new Map<string, string>();
  const skippedPaths: string[] = [];
  const includedPaths: string[] = [];
  const expectedSkipWorktree =
    ctx.sparseSkipWorktree === undefined ? undefined : new Set<string>(ctx.sparseSkipWorktree);

  const oidByteLength: 20 | 32 = entry.head.length === 64 ? 32 : 20;
  const indexPath = join(admin, "index");
  const indexRead = readRegularBounded(indexPath, 64 * 1024 * 1024, monotonic, deadlineMs);
  if (!indexRead.ok) {
    return {
      ok: false,
      reason: indexRead.timedOut ? "inspection-timeout" : "inspection-incomplete",
      next: options.retryCommand,
      detail: indexRead.timedOut
        ? "D_seal expired reading admin/index at 6.2"
        : "unable to read admin/index at 6.2",
    };
  }
  const editsNext = editsNextCommand(target, overrides);
  if (options.step5IndexDigest !== undefined) {
    const actualIndexDigest = createHash("sha256").update(indexRead.data).digest("hex");
    if (actualIndexDigest !== options.step5IndexDigest) {
      return {
        ok: false,
        reason: "tracked-edits",
        next: editsNext,
        detail: "admin/index changed since Step 5 snapshot",
      };
    }
  }
  const parsedIndex = parseGitIndex(indexRead.data, oidByteLength);
  if (!parsedIndex.ok) {
    return {
      ok: false,
      reason: "inspection-incomplete",
      next: options.retryCommand,
      detail: "index parse failed at 6.2: " + parsedIndex.reason,
    };
  }
  if (parsedIndex.entries.length !== headEntries.size) {
    return {
      ok: false,
      reason: "tracked-edits",
      next: editsNext,
      detail: "staged index entry count differs from HEAD at 6.2",
    };
  }
  const indexMtimeSec = Number(indexRead.stat.mtimeNs / 1_000_000_000n);

  for (const idxEntry of parsedIndex.entries) {
    if (monotonic() >= deadlineMs) {
      return {
        ok: false,
        reason: "inspection-timeout",
        next: options.retryCommand,
        detail: "D_seal expired during 6.2 index check",
      };
    }
    if (idxEntry.stage !== 0 || idxEntry.assumeValid || idxEntry.intentToAdd) {
      return {
        ok: false,
        reason: "hidden-index-edits",
        next: options.retryCommand,
        detail: "unexpected index flags at 6.2 for " + idxEntry.path,
      };
    }
    if ((idxEntry.mode & 0o170000) === 0o160000) {
      return {
        ok: false,
        reason: "nested-repository",
        next: options.retryCommand,
        detail: "gitlink entry at 6.2: " + idxEntry.path,
      };
    }
    const headEntry = headEntries.get(idxEntry.path);
    if (
      headEntry === undefined ||
      headEntry.oid !== idxEntry.oid ||
      headEntry.mode !== normalizeGitMode(idxEntry.mode)
    ) {
      return {
        ok: false,
        reason: "tracked-edits",
        next: editsNext,
        detail: "staged index differs from HEAD at 6.2: " + idxEntry.path,
      };
    }
    const filePath = join(target, idxEntry.path);
    if (idxEntry.skipWorktree) {
      if (
        !sparseConfigured ||
        sparsePatterns === undefined ||
        (expectedSkipWorktree !== undefined && !expectedSkipWorktree.has(idxEntry.path))
      ) {
        return {
          ok: false,
          reason: "hidden-index-edits",
          next: editsNext,
          detail: "unexpected skip-worktree entry at 6.2: " + idxEntry.path,
        };
      }
      if (lstatSync(filePath, { throwIfNoEntry: false }) !== undefined) {
        return {
          ok: false,
          reason: "hidden-index-edits",
          next: editsNext,
          detail: "skip-worktree entry present on disk at 6.2: " + idxEntry.path,
        };
      }
      skippedPaths.push(idxEntry.path);
      continue;
    }
    includedPaths.push(idxEntry.path);
    let stBefore: ReturnType<typeof lstatSync>;
    try {
      stBefore = lstatSync(filePath, { bigint: true });
    } catch {
      return {
        ok: false,
        reason: "tracked-edits",
        next: editsNext,
        detail: "missing tracked file at 6.2: " + idxEntry.path,
      };
    }
    const expectSymlink = (idxEntry.mode & 0o170000) === 0o120000;
    const expectExec = (idxEntry.mode & 0o111) !== 0;
    if (expectSymlink) {
      if (!stBefore.isSymbolicLink()) {
        return {
          ok: false,
          reason: "tracked-edits",
          next: editsNext,
          detail: "type changed: " + idxEntry.path,
        };
      }
    } else {
      if (!stBefore.isFile()) {
        return {
          ok: false,
          reason: "tracked-edits",
          next: editsNext,
          detail: "type changed: " + idxEntry.path,
        };
      }
      const actualExec = (Number(stBefore.mode) & 0o111) !== 0;
      if (actualExec !== expectExec) {
        return {
          ok: false,
          reason: "tracked-edits",
          next: editsNext,
          detail: "mode changed: " + idxEntry.path,
        };
      }
    }

    const expectedMtimeNs = BigInt(idxEntry.mtimeSec) * 1_000_000_000n + BigInt(idxEntry.mtimeNsec);
    const expectedCtimeNs = BigInt(idxEntry.ctimeSec) * 1_000_000_000n + BigInt(idxEntry.ctimeNsec);
    const racyClean = idxEntry.mtimeSec >= indexMtimeSec;
    const statMatches =
      !racyClean &&
      stBefore.size === BigInt(idxEntry.size) &&
      stBefore.mtimeNs === expectedMtimeNs &&
      stBefore.ctimeNs === expectedCtimeNs;
    const sizeDiffers =
      !expectSymlink && headEntry.size !== undefined && stBefore.size !== headEntry.size;
    const needsNormalizationCheck =
      !expectSymlink && (sizeDiffers || attrNormalizedPaths.has(idxEntry.path));

    if (!statMatches || needsNormalizationCheck) {
      // Hash file contents (or symlink target) and verify before/after lstat stability.
      let content: Buffer;
      if (expectSymlink) {
        try {
          content = readlinkSync(filePath, { encoding: "buffer" });
        } catch {
          return {
            ok: false,
            reason: "inspection-incomplete",
            next: options.retryCommand,
            detail: "unreadable symlink at 6.2",
          };
        }
      } else {
        const readRes = readRegularBounded(filePath, 16 * 1024 * 1024, monotonic, deadlineMs);
        if (!readRes.ok) {
          return {
            ok: false,
            reason: readRes.timedOut ? "inspection-timeout" : "inspection-incomplete",
            next: options.retryCommand,
            detail: readRes.timedOut
              ? "D_seal expired reading tracked file at 6.2: " + idxEntry.path
              : "unable to read tracked file for nsec hash at 6.2: " + idxEntry.path,
          };
        }
        content = readRes.data;
      }
      let stAfter: ReturnType<typeof lstatSync>;
      try {
        stAfter = lstatSync(filePath, { bigint: true });
      } catch {
        return {
          ok: false,
          reason: "tracked-edits",
          next: editsNext,
          detail: "file disappeared during 6.2 hash",
        };
      }
      if (
        stAfter.dev !== stBefore.dev ||
        stAfter.ino !== stBefore.ino ||
        stAfter.size !== stBefore.size ||
        stAfter.mtimeNs !== stBefore.mtimeNs ||
        stAfter.ctimeNs !== stBefore.ctimeNs
      ) {
        return {
          ok: false,
          reason: "tracked-edits",
          next: editsNext,
          detail: "file mutated during 6.2 hash",
        };
      }

      const rawHash = gitBlobHash(content, parsedIndex.hashAlgorithm);
      if (rawHash !== idxEntry.oid) {
        // O3: on ANY raw hash mismatch, run bounded read-only git hash-object --stdin --path
        // with external filters disabled via treeConfig.overrides.
        const cap = remainingCap();
        if (cap <= 0) {
          return {
            ok: false,
            reason: "inspection-timeout",
            next: options.retryCommand,
            detail: "D_seal expired before hash-object",
          };
        }
        const hashStart = monotonic();
        try {
          const hashed = await inspectGitInput(
            requireProgram(program),
            target,
            [...overrides, "hash-object", "--stdin", "--path", idxEntry.path],
            content,
            checkoutCeiling(target),
            cap,
          );
          const gitOid = utf8.decode(hashed).trim();
          if (gitOid !== idxEntry.oid) {
            return {
              ok: false,
              reason: "tracked-edits",
              next: editsNext,
              detail: "tracked file content mismatch at 6.2: " + idxEntry.path,
            };
          }
          normalizedBlobs.set(idxEntry.path, createHash("sha256").update(content).digest("hex"));
        } catch (error) {
          if (
            error instanceof StalledWitnessError ||
            monotonic() >= deadlineMs ||
            monotonic() - hashStart >= cap - 10
          ) {
            return {
              ok: false,
              reason: "inspection-timeout",
              next: options.retryCommand,
              detail: "hash-object timed out at 6.2 for " + idxEntry.path,
            };
          }
          return {
            ok: false,
            reason: "inspection-incomplete",
            next: options.retryCommand,
            detail: "hash-object failed at 6.2 for " + idxEntry.path,
          };
        }
      }
    }
  }

  // Verify live sparse-checkout cone partition for any skip-worktree entries at 6.2.
  if (skippedPaths.length > 0) {
    if (readSmallText(join(target, ".git")) === undefined) {
      return {
        ok: false,
        reason: "checkout-changed",
        next: listNext,
        detail: "unreadable checkout .git file before 6.2 sparse-checkout check-rules",
      };
    }
    const rulesCap = remainingCap();
    if (rulesCap <= 0) {
      return {
        ok: false,
        reason: "inspection-timeout",
        next: options.retryCommand,
        detail: "D_seal expired before 6.2 sparse-checkout check-rules",
      };
    }
    const rulesStart = monotonic();
    const input = [...includedPaths, ...skippedPaths, ""].join("\0");
    const expected = Buffer.from(includedPaths.map((name) => name + "\0").join(""));
    try {
      const actual = await inspectGitInput(
        requireProgram(program),
        target,
        [...overrides, "sparse-checkout", "check-rules", "-z"],
        input,
        checkoutCeiling(target),
        rulesCap,
      );
      if (!actual.equals(expected)) {
        return {
          ok: false,
          reason: "hidden-index-edits",
          next: editsNext,
          detail: "skip-worktree entries do not match sparse-checkout rules at 6.2",
        };
      }
    } catch (error) {
      if (
        error instanceof StalledWitnessError ||
        monotonic() >= deadlineMs ||
        monotonic() - rulesStart >= rulesCap - 10
      ) {
        return {
          ok: false,
          reason: "inspection-timeout",
          next: options.retryCommand,
          detail: "sparse-checkout check-rules timed out at 6.2",
        };
      }
      return {
        ok: false,
        reason: "hidden-index-edits",
        next: editsNext,
        detail: "sparse-checkout check-rules failed at 6.2",
      };
    }
  }

  // F15 removability recheck against diff #2 mount table.
  try {
    const rem = checkRemovabilityRoot(target, admin, diff2.table);
    if (!rem.ok) {
      return {
        ok: false,
        reason: "unremovable-entry",
        next: rem.next,
        detail: "F15 removability check failed at 6.2",
      };
    }
  } catch {
    return {
      ok: false,
      reason: "unremovable-entry",
      next: unremovableNext(target),
      detail: "F15 removability stat failed at 6.2",
    };
  }

  // --- Step 6.3: Helpers FIRST, then diff #3a -> before-reads -> rev-parse -> diff #3b -> after-reads (F29!) ---
  const listCap = remainingCap();
  if (listCap <= 0) {
    return {
      ok: false,
      reason: "inspection-timeout",
      next: options.retryCommand,
      detail: "D_seal expired before 6.3",
    };
  }
  options.onEvent?.("helper:6.3-list");
  const listStart = monotonic();
  let currentEntries: ReturnType<typeof registrations>;
  try {
    const rawList = await inspectGit(
      requireProgram(program),
      options.common,
      ["--git-dir=" + options.common, "worktree", "list", "--porcelain", "-z"],
      undefined,
      listCap,
    );
    currentEntries = registrations(rawList);
  } catch (error) {
    if (
      error instanceof StalledWitnessError ||
      monotonic() >= deadlineMs ||
      monotonic() - listStart >= listCap - 10
    ) {
      return {
        ok: false,
        reason: "inspection-timeout",
        next: options.retryCommand,
        detail: "worktree list timed out at 6.3",
      };
    }
    return {
      ok: false,
      reason: "checkout-changed",
      next: listNext,
      detail: "worktree list failed at 6.3",
    };
  }
  const currentSelf = currentEntries.find((e) => e.raw === entry.raw);
  if (
    currentSelf === undefined ||
    currentSelf.head !== entry.head ||
    currentSelf.branch !== entry.branch ||
    currentSelf.locked ||
    currentSelf.prunable
  ) {
    return {
      ok: false,
      reason: "checkout-changed",
      next: listNext,
      detail: "candidate registration changed before 6.3",
    };
  }

  // O9 + F5: Batched peer .git swap check via one bounded Node helper.
  const peerCap = Math.min(maxPeerSnapshotCapMs, Math.max(0, Math.floor(deadlineMs - monotonic())));
  if (peerCap <= 0) {
    return {
      ok: false,
      reason: "inspection-timeout",
      next: options.retryCommand,
      detail: "D_seal expired before 6.3 peer snapshot",
    };
  }
  options.onEvent?.("helper:6.3-peers");
  const peerStart = monotonic();
  const currentRawPaths = currentEntries.map((e) => latin1PathBytes(e.raw));
  const snapshotPeers = options.peerSnapshot ?? peerGitSnapshot;
  let currentPeerEntries: PeerGitEntry[];
  try {
    currentPeerEntries = await snapshotPeers(currentRawPaths, peerCap);
  } catch (error) {
    if (
      error instanceof StalledWitnessError ||
      error instanceof InspectionTimeoutError ||
      monotonic() >= deadlineMs ||
      monotonic() - peerStart >= peerCap - 10
    ) {
      return {
        ok: false,
        reason: "inspection-timeout",
        next: options.retryCommand,
        detail: "peer .git snapshot timed out at 6.3",
      };
    }
    return {
      ok: false,
      reason: "unreadable-git-identity",
      next: listNext,
      detail: "peer .git snapshot failed at 6.3",
    };
  }
  if (currentEntries.some((item) => !item.pathValid)) {
    return {
      ok: false,
      reason: "unreadable-git-identity",
      next: listNext,
      detail: "non-UTF-8 registration detected at 6.3 (F5)",
    };
  }
  const baselineByHex = new Map<
    string,
    { readonly entry: PeerGitEntry; readonly adminFingerprint: string | undefined }
  >();
  for (let i = 0; i < options.peerGitBaseline.rawPaths.length; i++) {
    const rawP = options.peerGitBaseline.rawPaths[i];
    const ent = options.peerGitBaseline.entries[i];
    if (rawP !== undefined && ent !== undefined)
      baselineByHex.set(rawP.toString("hex"), {
        entry: ent,
        adminFingerprint: options.peerGitBaseline.adminFingerprints?.[i],
      });
  }
  const selfIdx = currentEntries.findIndex((e) => e.raw === entry.raw);
  const peerOidLen = entry.head.length === 64 ? 64 : 40;
  const deltaIndices: number[] = [];
  const extraCheckIndices: number[] = [];
  const unchangedAdmins = new Set<string>();
  const unchangedPaths = new Set<string>();
  const currentAdminFingerprints: (string | undefined)[] = currentEntries.map(
    (): string | undefined => undefined,
  );
  let peerDrift = false;
  for (let i = 0; i < currentEntries.length; i++) {
    if (i === selfIdx) continue;
    const currentItem = currentEntries[i];
    const rawP = currentRawPaths[i];
    const peerStat = currentPeerEntries[i];
    if (currentItem === undefined || rawP === undefined || peerStat === undefined) {
      return {
        ok: false,
        reason: "unreadable-git-identity",
        next: listNext,
        detail: "incomplete peer .git snapshot at 6.3 (F5)",
      };
    }
    const baseRecord = baselineByHex.get(rawP.toString("hex"));
    if (
      baseRecord === undefined ||
      !peerEntryEquals(baseRecord.entry, peerStat) ||
      peerPointsToAdmin(peerStat, rawP, admin)
    ) {
      peerDrift = true;
      deltaIndices.push(i);
      continue;
    }
    if (peerStat.status === "missing") {
      // Prunable/absent peer unchanged since Step 5.
      unchangedPaths.add(currentItem.path);
    } else if (peerStat.status === "dir") {
      if (
        currentItem.primary &&
        !unchangedAdmins.has(options.common) &&
        !unchangedPaths.has(currentItem.path)
      ) {
        const fp = capturePeerAdminFingerprint(
          options.common,
          options.common,
          monotonic,
          deadlineMs,
        );
        const primaryOk =
          baseRecord.adminFingerprint !== undefined
            ? fp !== undefined && fp === baseRecord.adminFingerprint
            : isUnchangedPrimaryHealthy(options.common, peerOidLen, monotonic, deadlineMs);
        if (primaryOk) {
          unchangedPaths.add(currentItem.path);
          unchangedAdmins.add(options.common);
          currentAdminFingerprints[i] = fp;
        } else {
          peerDrift = true;
          deltaIndices.push(i);
        }
      } else {
        peerDrift = true;
        deltaIndices.push(i);
      }
    } else if (peerStat.status === "file") {
      const peerAdmin = parseLinkedGitdirRelative(
        peerStat.contentHex,
        currentItem.path,
        options.common,
      );
      if (peerAdmin !== undefined) {
        if (unchangedAdmins.has(peerAdmin) || unchangedPaths.has(currentItem.path)) {
          peerDrift = true;
          deltaIndices.push(i);
        } else {
          const fp = capturePeerAdminFingerprint(peerAdmin, options.common, monotonic, deadlineMs);
          const linkedOk =
            baseRecord.adminFingerprint !== undefined
              ? fp !== undefined && fp === baseRecord.adminFingerprint
              : isUnchangedLinkedPeerAdminHealthy(
                  options.common,
                  currentItem.path,
                  peerAdmin,
                  peerOidLen,
                  monotonic,
                  deadlineMs,
                );
          if (linkedOk) {
            unchangedPaths.add(currentItem.path);
            unchangedAdmins.add(peerAdmin);
            currentAdminFingerprints[i] = fp;
          } else {
            peerDrift = true;
            deltaIndices.push(i);
          }
        }
      } else {
        // Non-standard gitdir path: keep out of unchangedPaths/unchangedAdmins so
        // it never self-collides if included in deltaEntries.
        extraCheckIndices.push(i);
      }
    } else {
      extraCheckIndices.push(i);
    }
  }
  if (monotonic() >= deadlineMs) {
    return {
      ok: false,
      reason: "inspection-timeout",
      next: options.retryCommand,
      detail: "D_seal expired during 6.3 peer admin verification",
    };
  }
  if (peerDrift) {
    // Incremental peerDrift Δ: re-verify ONLY new/changed peers (plus any
    // non-canonical unchanged peers and the current candidate) bounded by D_seal.
    const idCap = remainingCap();
    if (idCap <= 0) {
      return {
        ok: false,
        reason: "inspection-timeout",
        next: options.retryCommand,
        detail: "D_seal expired before 6.3 identity re-resolution",
      };
    }
    const deltaEntries: ReturnType<typeof registrations> = [];
    const deltaOriginalIndices: number[] = [];
    const seenDeltaIdx = new Set<number>();
    const pushDelta = (idx: number) => {
      if (idx < 0 || seenDeltaIdx.has(idx)) return;
      const item = currentEntries[idx];
      if (item === undefined) return;
      seenDeltaIdx.add(idx);
      deltaEntries.push(item);
      deltaOriginalIndices.push(idx);
    };
    pushDelta(selfIdx);
    for (const idx of deltaIndices) pushDelta(idx);
    for (const idx of extraCheckIndices) pushDelta(idx);

    const lookup = (data: string[]) => {
      const rem = remainingCap();
      if (rem <= 0) throw new InspectionTimeoutError("D_seal expired during 6.3 identity lookup");
      return lookupIdentities(data, program, rem);
    };
    const resolved = await resolveIdentities(
      deltaEntries,
      options.common,
      "git -C " + shellQuote(options.repo),
      lookup,
      { capturePeerGit: true },
    );
    if (
      monotonic() >= deadlineMs ||
      resolved.identities.some((identity) => identity.timedOut === true)
    ) {
      return {
        ok: false,
        reason: "inspection-timeout",
        next: options.retryCommand,
        detail: "6.3 identity lookup timed out",
      };
    }
    const selfId = resolved.identities[0];
    if (
      selfId?.candidate === undefined ||
      selfId.candidate.target !== target ||
      selfId.candidate.admin !== admin ||
      resolved.shared.some(Boolean)
    ) {
      return {
        ok: false,
        reason: "unreadable-git-identity",
        next: listNext,
        detail: "peer .git swap or collision detected at 6.3 (F5)",
      };
    }
    // Check EVERY changed/new peer's identity, collision against self and
    // unchanged peers, and linked admin/gitdir back-pointer (catches peer1 -> peer2 swaps too).
    for (let j = 1; j < deltaEntries.length; j++) {
      const reg = deltaEntries[j];
      const peerTarget = resolved.targets[j];
      if (peerTarget !== undefined && (peerTarget === target || unchangedPaths.has(peerTarget))) {
        return {
          ok: false,
          reason: "unreadable-git-identity",
          next: listNext,
          detail: "peer target collision detected at 6.3 (F5)",
        };
      }
      if (reg === undefined || reg.prunable) continue;
      const peerCand = resolved.identities[j]?.candidate;
      if (
        peerCand === undefined ||
        peerCand.target === target ||
        peerCand.admin === admin ||
        unchangedPaths.has(peerCand.target) ||
        unchangedAdmins.has(peerCand.admin) ||
        (!reg.primary && peerCand.admin === options.common)
      ) {
        return {
          ok: false,
          reason: "unreadable-git-identity",
          next: listNext,
          detail: "peer .git swap or collision detected at 6.3 (F5)",
        };
      }
      if (peerCand.admin !== options.common) {
        const peerBackPtr = readSmallText(join(peerCand.admin, "gitdir"))?.trim();
        if (
          peerBackPtr === undefined ||
          !resolvesToPeerGit(peerCand.admin, peerBackPtr, peerCand.target)
        ) {
          return {
            ok: false,
            reason: "unreadable-git-identity",
            next: listNext,
            detail: "peer admin gitdir back-pointer mismatch at 6.3 (F5)",
          };
        }
      }
      const origIdx = deltaOriginalIndices[j];
      if (origIdx !== undefined) {
        const verifiedFp = resolved.adminFingerprints?.[j];
        const resolvedPeer = resolved.peerGitEntries?.[j];
        const snapPeer = currentPeerEntries[origIdx];
        if (
          verifiedFp !== undefined &&
          resolvedPeer !== undefined &&
          snapPeer !== undefined &&
          peerEntryEquals(snapPeer, resolvedPeer) &&
          capturePeerAdminFingerprint(peerCand.admin, options.common, monotonic, deadlineMs) ===
            verifiedFp
        ) {
          currentAdminFingerprints[origIdx] = verifiedFp;
        }
      }
    }
  }
  const updatedPeerGitBaseline: PeerGitBaseline = {
    rawPaths: currentRawPaths,
    entries: currentPeerEntries,
    adminFingerprints: currentAdminFingerprints,
  };

  // F29 (6.3): mountinfo diff #3a IMMEDIATELY before in-process before-reads!
  const diff3a = runDiff(
    "6.3a",
    readAnchored ? await readAnchored(false, deadlineMs).catch(() => undefined) : undefined,
  );
  if (!diff3a.ok) return diff3a;
  options.onEvent?.("read:6.3-before");
  const beforeSnap = readCandidateBracketSnapshot(target, admin, options.common);
  if (!beforeSnap.ok) {
    return {
      ok: false,
      reason: beforeSnap.reason.includes("reftable")
        ? "unreadable-git-identity"
        : "checkout-changed",
      next: listNext,
      detail: beforeSnap.reason,
    };
  }

  // Scoped rev-parse bracketed by before/after reads.
  const revCap = remainingCap();
  if (revCap <= 0) {
    return {
      ok: false,
      reason: "inspection-timeout",
      next: options.retryCommand,
      detail: "D_seal expired before 6.3 rev-parse",
    };
  }
  options.onEvent?.("helper:6.3-rev-parse");
  const revStart = monotonic();
  try {
    const revOut = await inspectGit(
      requireProgram(program),
      target,
      [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--absolute-git-dir",
        "--git-common-dir",
        "HEAD",
        "--symbolic-full-name",
        "HEAD",
      ],
      checkoutCeiling(target),
      revCap,
    );
    const expectedRef = entry.branch === null ? "HEAD" : "refs/heads/" + entry.branch;
    const expectedRev = Buffer.from(
      [target, admin, options.common, entry.head, expectedRef, ""].join("\n"),
    );
    if (!revOut.equals(expectedRev)) {
      return {
        ok: false,
        reason: "checkout-changed",
        next: listNext,
        detail: "scoped rev-parse mismatch at 6.3",
      };
    }
  } catch (error) {
    if (
      error instanceof StalledWitnessError ||
      monotonic() >= deadlineMs ||
      monotonic() - revStart >= revCap - 10
    ) {
      return {
        ok: false,
        reason: "inspection-timeout",
        next: options.retryCommand,
        detail: "scoped rev-parse timed out at 6.3",
      };
    }
    return {
      ok: false,
      reason: "checkout-changed",
      next: listNext,
      detail: "scoped rev-parse failed at 6.3",
    };
  }

  // F29 (6.3): mountinfo diff #3b IMMEDIATELY before in-process after-reads!
  const diff3b = runDiff(
    "6.3b",
    readAnchored ? await readAnchored(false, deadlineMs).catch(() => undefined) : undefined,
  );
  if (!diff3b.ok) return diff3b;
  options.onEvent?.("read:6.3-after");
  const afterSnap = readCandidateBracketSnapshot(target, admin, options.common);
  if (!afterSnap.ok || !snapshotsMatch(beforeSnap.snap, afterSnap.snap, options.pins)) {
    return {
      ok: false,
      reason: "checkout-changed",
      next: listNext,
      detail: "bracketed identity or pin changed at 6.3",
    };
  }
  if (afterSnap.snap.resolvedOid !== entry.head) {
    return {
      ok: false,
      reason: "checkout-changed",
      next: listNext,
      detail: "resolved ref OID does not match pinned HEAD at 6.3",
    };
  }

  // --- Step 6.4: mountinfo diff #4 -> Re-verify evidence proofs & persist compact recovery record ---
  // Collect the per-worktree publication inputs while Git can still resolve them.
  // Keep the last helper before the mount bracket for the in-process reads.
  let worktreeRefOids: string[];
  const worktreeRefNames = new Set<string>();
  const skippedWorktreeRefsGit = canSkipWorktreeRefsLookup(options.common, admin);
  if (skippedWorktreeRefsGit) {
    worktreeRefOids = [];
  } else {
    try {
      const cap = remainingCap();
      if (cap <= 0) throw new Error("seal expired");
      const raw = await inspectGit(
        requireProgram(program),
        target,
        [...overrides, "for-each-ref", "--format=%(refname)%09%(objectname)", "refs/worktree/"],
        checkoutCeiling(target),
        cap,
      );
      const oidSet = new Set<string>();
      for (const row of utf8.decode(raw).split("\n").filter(Boolean)) {
        const parts = row.split("\t");
        if (parts.length !== 2) throw new Error("invalid ref row");
        const [name, oid] = parts;
        if (
          name === undefined ||
          oid === undefined ||
          !name.startsWith("refs/worktree/") ||
          worktreeRefNames.has(name) ||
          !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(oid)
        ) {
          throw new Error("invalid ref");
        }
        worktreeRefNames.add(name);
        oidSet.add(oid);
      }
      worktreeRefOids = [...oidSet];
    } catch {
      return {
        ok: false,
        reason: monotonic() >= deadlineMs ? "inspection-timeout" : "inspection-incomplete",
        next: options.retryCommand,
        detail: "cannot record per-worktree refs at 6.4",
      };
    }
  }
  const diff4 = runDiff(
    "6.4",
    readAnchored ? await readAnchored(false, deadlineMs).catch(() => undefined) : undefined,
  );
  if (!diff4.ok) return diff4;
  if (monotonic() >= deadlineMs) {
    return {
      ok: false,
      reason: "inspection-timeout",
      next: options.retryCommand,
      detail: "D_seal expired at 6.4",
    };
  }
  if (
    (skippedWorktreeRefsGit && !canSkipWorktreeRefsLookup(options.common, admin)) ||
    !verifyLooseWorktreeRefs(admin, worktreeRefNames, monotonic, deadlineMs)
  ) {
    return {
      ok: false,
      reason: monotonic() >= deadlineMs ? "inspection-timeout" : "inspection-incomplete",
      next: options.retryCommand,
      detail:
        monotonic() >= deadlineMs
          ? "D_seal expired verifying loose worktree refs at 6.4"
          : "unreadable or unverified loose worktree refs at 6.4",
    };
  }
  const policy = ctx.options.proof;
  const evidence = ctx.evidenceFiles ?? [];
  if (evidence.length && (!policy || (ctx.evidenceSetProof && policy.mode !== "set")))
    return {
      ok: false,
      reason: "evidence-export-proof",
      next: options.exportCommand,
      detail: "Missing evidence policy at 6.4",
    };
  if (policy?.mode === "set" && evidence.length) {
    if (!ctx.evidenceSetProof || evidence.some((ev) => ev.sha256 === undefined))
      return {
        ok: false,
        reason: "evidence-export-proof",
        next: options.exportCommand,
        detail: "Missing evidence set proof or digest at 6.4",
      };
    const candidates: CheckoutEvidenceCandidate[] = [];
    for (const ev of evidence)
      candidates.push({ relPath: ev.relPath, size: ev.size, sha256: ev.sha256 ?? "" });
    const proofDeadlineMs =
      policy.timeoutMs === undefined
        ? deadlineMs
        : Math.min(deadlineMs, monotonic() + policy.timeoutMs);
    const result = await exportedSet(
      withNeededUntil(policy, now() + commitBudgetMs),
      target,
      candidates,
      admin,
      () => monotonic() >= proofDeadlineMs,
      () => proofDeadlineMs - monotonic(),
    );
    if (result.timedOut === true || monotonic() >= proofDeadlineMs)
      return {
        ok: false,
        reason: "inspection-timeout",
        next: options.retryCommand,
        detail: "D_seal expired checking evidence at 6.4",
      };
    if (result.treeChanged === true)
      return {
        ok: false,
        reason: "tree-changed",
        next: options.retryCommand,
        detail: "Evidence changed before 6.4",
      };
    if (!result.ok || result.setDigest !== ctx.evidenceSetProof.setDigest)
      return {
        ok: false,
        reason: "evidence-export-proof",
        next: options.exportCommand,
        detail: "Evidence set failed verification at 6.4",
      };
  } else
    for (const ev of evidence) {
      const evPath = join(target, ev.relPath);
      const readEv = readRegularBounded(evPath, 256 * 1024 * 1024, monotonic, deadlineMs);
      if (!readEv.ok) {
        return {
          ok: false,
          reason: readEv.timedOut ? "inspection-timeout" : "tree-changed",
          next: options.retryCommand,
          detail: readEv.timedOut
            ? "D_seal expired reading evidence file at 6.4: " + ev.relPath
            : "evidence file changed before 6.4: " + ev.relPath,
        };
      }
      if (readEv.data.length !== ev.size) {
        return {
          ok: false,
          reason: "tree-changed",
          next: options.retryCommand,
          detail: "evidence file changed before 6.4: " + ev.relPath,
        };
      }
      if (ev.sha256 !== undefined) {
        const actualDigest = createHash("sha256").update(readEv.data).digest("hex");
        if (actualDigest !== ev.sha256) {
          return {
            ok: false,
            reason: "tree-changed",
            next: options.retryCommand,
            detail: "evidence file digest changed before 6.4: " + ev.relPath,
          };
        }
      }
      const proof = ctx.options.proof;
      if (proof !== undefined) {
        const proofDeadlineMs =
          proof.timeoutMs === undefined
            ? deadlineMs
            : Math.min(deadlineMs, monotonic() + proof.timeoutMs);
        const proofTimeout = { hit: false };
        const stillValid = await exported(
          withNeededUntil(proof, now() + commitBudgetMs),
          target,
          ev.relPath,
          ev.size,
          admin,
          () => monotonic() >= proofDeadlineMs,
          () => proofDeadlineMs - monotonic(),
          () => {
            proofTimeout.hit = true;
          },
        );
        if (proofTimeout.hit || monotonic() >= proofDeadlineMs) {
          return {
            ok: false,
            reason: "inspection-timeout",
            next: options.retryCommand,
            detail: "D_seal expired checking evidence at 6.4: " + ev.relPath,
          };
        }
        if (!stillValid) {
          return {
            ok: false,
            reason: "evidence-export-proof",
            next: options.exportCommand,
            detail: "evidence export proof no longer valid at 6.4: " + ev.relPath,
          };
        }
      }
    }

  const ignoredEntryMeta: IgnoredEntryMeta[] = [];
  try {
    for (const item of ctx.ignoredEntries ?? []) {
      const { kind, classification } = item;
      const st = lstatSync(join(target, item.path), { bigint: true });
      if (
        (kind !== "file" && kind !== "symlink") ||
        !(kind === "file" ? st.isFile() : st.isSymbolicLink()) ||
        st.size !== BigInt(item.size) ||
        (classification !== "disposable" &&
          classification !== "copied-config" &&
          classification !== "evidence" &&
          classification !== "unknown")
      ) {
        return {
          ok: false,
          reason: "tree-changed",
          next: options.retryCommand,
          detail: "ignored entry changed at 6.4",
        };
      }
      ignoredEntryMeta.push({
        relPath: item.path,
        kind,
        size: item.size,
        mode: Number(st.mode & 0o7777n),
        dev: String(st.dev),
        ino: String(st.ino),
        mtimeNs: String(st.mtimeNs),
        ctimeNs: String(st.ctimeNs),
        classification,
        proofRef: item.proofRef,
      });
    }
  } catch {
    return {
      ok: false,
      reason: "tree-changed",
      next: options.retryCommand,
      detail: "cannot stat ignored entries at 6.4",
    };
  }
  const admissionHoldId = holdId(options.hold);
  const attemptId = options.attemptId ?? randomUUID();
  const commonBytes = utf8PathBytes(options.common);
  const canonicalTargetBytes = utf8PathBytes(target);
  const rawTargetBytes = latin1PathBytes(entry.raw);
  const canonicalAdminBytes = utf8PathBytes(admin);

  const persisted = persistRecoveryRecord(
    {
      ...(options.generation === undefined ? {} : { generation: options.generation }),
      attemptId,
      ...(admissionHoldId === undefined ? {} : { admissionHoldId }),
      checksAttested: {
        stagedAndHiddenClean: true,
        unlocked: true,
        noOperationMarkers: true,
        localOnlyRefsVerified: true,
        lfsStorageSafe: true,
        worktreeRefOids,
      },
      ignoredEntryMeta,
      ignoredPolicyDigest: ignoredPolicyDigest(ctx.options.ignored),
      normalizedBlobs: Object.fromEntries(normalizedBlobs),
      commonBytes,
      canonicalTargetBytes,
      rawTargetBytes,
      canonicalAdminBytes,
      pins: options.pins,
      pointers: {
        gitFile: afterSnap.snap.gitFile,
        adminGitdir: afterSnap.snap.adminGitdir,
        adminCommondir: afterSnap.snap.adminCommondir,
      },
      branch: entry.branch,
      headOid: entry.head,
      sparseConfig: {
        enabled: sparseConfigured,
        ...(sparsePatterns === undefined ? {} : { patterns: sparsePatterns }),
        skipWorktree: skippedPaths,
      },
      ignoredEntries: ctx.ignoredEntries ?? [],
      prunedDisposable: ctx.prunedDisposable ?? [],
      checkSummaries: {
        releasedAt: options.releasedAt,
        sealedAt: now(),
        ...(ctx.containerInspection === undefined
          ? {}
          : { containerInspection: ctx.containerInspection }),
      },
    },
    {
      target,
      admin,
      ...(options.journalDir === undefined ? {} : { journalDir: options.journalDir }),
      ...(options.journalDirCheck === undefined
        ? {}
        : { journalDirCheck: options.journalDirCheck }),
      retryCommand: options.retryCommand,
      recoveryCommand: options.recoveryCommand,
    },
  );
  if (!persisted.ok) {
    return {
      ok: false,
      reason: persisted.reason,
      next: persisted.next,
      detail: persisted.detail,
      ...("batchHalted" in persisted ? { batchHalted: true } : {}),
    };
  }

  // --- Step 6.5: Pre-build Step 7 payload -> verifyHeld -> write remove-dispatched -> final diff #5 (F12, F16b) ---
  const payload: Step7LaunchPayload = {
    cwd: options.common,
    argv: [
      ...pinnedGitSettings,
      ...overrides,
      "-C",
      options.common,
      "--git-dir=" + options.common,
      "worktree",
      "remove",
      "--",
      target,
    ],
    env: pinnedGitEnvironment(),
    lockFds: options.admission.mutatorFds(options.hold),
    canonicalTarget: target,
    canonicalAdmin: admin,
    headOid: entry.head,
    branch: entry.branch,
    attemptId,
  };

  // F12: verify admission still held on disk before persisting remove-dispatched.
  if (!(await options.admission.verifyHeld(options.hold))) {
    return {
      ok: false,
      reason: "admission-lost",
      next: options.retryCommand,
      detail: "admission lock lost at 6.5 (F12)",
    };
  }

  const journalBase = options.journalDir ?? defaultJournalDir();
  if (journalBase === undefined) {
    return {
      ok: false,
      reason: "record-failed",
      next: options.recoveryCommand,
      detail: "journal directory unavailable at 6.5",
      batchHalted: true,
    };
  }
  const dispatchDirCheck = withExcludedDirs(options.journalDirCheck, [target, admin]);
  const dispatchRecord: DispatchRecord = {
    schema: 1,
    status: "remove-dispatched",
    attemptId,
    ...(options.generation === undefined ? {} : { generation: options.generation }),
    commonHex: pathBytesToHex(commonBytes),
    canonicalTargetHex: pathBytesToHex(canonicalTargetBytes),
    rawTargetHex: pathBytesToHex(rawTargetBytes),
    canonicalAdminHex: pathBytesToHex(canonicalAdminBytes),
    targetDisplay: displayPathBytes(canonicalTargetBytes).display,
    branch: entry.branch,
    headOid: entry.head,
    pins: options.pins,
    lockFiles: [...options.admission.lockPaths(options.hold)],
    dispatchedAt: new Date(now()).toISOString(),
  };
  const writtenDispatch = writeDispatchRecord(journalBase, dispatchRecord, dispatchDirCheck);
  if (!writtenDispatch.ok) {
    return {
      ok: false,
      reason: "record-failed",
      next: options.recoveryCommand,
      detail: writtenDispatch.detail,
      batchHalted: true,
    };
  }

  // F16b: Final mountinfo diff #5 is the TRUE LAST I/O before Step 7 spawn!
  // On failure or deadline expiry, immediately mark remove-dispatched as aborted.
  const diff5 = runDiff(
    "6.5",
    readAnchored ? await readAnchored(false, deadlineMs).catch(() => undefined) : undefined,
  );
  if (!diff5.ok || monotonic() >= deadlineMs) {
    const aborted = commitTerminalRecord(
      journalBase,
      dispatchRecord,
      "aborted",
      diff5.ok ? "D_seal expired at 6.5" : diff5.detail,
      {
        resolvedAt: new Date(now()).toISOString(),
        dirCheck: dispatchDirCheck,
      },
    );
    if (!aborted.ok)
      return {
        ok: false,
        reason: aborted.reason,
        next: options.recoveryCommand,
        detail: aborted.detail,
        batchHalted: true,
      };
    if (!diff5.ok) return diff5;
    return {
      ok: false,
      reason: "inspection-timeout",
      next: options.retryCommand,
      detail: "D_seal expired at 6.5 after remove-dispatched",
    };
  }

  return {
    ok: true,
    payload,
    dispatchRecord,
    recoveryRecordPath: persisted.path,
    recoveryRecordDigest: persisted.digest,
    dispatchPath: writtenDispatch.path,
    finalMountTable: diff5.table,
    peerGitBaseline: updatedPeerGitBaseline,
  };
}
