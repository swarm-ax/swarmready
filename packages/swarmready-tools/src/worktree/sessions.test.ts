import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { checkoutBirthFloorMs, openT3State, t3Sessions } from "./sessions-t3.ts";
import {
  sessionObservation,
  sessionRepo,
  type SessionCheckoutPin,
  type SessionRecord,
} from "./sessions.ts";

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
    "https://forge/Team/Repo/.git",
    "https://forge/Team/Repo/.git/",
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
  const running = [...runs, "bg", "request", "settle", "sub", "idleLive", "idleFalse", "delivery"];
  for (const id of running) thread(id);
  for (const state of runs) run.run(state, state);
  writer.exec(`
    INSERT INTO ${prefix}provider_threads VALUES ('bg', 'idle', '{"pendingBackgroundTasks":[{"status":"pending"}]}');
    INSERT INTO ${prefix}runtime_requests VALUES ('request', 'pending');
    INSERT INTO pending_settle_scripts VALUES ('settle', 'private');
    INSERT INTO ${prefix}subagents VALUES ('sub', NULL, 'provider_native', 'running', NULL),
      ('idleLive', 'open', 'provider_native', 'idle', NULL), ('idleDone', 'expired', 'provider_native', 'idle', NULL),
      ('idleFalse', 'falseSettled', 'provider_native', 'idle', NULL),
      ('delivery', NULL, 'provider_native', 'completed', 'claimed');
  `);
  thread("idleDone");
  thread("falseSettled", { settledAt: false });
  thread("autoResume", { settledAt: null, limitRecovery: { autoResume: 1 } });
  thread("archived");
  thread("deleted");
  writer.exec(`
    UPDATE ${prefix}threads SET archived_at = 'closed' WHERE thread_id = 'archived';
    UPDATE ${prefix}threads SET deleted_at = 'closed' WHERE thread_id = 'deleted';
  `);
  const missing = join(linked, "missing");
  const dangling = join(linked, "dangling");
  symlinkSync(missing, dangling);
  thread("missing", { worktreePath: missing });
  thread("dangling", { worktreePath: dangling });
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
  assert.equal(rows.get("autoResume")?.state, "paused");
  assert.equal(rows.get("autoResume")?.retry, true);
  for (const id of ["archived", "deleted"]) assert.equal(rows.get(id)?.state, "closed");
  const done = { state: "completed", settled: true, resumable: false, retry: false };
  for (const id of ["main", "outside"])
    assert.deepEqual(rows.get(id), { ...done, id, checkout: "none" });
  assert.deepEqual(rows.get("unknown"), { ...done, id: "unknown" });
  assert.deepEqual(rows.get("dangling"), { ...done, id: "dangling" });
  assert.deepEqual(rows.get("missing"), { ...done, id: "missing", path: missing });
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
  const sidecar = input.state + ".sidecar";
  copyFileSync(input.state, sidecar);
  symlinkSync(input.state + "-wal", sidecar + "-wal");
  await assert.rejects(openT3State(sidecar, 2000), /sidecars/u);
  assert.deepEqual(await t3Sessions.read({ ...input, state: sidecar }), sessionObservation(input));
  writer.exec("DROP TABLE pending_settle_scripts");
  assert.equal((await t3Sessions.read(input)).complete, true);
  writer.exec(`ALTER TABLE ${prefix}runs RENAME COLUMN ordinal TO drift`);
  assert.deepEqual(await t3Sessions.read(input), sessionObservation(input));
});

void test("malformed thread and provider payloads invalidate the snapshot", async (t) => {
  const { writer, thread, input } = fixture(t);
  thread("bad");
  writer.exec(`UPDATE ${prefix}threads SET payload_json = '{'`);
  assert.deepEqual(await t3Sessions.read(input), sessionObservation(input));
  writer.exec(
    `DELETE FROM ${prefix}threads; INSERT INTO ${prefix}provider_threads VALUES ('bad', 'idle', '{')`,
  );
  assert.deepEqual(await t3Sessions.read(input), sessionObservation(input));
});

void test("snapshot work stays within its budget with thousands of unrelated paths", async (t) => {
  const { writer, thread, input } = fixture(t);
  writer.exec("BEGIN");
  thread("local");
  for (let i = 0; i < 15000; i++)
    thread(
      String(i),
      { worktreePath: join(input.primaryRoot, "missing", String(i % 3000)) },
      "other",
    );
  writer.exec("COMMIT");
  for (const linkedWorktreeRoots of [[], input.linkedWorktreeRoots]) {
    const result = await t3Sessions.read({ ...input, linkedWorktreeRoots, lookupTimeoutMs: 2000 });
    assert.equal(result.complete, true);
    assert.deepEqual(
      result.sessions.map((row) => row.id),
      ["local"],
    );
  }
  assert.deepEqual(
    await t3Sessions.read({ ...input, lookupTimeoutMs: 1 }),
    sessionObservation(input),
  );
});

void test("requested threads outside the repository report no checkout and no project data", async (t) => {
  const { writer, thread, linked, input } = fixture(t);
  const root = join(input.primaryRoot, "..");
  const other = join(root, "other-project");
  const locked = join(root, "locked");
  mkdirSync(other);
  mkdirSync(join(locked, "inside"), { recursive: true });
  const alias = join(root, "alias");
  symlinkSync(linked, alias);
  const dangling = join(root, "dangling");
  symlinkSync(join(root, "gone-target"), dangling);
  const external = (id: string, worktreePath: unknown) =>
    thread(id, { worktreePath, branch: "topic" }, "other");
  external("existing", other);
  external("deleted", join(root, "deleted"));
  external("nullPath", null);
  external("alias", alias);
  external("linked", linked);
  external("linkedMissing", join(linked, "missing"));
  const deep = join(root, "real", "deleted", "checkout");
  mkdirSync(join(root, "real"));
  const redirect = join(root, "redirect");
  symlinkSync(other, redirect);
  external("deepDeleted", deep);
  external("underDangling", join(dangling, "checkout"));
  external("underSymlink", join(redirect, "checkout"));
  external("slashDeleted", deep + "///");
  const unsound = ["/", "///", "/.", "/./", "/checkout/", "/../x"].map(
    (suffix) => "unsound" + suffix,
  );
  for (const id of unsound) external(id, dangling + id.slice("unsound".length));
  external("relative", "relative");
  external("dangling", dangling);
  external("denied", join(locked, "inside"));
  external("parent", other);
  external("child", linked);
  external("foreignChild", other);
  external("live", other);
  writer.exec(`
    INSERT INTO ${prefix}subagents VALUES ('parent', 'child', 'app_owned', 'completed', NULL),
      ('parent', 'foreignChild', 'app_owned', 'completed', NULL);
    INSERT INTO ${prefix}runtime_requests VALUES ('live', 'pending');
  `);
  thread("local");

  const done = { state: "completed", settled: true, resumable: false, retry: false };
  const at = (id: string, path: string) => ({
    ...done,
    id,
    path,
    branch: "refs/heads/topic",
  });
  const none = (id: string) => ({ ...done, id, checkout: "none" });
  const read = async (value: Parameters<typeof t3Sessions.read>[0]) => {
    chmodSync(locked, 0);
    try {
      return await t3Sessions.read(value);
    } finally {
      chmodSync(locked, 0o700);
    }
  };
  const unrequested = await read(input);
  assert.deepEqual(unrequested.sessions, [
    at("alias", linked),
    at("child", linked),
    at("linked", linked),
    at("linkedMissing", join(linked, "missing")),
    { ...done, id: "local", path: linked },
  ]);

  const ids =
    "existing deleted deepDeleted nullPath alias linked linkedMissing " +
    "relative dangling underDangling underSymlink denied";
  const threadIds = [...ids.split(" "), "slashDeleted", ...unsound];
  threadIds.push("parent", "live", "nonexistent", "existing");
  const result = await read({ ...input, threadIds });
  assert.equal(result.complete, true);
  const rows = new Map(result.sessions.map((row) => [row.id, row]));
  assert.equal(rows.size, result.sessions.length);
  for (const id of ["existing", "deleted", "deepDeleted", "slashDeleted", "nullPath", "parent"])
    assert.deepEqual(rows.get(id), none(id));
  for (const id of ["alias", "linked", "child"]) assert.deepEqual(rows.get(id), at(id, linked));
  assert.deepEqual(rows.get("linkedMissing"), at("linkedMissing", join(linked, "missing")));
  for (const id of ["relative", "dangling", "underDangling", "underSymlink", "denied", ...unsound])
    assert.deepEqual(rows.get(id), { ...done, id });
  assert.deepEqual(rows.get("live"), {
    id: "live",
    state: "running",
    settled: false,
    resumable: true,
    retry: false,
    checkout: "none",
  });
  for (const id of ["foreignChild", "nonexistent"]) assert.equal(rows.has(id), false, id);

  const unlinked = await t3Sessions.read({
    ...input,
    linkedWorktreeRoots: [],
    threadIds: ["existing", "deleted", "linked"],
  });
  assert.deepEqual(
    unlinked.sessions.filter((row) => row.id !== "local"),
    ["deleted", "existing", "linked"].map(none),
  );

  assert.deepEqual(
    await t3Sessions.read({ ...input, threadIds, lookupTimeoutMs: 1 }),
    sessionObservation(input),
  );
});

void test("a missing path is matched as text only without redirection", async (t) => {
  const { thread, linked, input } = fixture(t);
  const root = join(input.primaryRoot, "..");
  mkdirSync(join(root, "other", "sub"), { recursive: true });
  symlinkSync(join(root, "other", "sub"), join(root, "alias"));
  rmSync(linked, { recursive: true });
  thread("direct", { worktreePath: linked, branch: "topic" }, "other");
  // The filesystem reads this as other/linked, but the text reads as linked.
  const worktreePath = join(root, "alias") + "/../linked";
  thread("escaped", { worktreePath, branch: "private-branch" }, "other");
  thread("owned", { worktreePath, branch: "topic" });

  const done = { state: "completed", settled: true, resumable: false, retry: false };
  for (const threadIds of [[], ["direct", "escaped"]]) {
    const result = await t3Sessions.read({ ...input, threadIds });
    assert.equal(result.complete, true);
    assert.deepEqual(result.sessions, [
      { ...done, id: "direct", path: linked, branch: "refs/heads/topic" },
      { ...done, id: "escaped" },
      { ...done, id: "owned" },
    ]);
  }
});

void test("archived and deleted children ignore dormant timers and residual subagents while keeping live signals fail-closed", async (t) => {
  const { writer, thread, linked, input } = fixture(t);
  const root = join(input.primaryRoot, "..");
  const goneOwned = join(root, "gone-owned");
  const goneOpen = join(root, "gone-open");
  const locked = join(root, "locked-owned");
  mkdirSync(join(locked, "inside"), { recursive: true });

  // Archived/deleted via column or payload_json with dormant timers and autoResume.
  thread("archCol", {
    settledAt: null,
    snoozedUntil: later,
    limitRecovery: { autoResume: 1, resetAt: later },
  });
  thread("delCol", {
    settledAt: null,
    snoozedUntil: later,
    limitRecovery: { autoResume: 1, resetAt: later },
  });
  thread("archJson", {
    settledAt: null,
    archivedAt: old,
    snoozedUntil: later,
    limitRecovery: { autoResume: 1, resetAt: later },
  });
  thread("delJson", {
    settledAt: null,
    deletedAt: old,
    snoozedUntil: later,
    limitRecovery: { autoResume: 1, resetAt: later },
  });
  writer.exec(`
    UPDATE ${prefix}threads SET archived_at = '${old}' WHERE thread_id = 'archCol';
    UPDATE ${prefix}threads SET deleted_at = '${old}' WHERE thread_id = 'delCol';
  `);

  // Archived children with direct live signals remain running and keep parents running.
  thread("archLiveRun", { archivedAt: old, settledAt: null });
  thread("archLiveSettle", { archivedAt: old, settledAt: null });
  writer.exec(`
    INSERT INTO ${prefix}runs VALUES (2, 'archLiveRun', 1, 'running');
    INSERT INTO pending_settle_scripts VALUES ('archLiveSettle', '[]');
  `);

  // Parents and residual subagents.
  thread("parentClean");
  thread("parentIdleClean");
  thread("parentWithLiveChild");
  thread("parentWithLiveIdleChild");
  thread("parentNative");
  thread("parentPendingDelivery");
  thread("archivedParentPending", { archivedAt: old, settledAt: null });
  thread("archivedParentRunning", { archivedAt: old, settledAt: null });
  thread("openDeliveredChild", { settledAt: null });
  writer.exec(`
    INSERT INTO ${prefix}provider_threads VALUES ('openDeliveredChild', 'not_loaded', '{}');
    INSERT INTO ${prefix}subagents VALUES
      ('parentClean', 'archCol', 'app_owned', 'running', 'delivered'),
      ('parentClean', 'archJson', 'app_owned', 'running', NULL),
      ('parentIdleClean', 'delJson', 'app_owned', 'idle', NULL),
      ('parentWithLiveChild', 'archLiveRun', 'app_owned', 'running', NULL),
      ('parentWithLiveIdleChild', 'archLiveRun', 'app_owned', 'idle', NULL),
      ('parentNative', NULL, 'provider_native', 'running', NULL),
      ('parentPendingDelivery', 'archCol', 'app_owned', 'completed', 'pending'),
      ('archivedParentPending', 'archLiveRun', 'app_owned', 'completed', 'claimed'),
      ('archivedParentRunning', 'archLiveRun', 'app_owned', 'running', NULL);
  `);

  // Settled vs open own-project deleted unregistered checkouts and EACCES.
  thread("goneSettled", { worktreePath: goneOwned, branch: "topic" });
  thread("goneOpen", { worktreePath: goneOpen, branch: "topic", settledAt: null });
  thread("eaccesSettled", { worktreePath: join(locked, "inside"), branch: "topic" });

  chmodSync(locked, 0);
  let result;
  try {
    result = await t3Sessions.read(input);
  } finally {
    chmodSync(locked, 0o700);
  }
  assert.equal(result.complete, true);
  const rows = new Map(result.sessions.map((row) => [row.id, row]));
  const closed = { state: "closed", settled: true, resumable: false, retry: false };
  const done = { state: "completed", settled: true, resumable: false, retry: false };
  for (const id of ["archCol", "delCol", "archJson", "delJson"])
    assert.deepEqual(rows.get(id), { ...closed, id, path: linked }, id);
  for (const id of ["archLiveRun", "archLiveSettle"]) {
    assert.equal(rows.get(id)?.state, "running", id);
    assert.equal(rows.get(id)?.settled, false, id);
  }
  for (const id of ["parentClean", "parentIdleClean"])
    assert.deepEqual(rows.get(id), { ...done, id, path: linked }, id);
  for (const id of [
    "parentWithLiveChild",
    "parentWithLiveIdleChild",
    "parentNative",
    "parentPendingDelivery",
  ]) {
    assert.equal(rows.get(id)?.state, "running", id);
    assert.equal(rows.get(id)?.settled, false, id);
  }
  for (const id of ["archivedParentPending", "archivedParentRunning"])
    assert.deepEqual(rows.get(id), { ...closed, id, path: linked }, id);
  assert.deepEqual(rows.get("openDeliveredChild"), {
    id: "openDeliveredChild",
    state: "open",
    settled: false,
    resumable: true,
    retry: false,
    path: linked,
  });
  assert.deepEqual(rows.get("goneSettled"), { ...done, id: "goneSettled", checkout: "none" });
  assert.deepEqual(rows.get("goneOpen"), {
    id: "goneOpen",
    state: "open",
    settled: false,
    resumable: true,
    retry: false,
    path: goneOpen,
    branch: "refs/heads/topic",
  });
  assert.deepEqual(rows.get("eaccesSettled"), { ...done, id: "eaccesSettled" });
  for (const row of result.sessions) assert.equal("checkout_pin" in row, false, row.id);
});

void test("stale closed rows before a live linked checkout birth floor emit checkout none", async (t) => {
  const { writer, linked, input } = fixture(t);
  writer.exec(`ALTER TABLE ${prefix}threads ADD COLUMN updated_at`);
  const insert = writer.prepare(
    `INSERT INTO ${prefix}threads(thread_id, project_id, archived_at, deleted_at, updated_at, payload_json, title) VALUES (?, 'repo', ?, NULL, ?, ?, 'private')`,
  );
  // Create .git in a later millisecond so max(target.birthtimeNs, git.birthtimeNs) uses .git.
  const dirBirthMs = Number(lstatSync(linked, { bigint: true }).birthtimeNs / 1_000_000n);
  const gitPath = join(linked, ".git");
  const deadline = performance.now() + 500;
  let gitBirthMs = dirBirthMs;
  while (performance.now() < deadline) {
    writeFileSync(gitPath, "gitdir: /nonexistent\n");
    gitBirthMs = Number(lstatSync(gitPath, { bigint: true }).birthtimeNs / 1_000_000n);
    if (gitBirthMs > dirBirthMs) break;
    unlinkSync(gitPath);
  }
  assert.ok(gitBirthMs > dirBirthMs, "Expected .git birthtimeNs to exceed directory birthtimeNs.");
  const between = new Date(dirBirthMs).toISOString();
  const after = new Date(Math.max(Date.now(), gitBirthMs)).toISOString();
  const payload = (settledAt: string | null, extra: object = {}) =>
    JSON.stringify({ worktreePath: linked, branch: "topic", settledAt, ...extra });

  insert.run("stale", null, after, payload(old));
  insert.run("staleEmptyDirReuse", null, after, payload(between));
  insert.run("staleByArchivedCol", old, after, payload(after));
  insert.run("staleByArchivedJson", null, after, payload(after, { archivedAt: old }));
  insert.run("current", null, after, payload(after));
  insert.run("openStale", null, after, payload(null));

  const result = await t3Sessions.read({ ...input, now: Date.now() });
  assert.equal(result.complete, true);
  const rows = new Map(result.sessions.map((row) => [row.id, row]));
  for (const id of ["stale", "staleEmptyDirReuse"]) {
    assert.deepEqual(
      rows.get(id),
      {
        id,
        state: "completed",
        settled: true,
        resumable: false,
        retry: false,
        checkout: "none",
      },
      id,
    );
  }
  for (const id of ["staleByArchivedCol", "staleByArchivedJson"]) {
    assert.deepEqual(
      rows.get(id),
      {
        id,
        state: "closed",
        settled: true,
        resumable: false,
        retry: false,
        checkout: "none",
      },
      id,
    );
  }
  assert.deepEqual(rows.get("current"), {
    id: "current",
    state: "completed",
    settled: true,
    resumable: false,
    retry: false,
    path: linked,
    branch: "refs/heads/topic",
  });
  assert.deepEqual(rows.get("openStale"), {
    id: "openStale",
    state: "open",
    settled: false,
    resumable: true,
    retry: false,
    path: linked,
    branch: "refs/heads/topic",
  });
  for (const row of result.sessions) assert.equal("checkout_pin" in row, false, row.id);

  // Unreadable .git on a live linked checkout referenced by a settled row fails closed.
  if (process.getuid?.() !== 0) {
    chmodSync(linked, 0);
    try {
      const failed = await t3Sessions.read({ ...input, now: Date.now() });
      assert.equal(failed.complete, false);
      assert.deepEqual(failed.sessions, []);
    } finally {
      chmodSync(linked, 0o700);
    }
  }
});

void test("SessionRecord restricts checkout_pin to locator rows", () => {
  const base = {
    id: "s1",
    state: "completed" as const,
    settled: true,
    resumable: false,
    retry: false,
  };
  const pin: SessionCheckoutPin = {
    target: { dev: "1", ino: "2", birthtime_ns: "3" },
    git_file: { dev: "1", ino: "4", birthtime_ns: "5" },
  };
  const validRecords: SessionRecord[] = [
    { ...base, checkout: "none" },
    { ...base },
    { ...base, branch: "refs/heads/topic" },
    { ...base, pr: { forge: "github", repo: "example/repo", id: 1 } },
    { ...base, path: "/worktree" },
    { ...base, path: "/worktree", checkout_pin: pin },
    { ...base, admin_dir: "/repo/.git/worktrees/w", checkout_pin: pin },
    { ...base, path: "/worktree", admin_dir: "/repo/.git/worktrees/w", checkout_pin: pin },
  ];
  assert.equal(validRecords.length, 8);
  // @ts-expect-error -- checkout_pin requires path or admin_dir
  const _pinNoLocator: SessionRecord = { ...base, checkout_pin: pin };
  // @ts-expect-error -- checkout_pin cannot appear with branch only
  const _pinBranchOnly: SessionRecord = { ...base, branch: "refs/heads/topic", checkout_pin: pin };
  // @ts-expect-error -- checkout_pin cannot appear with pr only
  const _pinPrOnly: SessionRecord = {
    ...base,
    pr: { forge: "github", repo: "example/repo", id: 1 },
    checkout_pin: pin,
  };
  // @ts-expect-error -- checkout_pin cannot appear with checkout: "none"
  const _pinWithNone: SessionRecord = { ...base, checkout: "none", checkout_pin: pin };
  assert.equal([_pinNoLocator, _pinBranchOnly, _pinPrOnly, _pinWithNone].length, 4);
});

void test("checkoutBirthFloorMs rejects zero birthtimeNs and non-matching kinds", () => {
  const dir = { status: "present" as const, kind: "dir" as const, dev: "1", ino: "2" };
  const file = { status: "present" as const, kind: "file" as const, dev: "1", ino: "3" };
  assert.equal(
    checkoutBirthFloorMs({ ...dir, birthtimeNs: "0" }, { ...file, birthtimeNs: "5000000" }),
    undefined,
  );
  assert.equal(
    checkoutBirthFloorMs({ ...dir, birthtimeNs: "5000000" }, { ...file, birthtimeNs: "0" }),
    undefined,
  );
  assert.equal(
    checkoutBirthFloorMs({ ...dir, birthtimeNs: "0" }, { ...file, birthtimeNs: "0" }),
    undefined,
  );
  assert.equal(
    checkoutBirthFloorMs(
      { ...dir, kind: "symlink", birthtimeNs: "5000000" },
      { ...file, birthtimeNs: "6000000" },
    ),
    undefined,
  );
  assert.equal(
    checkoutBirthFloorMs(
      { ...dir, birthtimeNs: "5000000" },
      { ...file, kind: "dir", birthtimeNs: "6000000" },
    ),
    undefined,
  );
  assert.equal(
    checkoutBirthFloorMs({ status: "missing" }, { ...file, birthtimeNs: "6000000" }),
    undefined,
  );
  assert.equal(
    checkoutBirthFloorMs({ ...dir, birthtimeNs: "10000000" }, { ...file, birthtimeNs: "12999999" }),
    12,
  );
  assert.equal(
    checkoutBirthFloorMs({ ...dir, birthtimeNs: "15999999" }, { ...file, birthtimeNs: "12000000" }),
    15,
  );
});

void test("invalid closing ISO timestamps are ignored rather than causing false stale exclusions", async (t) => {
  const { writer, linked, input } = fixture(t);
  writeFileSync(join(linked, ".git"), "gitdir: /nonexistent\n");
  const after = new Date(
    Math.max(
      Date.now(),
      Number(lstatSync(join(linked, ".git"), { bigint: true }).birthtimeNs / 1_000_000n),
    ),
  ).toISOString();
  const insert = writer.prepare(
    `INSERT INTO ${prefix}threads VALUES (?, 'repo', ?, ?, ?, 'private')`,
  );
  const payload = (extra: object) =>
    JSON.stringify({ worktreePath: linked, branch: "topic", ...extra });

  // Only invalid timestamps: effectiveClosedMs is undefined -> keep path (fail-closed).
  insert.run(
    "onlyInvalid",
    "closed",
    "2025-02-30T00:00:00.000Z",
    payload({
      settledAt: "not-a-timestamp",
      archivedAt: "2025-01-01T00:00:00Z",
      deletedAt: "2025-01-01 00:00:00.000Z",
    }),
  );
  // Invalid settledAt plus valid old archived_at -> valid old timestamp still marks stale.
  insert.run("invalidSettledValidOldArchive", old, null, payload({ settledAt: "bad-date" }));
  // Valid current settledAt plus invalid deleted_at -> invalid value ignored, keeps path.
  insert.run(
    "validCurrentInvalidDelete",
    null,
    "2025-02-30T00:00:00.000Z",
    payload({ settledAt: after }),
  );

  const result = await t3Sessions.read({ ...input, now: Date.now() });
  assert.equal(result.complete, true);
  const rows = new Map(result.sessions.map((row) => [row.id, row]));
  assert.deepEqual(rows.get("onlyInvalid"), {
    id: "onlyInvalid",
    state: "closed",
    settled: true,
    resumable: false,
    retry: false,
    path: linked,
    branch: "refs/heads/topic",
  });
  assert.deepEqual(rows.get("invalidSettledValidOldArchive"), {
    id: "invalidSettledValidOldArchive",
    state: "closed",
    settled: true,
    resumable: false,
    retry: false,
    checkout: "none",
  });
  assert.deepEqual(rows.get("validCurrentInvalidDelete"), {
    id: "validCurrentInvalidDelete",
    state: "closed",
    settled: true,
    resumable: false,
    retry: false,
    path: linked,
    branch: "refs/heads/topic",
  });
});
