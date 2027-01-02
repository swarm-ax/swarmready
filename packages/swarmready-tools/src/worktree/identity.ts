import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

import { readOptional } from "../shared/files.ts";
import type { Context } from "./gate.ts";
import { gitProgramPath } from "./git-program.ts";
import {
  inspectionTimeout,
  isInspectionTimeout,
  outsideBatch,
  outsideLstatBatch,
  type GitInspection,
} from "./git.ts";
import type { Candidate } from "./identity-batch.ts";
import type { CheckoutPins, InodePin } from "./journal.ts";
import { closeOnExec } from "./lock-dir.ts";
import type { Registration } from "./registrations.ts";
import { StalledWitnessError } from "./witness-context.ts";

const big = { bigint: true } as const;
const verifyChunkSize = 128;
const fallbackMatchConcurrency = 12;
const maxVerifyHelperMs = 10_000;
// Keep native outsideLstatBatch single-argv hex JSON comfortably below Linux MAX_ARG_STRLEN (128 KiB).
const maxVerifyArgvBytes = 96 * 1024;
const maxMetaBytes = 1024 * 1024;
const maxPackedRefsBytes = 16 * 1024 * 1024;
const noFollowReadFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec;
const lowerHex = /^[0-9a-f]+$/u;
const safeBranchRef = /^[A-Za-z0-9._/@+-]+$/u;
const ambiguousHeadRefs = [
  "refs/HEAD",
  "refs/heads/HEAD",
  "refs/tags/HEAD",
  "refs/remotes/HEAD",
  "refs/remotes/HEAD/HEAD",
] as const;

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null
    ? (error as NodeJS.ErrnoException).code
    : undefined;
}

function sameRegularStat(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function ownedDir(st: BigIntStats, myUid: bigint | undefined): boolean {
  return (
    st.isDirectory() && (st.mode & 0o500n) === 0o500n && (myUid === undefined || st.uid === myUid)
  );
}

function ownedFile(st: BigIntStats, myUid: bigint | undefined): boolean {
  return st.isFile() && (myUid === undefined || st.uid === myUid);
}

function isAbsentNoFollow(path: string): boolean {
  try {
    lstatSync(path, big);
    return false;
  } catch (error) {
    return errnoCode(error) === "ENOENT";
  }
}

function isOptionalDirFreeOfHead(dirPath: string, myUid: bigint | undefined): boolean {
  try {
    const dirStat = lstatSync(dirPath, big);
    if (!ownedDir(dirStat, myUid)) return false;
  } catch (error) {
    return errnoCode(error) === "ENOENT";
  }
  return isAbsentNoFollow(join(dirPath, "HEAD"));
}

type ReadNoFollowResult =
  | { readonly kind: "ok"; readonly data: Buffer; readonly stat: BigIntStats }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid" };

// Open a regular file without following symlinks or blocking on a FIFO, and verify
// fstat metadata did not change between open and EOF.
function readRegularNoFollow(
  filePath: string,
  myUid: bigint | undefined,
  maxBytes: number,
  allowEmpty: boolean,
): ReadNoFollowResult {
  let fd: number;
  try {
    fd = openSync(filePath, noFollowReadFlags);
  } catch (error) {
    return errnoCode(error) === "ENOENT" ? { kind: "missing" } : { kind: "invalid" };
  }
  try {
    const opened = fstatSync(fd, big);
    if (
      !ownedFile(opened, myUid) ||
      (!allowEmpty && opened.size === 0n) ||
      opened.size > BigInt(maxBytes)
    )
      return { kind: "invalid" };
    const expectedSize = Number(opened.size);
    const data = Buffer.alloc(expectedSize);
    for (let offset = 0; offset < expectedSize;) {
      const count = readSync(fd, data, offset, expectedSize - offset, null);
      if (count <= 0) return { kind: "invalid" };
      offset += count;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0) return { kind: "invalid" };
    if (!sameRegularStat(opened, fstatSync(fd, big))) return { kind: "invalid" };
    return { kind: "ok", data, stat: opened };
  } catch {
    return { kind: "invalid" };
  } finally {
    closeSync(fd);
  }
}

function strictSingleLine(data: Buffer): string | undefined {
  if (data.includes(0) || data.includes(13)) return undefined;
  const raw = data.toString("utf8");
  if (!Buffer.from(raw, "utf8").equals(data)) return undefined;
  const line = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  if (line.length === 0 || line.includes("\n")) return undefined;
  return line;
}

function isValidBranchName(branch: string): boolean {
  if (branch.length === 0 || !safeBranchRef.test(branch)) return false;
  if (
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.startsWith(".") ||
    branch.endsWith(".") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("/.") ||
    branch.includes(".lock/") ||
    branch.includes("@{") ||
    branch.endsWith(".lock")
  )
    return false;
  return true;
}

interface PackedRefsCache {
  readonly stat: BigIntStats | undefined;
  readonly refs: ReadonlyMap<string, string>;
}

interface CommonHealth {
  readonly ok: boolean;
  readonly oidLen: number;
  readonly myUid: bigint | undefined;
  readonly commonStat: BigIntStats | undefined;
  readonly packedRefs: PackedRefsCache | undefined;
}

function inspectCommonHealth(common: string, myUid: bigint | undefined): CommonHealth {
  const bad: CommonHealth = {
    ok: false,
    oidLen: 40,
    myUid,
    commonStat: undefined,
    packedRefs: undefined,
  };
  try {
    const commonStat = lstatSync(common, big);
    if (!ownedDir(commonStat, myUid)) return bad;
    const objectsStat = lstatSync(join(common, "objects"), big);
    if (!ownedDir(objectsStat, myUid)) return bad;
    if (!isAbsentNoFollow(join(common, "reftable"))) return bad;
    const refsStat = lstatSync(join(common, "refs"), big);
    if (!ownedDir(refsStat, myUid)) return bad;
    // Any ambiguous loose HEAD ref causes `git rev-parse --symbolic-full-name HEAD`
    // to warn/diverge; require all 5 Git lookup locations to be strictly absent.
    if (
      !isAbsentNoFollow(join(common, "refs", "HEAD")) ||
      !isOptionalDirFreeOfHead(join(common, "refs", "heads"), myUid) ||
      !isOptionalDirFreeOfHead(join(common, "refs", "tags"), myUid) ||
      !isOptionalDirFreeOfHead(join(common, "refs", "remotes"), myUid)
    )
      return bad;
    const worktreesStat = lstatSync(join(common, "worktrees"), big);
    if (!ownedDir(worktreesStat, myUid)) return bad;
    const configRes = readRegularNoFollow(join(common, "config"), myUid, maxMetaBytes, true);
    if (configRes.kind !== "ok") return bad;
    if (configRes.data.includes(0)) return bad;
    const configText = configRes.data.toString("utf8");
    if (!Buffer.from(configText, "utf8").equals(configRes.data)) return bad;
    let section = "";
    let oidLen = 40;
    let repoFormatVersion: number | undefined;
    let sawExtensions = false;
    for (const rawLine of configText.split("\n")) {
      const line = rawLine.replace(/\r$/u, "").trimStart();
      if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
      if (line.startsWith("[")) {
        const match = /^\[([A-Za-z0-9-]+)(?:\s+"([^"\\]*)")?\]\s*(?:[#;].*)?$/u.exec(line);
        if (match === null) return bad;
        section = (match[1] ?? "").toLowerCase();
        if (section === "include" || section === "includeif") return bad;
        if ((section === "core" || section === "extensions") && match[2] !== undefined) return bad;
        if (section === "extensions") sawExtensions = true;
        continue;
      }
      if (section !== "core" && section !== "extensions") continue;
      const eq = line.indexOf("=");
      if (eq <= 0) return bad;
      const key = line.slice(0, eq).trim().toLowerCase();
      let val = line.slice(eq + 1);
      if (val.includes('"') || val.includes("\\")) return bad;
      const comment = val.search(/[#;]/u);
      if (comment >= 0) val = val.slice(0, comment);
      val = val.trim();
      if (section === "core") {
        if (key === "repositoryformatversion") {
          if (val === "0") repoFormatVersion = 0;
          else if (val === "1") repoFormatVersion = 1;
          else return bad;
        } else if (key === "worktree") {
          return bad;
        }
      } else {
        if (key === "objectformat") {
          const lower = val.toLowerCase();
          if (lower === "sha1") oidLen = 40;
          else if (lower === "sha256") oidLen = 64;
          else return bad;
        } else if (key === "worktreeconfig" || key === "relativeworktrees") {
          const lower = val.toLowerCase();
          if (lower !== "true" && lower !== "false") return bad;
        } else {
          return bad;
        }
      }
    }
    if (sawExtensions && repoFormatVersion === 0) return bad;
    // Eagerly parse packed-refs so ambiguous HEAD refs and invalid packed-refs
    // trigger fallback for both detached and attached checkouts.
    const packedRes = readRegularNoFollow(
      join(common, "packed-refs"),
      myUid,
      maxPackedRefsBytes,
      true,
    );
    let packedRefs: PackedRefsCache;
    if (packedRes.kind === "missing") {
      packedRefs = { stat: undefined, refs: new Map() };
    } else if (packedRes.kind === "ok") {
      const parsed = parsePackedRefs(packedRes.data, oidLen);
      if (parsed === null) return bad;
      for (const ref of ambiguousHeadRefs) {
        if (parsed.has(ref)) return bad;
      }
      packedRefs = { stat: packedRes.stat, refs: parsed };
    } else {
      return bad;
    }
    return { ok: true, oidLen, myUid, commonStat, packedRefs };
  } catch {
    return bad;
  }
}

function parsePackedRefs(data: Buffer, oidLen: number): Map<string, string> | null {
  if (data.includes(0) || data.includes(13)) return null;
  const text = data.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(data)) return null;
  const refs = new Map<string, string>();
  if (text.length === 0) return refs;
  if (!text.endsWith("\n")) return null;
  const lines = text.slice(0, -1).split("\n");
  let prevRefName: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.startsWith("#")) {
      if (i !== 0 || !line.startsWith("# pack-refs with:")) return null;
      prevRefName = undefined;
      continue;
    }
    if (line.startsWith("^")) {
      if (
        prevRefName === undefined ||
        prevRefName.startsWith("refs/heads/") ||
        line.length !== oidLen + 1 ||
        !lowerHex.test(line.slice(1))
      )
        return null;
      prevRefName = undefined;
      continue;
    }
    if (line.length <= oidLen + 1 || line[oidLen] !== " ") return null;
    const oid = line.slice(0, oidLen);
    if (!lowerHex.test(oid)) return null;
    const refName = line.slice(oidLen + 1);
    if (!refName.startsWith("refs/") || refName.includes(" ") || refs.has(refName)) return null;
    refs.set(refName, oid);
    prevRefName = refName;
  }
  return refs;
}

function lookupPackedRef(
  common: string,
  refName: string,
  commonHealth: CommonHealth,
): string | undefined {
  const cached = commonHealth.packedRefs;
  if (cached?.stat === undefined) return undefined;
  try {
    const currentStat = lstatSync(join(common, "packed-refs"), big);
    if (!sameRegularStat(currentStat, cached.stat)) return undefined;
  } catch {
    return undefined;
  }
  return cached.refs.get(refName);
}

function matchesBranchRef(
  common: string,
  branch: string,
  refName: string,
  expectedHead: string,
  commonHealth: CommonHealth,
): boolean {
  const parts = branch.split("/");
  let dir = join(common, "refs", "heads");
  try {
    const headsStat = lstatSync(dir, big);
    if (!ownedDir(headsStat, commonHealth.myUid)) return false;
  } catch (error) {
    if (errnoCode(error) === "ENOENT")
      return lookupPackedRef(common, refName, commonHealth) === expectedHead;
    return false;
  }
  for (let i = 0; i < parts.length - 1; i++) {
    const segment = parts[i];
    if (segment === undefined || segment === "" || segment === "." || segment === "..")
      return false;
    dir = join(dir, segment);
    try {
      const segStat = lstatSync(dir, big);
      if (!ownedDir(segStat, commonHealth.myUid)) return false;
    } catch (error) {
      if (errnoCode(error) === "ENOENT")
        return lookupPackedRef(common, refName, commonHealth) === expectedHead;
      return false;
    }
  }
  const leaf = parts[parts.length - 1];
  if (leaf === undefined || leaf === "" || leaf === "." || leaf === "..") return false;
  const looseRes = readRegularNoFollow(join(dir, leaf), commonHealth.myUid, maxMetaBytes, false);
  if (looseRes.kind === "ok") {
    return looseRes.data.equals(Buffer.from(expectedHead + "\n", "utf8"));
  }
  if (looseRes.kind === "missing") {
    return lookupPackedRef(common, refName, commonHealth) === expectedHead;
  }
  return false;
}

// Strict in-memory allowlist fast-path mirroring Git rev-parse for standard linked worktrees.
// Any ambiguity, symlink, non-standard layout, or mismatch returns false to fall back to matches().
function canFastMatch(
  entry: Registration,
  candidate: Candidate,
  common: string,
  commonHealth: CommonHealth,
  gitPin: InodePin,
  gitLink: string,
  program: Context["program"] | undefined,
): boolean {
  try {
    if (!commonHealth.ok || commonHealth.commonStat === undefined) return false;
    if (program !== undefined) {
      try {
        gitProgramPath(program);
      } catch {
        return false;
      }
    }
    if (entry.path !== candidate.target) return false;
    if (entry.head.length !== commonHealth.oidLen || !lowerHex.test(entry.head)) return false;
    if (dirname(candidate.admin) !== join(common, "worktrees")) return false;
    const targetStat = lstatSync(candidate.target, big);
    if (!ownedDir(targetStat, commonHealth.myUid)) return false;
    const adminStat = lstatSync(candidate.admin, big);
    if (
      !ownedDir(adminStat, commonHealth.myUid) ||
      String(adminStat.dev) !== candidate.dev ||
      String(adminStat.ino) !== candidate.ino
    )
      return false;
    const pointerRes = readRegularNoFollow(
      join(candidate.target, ".git"),
      commonHealth.myUid,
      maxMetaBytes,
      false,
    );
    if (
      pointerRes.kind !== "ok" ||
      String(pointerRes.stat.dev) !== gitPin.dev ||
      String(pointerRes.stat.ino) !== gitPin.ino ||
      String(pointerRes.stat.birthtimeNs) !== gitPin.birthtimeNs ||
      !pointerRes.data.equals(Buffer.from(gitLink, "utf8"))
    )
      return false;
    if (
      !isAbsentNoFollow(join(candidate.admin, "config.worktree")) ||
      !isAbsentNoFollow(join(candidate.admin, "reftable"))
    )
      return false;
    const commondirRes = readRegularNoFollow(
      join(candidate.admin, "commondir"),
      commonHealth.myUid,
      maxMetaBytes,
      false,
    );
    if (commondirRes.kind !== "ok") return false;
    const commondirLine = strictSingleLine(commondirRes.data);
    if (
      commondirLine === undefined ||
      (commondirLine !== "../.." && commondirLine !== "../../" && commondirLine !== common)
    )
      return false;
    const headRes = readRegularNoFollow(
      join(candidate.admin, "HEAD"),
      commonHealth.myUid,
      maxMetaBytes,
      false,
    );
    if (headRes.kind !== "ok") return false;
    if (entry.branch === null) {
      return headRes.data.equals(Buffer.from(entry.head + "\n", "utf8"));
    }
    if (!isValidBranchName(entry.branch)) return false;
    const refName = "refs/heads/" + entry.branch;
    if (!headRes.data.equals(Buffer.from("ref: " + refName + "\n", "utf8"))) return false;
    return matchesBranchRef(common, entry.branch, refName, entry.head, commonHealth);
  } catch {
    return false;
  }
}

// Resolve the way Git does: a relative path joins the physical directory
// before symlinks are resolved, so link/.. follows the link.
function physical(base: string, path: string) {
  return isAbsolute(path) ? path : base + "/" + path;
}

// The classifier's tolerant reading never authorizes a checkout by itself.
// Verification requires the strict layout and the same admin directory.
function links(entry: Registration, expected: Candidate, common: string) {
  const { target } = expected;
  const pointer = join(target, ".git");
  const stat = lstatSync(pointer, { bigint: true });
  if (!stat.isFile() || !(stat.mode & 0o444n)) return false;
  const link = readOptional(pointer);
  if (link === undefined || !link.startsWith("gitdir: ")) return false;
  const forward = physical(target, link.slice(8).replace(/\n$/u, ""));
  const admin = expected.admin;
  if (dirname(admin) !== join(common, "worktrees")) return false;
  const back = readOptional(join(admin, "gitdir"))?.replace(/\n$/u, "");
  if (back === undefined || back === "") return false;
  // Absolute admin records retain the registered spelling, even for a valid alias.
  if (isAbsolute(back) && back !== join(entry.path, ".git")) return false;
  const gitPin: InodePin = {
    dev: String(stat.dev),
    ino: String(stat.ino),
    birthtimeNs: String(stat.birthtimeNs),
  };
  return { paths: [forward, physical(admin, back)], gitPin, link };
}

async function matches(
  entry: Registration,
  { target, admin }: Candidate,
  common: string,
  git: GitInspection,
) {
  const actual = await git(target, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--absolute-git-dir",
    "--git-common-dir",
    "HEAD",
    "--symbolic-full-name",
    "HEAD",
  ]);
  const ref = entry.branch === null ? "HEAD" : "refs/heads/" + entry.branch;
  return actual.equals(Buffer.from([target, admin, common, entry.head, ref, ""].join("\n")));
}

type Input = Pick<Context, "entry" | "candidate" | "common" | "git"> & {
  readonly options?: Pick<Context["options"], "deadlineMs" | "monotonic"> | undefined;
  readonly program?: Context["program"] | undefined;
};

function verifyHelperTimeoutMs(pathCount: number): number {
  return Math.min(maxVerifyHelperMs, Math.max(inspectionTimeout, 1500 + pathCount * 75));
}

function rowPathsJsonBytes(paths: readonly string[]): number {
  let total = 0;
  for (const path of paths) total += Buffer.byteLength(JSON.stringify(path), "utf8") + 1;
  return total;
}

function rowLstatJsonBytes(candidate: Candidate): number {
  const targetBytes = Buffer.byteLength(candidate.target, "utf8");
  const dotGitBytes = Buffer.byteLength(join(candidate.target, ".git"), "utf8");
  const adminBytes = Buffer.byteLength(candidate.admin, "utf8");
  return 2 * (targetBytes + dotGitBytes + adminBytes) + 9;
}

interface VerifyRow<T extends Input> {
  readonly context: T;
  readonly candidate: Candidate;
  readonly paths: string[];
  readonly gitPin: InodePin;
  readonly gitLink: string;
}

export type VerifyOutcome =
  | { readonly kind: "verified"; readonly admin: string; readonly pins: CheckoutPins }
  | { readonly kind: "timeout" }
  | { readonly kind: "unreadable" };

// Batch each phase separately. Only validated links reach fast-path or Git. Recheck
// target, .git pointer, and admin pins after verification, never from the earlier path snapshot.
export async function verifyBatch<T extends Input>(contexts: T[]): Promise<Map<T, VerifyOutcome>> {
  const outcomes = new Map<T, VerifyOutcome>();
  let deadlineMs: number | undefined;
  let monotonic: (() => number) | undefined;
  for (const context of contexts) {
    outcomes.set(context, { kind: "unreadable" });
    if (deadlineMs === undefined && context.options?.deadlineMs !== undefined)
      deadlineMs = context.options.deadlineMs;
    if (monotonic === undefined && context.options?.monotonic !== undefined)
      monotonic = context.options.monotonic;
  }
  const now = monotonic ?? (() => performance.now());
  const rawUid = process.getuid?.();
  const myUid = rawUid === undefined ? undefined : BigInt(rawUid);
  const commonHealthCache = new Map<string, CommonHealth>();
  const markRemainingTimeouts = (fromIndex: number): void => {
    for (let k = fromIndex; k < contexts.length; k++) {
      const ctx = contexts[k];
      if (ctx !== undefined && ctx.candidate !== undefined) outcomes.set(ctx, { kind: "timeout" });
    }
  };
  const computeHelperBudget = (pathCount: number): number | undefined => {
    const scaled = verifyHelperTimeoutMs(pathCount);
    if (deadlineMs === undefined) return scaled;
    const remaining = Math.floor(deadlineMs - now());
    if (!(remaining > 0)) return undefined;
    return Math.min(scaled, remaining);
  };

  for (let start = 0; start < contexts.length;) {
    if (deadlineMs !== undefined && !(Math.floor(deadlineMs - now()) > 0)) {
      markRemainingTimeouts(start);
      break;
    }
    const rows: VerifyRow<T>[] = [];
    let end = start;
    let chunkPathsBytes = 2;
    let chunkLstatBytes = 2;
    while (end < contexts.length && end - start < verifyChunkSize) {
      const context = contexts[end];
      if (context === undefined) {
        end++;
        continue;
      }
      const { candidate, entry, common } = context;
      if (!candidate) {
        end++;
        continue;
      }
      let result: ReturnType<typeof links>;
      try {
        result = links(entry, candidate, common);
      } catch {
        end++;
        continue;
      }
      if (result === false) {
        end++;
        continue;
      }
      const pathsBytes = rowPathsJsonBytes(result.paths);
      const lstatBytes = rowLstatJsonBytes(candidate);
      const oversized = 2 + pathsBytes > maxVerifyArgvBytes || 2 + lstatBytes > maxVerifyArgvBytes;
      if (oversized) {
        if (rows.length > 0) break;
        rows.push({
          context,
          candidate,
          paths: result.paths,
          gitPin: result.gitPin,
          gitLink: result.link,
        });
        end++;
        break;
      }
      if (
        rows.length > 0 &&
        (chunkPathsBytes + pathsBytes > maxVerifyArgvBytes ||
          chunkLstatBytes + lstatBytes > maxVerifyArgvBytes)
      )
        break;
      rows.push({
        context,
        candidate,
        paths: result.paths,
        gitPin: result.gitPin,
        gitLink: result.link,
      });
      chunkPathsBytes += pathsBytes;
      chunkLstatBytes += lstatBytes;
      end++;
    }
    const nextStart = end;
    start = nextStart;
    if (!rows.length) continue;
    const paths = rows.flatMap((row) => row.paths);
    const pathsBudget = computeHelperBudget(paths.length);
    if (pathsBudget === undefined) {
      for (const row of rows) outcomes.set(row.context, { kind: "timeout" });
      markRemainingTimeouts(nextStart);
      break;
    }
    let resolved: (string | null)[];
    try {
      resolved = await outsideBatch("paths", paths, pathsBudget);
    } catch (error) {
      if (error instanceof StalledWitnessError && error.witnessPath !== undefined) {
        for (const row of rows) outcomes.set(row.context, { kind: "timeout" });
        markRemainingTimeouts(nextStart);
        break;
      }
      if (isInspectionTimeout(error)) {
        for (const row of rows) outcomes.set(row.context, { kind: "timeout" });
      }
      continue;
    }
    const matched: typeof rows = [];
    const fallbackRows: typeof rows = [];
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      if (row === undefined) continue;
      const index = 2 * r;
      if (
        resolved[index] !== row.candidate.admin ||
        resolved[index + 1] !== join(row.candidate.target, ".git")
      )
        continue;
      let commonHealth = commonHealthCache.get(row.context.common);
      if (commonHealth === undefined) {
        commonHealth = inspectCommonHealth(row.context.common, myUid);
        commonHealthCache.set(row.context.common, commonHealth);
      }
      if (
        canFastMatch(
          row.context.entry,
          row.candidate,
          row.context.common,
          commonHealth,
          row.gitPin,
          row.gitLink,
          row.context.program,
        )
      ) {
        matched.push(row);
      } else {
        fallbackRows.push(row);
      }
    }
    let stalled = false;
    for (let i = 0; i < fallbackRows.length; i += fallbackMatchConcurrency) {
      const groupStalled = await Promise.all(
        fallbackRows.slice(i, i + fallbackMatchConcurrency).map(async (row): Promise<boolean> => {
          const { candidate, context } = row;
          try {
            if (await matches(context.entry, candidate, context.common, context.git))
              matched.push(row);
          } catch (error) {
            if (error instanceof StalledWitnessError && error.witnessPath !== undefined) {
              outcomes.set(context, { kind: "timeout" });
              return true;
            }
            if (isInspectionTimeout(error)) outcomes.set(context, { kind: "timeout" });
          }
          return false;
        }),
      );
      if (groupStalled.includes(true)) {
        stalled = true;
        for (const row of matched) outcomes.set(row.context, { kind: "timeout" });
        for (let r = i + fallbackMatchConcurrency; r < fallbackRows.length; r++) {
          const row = fallbackRows[r];
          if (row !== undefined) outcomes.set(row.context, { kind: "timeout" });
        }
        markRemainingTimeouts(nextStart);
        break;
      }
    }
    if (stalled) break;
    if (!matched.length) continue;
    const statPaths: Buffer[] = [];
    for (const { candidate } of matched) {
      statPaths.push(
        Buffer.from(candidate.target, "utf8"),
        Buffer.from(join(candidate.target, ".git"), "utf8"),
        Buffer.from(candidate.admin, "utf8"),
      );
    }
    const lstatBudget = computeHelperBudget(statPaths.length);
    if (lstatBudget === undefined) {
      for (const row of matched) outcomes.set(row.context, { kind: "timeout" });
      markRemainingTimeouts(nextStart);
      break;
    }
    let stats: Awaited<ReturnType<typeof outsideLstatBatch>>;
    try {
      stats = await outsideLstatBatch(statPaths, lstatBudget);
    } catch (error) {
      if (error instanceof StalledWitnessError && error.witnessPath !== undefined) {
        for (const row of matched) outcomes.set(row.context, { kind: "timeout" });
        markRemainingTimeouts(nextStart);
        break;
      }
      if (isInspectionTimeout(error)) {
        for (const row of matched) outcomes.set(row.context, { kind: "timeout" });
      }
      continue;
    }
    matched.forEach(({ candidate, context, gitPin }, i) => {
      const targetStat = stats[3 * i];
      const gitStat = stats[3 * i + 1];
      const adminStat = stats[3 * i + 2];
      if (
        targetStat?.status !== "present" ||
        targetStat.kind !== "dir" ||
        gitStat?.status !== "present" ||
        gitStat.kind !== "file" ||
        gitStat.dev !== gitPin.dev ||
        gitStat.ino !== gitPin.ino ||
        gitStat.birthtimeNs !== gitPin.birthtimeNs ||
        adminStat?.status !== "present" ||
        adminStat.kind !== "dir" ||
        adminStat.dev !== candidate.dev ||
        adminStat.ino !== candidate.ino
      )
        return;
      outcomes.set(context, {
        kind: "verified",
        admin: candidate.admin,
        pins: {
          target: {
            dev: targetStat.dev,
            ino: targetStat.ino,
            birthtimeNs: targetStat.birthtimeNs,
          },
          gitFile: {
            dev: gitStat.dev,
            ino: gitStat.ino,
            birthtimeNs: gitStat.birthtimeNs,
          },
          admin: {
            dev: adminStat.dev,
            ino: adminStat.ino,
            birthtimeNs: adminStat.birthtimeNs,
          },
        },
      });
    });
  }
  return outcomes;
}

export async function verified(
  entry: Registration,
  candidate: Candidate,
  common: string,
  git: GitInspection,
): Promise<string | false> {
  const input = { entry, candidate, common, git };
  const outcome = (await verifyBatch([input])).get(input);
  return outcome?.kind === "verified" ? outcome.admin : false;
}
