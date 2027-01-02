import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runCommand } from "../../../../tools/git.ts";
import { sessionsFixture } from "../../sessions-fixture.ts";
import type { SessionExport } from "./sessions.ts";

void test("worktree sessions exports WAL metadata and fails closed with actionable diagnostics", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "session-cli-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { git, repo, linked, state, writer } = sessionsFixture(root);
  t.after(() => writer.close());
  const base = ["--harness", "t3", "--repo-dir", linked, "--state", state];
  const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
  const invoke = (args: string[], status = 0) => {
    const result = runCommand(process.execPath, [cli, "worktree", "sessions", ...args], root);
    assert.equal(result.status, status, result.stderr || result.stdout);
    assert.doesNotMatch(result.stdout + result.stderr, /private-title|private-credential/u);
    return result;
  };
  function json(args: string[], status = 0) {
    const result = invoke([...args, "--json"], status);
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout) as {
      schema: number;
      ok: boolean;
      command: string;
      data: SessionExport;
      warnings: { code: string; message: string }[];
      error: { code: string; nextAction: string } | null;
    };
  }
  assert.ok(existsSync(state + "-wal"));
  const valid = json(base);
  assert.equal(valid.schema, 1);
  assert.equal(valid.ok, true);
  assert.equal(valid.command, "swarmready worktree sessions");
  assert.deepEqual(valid.warnings, []);
  assert.equal(valid.error, null);
  assert.equal(valid.data.repo, repo);
  assert.equal(valid.data.complete, true);
  assert.match(valid.data.observed_at, /^\d{4}-\d{2}-\d{2}T.*Z$/u);
  assert.deepEqual(valid.data.sessions, [
    {
      id: "archivedChild",
      state: "closed",
      settled: true,
      resumable: false,
      retry: false,
      path: linked,
      branch: "refs/heads/topic",
    },
    {
      id: "live",
      state: "running",
      settled: false,
      resumable: true,
      retry: false,
      checkout: "none",
    },
    { id: "open", state: "open", settled: false, resumable: true, retry: false, checkout: "none" },
    {
      id: "settled",
      state: "completed",
      settled: true,
      resumable: false,
      retry: false,
      path: linked,
      branch: "refs/heads/topic",
    },
    {
      id: "stale",
      state: "completed",
      settled: true,
      resumable: false,
      retry: false,
      checkout: "none",
    },
  ]);
  assert.equal(invoke(base).stdout, "sessions=5 complete=true\n");

  const requested = json([
    ...base,
    "--thread-id",
    "elsewhere",
    "--thread-id",
    "elsewhere",
    "--thread-id",
    "nonexistent",
  ]);
  assert.equal(requested.data.complete, true);
  assert.deepEqual(requested.data.sessions, [
    valid.data.sessions[0],
    {
      id: "elsewhere",
      state: "open",
      settled: false,
      resumable: true,
      retry: false,
      checkout: "none",
    },
    ...valid.data.sessions.slice(1),
  ]);

  const host = "example.com";
  for (const [origin, expected] of [
    [`https://private-credential@${host}/Team/ExampleRepo.git/`, "example.com/team/examplerepo"],
    [`git@${host}:Team/ExampleRepo.git`, "example.com/team/examplerepo"],
    ["file:///some/ExampleRepo", repo],
    ["../ExampleRepo", repo],
    ["local/Example:Repo", repo],
  ] as const) {
    git("-C", repo, "config", "remote.origin.url", origin);
    assert.equal(json(base).data.repo, expected);
  }
  git("-C", repo, "config", "remote.origin.url", "unknown://example.com/ExampleRepo");
  assert.equal(json([...base, "--repo", "Explicit/ID"]).data.repo, "Explicit/ID");
  for (const args of [
    base,
    [],
    ["--repo-dir", repo],
    ["--harness", "t3"],
    ["--harness", "t3", "--repo-dir", root],
    ["--harness", "unknown", "--repo-dir", repo],
    [...base, "--lookup-timeout-ms", "0"],
    [...base, "--lookup-timeout-ms", "2.5"],
    [...base, "--lookup-timeout-ms", "2147483648"],
    [...base, "--repo"],
    [...base, "--unknown", "value"],
    [...base, "--thread-id"],
    [...base, "--thread-id", ""],
    [...base, "--thread-id", " open"],
    [...base, "--thread-id", "open "],
    [...base, "--thread-id", "a\tb"],
    [...base, "--thread-id", "--help"],
  ]) {
    const { error } = json(args, 2);
    assert.deepEqual(
      [error?.code, error?.nextAction],
      ["WORKTREE_USAGE", "Run swarmready help worktree."],
    );
  }
  git("-C", repo, "config", "--unset", "remote.origin.url");

  // Git still registers these after one is moved and the other loses its parent.
  const moved = join(root, "moved");
  const removed = join(root, "nest", "removed");
  git("-C", repo, "worktree", "add", "-qb", "moved", moved);
  git("-C", repo, "worktree", "add", "-qb", "removed", removed);
  const insert = writer.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES (?, 'other', NULL, NULL, ?, 'private-title')",
  );
  for (const [id, worktreePath] of [
    ["moved", moved],
    ["removed", removed],
  ] as const)
    insert.run(id, JSON.stringify({ worktreePath, branch: id }));
  renameSync(moved, moved + "-away");
  rmSync(join(root, "nest"), { recursive: true });
  const gone = json([...base, "--thread-id", "moved", "--thread-id", "removed"]);
  assert.deepEqual(
    gone.data.sessions.filter((row) => row.id === "moved" || row.id === "removed"),
    [
      ["moved", moved],
      ["removed", removed],
    ].map(([id = "", path = ""]) => ({
      id,
      state: "open",
      settled: false,
      resumable: true,
      retry: false,
      path,
      branch: "refs/heads/" + id,
    })),
  );

  const corrupt = join(root, "corrupt.sqlite");
  writeFileSync(corrupt, "private-title".repeat(200));
  writer.exec("ALTER TABLE orchestration_v2_projection_runs DROP COLUMN ordinal");
  for (const [store, reason] of [
    [state + ".missing", /existing session store/u],
    [corrupt, /could not be read/u],
    [state, /Incompatible session projection/u],
  ] as const) {
    const args = ["--harness", "t3", "--repo-dir", repo, "--state", store];
    const failed = json([...args, "--thread-id", "elsewhere"]);
    assert.equal(failed.ok, true);
    assert.equal(failed.data.complete, false);
    assert.deepEqual(failed.data.sessions, []);
    assert.equal(failed.warnings.length, 1);
    const [warning] = failed.warnings;
    assert.ok(warning);
    assert.equal(warning.code, "WORKTREE_SESSIONS_INCOMPLETE");
    assert.match(warning.message, reason);
    assert.match(warning.message, /Retry with --state PATH/u);
    const human = invoke(args);
    assert.equal(human.stdout, "");
    assert.equal(human.stderr, `WORKTREE_SESSIONS_INCOMPLETE ${warning.message}\n`);
  }
});
