import { shellQuote } from "../shared/output.ts";
import { nodeProgram, type GitProgram } from "./git-program.ts";
import { isInspectionTimeout, superviseIdentity } from "./git.ts";
import { worker } from "./identity-worker.ts";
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

// Admit no answer until the whole batch is valid. A BEGIN without its answer
// only locates the failure for the next command; it proves nothing.
export function parseBatch(
  result: Transport,
  size: number,
): { ok: true; rows: Answer[] } | { ok: false; open: number | undefined } {
  const parsed: Answer[] = [];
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
        open = undefined;
      } else if (
        begin.exec(line)?.[1] === String(parsed.length) &&
        parsed.length < size &&
        parsed[parsed.length - 1]?.kind !== "unknown"
      )
        open = parsed.length;
      else if (end.exec(line)?.[1] === String(parsed.length)) ended = true;
      else return { ok: false, open };
    }
    if (
      last === "" &&
      ended &&
      result.status === 0 &&
      result.signal === null &&
      result.error === undefined &&
      result.stderr.length === 0 &&
      result.stdout.length <= outputLimit &&
      (parsed.length === size || parsed[parsed.length - 1]?.kind === "unknown")
    )
      return { ok: true, rows: parsed };
  } catch {
    // A malformed answer proves nothing about any entry.
  }
  return { ok: false, open };
}

export async function lookupIdentities(
  data: string[],
  git: GitProgram | null,
  timeoutMs?: number,
): Promise<Transport> {
  const node = nodeProgram();
  const native = process.argv[0] === "scriptc";
  if ((node !== undefined || native) && git !== null) {
    const result = await superviseIdentity(node, git, worker, data, timeoutMs);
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
): Promise<{ rows: Answer[]; timedOut?: true; failed: boolean; at: number | undefined }> {
  const classified: Answer[] = [];
  const root = Buffer.from(common).toString("hex");
  while (classified.length < raw.length) {
    const start = classified.length;
    const data = [root];
    let used = root.length + 1;
    for (const value of raw.slice(start, start + rows)) {
      const hex = Buffer.from(value, "latin1").toString("hex");
      used += hex.length + 1;
      if (used > bytes) break;
      data.push(hex);
    }
    // A registration that does not fit alone is unknown, never truncated.
    if (data.length === 1) return { rows: classified, failed: true, at: start };
    let batch: ReturnType<typeof parseBatch>;
    try {
      batch = parseBatch(await lookup(data), data.length - 1);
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
    const last = classified[classified.length - 1];
    if (last?.kind === "unknown")
      return {
        rows: classified,
        failed: true,
        at: classified.length - 1,
        ...(last.timedOut ? { timedOut: true } : {}),
      };
  }
  return { rows: classified, failed: false, at: undefined };
}

// The single consumer of classifier answers. Any unknown answer or failed
// batch blocks every registration. A proven collision blocks its members.
export async function resolveIdentities(
  entries: readonly Registration[],
  common: string,
  gitRepo: string,
  lookup: Lookup,
): Promise<{ targets: (string | undefined)[]; shared: boolean[]; identities: Identity[] }> {
  const result = await classifyAll(
    entries.map((entry) => entry.raw),
    common,
    lookup,
  );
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
  return { targets, shared, identities };
}
