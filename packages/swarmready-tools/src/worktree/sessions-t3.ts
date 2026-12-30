import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { isTimestamp } from "../shared/files.ts";
import { outside, outsideLstatBatch } from "./git.ts";
import {
  sessionObservation,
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

function checkSchema(db: DatabaseSync): boolean {
  for (const [table, names] of schema) {
    const entry = db
      .prepare("SELECT type FROM pragma_table_list WHERE schema = 'main' AND name = ?")
      .get(table);
    if (table === pendingSettle && entry === undefined) return false;
    if (entry?.type !== "table") throw new Error("Incompatible session projection table.");
    const columns = db
      .prepare("SELECT name FROM pragma_table_xinfo(?) WHERE hidden = 0")
      .all(table);
    if (!names.split(" ").every((name) => columns.some((col) => col.name === name)))
      throw new Error("Incompatible session projection columns.");
  }
  return true;
}

function remaining(deadline: number): number {
  const ms = Math.floor(deadline - performance.now());
  if (ms < 1) throw new Error("Session inspection exceeded its lookup timeout.");
  return Math.min(ms, 2147483647);
}

async function realPaths(paths: string[], deadline: number): Promise<(string | null)[]> {
  const value: unknown = JSON.parse(
    await outside("paths", JSON.stringify(paths), "", remaining(deadline)),
  );
  if (
    !Array.isArray(value) ||
    value.length !== paths.length ||
    !value.every((path: unknown) => path === null || sessionText(path))
  )
    throw new Error("Incomplete session path inspection.");
  return value as (string | null)[];
}

function pathBatches(paths: Iterable<string>): string[][] {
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

function linkedPath(path: string, roots: Set<string>): boolean {
  let directory = path;
  while (!roots.has(directory)) {
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
  return true;
}

// Open WAL through its original basename so SQLite can see concurrent commits.
export async function openT3State(path: string, timeout: number): Promise<DatabaseSync> {
  const deadline = performance.now() + timeout;
  if (!sessionText(path)) throw new Error("Supply a valid session store path.");
  const { DatabaseSync } = await import("node:sqlite");
  const [canonical] = await realPaths([resolve(path)], deadline);
  if (!sessionText(canonical)) throw new Error("Supply an existing session store file.");
  const files = [resolve(path), canonical + "-wal", canonical + "-shm", canonical + "-journal"];
  const stats = await outsideLstatBatch(
    files.map((file) => Buffer.from(file)),
    remaining(deadline),
  );
  if (
    stats[0]?.status !== "present" ||
    stats.some(
      (stat) => stat.status !== "missing" && (stat.status !== "present" || stat.kind !== "file"),
    )
  )
    throw new Error("Supply a regular session store file with regular SQLite sidecars.");
  const options = { readOnly: true, defensive: true, timeout: Math.min(2000, remaining(deadline)) };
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
  const active = db
    .prepare(`
    SELECT thread_id FROM ${prefix}runs WHERE status IN ('queued','preparing','starting','running','waiting')
    UNION SELECT thread_id FROM ${providers} WHERE json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
    UNION SELECT thread_id FROM ${prefix}runtime_requests WHERE status = 'pending'
    UNION SELECT s.thread_id FROM ${prefix}subagents s LEFT JOIN ${threads} c ON c.thread_id = s.child_thread_id
      WHERE s.status = 'running' OR s.completion_delivery_state IN ('pending','claimed')
        OR (s.status = 'idle' AND (c.thread_id IS NULL OR (c.deleted_at IS NULL AND c.archived_at IS NULL
          AND (coalesce(json_type(c.payload_json, '$.settledAt'), '') != 'text'
            OR json_extract(c.payload_json, '$.settledOverride') = 'active'))))
    ${pending ? "UNION SELECT thread_id FROM " + pendingSettle : ""}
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
  if (projects.some((row) => row.valid !== 1)) throw new Error("Invalid project projection.");
  // Guard scalar extraction so JSON objects and arrays never cross the database boundary.
  const fields = {
    path: "worktreePath",
    branch: "branch",
    snooze: "snoozedUntil",
    reset: "limitRecovery.resetAt",
  };
  const columns = Object.entries(fields).map(
    ([name, field]) =>
      `CASE WHEN json_type(payload_json, '$.${field}') = 'text'
          THEN json_extract(payload_json, '$.${field}') END AS ${name}`,
  );
  const rows = db
    .prepare(`
    SELECT thread_id, project_id, archived_at IS NOT NULL OR deleted_at IS NOT NULL AS closed,
      json_valid(payload_json) AS valid, json_type(payload_json, '$.worktreePath') AS location_type,
      json_type(payload_json, '$.settledAt') = 'text'
        AND json_extract(payload_json, '$.settledOverride') IS NOT 'active' AS finished,
      json_extract(payload_json, '$.limitRecovery.autoResume') IS 1 AS auto_resume, ${columns.join(", ")}
    FROM ${threads} ORDER BY thread_id
  `)
    .all();
  if (db.prepare(`SELECT 1 FROM ${providers} WHERE json_valid(payload_json) = 0 LIMIT 1`).get())
    throw new Error("Invalid provider projection.");
  return { active, projects, rows };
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
      const data = readAndClose(await openT3State(state, remaining(deadline)));
      const projectPaths = new Set<string>();
      for (const { path } of data.projects)
        if (sessionText(path) && isAbsolute(path)) projectPaths.add(path);
      const canonical = new Map<string, string | null>();
      for (const batch of pathBatches(projectPaths)) {
        const resolved = await realPaths(batch, deadline);
        for (const [index, path] of batch.entries()) canonical.set(path, resolved[index] ?? null);
      }
      const projects = new Set<unknown>();
      for (const { path, project_id } of data.projects)
        if (typeof path === "string" && canonical.get(path) === input.primaryRoot)
          projects.add(project_id);

      const roots = new Set(input.linkedWorktreeRoots);
      const candidates = new Set<string>();
      const relevantPaths = new Set<string>();
      for (const { path, project_id } of data.rows) {
        if (!sessionText(path) || !isAbsolute(path)) continue;
        const owned = projects.has(project_id);
        if (owned || roots.size > 0) candidates.add(path);
        if (owned || (roots.size > 0 && linkedPath(resolve(path), roots))) relevantPaths.add(path);
      }
      for (const batch of pathBatches([...candidates].filter((path) => !canonical.has(path)))) {
        const resolved = await realPaths(batch, deadline);
        for (const [index, path] of batch.entries()) canonical.set(path, resolved[index] ?? null);
      }
      const missing = new Set<string>();
      for (const batch of pathBatches(
        [...relevantPaths].filter((path) => canonical.get(path) === null),
      )) {
        const stats = await outsideLstatBatch(
          batch.map((path) => Buffer.from(path)),
          remaining(deadline),
        );
        for (const [index, path] of batch.entries())
          if (stats[index]?.status === "missing") missing.add(path);
      }
      const active = new Set(data.active.map((row) => row.thread_id));
      const observed = Date.parse(result.observed_at);
      const sessions: SessionRecord[] = [];
      const ids = new Set<string>();
      for (const row of data.rows) {
        const raw = row.path;
        const absolute = sessionText(raw) && isAbsolute(raw);
        const real = absolute ? canonical.get(raw) : undefined;
        const path = real ?? (absolute && missing.has(raw) ? resolve(raw) : undefined);
        const linked = path !== undefined && roots.size > 0 && linkedPath(path, roots);
        const unresolvedLinked =
          real === null && absolute && roots.size > 0 && linkedPath(resolve(raw), roots);
        if (!linked && !unresolvedLinked && !projects.has(row.project_id)) continue;
        const id = row.thread_id;
        if (row.valid !== 1 || !sessionText(id) || ids.has(id))
          throw new Error("Invalid session projection.");
        ids.add(id);
        const closed = row.closed === 1 || row.finished === 1;
        const live = active.has(id);
        const snooze = future(row.snooze, observed);
        const retry = future(row.reset, observed) || (!closed && row.auto_resume === 1);
        const settled = closed && !live && !snooze && !retry;
        const terminal = row.closed === 1 ? "closed" : "completed";
        const idle = snooze || retry ? "paused" : "open";
        const state = live ? "running" : settled ? terminal : idle;
        const session = { id, state, settled, resumable: !settled, retry } as const;
        const branch = branchRef(row.branch);
        if (path !== undefined && (linked || (real === null && path !== input.primaryRoot)))
          sessions.push({ ...session, path, ...(branch === undefined ? {} : { branch }) });
        else if (typeof real === "string" || row.location_type === "null")
          sessions.push({ ...session, checkout: "none" });
        else sessions.push(session);
      }
      remaining(deadline);
      return { ...result, complete: true, sessions };
    } catch {
      return result;
    }
  },
};
