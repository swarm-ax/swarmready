import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { isTimestamp } from "../shared/files.ts";
import { outsideBatch, outsideLstatBatch } from "./git.ts";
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

// Open WAL through its original basename so SQLite can see concurrent commits.
export async function openT3State(path: string, timeout: number): Promise<DatabaseSync> {
  if (!sessionText(path)) throw new Error("Supply a valid session store path.");
  const { DatabaseSync } = await import("node:sqlite");
  const [canonical] = await outsideBatch("paths", [resolve(path)]);
  if (!sessionText(canonical)) throw new Error("Supply an existing session store file.");
  const files = [resolve(path), canonical + "-wal", canonical + "-shm", canonical + "-journal"];
  const stats = await outsideLstatBatch(
    files.map((file) => Buffer.from(file)),
    timeout,
  );
  if (
    stats[0]?.status !== "present" ||
    stats.some(
      (stat) => stat.status !== "missing" && (stat.status !== "present" || stat.kind !== "file"),
    )
  )
    throw new Error("Supply a regular session store file with regular SQLite sidecars.");
  const options = { readOnly: true, defensive: true, timeout: Math.min(2000, timeout) };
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
          AND (coalesce(json_type(c.payload_json, '$.settledAt'), 'null') = 'null'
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
      const data = readAndClose(await openT3State(state, timeout));
      const candidates = new Set<string>();
      for (const { path } of [...data.projects, ...data.rows])
        if (sessionText(path) && isAbsolute(path)) candidates.add(path);
      const paths = [...candidates];
      const canonical = new Map<string, string>();
      const missing = new Set<string>();
      for (let offset = 0; offset < paths.length; offset += 128) {
        const batch = paths.slice(offset, offset + 128);
        const resolved = await outsideBatch("paths", batch);
        const unresolved = batch.filter((_, index) => resolved[index] === null);
        const stats = await outsideLstatBatch(
          unresolved.map((path) => Buffer.from(path)),
          timeout,
        );
        for (const [index, path] of unresolved.entries())
          if (stats[index]?.status === "missing") missing.add(path);
        for (const [index, path] of batch.entries()) {
          const real = resolved[index];
          if (sessionText(real)) canonical.set(path, real);
        }
      }
      const projects = new Set<unknown>();
      for (const { path, project_id } of data.projects)
        if (typeof path === "string" && canonical.get(path) === input.primaryRoot)
          projects.add(project_id);
      const active = new Set(data.active.map((row) => row.thread_id));
      const observed = Date.parse(result.observed_at);
      const sessions: SessionRecord[] = [];
      const ids = new Set<string>();
      for (const row of data.rows) {
        const raw = row.path;
        const absolute = sessionText(raw) && isAbsolute(raw);
        const real = absolute ? canonical.get(raw) : undefined;
        const path = real ?? (absolute && missing.has(raw) ? resolve(raw) : undefined);
        const linked =
          path !== undefined &&
          input.linkedWorktreeRoots.some((root) => path === root || path.startsWith(root + "/"));
        if (!linked && !projects.has(row.project_id)) continue;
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
        if (path !== undefined && (linked || (real === undefined && path !== input.primaryRoot)))
          sessions.push({ ...session, path, ...(branch === undefined ? {} : { branch }) });
        else if (typeof real === "string" || row.location_type === "null")
          sessions.push({ ...session, checkout: "none" });
        else sessions.push(session);
      }
      return { ...result, complete: true, sessions };
    } catch {
      return result;
    }
  },
};
