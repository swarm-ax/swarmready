import { shellQuote } from "../shared/output.ts";
import { nodeProgram, type GitProgram } from "./git-program.ts";
import { isInspectionTimeout, superviseIdentity, type PeerGitEntry } from "./git.ts";
import { capturePeerAdminFingerprint, worker, workerFileLimit } from "./identity-worker.ts";
import type { Registration } from "./registrations.ts";

export { capturePeerAdminFingerprint };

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
  readonly concurrency?: number | undefined;
}
export const identityBatchConcurrency = 4;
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
const adminFp = new RegExp("^SR1 FP " + count + " ([0-9a-f]{64})$", "u");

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
  | {
      ok: true;
      rows: Answer[];
      peerEntries?: PeerGitEntry[];
      adminFingerprints?: (string | undefined)[];
    }
  | { ok: false; open: number | undefined } {
  const parsed: Answer[] = [];
  const peerEntries: PeerGitEntry[] = [];
  const adminFingerprints: (string | undefined)[] = [];
  let sawPeer = false;
  let missingPeer = false;
  let awaitPeerFor: number | undefined;
  let awaitFpFor: number | undefined;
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
        adminFingerprints.push(undefined);
        awaitPeerFor = row.kind === "unknown" ? undefined : open;
        awaitFpFor = undefined;
        open = undefined;
      } else if (awaitPeerFor !== undefined && line.startsWith("SR1 PEER ")) {
        const peer = parsePeerLine(line, awaitPeerFor);
        if (peer === undefined) return { ok: false, open };
        peerEntries.push(peer);
        sawPeer = true;
        awaitFpFor = parsed[awaitPeerFor]?.kind === "found" ? awaitPeerFor : undefined;
        awaitPeerFor = undefined;
      } else if (awaitFpFor !== undefined && line.startsWith("SR1 FP ")) {
        const match = adminFp.exec(line);
        if (match === null || match[1] !== String(awaitFpFor)) return { ok: false, open };
        adminFingerprints[awaitFpFor] = match[2];
        awaitFpFor = undefined;
      } else if (
        begin.exec(line)?.[1] === String(parsed.length) &&
        parsed.length < size &&
        parsed[parsed.length - 1]?.kind !== "unknown"
      ) {
        if (awaitPeerFor !== undefined) {
          missingPeer = true;
          awaitPeerFor = undefined;
        }
        awaitFpFor = undefined;
        open = parsed.length;
      } else if (end.exec(line)?.[1] === String(parsed.length)) {
        if (awaitPeerFor !== undefined) {
          missingPeer = true;
          awaitPeerFor = undefined;
        }
        awaitFpFor = undefined;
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
        return { ok: true, rows: parsed, peerEntries, adminFingerprints };
      return { ok: true, rows: parsed };
    }
  } catch {
    // A malformed answer proves nothing about any entry.
  }
  return { ok: false, open };
}

const defaultWorkerBudgetMs = 1500;
const defaultPerCallBudgetMs = 5000;
const perGitEntryBatchBudgetMs = 1500;
const perPeerEntryBatchBudgetMs = 250;
const minBatchWorkerBudgetMs = 5000;
const maxBatchWorkerBudgetMs = 45_000;
const defaultSupervisorHeadroomMs = 1000;

function countBatchEntries(data: readonly string[]): { gitCount: number; peerCount: number } {
  let start = 1;
  while (start < data.length) {
    const token = data[start];
    if (
      token === "peer-git" ||
      (token !== undefined && (token.startsWith("budget:") || token.startsWith("call:")))
    )
      start++;
    else break;
  }
  let gitCount = 0;
  let peerCount = 0;
  for (let index = start; index < data.length; index++) {
    const entry = data[index];
    if (entry !== undefined && entry.startsWith("p:")) peerCount++;
    else gitCount++;
  }
  return { gitCount, peerCount };
}

export function identityBatchBudgetMs(gitCount: number, peerCount = 0): number {
  const workerMs = Math.min(
    maxBatchWorkerBudgetMs,
    Math.max(
      minBatchWorkerBudgetMs,
      Math.max(0, gitCount) * perGitEntryBatchBudgetMs +
        Math.max(0, peerCount) * perPeerEntryBatchBudgetMs,
    ),
  );
  return workerMs + defaultSupervisorHeadroomMs;
}

export function identityWorkerArgs(
  data: readonly string[],
  timeoutMs?: number,
): {
  workerData: string[];
  effectiveTimeoutMs: number;
  effectiveWorkerMs: number;
  effectiveCallMs: number;
} {
  const { gitCount, peerCount } = countBatchEntries(data);
  const recommendedSupervisorMs = identityBatchBudgetMs(gitCount, peerCount);
  const recommendedWorkerMs = recommendedSupervisorMs - defaultSupervisorHeadroomMs;
  const headroom =
    timeoutMs === undefined
      ? defaultSupervisorHeadroomMs
      : Math.max(0, Math.min(defaultSupervisorHeadroomMs, Math.floor(timeoutMs / 4)));
  const effectiveTimeoutMs =
    timeoutMs === undefined
      ? recommendedSupervisorMs
      : Math.min(timeoutMs, recommendedWorkerMs + headroom);
  const effectiveWorkerMs = Math.min(
    recommendedWorkerMs,
    Math.max(1, effectiveTimeoutMs - headroom),
  );
  const effectiveCallMs = Math.min(defaultPerCallBudgetMs, effectiveWorkerMs);
  const hasExplicitBudget = data.slice(1).some((token) => token.startsWith("budget:"));
  const hasExplicitCall = data.slice(1).some((token) => token.startsWith("call:"));
  const injected: string[] = [];
  if (!hasExplicitBudget && effectiveWorkerMs !== defaultWorkerBudgetMs)
    injected.push("budget:" + String(effectiveWorkerMs));
  if (!hasExplicitCall && effectiveCallMs !== defaultWorkerBudgetMs)
    injected.push("call:" + String(effectiveCallMs));
  const workerData =
    data.length > 0 && injected.length > 0
      ? [data[0] as string, ...injected, ...data.slice(1)]
      : [...data];
  return { workerData, effectiveTimeoutMs, effectiveWorkerMs, effectiveCallMs };
}

export async function lookupIdentities(
  data: string[],
  git: GitProgram | null,
  timeoutMs?: number,
): Promise<Transport> {
  const node = nodeProgram();
  const native = process.argv[0] === "scriptc";
  if ((node !== undefined || native) && git !== null) {
    const { workerData, effectiveTimeoutMs } = identityWorkerArgs(data, timeoutMs);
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

interface IdentityBatchChunk {
  readonly start: number;
  readonly data: string[];
  readonly entryCount: number;
  readonly gitCount: number;
  readonly peerCount: number;
}

interface IdentityBatchPartition {
  readonly chunks: IdentityBatchChunk[];
  readonly oversizedAt: number | undefined;
}

// Shared chunk partitioner used by classifyAll, identityBatchCount, and
// identitySupervisorBudgetMs so byte caps (including the 9-byte peer-git
// header and 2-byte p: peer prefixes) stay identical across execution and budgeting.
function partitionIdentityBatches(
  raw: readonly string[],
  common: string,
  options?: ClassifyOptions,
): IdentityBatchPartition {
  const capturePeerGit = options?.capturePeerGit === true;
  const selectedIndices = options?.selectedIndices;
  const root = Buffer.from(common).toString("hex");
  const headerBytes = root.length + 1 + (capturePeerGit ? "peer-git".length + 1 : 0);
  const chunks: IdentityBatchChunk[] = [];
  let index = 0;
  while (index < raw.length) {
    const data = capturePeerGit ? [root, "peer-git"] : [root];
    let used = headerBytes;
    let gitCount = 0;
    let peerCount = 0;
    const end = Math.min(raw.length, index + rows);
    for (let i = index; i < end; i++) {
      const value = raw[i] as string;
      const hex = Buffer.from(value, "latin1").toString("hex");
      const isPeer = selectedIndices !== undefined && !selectedIndices.has(i);
      const token = isPeer ? "p:" + hex : hex;
      used += token.length + 1;
      if (used > bytes) break;
      data.push(token);
      if (isPeer) peerCount++;
      else gitCount++;
    }
    const entryCount = gitCount + peerCount;
    if (entryCount === 0) return { chunks, oversizedAt: index };
    chunks.push({ start: index, data, entryCount, gitCount, peerCount });
    index += entryCount;
  }
  return { chunks, oversizedAt: undefined };
}

// Count the exact number of lookup batches classifyAll will execute for `raw`.
export function identityBatchCount(
  raw: readonly string[],
  common: string,
  options?: ClassifyOptions,
): number {
  const { chunks, oversizedAt } = partitionIdentityBatches(raw, common, options);
  return oversizedAt === undefined ? chunks.length : chunks.length + 1;
}

// Sum the exact per-batch supervisor budgets classifyAll will dispatch for `raw`.
export function identitySupervisorBudgetMs(
  raw: readonly string[],
  common: string,
  options?: ClassifyOptions,
): number {
  const { chunks, oversizedAt } = partitionIdentityBatches(raw, common, options);
  let total = 0;
  for (const chunk of chunks) {
    total += identityBatchBudgetMs(chunk.gitCount, chunk.peerCount);
  }
  if (oversizedAt !== undefined) {
    total += identityBatchBudgetMs(1, 0);
  }
  return total;
}

type BatchOutcome =
  | {
      readonly ok: true;
      readonly rows: Answer[];
      readonly peerEntries?: PeerGitEntry[];
      readonly adminFingerprints?: (string | undefined)[];
    }
  | {
      readonly ok: false;
      readonly rows: Answer[];
      readonly at: number | undefined;
      readonly timedOut?: true;
    };

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function interpretBatchResult(chunk: IdentityBatchChunk, transport: Transport): BatchOutcome {
  const batch = parseBatch(transport, chunk.entryCount);
  if (!batch.ok) {
    return {
      ok: false,
      rows: [],
      at: batch.open === undefined ? undefined : chunk.start + batch.open,
    };
  }
  const last = batch.rows[batch.rows.length - 1];
  if (last?.kind === "unknown") {
    return {
      ok: false,
      rows: batch.rows,
      at: chunk.start + batch.rows.length - 1,
      ...(last.timedOut ? { timedOut: true } : {}),
    };
  }
  return {
    ok: true,
    rows: batch.rows,
    ...(batch.peerEntries === undefined ? {} : { peerEntries: batch.peerEntries }),
    ...(batch.adminFingerprints === undefined
      ? {}
      : { adminFingerprints: batch.adminFingerprints }),
  };
}

function interpretBatchError(error: unknown): BatchOutcome {
  if (isInspectionTimeout(error)) {
    return { ok: false, rows: [], at: undefined, timedOut: true };
  }
  return { ok: false, rows: [], at: undefined };
}

// Classify every registration in listing order, in batches of at most 64
// paths and 64 KiB of hex data, running up to 4 async batches concurrently.
// Stop scheduling on the first failed/unknown batch and report the lowest
// failing registration index across in-flight batches in strict listing order.
export async function classifyAll(
  raw: readonly string[],
  common: string,
  lookup: Lookup,
  options?: ClassifyOptions,
): Promise<{
  rows: Answer[];
  peerGitEntries?: PeerGitEntry[];
  adminFingerprints?: (string | undefined)[];
  timedOut?: true;
  failed: boolean;
  at: number | undefined;
}> {
  const classified: Answer[] = [];
  const capturePeerGit = options?.capturePeerGit === true;
  let capturedPeers: PeerGitEntry[] | undefined = capturePeerGit ? [] : undefined;
  let capturedFingerprints: (string | undefined)[] | undefined = capturePeerGit ? [] : undefined;
  const { chunks, oversizedAt } = partitionIdentityBatches(raw, common, options);
  const outcomes: (BatchOutcome | undefined)[] = Array.from({ length: chunks.length });
  const rawConcurrency = options?.concurrency;
  const maxConcurrency =
    rawConcurrency === undefined
      ? identityBatchConcurrency
      : Number.isFinite(rawConcurrency) && rawConcurrency >= 1
        ? Math.floor(rawConcurrency)
        : 1;
  let nextChunk = 0;
  let stopScheduling = false;

  if (chunks.length > 0) {
    const workerCount = Math.min(maxConcurrency, chunks.length);
    const workers: Promise<void>[] = [];
    for (let slot = 0; slot < workerCount; slot++) {
      const workerLoop = async (): Promise<void> => {
        while (!stopScheduling && nextChunk < chunks.length) {
          const idx = nextChunk++;
          const chunk = chunks[idx] as IdentityBatchChunk;
          let pending: Transport | Promise<Transport>;
          try {
            pending = lookup(chunk.data);
          } catch (error) {
            outcomes[idx] = interpretBatchError(error);
            stopScheduling = true;
            return;
          }
          if (!isPromiseLike(pending)) {
            const outcome = interpretBatchResult(chunk, pending);
            outcomes[idx] = outcome;
            if (!outcome.ok) stopScheduling = true;
            continue;
          }
          try {
            const transport = await pending;
            const outcome = interpretBatchResult(chunk, transport);
            outcomes[idx] = outcome;
            if (!outcome.ok) stopScheduling = true;
          } catch (error) {
            outcomes[idx] = interpretBatchError(error);
            stopScheduling = true;
          }
        }
      };
      workers.push(workerLoop());
    }
    await Promise.all(workers);
  }

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const outcome = outcomes[chunkIndex];
    if (outcome === undefined) {
      return { rows: classified, failed: true, at: undefined };
    }
    if (!outcome.ok) {
      classified.push(...outcome.rows);
      return {
        rows: classified,
        failed: true,
        at: outcome.at,
        ...(outcome.timedOut ? { timedOut: true } : {}),
      };
    }
    classified.push(...outcome.rows);
    if (capturedPeers !== undefined) {
      if (outcome.peerEntries !== undefined && outcome.peerEntries.length === outcome.rows.length) {
        capturedPeers.push(...outcome.peerEntries);
        if (capturedFingerprints !== undefined) {
          if (
            outcome.adminFingerprints !== undefined &&
            outcome.adminFingerprints.length === outcome.rows.length
          )
            capturedFingerprints.push(...outcome.adminFingerprints);
          else capturedFingerprints = undefined;
        }
      } else {
        capturedPeers = undefined;
        capturedFingerprints = undefined;
      }
    }
  }
  // A registration that does not fit alone is unknown, never truncated.
  if (oversizedAt !== undefined) return { rows: classified, failed: true, at: oversizedAt };
  return {
    rows: classified,
    ...(capturedPeers !== undefined && capturedPeers.length === raw.length
      ? { peerGitEntries: capturedPeers }
      : {}),
    ...(capturedFingerprints !== undefined && capturedFingerprints.length === raw.length
      ? { adminFingerprints: capturedFingerprints }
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
  adminFingerprints?: (string | undefined)[];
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
    ...(!result.failed && result.adminFingerprints !== undefined
      ? {
          adminFingerprints: result.adminFingerprints.map((fp, index) =>
            identities[index]?.candidate === undefined ? undefined : fp,
          ),
        }
      : {}),
  };
}
