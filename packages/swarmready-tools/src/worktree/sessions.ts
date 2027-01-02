import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { InspectionTimeoutError, outside } from "./git.ts";

type TerminalState = "completed" | "closed" | "cancelled" | "failed" | "rolled_back";

type SessionPull = { forge: string; repo: string; id: number | string; head_sha?: string };

type SessionInodePin = { dev: string; ino: string; birthtime_ns: string };

export type SessionCheckoutPin = {
  target?: SessionInodePin;
  git_file?: SessionInodePin;
  admin?: SessionInodePin;
};

export type SessionRecord = {
  id: string;
  state: "running" | "open" | "paused" | TerminalState;
  settled: boolean;
  resumable: boolean;
  retry: boolean;
} & (
  | {
      checkout: "none";
      path?: never;
      admin_dir?: never;
      branch?: never;
      pr?: never;
      checkout_pin?: never;
    }
  | {
      checkout?: never;
      path?: string;
      admin_dir?: string;
      branch?: string;
      pr?: SessionPull;
      checkout_pin?: never;
    }
  | {
      checkout?: never;
      path: string;
      admin_dir?: string;
      branch?: string;
      pr?: SessionPull;
      checkout_pin: SessionCheckoutPin;
    }
  | {
      checkout?: never;
      path?: string;
      admin_dir: string;
      branch?: string;
      pr?: SessionPull;
      checkout_pin: SessionCheckoutPin;
    }
);

export interface SessionExport {
  repo: string;
  complete: boolean;
  observed_at: string;
  sessions: SessionRecord[];
}

export interface SessionReadInput {
  repo: string;
  /** Canonical paths from Git's worktree registrations. */
  primaryRoot: string;
  linkedWorktreeRoots: readonly string[];
  /** Also report these sessions when they have no checkout in this repository. */
  threadIds?: readonly string[];
  state?: string;
  lookupTimeoutMs?: number;
  now?: number;
  onIncomplete?: (reason: string, action: string) => void;
}

export interface SessionHarnessAdapter {
  readonly id: string;
  read(input: SessionReadInput): Promise<SessionExport>;
}

export function sessionText(value: unknown): value is string {
  // oxlint-disable-next-line no-control-regex -- Reject ASCII control bytes in metadata and file paths.
  return typeof value === "string" && value.trim() !== "" && !/[\u0000-\u001f\u007f]/u.test(value);
}

/** commonDir is the real path to Git's common directory. */
export function sessionRepo(commonDir: string, origin?: string, override?: string): string {
  if (override !== undefined) {
    if (!sessionText(override)) throw new Error("Set a nonempty repository ID.");
    return override;
  }
  if (origin === undefined || origin === "") return dirname(commonDir);
  if (!sessionText(origin)) throw new Error("Supply a valid Git origin URL.");
  if (/^file:\/\//iu.test(origin) || isAbsolute(origin) || /^\.{1,2}\//u.test(origin))
    return dirname(commonDir);
  const colon = origin.indexOf(":");
  const slash = origin.indexOf("/");
  // Git treats a slash before the first colon as a local path.
  if (colon < 0 || (slash >= 0 && slash < colon)) return dirname(commonDir);
  const url = /^(https?|ssh|git):\/\//iu.test(origin) ? URL.parse(origin) : null;
  const scp = origin.includes("://")
    ? null
    : /^(?:[^@/:\s]+@)?([\w.-]+|\[[\da-f:]+\]):([^:\s]+)$/iu.exec(origin);
  const host = url?.hostname ?? scp?.[1];
  const path = (url?.pathname ?? scp?.[2] ?? "")
    .replace(/^\/+|\/+$/gu, "")
    .replace(/\.git$/iu, "")
    .replace(/\/+$/gu, "");
  if (host !== undefined && host !== "" && path !== "") return (host + "/" + path).toLowerCase();
  throw new Error("Set a repository ID or configure a supported Git origin URL.");
}

export function sessionObservation(input: SessionReadInput): SessionExport {
  const now = Date.now();
  const observed = input.now ?? now;
  if (!sessionText(input.repo) || !Number.isSafeInteger(observed) || observed > now)
    throw new Error("Supply a repository ID and a valid observation clock.");
  const observed_at = new Date(observed).toISOString();
  if (observed_at.length !== 24) throw new Error("Supply a four-digit observation year.");
  return { repo: input.repo, complete: false, observed_at, sessions: [] };
}

export function sessionRemaining(deadline: number): number {
  const ms = Math.floor(deadline - performance.now());
  if (ms < 1) throw new InspectionTimeoutError();
  return Math.min(ms, 2147483647);
}

export async function sessionRealPaths(
  paths: string[],
  deadline: number,
): Promise<(string | null)[]> {
  const value: unknown = JSON.parse(
    await outside("paths", JSON.stringify(paths), "", sessionRemaining(deadline)),
  );
  if (
    !Array.isArray(value) ||
    value.length !== paths.length ||
    !value.every((path: unknown) => path === null || sessionText(path))
  )
    throw new Error("Incomplete session path inspection.");
  return value as (string | null)[];
}

export function sessionPathBatches(paths: Iterable<string>): string[][] {
  const limit = 64 * 1024;
  const batches: string[][] = [];
  let batch: string[] = [];
  let bytes = 2;
  for (const path of paths) {
    const size = Buffer.byteLength(JSON.stringify(path)) + 1;
    if (size + 2 > limit) throw new Error("Session path exceeds the inspection limit.");
    if (bytes + size > limit) {
      batches.push(batch);
      batch = [];
      bytes = 2;
    }
    batch.push(path);
    bytes += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

function ancestors(path: string): string[] {
  const found: string[] = [];
  for (let next = dirname(path); next !== dirname(next); next = dirname(next)) found.push(next);
  return found;
}

/**
 * Roots for Git's linked registrations. A registration whose directory cannot be
 * resolved stays a root, so a session that points there is never "none".
 */
export async function sessionLinkedRoots(
  registered: readonly string[],
  resolved: readonly (string | null)[],
  deadline: number,
): Promise<string[]> {
  const roots: string[] = [];
  const unresolved: string[] = [];
  for (const [index, path] of registered.entries()) {
    const real = resolved[index];
    if (typeof real === "string") roots.push(real);
    else unresolved.push(resolve(path));
  }
  const parents = new Set<string>();
  for (const path of unresolved) for (const parent of ancestors(path)) parents.add(parent);
  const canonical = new Map<string, string | null>();
  for (const batch of sessionPathBatches(parents)) {
    const found = await sessionRealPaths(batch, deadline);
    for (const [index, path] of batch.entries()) canonical.set(path, found[index] ?? null);
  }
  for (const path of unresolved) {
    roots.push(path);
    for (const parent of ancestors(path)) {
      const real = canonical.get(parent);
      if (typeof real !== "string") continue;
      roots.push(join(real, relative(parent, path)));
      break;
    }
  }
  return roots;
}
