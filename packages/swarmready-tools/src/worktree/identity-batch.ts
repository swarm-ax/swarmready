import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";

import { shellQuote } from "../shared/output.ts";
import { nodeProgram, type GitProgram } from "./git-program.ts";
import { isInspectionTimeout, superviseIdentity, type PeerGitEntry } from "./git.ts";
import { worker, workerFileLimit } from "./identity-worker.ts";
import { closeOnExec } from "./lock-dir.ts";
import type { Registration } from "./registrations.ts";

export type Answer =
  | { kind: "found"; target: string; admin: string; dev: string; ino: string }
  | {
      kind: "absent";
      site: "ROOT" | "DOT";
      cause: "ENOENT" | "ENOTCONN";
      target: string | undefined;
    }
  | { kind: "unknown"; target: string | undefined; timedOut?: true };
export interface Transport {
  status: number | null;
  signal: string | null;
  error: Error | undefined;
  stdout: Buffer;
  stderr: Buffer;
}
export type Lookup = (data: string[]) => Transport | Promise<Transport>;
export interface ClassifyOptions {
  readonly selectedIndices?: ReadonlySet<number> | undefined;
  readonly capturePeerGit?: boolean | undefined;
}
// Only a candidate reaches verification. next names the command that shows
// why a registration without a candidate failed the identity gate.
export interface Candidate {
  target: string;
  admin: string;
  dev: string;
  ino: string;
}
export interface Identity {
  timedOut?: true;
  candidate: Candidate | undefined;
  next: string;
}

const rows = 64;
const bytes = 65536;
const outputLimit = 16 * 1024 * 1024;
const count = "(0|[1-9][0-9]*)";
const path = "((?:[0-9a-f]{2})+)";
const cause = "(ENOENT|ENOTCONN)";
const begin = new RegExp("^SR1 BEGIN " + count + "$", "u");
const end = new RegExp("^SR1 END " + count + "$", "u");
const found = new RegExp(
  "^SR1 FOUND " + count + " " + path + " " + path + " " + count + " " + count + "$",
  "u",
);
const absentRoot = new RegExp("^SR1 ABSENT " + count + " ROOT " + cause + " -$", "u");
const absentDot = new RegExp("^SR1 ABSENT " + count + " DOT " + cause + " " + path + "$", "u");
const timeout = new RegExp("^SR1 TIMEOUT " + count + " " + path + "$", "u");
const unknown = new RegExp("^SR1 UNKNOWN " + count + " (?:-|" + path + ")$", "u");
const peerFile = new RegExp(
  "^SR1 PEER " +
    count +
    " file " +
    count +
    " " +
    count +
    " " +
    count +
    " " +
    count +
    " (-|(?:[0-9a-f]{2})+)$",
  "u",
);
const peerOther = new RegExp(
  "^SR1 PEER " + count + " (dir|symlink|other) " + count + " " + count + " " + count + "$",
  "u",
);
const peerMissing = new RegExp("^SR1 PEER " + count + " missing$", "u");
const peerError = new RegExp("^SR1 PEER " + count + " error ([A-Z][A-Z0-9_]*)$", "u");

function decode(hex: string): string {
  const raw = Buffer.from(hex, "hex");
  const value = raw.toString("utf8");
  if (!value.startsWith("/") || value.includes("\0") || !Buffer.from(value).equals(raw))
    throw new Error("Invalid SR1 path");
  return value;
}

function answer(line: string, ordinal: number): Answer | undefined {
  const index = String(ordinal);
  let match = found.exec(line);
  if (match !== null)
    return match[1] === index
      ? {
          kind: "found",
          target: decode(match[2] ?? ""),
          admin: decode(match[3] ?? ""),
          dev: match[4] ?? "",
          ino: match[5] ?? "",
        }
      : undefined;
  match = absentRoot.exec(line);
  if (match !== null)
    return match[1] === index
      ? { kind: "absent", site: "ROOT", cause: match[2] as "ENOENT", target: undefined }
      : undefined;
  match = absentDot.exec(line);
  if (match !== null)
    return match[1] === index
      ? {
          kind: "absent",
          site: "DOT",
          cause: match[2] as "ENOENT",
          target: decode(match[3] ?? ""),
        }
      : undefined;
  match = timeout.exec(line);
  if (match !== null)
    return match[1] === index
      ? { kind: "unknown", target: decode(match[2] ?? ""), timedOut: true }
      : undefined;
  match = unknown.exec(line);
  if (match !== null)
    return match[1] === index
      ? { kind: "unknown", target: match[2] === undefined ? undefined : decode(match[2]) }
      : undefined;
  return undefined;
}

function parsePeerLine(line: string, ordinal: number): PeerGitEntry | undefined {
  const index = String(ordinal);
  let match = peerFile.exec(line);
  if (match !== null) {
    if (match[1] !== index) return undefined;
    const mode = Number(match[4]);
    const size = Number(match[5]);
    const rawHex = match[6] ?? "";
    const contentHex = rawHex === "-" ? "" : rawHex;
    if (
      !Number.isInteger(mode) ||
      mode < 0 ||
      mode > 0o177777 ||
      !Number.isInteger(size) ||
      size < 0 ||
      size > workerFileLimit ||
      contentHex.length !== 2 * size
    )
      return undefined;
    return {
      status: "file",
      dev: match[2] ?? "",
      ino: match[3] ?? "",
      size,
      mode,
      contentHex,
    };
  }
  match = peerOther.exec(line);
  if (match !== null) {
    if (match[1] !== index) return undefined;
    const status = match[2] as "dir" | "symlink" | "other";
    const mode = Number(match[5]);
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o177777) return undefined;
    return {
      status,
      dev: match[3] ?? "",
      ino: match[4] ?? "",
      mode,
    };
  }
  match = peerMissing.exec(line);
  if (match !== null) return match[1] === index ? { status: "missing" } : undefined;
  match = peerError.exec(line);
  if (match !== null)
    return match[1] === index ? { status: "error", code: match[2] ?? "" } : undefined;
  return undefined;
}

// Admit no answer until the whole batch is valid. A BEGIN without its answer
// only locates the failure for the next command; it proves nothing.
export function parseBatch(
  result: Transport,
  size: number,
):
  | { ok: true; rows: Answer[]; peerEntries?: PeerGitEntry[] }
  | { ok: false; open: number | undefined } {
  const parsed: Answer[] = [];
  const peerEntries: PeerGitEntry[] = [];
  let sawPeer = false;
  let missingPeer = false;
  let awaitPeerFor: number | undefined;
  let open: number | undefined;
  try {
    const lines = result.stdout.toString("latin1").split("\n");
    const last = lines.pop();
    let ended = false;
    for (const line of lines) {
      if (ended) return { ok: false, open };
      if (open !== undefined) {
        const row = answer(line, open);
        if (row === undefined) return { ok: false, open };
        parsed.push(row);
        awaitPeerFor = row.kind === "unknown" ? undefined : open;
        open = undefined;
      } else if (awaitPeerFor !== undefined && line.startsWith("SR1 PEER ")) {
        const peer = parsePeerLine(line, awaitPeerFor);
        if (peer === undefined) return { ok: false, open };
        peerEntries.push(peer);
        sawPeer = true;
        awaitPeerFor = undefined;
      } else if (
        begin.exec(line)?.[1] === String(parsed.length) &&
        parsed.length < size &&
        parsed[parsed.length - 1]?.kind !== "unknown"
      ) {
        if (awaitPeerFor !== undefined) {
          missingPeer = true;
          awaitPeerFor = undefined;
        }
        open = parsed.length;
      } else if (end.exec(line)?.[1] === String(parsed.length)) {
        if (awaitPeerFor !== undefined) {
          missingPeer = true;
          awaitPeerFor = undefined;
        }
        ended = true;
      } else {
        return { ok: false, open };
      }
    }
    if (
      last === "" &&
      ended &&
      !(sawPeer && missingPeer) &&
      result.status === 0 &&
      result.signal === null &&
      result.error === undefined &&
      result.stderr.length === 0 &&
      result.stdout.length <= outputLimit &&
      (parsed.length === size || parsed[parsed.length - 1]?.kind === "unknown")
    ) {
      if (sawPeer && peerEntries.length === parsed.length)
        return { ok: true, rows: parsed, peerEntries };
      return { ok: true, rows: parsed };
    }
  } catch {
    // A malformed answer proves nothing about any entry.
  }
  return { ok: false, open };
}

const defaultWorkerBudgetMs = 1500;
const defaultSupervisorHeadroomMs = 500;
const perEntryBatchBudgetMs = 500;
const maxBatchWorkerBudgetMs = 30_000;

function batchEntryCount(data: readonly string[]): number {
  let start = 1;
  while (start < data.length) {
    const token = data[start];
    if (token === "peer-git" || (token !== undefined && token.startsWith("budget:"))) start++;
    else break;
  }
  return Math.max(0, data.length - start);
}

export async function lookupIdentities(
  data: string[],
  git: GitProgram | null,
  timeoutMs?: number,
): Promise<Transport> {
  const node = nodeProgram();
  const native = process.argv[0] === "scriptc";
  if ((node !== undefined || native) && git !== null) {
    const entriesInBatch = batchEntryCount(data);
    const recommendedWorkerMs =
      entriesInBatch <= 3
        ? defaultWorkerBudgetMs
        : Math.min(
            maxBatchWorkerBudgetMs,
            Math.max(defaultWorkerBudgetMs, entriesInBatch * perEntryBatchBudgetMs),
          );
    const recommendedSupervisorMs = recommendedWorkerMs + defaultSupervisorHeadroomMs;
    const effectiveTimeoutMs =
      timeoutMs === undefined
        ? recommendedSupervisorMs
        : Math.min(timeoutMs, recommendedSupervisorMs);
    const effectiveWorkerMs =
      timeoutMs === undefined
        ? recommendedWorkerMs
        : Math.min(
            recommendedWorkerMs,
            Math.max(1, effectiveTimeoutMs - defaultSupervisorHeadroomMs),
          );
    const hasExplicitBudget = data.slice(1).some((token) => token.startsWith("budget:"));
    const workerData =
      !hasExplicitBudget && data.length > 0 && effectiveWorkerMs > defaultWorkerBudgetMs
        ? [data[0] as string, "budget:" + String(effectiveWorkerMs), ...data.slice(1)]
        : data;
    const result = await superviseIdentity(node, git, worker, workerData, effectiveTimeoutMs);
    return {
      status: 0,
      signal: null,
      error: undefined,
      stdout: result,
      stderr: Buffer.alloc(0),
    };
  }
  const empty = Buffer.alloc(0);
  return {
    status: null,
    signal: null,
    error: new Error(
      node === undefined && !native ? "No Node runtime" : "Unconfirmed Git executable",
    ),
    stdout: empty,
    stderr: empty,
  };
}

// Count the exact number of lookup batches classifyAll will execute for `raw`.
export function identityBatchCount(raw: readonly string[], common: string): number {
  const rootLength = Buffer.from(common).length * 2;
  let batches = 0;
  let index = 0;
  while (index < raw.length) {
    let used = rootLength + 1;
    let count = 0;
    const end = Math.min(raw.length, index + rows);
    for (let i = index; i < end; i++) {
      const hexLength = (raw[i] as string).length * 2;
      used += hexLength + 1;
      if (used > bytes) break;
      count++;
    }
    if (count === 0) return batches + 1;
    batches++;
    index += count;
  }
  return batches;
}

// Classify every registration in listing order, in batches of at most 64
// paths and 64 KiB of hex data. Stop at the first failure or unknown answer.
export async function classifyAll(
  raw: readonly string[],
  common: string,
  lookup: Lookup,
  options?: ClassifyOptions,
): Promise<{
  rows: Answer[];
  peerGitEntries?: PeerGitEntry[];
  timedOut?: true;
  failed: boolean;
  at: number | undefined;
}> {
  const classified: Answer[] = [];
  const capturePeerGit = options?.capturePeerGit === true;
  const selectedIndices = options?.selectedIndices;
  let capturedPeers: PeerGitEntry[] | undefined = capturePeerGit ? [] : undefined;
  const root = Buffer.from(common).toString("hex");
  while (classified.length < raw.length) {
    const start = classified.length;
    const data = capturePeerGit ? [root, "peer-git"] : [root];
    const headerCount = data.length;
    let used = root.length + 1 + (capturePeerGit ? "peer-git".length + 1 : 0);
    const slice = raw.slice(start, start + rows);
    for (let offset = 0; offset < slice.length; offset++) {
      const value = slice[offset] as string;
      const hex = Buffer.from(value, "latin1").toString("hex");
      const token =
        selectedIndices !== undefined && !selectedIndices.has(start + offset) ? "p:" + hex : hex;
      used += token.length + 1;
      if (used > bytes) break;
      data.push(token);
    }
    // A registration that does not fit alone is unknown, never truncated.
    if (data.length === headerCount) return { rows: classified, failed: true, at: start };
    let batch: ReturnType<typeof parseBatch>;
    try {
      batch = parseBatch(await lookup(data), data.length - headerCount);
    } catch (error) {
      if (isInspectionTimeout(error))
        return { rows: classified, failed: true, at: undefined, timedOut: true };
      return { rows: classified, failed: true, at: undefined };
    }
    if (!batch.ok)
      return {
        rows: classified,
        failed: true,
        at: batch.open === undefined ? undefined : start + batch.open,
      };
    classified.push(...batch.rows);
    if (capturedPeers !== undefined) {
      if (batch.peerEntries !== undefined && batch.peerEntries.length === batch.rows.length)
        capturedPeers.push(...batch.peerEntries);
      else capturedPeers = undefined;
    }
    const last = classified[classified.length - 1];
    if (last?.kind === "unknown")
      return {
        rows: classified,
        failed: true,
        at: classified.length - 1,
        ...(last.timedOut ? { timedOut: true } : {}),
      };
  }
  return {
    rows: classified,
    ...(capturedPeers !== undefined && capturedPeers.length === raw.length
      ? { peerGitEntries: capturedPeers }
      : {}),
    failed: false,
    at: undefined,
  };
}

// The single consumer of classifier answers. Any unknown answer or failed
// batch blocks every registration. A proven collision blocks its members.
export async function resolveIdentities(
  entries: readonly Registration[],
  common: string,
  gitRepo: string,
  lookup: Lookup,
  options?: ClassifyOptions,
): Promise<{
  targets: (string | undefined)[];
  shared: boolean[];
  identities: Identity[];
  peerGitEntries?: PeerGitEntry[];
}> {
  // Immediate RAM guard for non-UTF-8 registrations (WL-non-utf8-registration):
  // when index 0 is invalid, fail closed immediately with zero worker spawns;
  // when a later index is invalid, stop before touching it or anything after it.
  const firstInvalid = entries.findIndex((entry) => !entry.pathValid);
  let result: Awaited<ReturnType<typeof classifyAll>>;
  if (firstInvalid === 0) {
    result = { rows: [], failed: true, at: 0 };
  } else {
    const prefix = firstInvalid > 0 ? entries.slice(0, firstInvalid) : entries;
    result = await classifyAll(
      prefix.map((entry) => entry.raw),
      common,
      lookup,
      options,
    );
    if (firstInvalid > 0 && !result.failed) {
      result = { rows: result.rows, failed: true, at: firstInvalid };
    }
  }
  const targets = entries.map((_, index) => result.rows[index]?.target);
  const seen = new Map<string, number>();
  for (const target of targets)
    if (target !== undefined) seen.set(target, (seen.get(target) ?? 0) + 1);
  const shared = targets.map((target) => target !== undefined && (seen.get(target) ?? 0) > 1);
  // Mount aliases can name one admin by two paths, so either key collides.
  const owners = new Map<string, number[]>();
  const collided = new Set<number>();
  for (const [index, row] of result.rows.entries())
    if (row.kind === "found")
      for (const key of ["path " + row.admin, "id " + row.dev + " " + row.ino]) {
        const members = owners.get(key) ?? [];
        members.push(index);
        owners.set(key, members);
        if (members.length > 1) for (const member of members) collided.add(member);
      }
  const culprit = result.at === undefined ? undefined : entries[result.at];
  const problem = !result.failed
    ? undefined
    : culprit === undefined
      ? gitRepo + " worktree list --porcelain"
      : culprit.pathValid
        ? "git -C " + shellQuote(culprit.path) + " rev-parse --absolute-git-dir"
        : gitRepo + " worktree list --porcelain -z | od -An -tx1";
  const identities = entries.map((entry, index): Identity => {
    const own = "git -C " + shellQuote(entry.path) + " rev-parse --absolute-git-dir";
    if (problem !== undefined)
      return {
        candidate: undefined,
        next: problem,
        ...(result.timedOut ? { timedOut: true } : {}),
      };
    const row = result.rows[index];
    if (row === undefined) return { candidate: undefined, next: own };
    switch (row.kind) {
      case "found":
        if (shared[index] === true || collided.has(index))
          return { candidate: undefined, next: own };
        return {
          candidate: { target: row.target, admin: row.admin, dev: row.dev, ino: row.ino },
          next: own,
        };
      case "absent":
      case "unknown":
        return { candidate: undefined, next: own };
    }
  });
  return {
    targets,
    shared,
    identities,
    ...(!result.failed && result.peerGitEntries !== undefined
      ? { peerGitEntries: result.peerGitEntries }
      : {}),
  };
}

const adminFileReadFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec;

function sameRegularStat(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function hashRegularAdminFile(
  hash: ReturnType<typeof createHash>,
  label: string,
  filePath: string,
  allowEmpty: boolean,
  monotonic?: () => number,
  deadlineMs?: number,
): boolean {
  if (monotonic !== undefined && deadlineMs !== undefined && monotonic() >= deadlineMs)
    return false;
  let fd: number;
  try {
    fd = openSync(filePath, adminFileReadFlags);
  } catch {
    return false;
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (
      !opened.isFile() ||
      (!allowEmpty && opened.size === 0n) ||
      opened.size > BigInt(workerFileLimit)
    )
      return false;
    const expectedSize = Number(opened.size);
    const data = Buffer.alloc(expectedSize);
    for (let offset = 0; offset < expectedSize;) {
      if (monotonic !== undefined && deadlineMs !== undefined && monotonic() >= deadlineMs)
        return false;
      const count = readSync(fd, data, offset, expectedSize - offset, null);
      if (count <= 0) return false;
      offset += count;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0) return false;
    if (!sameRegularStat(opened, fstatSync(fd, { bigint: true }))) return false;
    hash.update(
      label +
        "\0file\0" +
        String(opened.dev) +
        ":" +
        String(opened.ino) +
        ":" +
        String(opened.size) +
        ":" +
        String(opened.mtimeNs) +
        ":" +
        String(opened.ctimeNs) +
        "\0",
    );
    hash.update(data);
    hash.update("\0");
    return true;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

function hashOptionalAdminFile(
  hash: ReturnType<typeof createHash>,
  label: string,
  filePath: string,
  monotonic?: () => number,
  deadlineMs?: number,
): boolean {
  try {
    const st = lstatSync(filePath, { bigint: true });
    if (!st.isFile()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      hash.update(label + "\0absent\0");
      return true;
    }
    return false;
  }
  return hashRegularAdminFile(hash, label, filePath, true, monotonic, deadlineMs);
}

function hashOptionalAdminDir(
  hash: ReturnType<typeof createHash>,
  label: string,
  dirPath: string,
): boolean {
  try {
    const st = lstatSync(dirPath, { bigint: true });
    if (!st.isDirectory()) return false;
    hash.update(label + "\0dir\0" + String(st.dev) + ":" + String(st.ino) + "\0");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      hash.update(label + "\0absent\0");
      return true;
    }
    return false;
  }
}

// Capture a bounded, symlink-refusing SHA-256 fingerprint of a verified peer
// admin directory's identity metadata (HEAD, commondir, gitdir, config.worktree,
// reftable) so Step 6.3 can confirm unchanged non-standard peers in memory
// without re-spawning git rev-parse while still escalating any mutation.
export function capturePeerAdminFingerprint(
  admin: string,
  common: string,
  monotonic?: () => number,
  deadlineMs?: number,
): string | undefined {
  if (monotonic !== undefined && deadlineMs !== undefined && monotonic() >= deadlineMs)
    return undefined;
  let adminSt: BigIntStats;
  try {
    adminSt = lstatSync(admin, { bigint: true });
  } catch {
    return undefined;
  }
  if (!adminSt.isDirectory()) return undefined;
  const hash = createHash("sha256");
  hash.update("admin\0" + String(adminSt.dev) + ":" + String(adminSt.ino) + "\0");
  if (admin === common) {
    try {
      const objSt = lstatSync(join(common, "objects"), { bigint: true });
      if (!objSt.isDirectory()) return undefined;
      hash.update("objects\0" + String(objSt.dev) + ":" + String(objSt.ino) + "\0");
    } catch {
      return undefined;
    }
    if (!hashOptionalAdminDir(hash, "refs", join(common, "refs"))) return undefined;
    if (!hashOptionalAdminDir(hash, "reftable", join(common, "reftable"))) return undefined;
    if (!hashRegularAdminFile(hash, "HEAD", join(common, "HEAD"), false, monotonic, deadlineMs))
      return undefined;
    if (!hashRegularAdminFile(hash, "config", join(common, "config"), true, monotonic, deadlineMs))
      return undefined;
    return hash.digest("hex");
  }
  if (!hashRegularAdminFile(hash, "HEAD", join(admin, "HEAD"), false, monotonic, deadlineMs))
    return undefined;
  if (
    !hashRegularAdminFile(hash, "commondir", join(admin, "commondir"), false, monotonic, deadlineMs)
  )
    return undefined;
  if (!hashRegularAdminFile(hash, "gitdir", join(admin, "gitdir"), false, monotonic, deadlineMs))
    return undefined;
  if (
    !hashOptionalAdminFile(
      hash,
      "config.worktree",
      join(admin, "config.worktree"),
      monotonic,
      deadlineMs,
    )
  )
    return undefined;
  if (!hashOptionalAdminDir(hash, "reftable", join(admin, "reftable"))) return undefined;
  return hash.digest("hex");
}
