import { randomUUID } from "node:crypto";
import { opendirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { writeRecord, isTimestamp, ToolError, uuidv7 } from "../shared/index.ts";
import { detached } from "../shared/process.ts";
import { flush, present, subdir } from "./layout.ts";
import { pruneEntry } from "./prune-entry.ts";
import { record, invalidRecord } from "./records.ts";
import { locked, RUN_ID, STAGE } from "./reservation.ts";
import type { EvidenceWarning, StoreConfig } from "./types.ts";

export const PRODUCER = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const EVENT = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const COUNTER = /^agent_evidence_[a-z0-9_]+_total$/u;

/** The configured pending-marker threshold, refusing a non-positive value. */
export function threshold(config: StoreConfig): number {
  const value = config.pendingMarkerThreshold ?? 256;
  if (!Number.isSafeInteger(value) || value <= 0 || value > 4096)
    throw new ToolError(
      "EVIDENCE_CONFIG",
      "Invalid pendingMarkerThreshold " + String(value) + ".",
      "Set pendingMarkerThreshold to an integer from 1 to 4096, such as 256.",
    );
  return value;
}

/**
 * Persist one diagnostics fragment per counter for an operation, with its
 * increments summed. Maintenance folds the fragments into status.json.
 */
export function recordCounters(base: string, counters: ReadonlyMap<string, number>): void {
  for (const [name, value] of Array.from(counters))
    if (value > 0) {
      const eventId = uuidv7();
      writeRecord(
        join(subdir(base, "diagnostics"), eventId + ".json"),
        JSON.stringify({ version: 1, eventId, name, value, createdAt: new Date().toISOString() }),
        "create",
      );
    }
}

interface Delta {
  version: 1;
  runId: string;
  stage: string;
  producer: string;
  logicalBytes: number;
}

interface Event {
  version: 1;
  name: string;
  value: number;
}

export interface Snapshot {
  deleted?: string;
  physicalBytes?: number;
  incomingBytes?: number;
  pinnedBytes?: number;
  invalid?: number;
  lastSuccess?: number;
  evictions?: Record<string, number>;
  [extra: string]: unknown;
  version: 1;
  repo: string;
  generation: string;
  asOf: string | null;
  runs: number;
  logicalBytes: number;
  byProducer: Record<string, { runs: number; logicalBytes: number }>;
  counters: Record<string, number>;
  deltaOffset?: number | undefined;
  eventOffset?: number | undefined;
  folded: string[];
  foldedEvents: string[];
}

function read<T>(path: string, valid: (value: Record<string, unknown>) => boolean): T | undefined {
  const value = record(path);
  if (value === undefined) return undefined;
  if (!valid(value)) invalidRecord(path);
  return value as T;
}

export function quantity(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function deltaAt(path: string, id: string): Delta | undefined {
  return read<Delta>(
    path,
    (d) =>
      RUN_ID.test(id) &&
      d.runId === id &&
      typeof d.stage === "string" &&
      STAGE.test(d.stage) &&
      typeof d.producer === "string" &&
      PRODUCER.test(d.producer) &&
      quantity(d.logicalBytes) &&
      (d.fileCount === undefined || quantity(d.fileCount)) &&
      (d.createdAt === undefined || isTimestamp(d.createdAt)),
  );
}

function eventAt(path: string, id: string) {
  return read<Event>(
    path,
    (e) =>
      EVENT.test(id) &&
      // Earlier v1 fragments carried the ID only in the filename.
      (e.eventId === undefined || e.eventId === id) &&
      typeof e.name === "string" &&
      COUNTER.test(e.name) &&
      quantity(e.value) &&
      (e.createdAt === undefined || isTimestamp(e.createdAt)),
  );
}

// Folded IDs prove prior accounting, not the validity of today's file. Use
// the same checks for crash cleanup and the post-snapshot removal.
export function removeDelta(base: string, id: string): void {
  const path = join(base, "status-deltas", id + ".json");
  if (deltaAt(path, id) !== undefined) rmSync(path, { force: true });
}

function removeEvent(dir: string, id: string) {
  const path = join(dir, id + ".json");
  if (eventAt(path, id) !== undefined) rmSync(path, { force: true });
}

const isRunId = (value: unknown) => typeof value === "string" && RUN_ID.test(value);
const isEvent = (value: unknown) => typeof value === "string" && EVENT.test(value);

function counts(value: unknown) {
  return (
    value === undefined ||
    (typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      Object.entries(value).every(([k, v]) => COUNTER.test(k) && quantity(v)))
  );
}

function producerCounts(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.entries(value).every(([name, entry]) => {
    const totals = entry as Record<string, unknown> | null;
    return (
      PRODUCER.test(name) &&
      typeof totals === "object" &&
      totals !== null &&
      quantity(totals.runs) &&
      quantity(totals.logicalBytes)
    );
  });
}

/** Stream record names without listing or sorting the whole directory. */
function* names(dir: string) {
  const handle = opendirSync(dir);
  try {
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
      // Skip writeRecord temporaries, which start with a dot.
      if (!entry.name.startsWith(".") && entry.name.endsWith(".json")) yield entry.name;
    }
  } finally {
    handle.closeSync();
  }
}

/**
 * An unreadable journal stops recovery. An entry with unknown scope
 * keeps every run protected until reconciliation resolves it.
 */
export function journaled(base: string): (runId: string) => boolean {
  const journal = read<{ entries: unknown[] }>(join(base, "gc.pending.json"), (j) =>
    Array.isArray(j.entries),
  );
  if (journal === undefined) return () => false;
  const ids = new Set<string>();
  for (const entry of journal.entries) {
    const { kind, runId } = (typeof entry === "object" && entry !== null ? entry : {}) as {
      kind?: unknown;
      runId?: unknown;
    };
    if (kind === "blob") continue;
    if (kind !== "run" || typeof runId !== "string") return () => true;
    ids.add(runId);
  }
  return (id) => ids.has(id);
}

export function snapshot(base: string, repo: string): Snapshot {
  const path = join(base, "status.json");
  const previous = readSnapshot(path, repo);
  const next: Snapshot = {
    runs: 0,
    logicalBytes: 0,
    byProducer: {},
    asOf: null,
    ...previous,
    counters: { ...previous?.counters },
    version: 1,
    repo,
    generation: previous?.generation ?? "",
    folded: previous?.folded ?? [],
    foldedEvents: previous?.foldedEvents ?? [],
  };
  return next;
}
export function addUsage(
  next: Snapshot,
  id: string,
  delta: Pick<Delta, "producer" | "logicalBytes">,
  sign = 1,
): void {
  next.runs += sign;
  next.logicalBytes += sign * delta.logicalBytes;
  const key =
    Object.hasOwn(next.byProducer, delta.producer) || Object.keys(next.byProducer).length < 255
      ? delta.producer
      : "other";
  const totals = Object.hasOwn(next.byProducer, key) ? next.byProducer[key] : undefined;
  const t = totals ?? { runs: 0, logicalBytes: 0 };
  t.runs += sign;
  t.logicalBytes += sign * delta.logicalBytes;
  next.byProducer[key] = t;
  if (sign > 0 && (next.asOf === null || id > next.asOf)) next.asOf = id;
}
export function save(base: string, s: Snapshot): void {
  s.generation = randomUUID();
  writeRecord(join(base, "status.json"), JSON.stringify(s));
}
/**
 * Fold at most `batch` status deltas and `batch` diagnostics fragments into
 * status.json under the repo lock. The snapshot lists the folded IDs until the
 * next fold has removed those records, so a reader that skips listed IDs never
 * counts one twice. `observe` runs after a delta's manifest was not found.
 */
export function fold(
  base: string,
  repo: string,
  batch: number,
  observe?: (runId: string) => void,
): void {
  const path = join(base, "status.json");
  const deltas = subdir(base, "status-deltas");
  const diagnostics = subdir(base, "diagnostics");
  const previous = snapshot(base, repo);
  let problem: unknown;
  const next: Snapshot = { ...previous, folded: [] as string[], foldedEvents: [] as string[] };

  // A retired record still on disk consumes a slot, even if removing it
  // fails. Keep its ID in the snapshot and never fold it a second time.
  function retire(dir: string, ids: string[], remove: (id: string) => void) {
    const kept = new Set<string>();
    let left = batch;
    for (const id of ids) {
      if (!present(join(dir, id + ".json"))) continue;
      if (left === 0) {
        kept.add(id);
        continue;
      }
      left--;
      try {
        remove(id);
      } catch (error) {
        kept.add(id);
        problem ??= error;
      }
    }
    if (ids.length) flush(dir);
    return { kept, left };
  }

  // Resume past records that stayed in place. Concurrent publication may
  // reorder names, so wrap at EOF and always validate the actual record.
  function* window(
    dir: string,
    queue: ReturnType<typeof retire>,
    offset: "deltaOffset" | "eventOffset",
    folded: string[],
  ) {
    const skip = quantity(previous[offset]) ? previous[offset] : 0;
    next[offset] = undefined;
    let seen = 0;
    for (const name of names(dir)) {
      if (queue.kept.has(name.slice(0, -5))) continue;
      if (seen >= skip + queue.left) {
        const remaining = seen - folded.length;
        if (remaining > 0) next[offset] = remaining;
        break;
      }
      if (++seen > skip) yield name;
    }
  }
  const deltaQueue = retire(deltas, previous.folded, (id) => removeDelta(base, id));
  const eventQueue = retire(diagnostics, previous.foldedEvents, (id) =>
    removeEvent(diagnostics, id),
  );
  const restorable = journaled(base);
  for (const name of window(deltas, deltaQueue, "deltaOffset", next.folded)) {
    try {
      const id = name.slice(0, -5);
      const delta = deltaAt(join(deltas, name), id);
      if (delta === undefined) continue;
      const live = () => present(join(base, "runs", id, "manifest.json"));
      let counted = live();
      if (!counted) {
        observe?.(id);
        // An unpublished stage or a restorable deletion may still publish this run.
        if (present(join(base, "incoming", delta.stage)) || restorable(id)) continue;
        // Publication renames the run before it removes the stage, so a stage
        // that vanished after the first check may belong to a run that is now live.
        counted = live();
      }
      if (counted) {
        addUsage(next, id, { producer: delta.producer, logicalBytes: delta.logicalBytes });
      }
      // A delta whose run neither exists nor can return is discarded.
      next.folded.push(id);
    } catch (error) {
      problem ??= error;
    }
  }
  for (const name of window(diagnostics, eventQueue, "eventOffset", next.foldedEvents)) {
    try {
      const id = name.slice(0, -5);
      const event = eventAt(join(diagnostics, name), id);
      if (event === undefined) continue;
      next.counters[event.name] =
        (Object.hasOwn(next.counters, event.name) ? (next.counters[event.name] ?? 0) : 0) +
        event.value;
      next.foldedEvents.push(id);
    } catch (error) {
      problem ??= error;
    }
  }
  if (
    !next.folded.length &&
    !next.foldedEvents.length &&
    next.deltaOffset === previous.deltaOffset &&
    next.eventOffset === previous.eventOffset
  ) {
    if (problem !== undefined) throw problem;
    if (!previous.folded.length && !previous.foldedEvents.length) return;
  }
  if (
    !quantity(next.runs) ||
    !quantity(next.logicalBytes) ||
    !counts(next.counters) ||
    !producerCounts(next.byProducer)
  )
    invalidRecord(path);
  save(base, {
    ...next,
    folded: [...deltaQueue.kept, ...next.folded],
    foldedEvents: [...eventQueue.kept, ...next.foldedEvents],
  });
  for (const id of next.folded) removeDelta(base, id);
  for (const id of next.foldedEvents) removeEvent(diagnostics, id);
  flush(deltas);
  flush(diagnostics);
  if (problem !== undefined) throw problem;
}

const PRUNE_INTERVAL_MS = 300000;

/** Claim the next rate-limited prune request without a lock. */
export function requestPrune(base: string, now = Date.now(), repo?: string): boolean {
  const dir = subdir(base, "prune-requests");
  const names = readdirSync(dir)
    .filter((name) => /^\d{12}\.json$/u.test(name))
    .sort();
  const latest = names[names.length - 1];
  const sequence = latest === undefined ? 0 : Number(latest.slice(0, 12));
  const request =
    latest === undefined
      ? undefined
      : read<{ createdAt: string }>(
          join(dir, latest),
          (r) => r.sequence === sequence && isTimestamp(r.createdAt),
        );
  if (request !== undefined && now - Date.parse(request.createdAt) < PRUNE_INTERVAL_MS)
    return false;
  const name = String(sequence + 1).padStart(12, "0") + ".json";
  const won = writeRecord(
    join(dir, name),
    JSON.stringify({ version: 1, sequence: sequence + 1, createdAt: new Date(now).toISOString() }),
    "create",
  );
  if (
    won &&
    repo !== undefined &&
    process.env.AGENT_EVIDENCE_NO_BACKGROUND_PRUNE !== "1" &&
    !readdirSync(dir).some((n) => /^\d{12}\.json$/u.test(n) && n > name)
  )
    detached([...pruneEntry(), "evidence", "prune", "--repo", repo, "--apply"], {
      AGENT_EVIDENCE_ROOT: resolve(base, ...repo.split("/").map(() => ".."), ".."),
    });
  return won;
}

/**
 * Keep outstanding markers bounded: probe at most threshold + 1 names, then
 * fold one batch when the lock is free, else request a prune.
 */
export async function settle(
  base: string,
  repo: string,
  config: StoreConfig,
): Promise<EvidenceWarning[]> {
  const limit = threshold(config);
  let n = 0;
  for (const _name of names(subdir(base, "status-deltas"))) if (++n > limit) break;
  if (n <= limit) return [];
  try {
    await locked(base, () => fold(base, repo, limit), 0);
    return [];
  } catch (error) {
    try {
      requestPrune(base, Date.now(), repo);
    } catch (problem) {
      return [{ code: "EVIDENCE_IO", message: (problem as Error).message }];
    }
    if (error instanceof ToolError && error.code === "EVIDENCE_LOCK_TIMEOUT") return [];
    return [
      {
        code: error instanceof ToolError ? error.code : "EVIDENCE_IO",
        message: "Status deltas remain unfolded: " + (error as Error).message,
      },
    ];
  }
}

export function readSnapshot(path: string, repo: string): Snapshot | undefined {
  return read<Snapshot>(
    path,
    (s) =>
      s.repo === repo &&
      (s.asOf === null || isRunId(s.asOf)) &&
      (s.generation === undefined || typeof s.generation === "string") &&
      [s.physicalBytes, s.incomingBytes, s.pinnedBytes].every(
        (v) => v === undefined || quantity(v),
      ) &&
      quantity(s.runs) &&
      quantity(s.logicalBytes) &&
      producerCounts(s.byProducer) &&
      Array.isArray(s.folded) &&
      s.folded.every(isRunId) &&
      (s.foldedEvents === undefined ||
        (Array.isArray(s.foldedEvents) && s.foldedEvents.every(isEvent))) &&
      counts(s.counters),
  );
}

/** Combine the snapshot with outstanding publications. A replacement during
 * enumeration invalidates both queues, even if asOf did not change. */
export function usage(
  base: string,
  repo: string,
  limit = Infinity,
  events = false,
): Snapshot & { pending: number } {
  for (let attempt = 0; attempt < 5; attempt++) {
    const s = snapshot(base, repo);
    const seen = new Set(s.folded);
    const deltas = join(base, "status-deltas");
    let pending = 0;
    if (present(deltas))
      for (const name of names(deltas)) {
        const id = name.slice(0, -5);
        if (seen.has(id)) continue;
        if (++pending > limit) invalidRecord(deltas);
        const d = deltaAt(join(deltas, name), id);
        if (d && present(join(base, "runs", id, "manifest.json")))
          addUsage(s, id, { producer: d.producer, logicalBytes: d.logicalBytes });
      }
    const diagnostics = join(base, "diagnostics");
    if (events && present(diagnostics)) {
      const counted = new Set(s.foldedEvents);
      for (const name of names(diagnostics)) {
        const id = name.slice(0, -5);
        if (counted.has(id)) continue;
        const e = eventAt(join(diagnostics, name), id);
        if (e) s.counters[e.name] = (s.counters[e.name] ?? 0) + e.value;
      }
    }
    if (snapshot(base, repo).generation === s.generation) return { ...s, pending };
  }
  throw new ToolError(
    "EVIDENCE_IO",
    "Accounting changed repeatedly.",
    "Retry after the maintenance pass completes.",
  );
}
