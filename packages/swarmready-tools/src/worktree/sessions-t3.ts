import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { isTimestamp } from "../shared/files.ts";
import { InspectionTimeoutError, outsideLstatBatch, type PathStatResult } from "./git.ts";
import {
  sessionObservation,
  sessionPathBatches,
  sessionRealPaths,
  sessionRemaining,
  sessionText,
  type SessionHarnessAdapter,
  type SessionRecord,
} from "./sessions.ts";

const prefix = "orchestration_v2_projection_";
const threads = prefix + "threads";
const providers = prefix + "provider_threads";
const pendingSettle = "pending_settle_scripts";
const schema = [
  ["projection_projects", "project_id workspace_root tracked_folders_json deleted_at"],
  [threads, "thread_id project_id archived_at deleted_at payload_json"],
  [prefix + "runs", "run_id thread_id ordinal status"],
  [providers, "thread_id status payload_json"],
  [prefix + "subagents", "thread_id child_thread_id origin status completion_delivery_state"],
  [prefix + "runtime_requests", "thread_id status"],
  [pendingSettle, "thread_id"],
] as const;

class SessionStoreError extends Error {}

function checkSchema(db: DatabaseSync): boolean {
  for (const [table, names] of schema) {
    const entry = db
      .prepare("SELECT type FROM pragma_table_list WHERE schema = 'main' AND name = ?")
      .get(table);
    if (table === pendingSettle && entry === undefined) return false;
    if (entry?.type !== "table")
      throw new SessionStoreError("Incompatible session projection table.");
    const columns = db
      .prepare("SELECT name FROM pragma_table_xinfo(?) WHERE hidden = 0")
      .all(table);
    if (!names.split(" ").every((name) => columns.some((col) => col.name === name)))
      throw new SessionStoreError("Incompatible session projection columns.");
  }
  return true;
}

// Every prefix of an absolute path, without trailing slashes. Undefined for "."
// or "..": after a symlink, they name a different place than the text shows.
function prefixes(path: string): string[] | undefined {
  const names = path.split("/").filter((name) => name !== "");
  if (names.includes(".") || names.includes("..")) return undefined;
  return names.map((_, index) => "/" + names.slice(0, index + 1).join("/"));
}

// ENOENT proves absence only through real directories: a dangling or redirected
// segment can hide a checkout. A trailing slash makes lstat follow the last one.
async function provenAbsent(paths: string[], deadline: number): Promise<Set<string>> {
  const segments = new Set<string>();
  for (const path of paths) for (const prefix of prefixes(path) ?? []) segments.add(prefix);
  const blocked = new Set<string>();
  for (const batch of sessionPathBatches(segments)) {
    const stats = await outsideLstatBatch(
      batch.map((path) => Buffer.from(path)),
      sessionRemaining(deadline),
    );
    for (const [index, path] of batch.entries()) {
      const stat = stats[index];
      if (stat?.status !== "missing" && (stat?.status !== "present" || stat.kind !== "dir"))
        blocked.add(path);
    }
  }
  const absent = new Set<string>();
  for (const path of paths)
    if (prefixes(path)?.every((prefix) => !blocked.has(prefix)) === true) absent.add(path);
  return absent;
}

function linkedRoot(path: string, roots: Set<string>): string | undefined {
  let directory = path;
  while (!roots.has(directory)) {
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  return directory;
}

function linkedPath(path: string, roots: Set<string>): boolean {
  return linkedRoot(path, roots) !== undefined;
}

function generationPairBatches(roots: Iterable<string>): { roots: string[]; buffers: Buffer[] }[] {
  const limit = 64 * 1024;
  const batches: { roots: string[]; buffers: Buffer[] }[] = [];
  let batchRoots: string[] = [];
  let batchBuffers: Buffer[] = [];
  let batchBytes = 2;
  for (const root of roots) {
    const targetBuf = Buffer.from(root);
    const gitBuf = Buffer.from(join(root, ".git"));
    // Each entry is hex-encoded inside a JSON array: `,"<hex>"`.
    const pairBytes = targetBuf.length * 2 + gitBuf.length * 2 + 6;
    if (pairBytes + 2 > limit)
      throw new SessionStoreError("Session path exceeds the inspection limit.");
    if (batchRoots.length > 0 && batchBytes + pairBytes > limit) {
      batches.push({ roots: batchRoots, buffers: batchBuffers });
      batchRoots = [];
      batchBuffers = [];
      batchBytes = 2;
    }
    batchRoots.push(root);
    batchBuffers.push(targetBuf, gitBuf);
    batchBytes += pairBytes;
  }
  if (batchRoots.length > 0) batches.push({ roots: batchRoots, buffers: batchBuffers });
  return batches;
}

export function checkoutBirthFloorMs(
  targetStat: PathStatResult,
  gitStat: PathStatResult,
): number | undefined {
  if (
    targetStat.status !== "present" ||
    targetStat.kind !== "dir" ||
    gitStat.status !== "present" ||
    gitStat.kind !== "file" ||
    targetStat.birthtimeNs === "0" ||
    gitStat.birthtimeNs === "0"
  )
    return undefined;
  const targetBirth = BigInt(targetStat.birthtimeNs);
  const gitBirth = BigInt(gitStat.birthtimeNs);
  const newest = targetBirth > gitBirth ? targetBirth : gitBirth;
  return Number(newest / 1_000_000n);
}

// Return the millisecond floor from max(target.birthtimeNs, .git.birthtimeNs).
// Missing or non-regular entries leave no floor; stat errors fail closed.
async function checkoutBirthFloors(
  roots: Iterable<string>,
  deadline: number,
): Promise<Map<string, number>> {
  const floors = new Map<string, number>();
  for (const batch of generationPairBatches(roots)) {
    const stats = await outsideLstatBatch(batch.buffers, sessionRemaining(deadline));
    for (let index = 0; index < batch.roots.length; index += 1) {
      const root = batch.roots[index];
      const targetStat = stats[index * 2];
      const gitStat = stats[index * 2 + 1];
      if (
        root === undefined ||
        targetStat === undefined ||
        gitStat === undefined ||
        targetStat.status === "error" ||
        (targetStat.status === "present" && targetStat.kind === "dir" && gitStat.status === "error")
      )
        throw new SessionStoreError("Could not inspect linked checkout generation.");
      const floor = checkoutBirthFloorMs(targetStat, gitStat);
      if (floor !== undefined) floors.set(root, floor);
    }
  }
  return floors;
}

function effectiveClosedMs(row: Record<string, unknown>): number | undefined {
  let min: number | undefined;
  for (const value of [
    row.settled_at,
    row.archived_at,
    row.deleted_at,
    row.archived_json,
    row.deleted_json,
  ]) {
    if (!isTimestamp(value)) continue;
    const ms = Date.parse(value);
    if (min === undefined || ms < min) min = ms;
  }
  return min;
}

// Open WAL through its original basename so SQLite can see concurrent commits.
export async function openT3State(path: string, timeout: number): Promise<DatabaseSync> {
  const deadline = performance.now() + timeout;
  if (!sessionText(path)) throw new Error("Supply a valid session store path.");
  const { DatabaseSync } = await import("node:sqlite");
  const [canonical] = await sessionRealPaths([resolve(path)], deadline);
  if (!sessionText(canonical))
    throw new SessionStoreError("Supply an existing session store file.");
  const files = [resolve(path), canonical + "-wal", canonical + "-shm", canonical + "-journal"];
  const stats = await outsideLstatBatch(
    files.map((file) => Buffer.from(file)),
    sessionRemaining(deadline),
  );
  if (
    stats[0]?.status !== "present" ||
    stats.some(
      (stat) => stat.status !== "missing" && (stat.status !== "present" || stat.kind !== "file"),
    )
  )
    throw new SessionStoreError(
      "Supply a regular session store file with regular SQLite sidecars.",
    );
  const options = {
    readOnly: true,
    defensive: true,
    timeout: Math.min(2000, sessionRemaining(deadline)),
  };
  const db = new DatabaseSync(pathToFileURL(canonical).href + "?mode=ro", options);
  try {
    db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;");
    if (db.prepare("PRAGMA query_only").get()?.query_only !== 1)
      throw new Error("Cannot enable SQLite query-only mode.");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function readAndClose(db: DatabaseSync) {
  try {
    return snapshot(db);
  } finally {
    db.close();
  }
}

function snapshot(db: DatabaseSync) {
  db.exec("BEGIN");
  const pending = checkSchema(db);
  const directActive = db
    .prepare(`
    SELECT thread_id FROM ${prefix}runs WHERE status IN ('queued','preparing','starting','running','waiting')
    UNION SELECT thread_id FROM ${providers} WHERE json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
    UNION SELECT thread_id FROM ${prefix}runtime_requests WHERE status = 'pending'
    ${pending ? "UNION SELECT thread_id FROM " + pendingSettle : ""}
  `)
    .all();
  const subagents = db
    .prepare(`
    SELECT s.thread_id, s.child_thread_id, s.status, s.completion_delivery_state,
      c.thread_id IS NOT NULL AS has_child,
      (c.deleted_at IS NOT NULL OR c.archived_at IS NOT NULL
        OR coalesce(json_type(c.payload_json, '$.deletedAt'), '') = 'text'
        OR coalesce(json_type(c.payload_json, '$.archivedAt'), '') = 'text') AS child_closed,
      (coalesce(json_type(c.payload_json, '$.settledAt'), '') != 'text'
        OR json_extract(c.payload_json, '$.settledOverride') = 'active') AS child_unsettled
    FROM ${prefix}subagents s
    JOIN ${threads} p ON p.thread_id = s.thread_id
    LEFT JOIN ${threads} c ON c.thread_id = s.child_thread_id
    WHERE p.deleted_at IS NULL AND p.archived_at IS NULL
      AND coalesce(json_type(p.payload_json, '$.deletedAt'), '') != 'text'
      AND coalesce(json_type(p.payload_json, '$.archivedAt'), '') != 'text'
      AND (s.status IN ('running', 'idle') OR s.completion_delivery_state IN ('pending', 'claimed'))
  `)
    .all();
  const projects = db
    .prepare(`
    SELECT project_id, workspace_root AS path, json_valid(tracked_folders_json) AS valid FROM projection_projects
    UNION SELECT p.project_id, CASE WHEN f.type = 'text' THEN f.atom
      WHEN f.type = 'object' AND json_type(f.value, '$.path') = 'text' THEN json_extract(f.value, '$.path') END, 1
      FROM projection_projects p, json_each(p.tracked_folders_json) f
  `)
    .all();
  if (projects.some((row) => row.valid !== 1))
    throw new SessionStoreError("Invalid project projection.");
  // Guard scalar extraction so JSON objects and arrays never cross the database boundary.
  const fields = {
    path: "worktreePath",
    branch: "branch",
    snooze: "snoozedUntil",
    reset: "limitRecovery.resetAt",
    settled_at: "settledAt",
    archived_json: "archivedAt",
    deleted_json: "deletedAt",
  };
  const columns = Object.entries(fields).map(
    ([name, field]) =>
      `CASE WHEN json_type(payload_json, '$.${field}') = 'text'
          THEN json_extract(payload_json, '$.${field}') END AS ${name}`,
  );
  const rows = db
    .prepare(`
    SELECT thread_id, project_id, archived_at, deleted_at,
      archived_at IS NOT NULL OR deleted_at IS NOT NULL
        OR coalesce(json_type(payload_json, '$.archivedAt'), '') = 'text'
        OR coalesce(json_type(payload_json, '$.deletedAt'), '') = 'text' AS closed,
      json_valid(payload_json) AS valid, json_type(payload_json, '$.worktreePath') AS location_type,
      json_type(payload_json, '$.settledAt') = 'text'
        AND json_extract(payload_json, '$.settledOverride') IS NOT 'active' AS finished,
      json_extract(payload_json, '$.limitRecovery.autoResume') IS 1 AS auto_resume, ${columns.join(", ")}
    FROM ${threads} ORDER BY thread_id
  `)
    .all();
  if (db.prepare(`SELECT 1 FROM ${providers} WHERE json_valid(payload_json) = 0 LIMIT 1`).get())
    throw new SessionStoreError("Invalid provider projection.");
  return { directActive, subagents, projects, rows };
}

function future(value: unknown, observed: number): boolean {
  return isTimestamp(value) && Date.parse(value) > observed;
}

function branchRef(value: unknown): string | undefined {
  if (
    !sessionText(value) ||
    /[ ~^:?*[\\]|\.\.|@\{|[./]$/u.test(value) ||
    value.split("/").some((part) => part === "" || part.startsWith(".") || part.endsWith(".lock"))
  )
    return undefined;
  return "refs/heads/" + value;
}

export const t3Sessions: SessionHarnessAdapter = {
  id: "t3",
  async read(input) {
    const result = sessionObservation(input);
    const timeout = input.lookupTimeoutMs ?? 5000;
    if (!Number.isSafeInteger(timeout) || timeout < 1)
      throw new Error("Set a positive session lookup timeout.");
    try {
      const dir = process.env.T3_USERDATA_DIR ?? "";
      const state =
        input.state ??
        join(isAbsolute(dir) ? dir : join(homedir(), ".t3", "userdata"), "statev2.sqlite");
      const deadline = performance.now() + timeout;
      const data = readAndClose(await openT3State(state, sessionRemaining(deadline)));
      const projectPaths = new Set<string>();
      for (const { path } of data.projects)
        if (sessionText(path) && isAbsolute(path)) projectPaths.add(path);
      const canonical = new Map<string, string | null>();
      for (const batch of sessionPathBatches(projectPaths)) {
        const resolved = await sessionRealPaths(batch, deadline);
        for (const [index, path] of batch.entries()) canonical.set(path, resolved[index] ?? null);
      }
      const projects = new Set<unknown>();
      for (const { path, project_id } of data.projects)
        if (typeof path === "string" && canonical.get(path) === input.primaryRoot)
          projects.add(project_id);

      const roots = new Set(input.linkedWorktreeRoots);
      const requested = new Set<unknown>(input.threadIds);
      const candidates = new Set<string>();
      const relevantPaths = new Set<string>();
      for (const { path, project_id, thread_id } of data.rows) {
        if (!sessionText(path) || !isAbsolute(path)) continue;
        const inspected = projects.has(project_id) || requested.has(thread_id);
        if (inspected || roots.size > 0) candidates.add(path);
        if (inspected || (roots.size > 0 && linkedPath(resolve(path), roots)))
          relevantPaths.add(path);
      }
      for (const batch of sessionPathBatches(
        [...candidates].filter((path) => !canonical.has(path)),
      )) {
        const resolved = await sessionRealPaths(batch, deadline);
        for (const [index, path] of batch.entries()) canonical.set(path, resolved[index] ?? null);
      }
      const missing = new Set<string>();
      for (const batch of sessionPathBatches(
        [...relevantPaths].filter((path) => canonical.get(path) === null),
      )) {
        const stats = await outsideLstatBatch(
          batch.map((path) => Buffer.from(path)),
          sessionRemaining(deadline),
        );
        for (const [index, path] of batch.entries())
          if (stats[index]?.status === "missing") missing.add(path);
      }
      // Only a proven absence lets the path be read as text, with resolve().
      const absent = await provenAbsent([...missing], deadline);
      const direct = new Set<string>();
      for (const row of data.directActive)
        if (typeof row.thread_id === "string") direct.add(row.thread_id);
      const active = new Set<string>(direct);
      for (const row of data.subagents) {
        const delivery = row.completion_delivery_state;
        const childLive =
          row.has_child === 1 &&
          typeof row.child_thread_id === "string" &&
          direct.has(row.child_thread_id);
        const childActive = row.has_child !== 1 || row.child_closed !== 1 || childLive;
        if (
          typeof row.thread_id === "string" &&
          (delivery === "pending" ||
            delivery === "claimed" ||
            (row.status === "running" && childActive) ||
            (row.status === "idle" &&
              (row.has_child !== 1 ||
                childLive ||
                (row.child_closed !== 1 && row.child_unsettled === 1))))
        )
          active.add(row.thread_id);
      }
      const observed = Date.parse(result.observed_at);
      const ids = new Set<string>();
      const birthCheckRoots = new Set<string>();
      const matched: {
        row: (typeof data.rows)[number];
        rawAbsent: boolean;
        real: string | null | undefined;
        path: string | undefined;
        matchedRoot: string | undefined;
        linked: boolean;
        owned: boolean;
        settled: boolean;
        closedMs: number | undefined;
        session: {
          id: string;
          state: SessionRecord["state"];
          settled: boolean;
          resumable: boolean;
          retry: boolean;
        };
        branch: string | undefined;
      }[] = [];
      for (const row of data.rows) {
        const raw = row.path;
        const absolute = sessionText(raw) && isAbsolute(raw);
        const rawAbsent = absolute && absent.has(raw);
        const real = absolute ? canonical.get(raw) : undefined;
        const path = real ?? (rawAbsent ? resolve(raw) : undefined);
        const matchedRoot =
          path !== undefined && roots.size > 0 ? linkedRoot(path, roots) : undefined;
        const linked = matchedRoot !== undefined;
        const unresolvedLinked =
          real === null && absolute && roots.size > 0 && linkedPath(resolve(raw), roots);
        const owned = projects.has(row.project_id);
        if (!linked && !unresolvedLinked && !owned && !requested.has(row.thread_id)) continue;
        const id = row.thread_id;
        if (row.valid !== 1 || !sessionText(id) || ids.has(id))
          throw new SessionStoreError("Invalid session projection.");
        ids.add(id);
        const archived = row.closed === 1;
        const closed = archived || row.finished === 1;
        const live = active.has(id);
        const snooze = !archived && future(row.snooze, observed);
        const retry =
          !archived && (future(row.reset, observed) || (!closed && row.auto_resume === 1));
        const settled = closed && !live && !snooze && !retry;
        const terminal = archived ? "closed" : "completed";
        const idle = snooze || retry ? "paused" : "open";
        const state = live ? "running" : settled ? terminal : idle;
        const session = { id, state, settled, resumable: !settled, retry } as const;
        const closedMs = settled ? effectiveClosedMs(row) : undefined;
        if (settled && typeof real === "string" && matchedRoot !== undefined)
          birthCheckRoots.add(matchedRoot);
        matched.push({
          row,
          rawAbsent,
          real,
          path,
          matchedRoot,
          linked,
          owned,
          settled,
          closedMs,
          session,
          branch: branchRef(row.branch),
        });
      }
      const birthFloors = await checkoutBirthFloors(birthCheckRoots, deadline);
      const sessions: SessionRecord[] = [];
      for (const item of matched) {
        const floorMs =
          item.matchedRoot !== undefined ? birthFloors.get(item.matchedRoot) : undefined;
        const stale =
          item.settled &&
          typeof item.real === "string" &&
          floorMs !== undefined &&
          item.closedMs !== undefined &&
          item.closedMs < floorMs;
        const deletedUnregistered =
          item.settled && !item.linked && item.real === null && item.rawAbsent;
        // Never emit a dead path for a settled unregistered checkout or stale generation,
        // and never expose another project's paths even when they were deleted.
        if (stale || deletedUnregistered) sessions.push({ ...item.session, checkout: "none" });
        else if (
          item.path !== undefined &&
          (item.linked || (item.owned && item.real === null && item.path !== input.primaryRoot))
        )
          sessions.push({
            ...item.session,
            path: item.path,
            ...(item.branch === undefined ? {} : { branch: item.branch }),
          });
        else if (
          typeof item.real === "string" ||
          item.row.location_type === "null" ||
          (!item.owned && item.rawAbsent)
        )
          sessions.push({ ...item.session, checkout: "none" });
        else sessions.push({ ...item.session });
      }
      sessionRemaining(deadline);
      return { ...result, complete: true, sessions };
    } catch (error) {
      if (error instanceof InspectionTimeoutError)
        input.onIncomplete?.(
          "Session lookup timed out.",
          "Retry with a higher --lookup-timeout-ms.",
        );
      else
        input.onIncomplete?.(
          error instanceof SessionStoreError
            ? error.message
            : "The SQLite store could not be read. Check for corruption or a lock.",
          "Retry with --state PATH to a readable T3 statev2.sqlite with a supported schema.",
        );
      return result;
    }
  },
};
