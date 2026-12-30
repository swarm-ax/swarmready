import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { openT3State, t3Sessions } from "./sessions-t3.ts";
import { sessionObservation, sessionRepo } from "./sessions.ts";

const now = Date.parse("2026-01-01T00:00:00Z");
const old = "2025-01-01T00:00:00.000Z";
const later = "2027-01-01T00:00:00.000Z";
const prefix = "orchestration_v2_projection_";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sessions-")));
  const primaryRoot = join(root, "repo");
  const linked = join(root, "linked");
  mkdirSync(primaryRoot);
  mkdirSync(linked);
  const state = join(root, "state ?#%.sqlite");
  const writer = new DatabaseSync(state);
  t.after(() => {
    writer.close();
    rmSync(root, { recursive: true, force: true });
  });
  writer.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE projection_projects(project_id, workspace_root, tracked_folders_json, deleted_at);
    CREATE TABLE ${prefix}threads(thread_id, project_id, archived_at, deleted_at, payload_json, title);
    CREATE TABLE ${prefix}runs(run_id, thread_id, ordinal, status);
    CREATE TABLE ${prefix}provider_threads(thread_id, status, payload_json);
    CREATE TABLE ${prefix}subagents(thread_id, child_thread_id, origin, status, completion_delivery_state);
    CREATE TABLE ${prefix}runtime_requests(thread_id, status);
    CREATE TABLE pending_settle_scripts(thread_id, scripts_json);
    CREATE TABLE auth_tokens(token);
    CREATE TABLE projection_messages(text);
  `);
  writer
    .prepare("INSERT INTO projection_projects VALUES ('repo', '/elsewhere', ?, NULL)")
    .run(JSON.stringify([{ path: primaryRoot, name: "Example" }]));
  const insert = writer.prepare(
    `INSERT INTO ${prefix}threads VALUES (?, ?, NULL, NULL, ?, 'private')`,
  );
  const thread = (id: string, payload: object = {}, project = "repo") =>
    insert.run(id, project, JSON.stringify({ settledAt: old, worktreePath: linked, ...payload }));
  const input = { repo: "example", primaryRoot, linkedWorktreeRoots: [linked], state, now };
  return { writer, thread, linked, input };
}

void test("session identity and observation are canonical", () => {
  for (const origin of [
    "https://forge/Team/Repo.git/",
    "ssh://git@forge/Team/Repo.git",
    "git@forge:Team/Repo.git",
  ])
    assert.equal(sessionRepo("/Repo/.git", origin), "forge/team/repo");
  for (const origin of [undefined, "file:///Local/Repo", "../Repo", "/Local/Repo"])
    assert.equal(sessionRepo("/Repo/.git", origin), "/Repo");
  assert.throws(() => sessionRepo("/Repo/.git", "unknown://forge/Repo"), /origin/u);
  assert.equal(sessionRepo("/Repo/.git", "invalid::url", "Explicit"), "Explicit");
  const input = { repo: "example", primaryRoot: "/Repo", linkedWorktreeRoots: [], now };
  assert.equal(sessionObservation(input).observed_at, "2026-01-01T00:00:00.000Z");
  assert.throws(() => sessionObservation({ ...input, now: Date.now() + 60_000 }), /clock/u);
});

void test("WAL sessions combine every live signal and expose only checkout metadata", async (t) => {
  const { writer, thread, linked, input } = fixture(t);
  const run = writer.prepare(`INSERT INTO ${prefix}runs VALUES (1, ?, 1, ?)`);
  const runs = "queued preparing starting running waiting".split(" ");
  const running = [...runs, "bg", "request", "settle", "sub", "idleLive", "delivery"];
  for (const id of running) thread(id);
  for (const state of runs) run.run(state, state);
  writer.exec(`
    INSERT INTO ${prefix}provider_threads VALUES ('bg', 'idle', '{"pendingBackgroundTasks":[{"status":"pending"}]}');
    INSERT INTO ${prefix}runtime_requests VALUES ('request', 'pending');
    INSERT INTO pending_settle_scripts VALUES ('settle', 'private');
    INSERT INTO ${prefix}subagents VALUES ('sub', NULL, 'provider_native', 'running', NULL),
      ('idleLive', 'open', 'provider_native', 'idle', NULL), ('idleDone', 'expired', 'provider_native', 'idle', NULL),
      ('delivery', NULL, 'provider_native', 'completed', 'claimed');
  `);
  thread("idleDone");
  thread("expired", { limitRecovery: { autoResume: 1, resetAt: old } });
  thread("retry", { limitRecovery: { resetAt: later } });
  thread("snooze", { snoozedUntil: later });
  thread("open", { settledOverride: "active" });
  thread("main", { worktreePath: null, branch: "main" });
  thread("outside", { worktreePath: join(input.primaryRoot, ".."), branch: "main" });
  thread("unknown", { worktreePath: "relative", branch: "main" });
  thread("externalProject", { branch: "topic" }, "other");
  assert.ok(existsSync(input.state + "-wal"));
  const prepared = t.mock.method(DatabaseSync.prototype, "prepare");
  const result = await t3Sessions.read(input);
  assert.equal(result.complete, true);
  const rows = new Map(result.sessions.map((row) => [row.id, row]));
  for (const id of running) assert.equal(rows.get(id)?.state, "running", id);
  for (const id of ["idleDone", "expired"]) assert.equal(rows.get(id)?.state, "completed");
  assert.equal(rows.get("expired")?.retry, false);
  assert.equal(rows.get("retry")?.retry, true);
  assert.equal(rows.get("snooze")?.state, "paused");
  assert.equal(rows.get("open")?.state, "open");
  const done = { state: "completed", settled: true, resumable: false, retry: false };
  for (const id of ["main", "outside"])
    assert.deepEqual(rows.get(id), { ...done, id, checkout: "none" });
  assert.deepEqual(rows.get("unknown"), { ...done, id: "unknown" });
  assert.deepEqual(rows.get("externalProject"), {
    ...done,
    id: "externalProject",
    path: linked,
    branch: "refs/heads/topic",
  });
  const sql = prepared.mock.calls.map((call) => String(call.arguments[0])).join("\n");
  assert.doesNotMatch(sql, /auth_tokens|projection_messages|title|scripts_json|SELECT\s+\*/iu);
});

void test("incompatible databases fail closed and the connection rejects writes", async (t) => {
  const { writer, input } = fixture(t);
  const reader = await openT3State(input.state, 2000);
  try {
    assert.throws(() => reader.exec("CREATE TABLE forbidden(value)"), /readonly/iu);
    reader.exec("PRAGMA query_only = OFF");
    assert.throws(() => reader.exec("CREATE TABLE forbidden(value)"), /readonly/iu);
  } finally {
    reader.close();
  }
  const link = input.state + ".link";
  symlinkSync(input.state, link);
  for (const state of [link, input.primaryRoot, input.state + ".missing"])
    assert.equal((await t3Sessions.read({ ...input, state })).complete, false);
  writer.exec("DROP TABLE pending_settle_scripts");
  assert.equal((await t3Sessions.read(input)).complete, true);
  writer.exec(`ALTER TABLE ${prefix}runs RENAME COLUMN ordinal TO drift`);
  assert.deepEqual(await t3Sessions.read(input), sessionObservation(input));
});
