import { lstatSync, opendirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

import { fingerprint, isTimestamp } from "../shared/index.ts";
import { quantity, PRODUCER } from "./accounting.ts";
import { checkDir, present, refuse } from "./layout.ts";
import { changeRequestId, day, usage, validPin } from "./links.ts";
import { invalidRecord, record } from "./records.ts";
import { RUN_ID } from "./reservation.ts";
import type { RunFilter, RunSummary, PinRecord } from "./types.ts";

export const HEAD = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
export function directory(base: string, ...parts: string[]): string | undefined {
  let path = base;
  for (const part of parts) {
    path = join(path, part);
    if (!present(path)) return undefined;
    try {
      checkDir(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  return path;
}
export function entries(dir: string | undefined, visit?: () => void): string[] {
  const names: string[] = [];
  if (dir !== undefined) {
    const handle = opendirSync(dir);
    try {
      for (let e = handle.readSync(); e; e = handle.readSync()) {
        visit?.();
        if (!e.name.startsWith(".")) names.push(e.name);
      }
    } finally {
      handle.closeSync();
    }
  }
  return names;
}
export function pinRecords(
  base: string,
  onUnreadable?: (e: unknown) => void,
  preserved?: (path: string) => void,
  visit?: () => void,
): { pin: PinRecord; path: string }[] {
  const records: { pin: PinRecord; path: string }[] = [];
  for (const name of entries(directory(base, "pins"), visit)) {
    const path = join(base, "pins", name);
    if (name.endsWith(".invalid")) preserved?.(path);
    if (!name.endsWith(".json")) continue;
    try {
      const p = record(path, base);
      if (!p) continue;
      if (!validPin(p) || name !== p.pinId + ".json") invalidRecord(path, base);
      records.push({ pin: p, path });
    } catch (e) {
      if (!onUnreadable) throw e;
      onUnreadable(e);
    }
  }
  return records;
}
export function pins(
  base: string,
  onUnreadable?: (e: unknown) => void,
  visit?: () => void,
): PinRecord[] {
  const now = new Date().toISOString();
  return pinRecords(base, onUnreadable, undefined, visit)
    .map(({ pin }) => pin)
    .filter((p) => p.expiresAt === null || p.expiresAt > now);
}
export function live(base: string, id: string): boolean {
  if (!RUN_ID.test(id)) usage("Invalid run ID.", "Use a run ID from swarmready evidence list.");
  const dir = directory(base, "runs", id);
  if (dir === undefined) return false;
  const path = join(dir, "manifest.json");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) invalidRecord(path);
  return !!stat;
}
export function requireRun(base: string, id: string): void {
  if (!live(base, id))
    refuse(
      "EVIDENCE_RUN_NOT_FOUND",
      "Missing run " + id + ".",
      "Select a published run with swarmready evidence list.",
    );
}
export function canonicalPath(path: string): string {
  return present(path) ? realpathSync(path) : resolve(path);
}
function sinceTime(value?: string) {
  if (value === undefined) return -Infinity;
  const duration = /^([1-9]\d*)([mhd])$/u.exec(value);
  if (duration && Number.isSafeInteger(Number(duration[1]) * 86400000))
    return (
      Date.now() -
      Number(duration[1]) * (duration[2] === "m" ? 60000 : duration[2] === "h" ? 3600000 : 86400000)
    );
  const iso = value.replace(/(\d\d:\d\d:\d\d)Z$/u, "$1.000Z");
  if (isTimestamp(iso)) return Date.parse(iso);
  return usage("Invalid since value.", "Pass a UTC timestamp or a duration such as 24h.");
}
// Stable least-significant-digit passes keep fixed-width IDs in linear time.
export function newest(input: string[]): string[] {
  let ids = input;
  for (let i = (ids[0]?.length ?? 0) - 1; i >= 0; i--) {
    const buckets: string[][] = [];
    for (const id of ids) (buckets[127 - id.charCodeAt(i)] ??= []).push(id);
    ids = buckets.flat();
  }
  return ids;
}
export function readPointer(path: string, id: string, cr = false): RunSummary | undefined {
  const p = record(path);
  if (!p) return undefined;
  const { producer, createdAt, agentRunId, logicalBytes, fileCount } = p;
  if (
    p.runId !== id ||
    !RUN_ID.test(id) ||
    typeof producer !== "string" ||
    !PRODUCER.test(producer) ||
    !isTimestamp(createdAt) ||
    !quantity(logicalBytes) ||
    !quantity(fileCount) ||
    (agentRunId !== undefined && typeof agentRunId !== "string") ||
    (cr && !isTimestamp(p.linkedAt))
  )
    invalidRecord(path);
  return {
    runId: id,
    producer,
    createdAt,
    logicalBytes,
    fileCount,
    ...(agentRunId === undefined ? {} : { agentRunId }),
  };
}
export function select(base: string, f: RunFilter, observe?: (path: string) => void): RunSummary[] {
  const { producer, branch, commit, worktree, agentRunId, changeRequest, cursor } = f;
  const since = sinceTime(f.since);
  if (
    (producer !== undefined && !PRODUCER.test(producer)) ||
    (commit !== undefined && !HEAD.test(commit)) ||
    (cursor !== undefined && !RUN_ID.test(cursor))
  )
    usage(
      "Invalid index filter.",
      "Use a kebab-case producer, full commit SHA and a cursor from the last page.",
    );
  const indexes: string[] = [];
  function add(kind: string, key: string) {
    indexes.push(directory(base, "links", kind, key) ?? "");
  }
  if (producer !== undefined) add("producer", producer);
  if (changeRequest !== undefined) add("change-request", changeRequestId({ changeRequest }) ?? "");
  if (commit !== undefined) add("commit", commit);
  if (worktree !== undefined) add("worktree", fingerprint(canonicalPath(worktree)));
  if (branch !== undefined) add("branch", fingerprint(branch));
  if (agentRunId !== undefined) add("agent", fingerprint(agentRunId));
  if (indexes.includes("")) return [];
  const pinned = f.pinned === undefined ? undefined : new Set(pins(base).flatMap((p) => p.runIds));
  const matched = new Map<string, RunSummary>();
  function scan(dir: string, bucket?: string) {
    for (const name of entries(dir)) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      const path = join(dir, name);
      if (!RUN_ID.test(id) || (bucket !== undefined && day(id) !== bucket)) invalidRecord(path);
      if (
        (cursor !== undefined && id >= cursor) ||
        (pinned && pinned.has(id) !== f.pinned) ||
        !live(base, id)
      )
        continue;
      observe?.(path);
      const p = readPointer(path, id, changeRequest !== undefined && producer === undefined);
      if (
        !p ||
        Date.parse(p.createdAt) < since ||
        indexes
          .slice(1)
          .some(
            (other) => lstatSync(join(other, name), { throwIfNoEntry: false })?.isFile() !== true,
          )
      )
        continue;
      matched.set(id, p);
    }
  }
  if (indexes[0] !== undefined) scan(indexes[0]);
  else
    for (const bucket of entries(directory(base, "links", "by-day"))) {
      if (!/^\d{4}-\d{2}-\d{2}$/u.test(bucket)) invalidRecord(bucket);
      if (Date.parse(bucket) + 86400000 <= since) continue;
      const dir = directory(base, "links", "by-day", bucket);
      if (dir !== undefined) scan(dir, bucket);
    }
  return newest([...matched.keys()]).map((id) => matched.get(id) as RunSummary);
}
