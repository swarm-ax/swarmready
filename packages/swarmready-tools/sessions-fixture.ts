import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { runCommand } from "../../tools/git.ts";

export function sessionsFixture(root: string): {
  git: (...args: string[]) => void;
  repo: string;
  linked: string;
  state: string;
  writer: DatabaseSync;
} {
  const repo = join(root, "ExampleRepo");
  const linked = join(root, "linked");
  function git(...args: string[]): void {
    const result = runCommand("git", args, root);
    assert.equal(result.status, 0, result.stderr);
  }
  git("init", "-q", "-b", "main", repo);
  git(
    "-C",
    repo,
    "-c",
    "user.name=Example",
    "-c",
    "user.email=test@localhost",
    "commit",
    "-qm",
    "init",
    "--allow-empty",
  );
  git("-C", repo, "worktree", "add", "-qb", "topic", linked);
  const state = join(root, "sessions ?#%.sqlite");
  const writer = new DatabaseSync(state);
  const prefix = "orchestration_v2_projection_";
  writer.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE projection_projects(project_id, workspace_root, tracked_folders_json, deleted_at);
    CREATE TABLE ${prefix}threads(thread_id, project_id, archived_at, deleted_at, payload_json, title);
    CREATE TABLE ${prefix}runs(run_id, thread_id, ordinal, status);
    CREATE TABLE ${prefix}provider_threads(thread_id, status, payload_json);
    CREATE TABLE ${prefix}subagents(thread_id, child_thread_id, origin, status, completion_delivery_state);
    CREATE TABLE ${prefix}runtime_requests(thread_id, status);
    INSERT INTO ${prefix}runs VALUES (1, 'live', 1, 'waiting');
  `);
  writer.prepare("INSERT INTO projection_projects VALUES ('example', ?, '[]', NULL)").run(repo);
  const current = new Date().toISOString();
  const insert = writer.prepare(
    `INSERT INTO ${prefix}threads VALUES (?, 'example', ?, NULL, ?, 'private-title')`,
  );
  insert.run("live", null, JSON.stringify({ worktreePath: repo, branch: "main" }));
  insert.run("open", null, JSON.stringify({ worktreePath: null }));
  insert.run(
    "settled",
    null,
    JSON.stringify({
      worktreePath: linked,
      branch: "topic",
      settledAt: current,
    }),
  );
  insert.run(
    "stale",
    null,
    JSON.stringify({
      worktreePath: linked,
      branch: "topic",
      settledAt: "2025-01-01T00:00:00.000Z",
    }),
  );
  insert.run(
    "archivedChild",
    current,
    JSON.stringify({
      worktreePath: linked,
      branch: "topic",
      settledAt: current,
      snoozedUntil: "2099-01-01T00:00:00.000Z",
      limitRecovery: { autoResume: 1, resetAt: "2099-01-01T00:00:00.000Z" },
    }),
  );
  writer.exec(
    `INSERT INTO ${prefix}subagents VALUES ('settled', 'archivedChild', 'app_owned', 'running', NULL);`,
  );
  writer
    .prepare(`INSERT INTO ${prefix}threads VALUES ('elsewhere', 'other', NULL, NULL, ?, 'private')`)
    .run(JSON.stringify({ worktreePath: root, branch: "private-title" }));
  return { git, repo, linked, state, writer };
}
