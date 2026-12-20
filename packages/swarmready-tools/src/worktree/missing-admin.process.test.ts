import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, {
  chmodSync,
  existsSync,
  readdirSync,
  cpSync,
  readlinkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { suite, test, type TestContext } from "node:test";

import { computeSetDigest } from "../shared/evidence-set.ts";
import { execFileSync, fixtureConcurrency } from "../test/worktree-process.ts";
import { createLinuxAdmissionProvider } from "./admission.ts";
import { reasonExit } from "./contract.ts";
import type { ProofPolicy } from "./export-proof.ts";
import type { Observation } from "./forge.ts";
import { runtimeProgram } from "./git-program.ts";
import { inventory } from "./inventory.ts";
import { dispatchRecordPath, terminalRecordPath } from "./journal.ts";
import { createSetupOwnerReceipt, writeSetupOwnerReceipt } from "./owner-receipt.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";
import { validateRecoveryRecord } from "./recovery-record.ts";
import { computeClosePlanSha256 } from "./release-hook.ts";
import { executeRetire, parseRetireArgs } from "./retire-run.ts";
import { retireEnvironment } from "./retire.ts";

function snapshot(target: string) {
  return readdirSync(target, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const path = join(target, name),
        st = lstatSync(path);
      return [
        name,
        st.ino,
        st.mode,
        st.isSymbolicLink() ? readlinkSync(path) : st.isFile() ? readFileSync(path) : null,
      ];
    });
}

function fixture(t: TestContext, variant = "attached") {
  const root = mkdtempSync(
    join(
      process.env.XDG_STATE_HOME?.startsWith("/tmp") === false
        ? process.env.XDG_STATE_HOME
        : homedir(),
      "w8-retire-",
    ),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo"),
    target = join(root, "linked"),
    common = join(repo, ".git"),
    outside = join(root, "outside");
  const lockDir = join(root, "locks"),
    journalDir = join(root, "journal"),
    userConfigPath = join(root, "user.json");
  for (const dir of [repo, lockDir, journalDir, outside]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(userConfigPath, JSON.stringify({ retire: "auto", autoRetireEnabled: true }), {
    mode: 0o600,
  });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    })
      .toString()
      .trim();
  git(repo, "init", "-b", "main");
  mkdirSync(join(repo, "dir"));
  writeFileSync(join(repo, "dir/file"), "hello");
  writeFileSync(join(repo, "exec"), "run", { mode: 0o755 });
  writeFileSync(join(repo, ".gitignore"), "*.tmp\n.env\ncache/\n");
  writeFileSync(join(repo, ".gitattributes"), "lines text eol=crlf\n");
  writeFileSync(join(repo, "lines"), "hello\n");
  symlinkSync("dir/file", join(repo, "link"));
  git(repo, "add", ".");
  git(
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-m",
    "initial",
  );
  const head = git(repo, "rev-parse", "HEAD");
  const remote = join(root, "remote.git");
  git(repo, "init", "--bare", remote);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "origin", "main");
  git(
    repo,
    "worktree",
    "add",
    ...(variant === "detached" ? ["--detach"] : ["-b", "topic"]),
    target,
  );
  const admin = git(target, "rev-parse", "--absolute-git-dir");
  const file = (name: string) => join(target, name);

  if (variant === "sparse") git(target, "sparse-checkout", "set", "--cone", "other");
  if (variant === "pruned") {
    mkdirSync(file("cache"));
    writeFileSync(file("cache/child"), "data");
  }
  writeFileSync(file(".env"), "private-value");
  writeFileSync(file("file.tmp"), "tmp");
  writeFileSync(join(outside, "keep"), "untouched");
  symlinkSync(outside, file("link.tmp"));
  // Force Step 6.2 off the clean stat fast path.
  writeFileSync(file("lines"), "hello\r\n");
  const admission = createLinuxAdmissionProvider({ lockDir });
  const fault = { process: false, container: false, mount: "", lateLock: false };
  const processMount = createLinuxProcessMountProvider({
    processSource: () =>
      fault.container
        ? {
            paths: [],
            complete: true,
            match: () => ({
              active: false,
              exposed: true,
              container: true,
              containerMounts: [
                {
                  id: "c1",
                  names: ["metrics"],
                  image: "https://token@localhost/img:v1",
                  source: "/",
                  destination: "/host",
                  mode: "rw",
                },
              ],
            }),
          }
        : fault.process
          ? [target]
          : [],
    readMountinfo: () => readFileSync("/proc/self/mountinfo", "latin1") + fault.mount,
  });
  const dispatch = dispatchRecordPath(journalDir, Buffer.from(common), Buffer.from(target));
  const completed = terminalRecordPath(
    journalDir,
    Buffer.from(common),
    Buffer.from(target),
    "completed",
  );
  const recovery = () => {
    const name = readdirSync(journalDir, { recursive: true, encoding: "utf8" }).find((n) =>
      basename(n).startsWith("recovery-"),
    );
    assert.ok(name !== undefined);
    return join(journalDir, name);
  };
  let committedAtRelease = false;
  const release = admission.release.bind(admission);
  admission.release = async (hold) => {
    if (existsSync(completed) && !existsSync(dispatch) && (await admission.verifyHeld(hold)))
      committedAtRelease = true;
    await release(hold);
  };
  const loseLock = () => {
    const name = readdirSync(lockDir)[0];
    assert.ok(name !== undefined);
    unlinkSync(join(lockDir, name));
  };
  const verify = admission.verifyHeld.bind(admission);
  let checks = 0;
  admission.verifyHeld = async (hold) => {
    if (fault.lateLock && ++checks === 3) loseLock();
    return verify(hold);
  };
  const now = () => Date.now() + 10000;

  const observation: Observation = {
    complete: true,
    observedAt: now(),
    expiresAt: now() + 60000,
    upstream: "present",
    pulls: [
      {
        number: 1,
        repository: "owner/repo",
        branch: "topic",
        state: "merged",
        head,
        labels: [],
        labelsComplete: true,
      },
    ],
  };
  let retained = true;
  const proof: ProofPolicy = {
    repo: "owner/repo",
    root: outside,
    now,
    neededUntil: now() + 600000,
    store: {
      findRefs: async (query) =>
        query.path === "report.tmp" && query.worktree === target && query.sha256 !== undefined
          ? [{ version: 1, repo: "owner/repo", runId: "run", path: "report", sha256: query.sha256 }]
          : [],
      verifyRef: async (ref) => ({
        ok: true,
        ref,
        bytes: 3,
        retention: {
          pins: retained ? [{ pinId: "keep", expiresAt: null }] : [],
          changeRequest: null,
          earliestPruneAt: null,
        },
      }),
    },
  };
  if (variant !== "intact") writeFileSync(file("report.tmp"), "abc");
  const parsed = parseRetireArgs(
    [
      "--repo-dir",
      repo,
      "--path",
      target,
      "--ownership",
      "none",
      "--default-branch",
      "main",
      "--min-idle-hours",
      "0",
      "--trusted-remote",
      "origin=" + remote,
      "--user-config",
      userConfigPath,
      "--ignored-disposable",
      "file.tmp",
      "--ignored-disposable",
      "link.tmp",
      "--ignored-disposable",
      "cache/*",
      "--ignored-copied-config",
      ".env",
      "--ignored-evidence",
      "report.tmp",
      "--classify-command",
      "echo classify",
      "--export-command",
      "echo export",
    ],
    repo,
  );
  parsed.options.proof = proof;
  if (variant === "auto") Object.assign(parsed, { mode: "auto" });
  if (variant === "owner") {
    parsed.options.ownership = join(root, "ownership");
    writeFileSync(
      parsed.options.ownership,
      JSON.stringify({
        repo: "owner/repo",
        requiredSources: ["plan"],
        maxAgeMs: 60000,
        file: join(root, "claims"),
      }),
    );
  }
  const claims = (active: boolean) =>
    writeFileSync(
      join(root, "claims"),
      JSON.stringify({
        repo: "owner/repo",
        complete: true,
        sources: [{ id: "plan", status: "ok" }],
        observed_at: new Date(now()).toISOString(),
        valid_until: new Date(Date.now() + 50000).toISOString(),
        claims: active ? [{ state: "active", owner_ref: "fixture", path: target }] : [],
      }),
    );
  claims(false);
  const plan = {
    ownerTarget: target,
    steps: [
      {
        id: "release",
        ownerTarget: target,
        program: runtimeProgram(),
        args: ["-e", "process.exit(0)"],
        cwd: repo,
      },
    ],
  };
  let releases = 0,
    spawns = 0,
    sealed = false;
  let before: ReturnType<typeof snapshot> | undefined;
  const request = {
    parsed,
    json: true,
    env: {
      ...retireEnvironment(),
      cwd: repo,
      env: { ...process.env, XDG_STATE_HOME: root, XDG_CONFIG_HOME: root },
    },
  };
  const run = async (change = () => {}, repair = "echo repair") => {
    const result = await executeRetire({
      ...request,
      overrides: {
        now,
        admission,
        lockDir,
        journalDir,
        processMount,
        recoveryCommand: repair,
        onAfterRelease: () => claims(false),
        forge: {
          repository: "owner/repo",
          maxAgeMs: 60000,
          now,
          lookup: () => ({ ...observation, observedAt: now() }),
        },
        releaseByTarget: new Map([
          [
            target,
            {
              plan,
              expectedPlanSha256: computeClosePlanSha256(plan),
              onStepStart: () => {
                releases++;
              },
            },
          ],
        ]),
        onBeforeRemove: () => {
          sealed = true;
          assert.doesNotMatch(readFileSync(recovery(), "utf8"), /private-value/u);
          if (variant !== "intact") rmSync(admin, { recursive: true });
          change();
          before = snapshot(target);
        },
        onRemoveEvent: (event) => {
          if (event === "mutator:spawn") spawns++;
        },
      },
    });
    const [row] = result.rows;
    assert.ok(row);
    assert.doesNotMatch(JSON.stringify(result), /private-value/u);
    return row;
  };
  return {
    run,
    dispatch,
    completed,
    committed: () => committedAtRelease,
    recovery,
    before: () => before,
    fault,
    loseLock,
    claims,
    remote,
    target,
    admin,
    common,
    repo,
    root,
    git,
    file,
    outside,
    lockDir,
    journalDir,
    userConfigPath,
    parsed,
    observation,
    revoke: () => {
      retained = false;
    },
    counts: () => ({ releases, spawns, sealed }),
  };
}
void suite("missing Git admin retirement fixtures", { concurrency: fixtureConcurrency }, () => {
  for (const variant of ["attached", "detached", "intact", "sparse"]) {
    void test("WL-missing-git-admin P2-01/02/03/16 retires " + variant, async (t) => {
      const f = fixture(t, variant);
      const row = await f.run();
      assert.equal(row.reason, "retired", JSON.stringify(row));
      assert.equal(reasonExit(row.reason, row.mutated), 0);
      assert.ok(f.committed());
      assert.ok(f.git(f.repo, "worktree", "list").includes(f.repo));
      assert.deepEqual(f.counts(), {
        releases: 1,
        spawns: variant === "intact" ? 1 : 0,
        sealed: true,
      });
      assert.throws(() => lstatSync(f.target), { code: "ENOENT" });
      assert.equal(readFileSync(join(f.outside, "keep"), "utf8"), "untouched");
      if (variant !== "detached") f.git(f.repo, "show-ref", "--verify", "refs/heads/topic");
    });
  }

  type Fixture = ReturnType<typeof fixture>;
  function rejection(name: string, change: (f: Fixture) => void, variant = "attached") {
    void test("WL-missing-git-admin " + name, async (t) => {
      const f = fixture(t, variant);
      const row = await f.run(() => change(f));
      assert.equal(row.reason, "recovery-required", JSON.stringify(row));
      assert.equal(row.verdict, "keep");
      assert.equal(reasonExit(row.reason, row.mutated), 1);
      if (f.fault.container) {
        assert.match(row.next, /^echo repair # .*c1.*\[redacted\].*"rw"/u);
        assert.doesNotMatch(row.next, /token/u);
      } else assert.equal(row.next, "echo repair");
      assert.deepEqual(f.counts(), { releases: 1, spawns: 0, sealed: true });
      assert.deepEqual(snapshot(f.target), f.before());
      assert.ok(existsSync(f.dispatch) && !existsSync(f.completed));
      assert.equal(readFileSync(join(f.outside, "keep"), "utf8"), "untouched");
    });
  }
  for (const name of ["new.tmp", "untracked"])
    rejection((name === "new.tmp" ? "P2-04 " : "P2-05 ") + name, (f) =>
      writeFileSync(f.file(name), "added"),
    );
  for (const name of ["empty", "empty.tmp"])
    rejection("P2-06 " + name, (f) => mkdirSync(f.file(name)));
  for (const text of ["HELLO", "longer"])
    rejection("P2-07 " + text, (f) => writeFileSync(f.file("dir/file"), text));
  rejection("P2-08 deleted", (f) => unlinkSync(f.file("dir/file")));
  rejection("P2-09 executable", (f) => chmodSync(f.file("dir/file"), 0o755));
  rejection("P2-09 regular", (f) => chmodSync(f.file("exec"), 0o644));
  for (const kind of ["symlink", "directory", "fifo"])
    rejection("P2-10 " + kind, (f) => {
      const path = f.file("dir/file");
      unlinkSync(path);
      if (kind === "symlink") symlinkSync(f.outside, path);
      else if (kind === "directory") mkdirSync(path);
      else execFileSync("mkfifo", [path]);
    });
  for (const kind of ["edit", "delete", "symlink"])
    rejection("P2-11 pointer " + kind, (f) => {
      const path = f.file(".git");
      if (kind === "edit") writeFileSync(path, "gitdir: elsewhere");
      else {
        unlinkSync(path);
        if (kind === "symlink") symlinkSync(f.outside, path);
      }
    });
  rejection("P2-13 lost lock", (f) => f.loseLock());
  rejection("P2-13 lost final lock", (f) => {
    f.fault.lateLock = true;
  });
  for (const key of [
    "missing",
    "corrupt",
    "symlink",
    "attemptId",
    "headOid",
    "checksAttested",
    "admissionHoldId",
  ])
    rejection("P2-14 " + key, (f) => {
      const path = f.recovery();
      if (key === "missing") unlinkSync(path);
      else if (key === "corrupt") writeFileSync(path, "{");
      else if (key === "symlink") {
        renameSync(path, path + ".old");
        symlinkSync(path + ".old", path);
      } else {
        const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
        record[key] =
          key === "headOid" ? "0".repeat(40) : key === "attemptId" ? "changed" : undefined;
        writeFileSync(path, JSON.stringify(record));
      }
    });
  rejection("P2-15 pruned", () => {}, "pruned");
  rejection(
    "P2-16 materialized",
    (f) => {
      mkdirSync(f.file("dir"));
      writeFileSync(f.file("dir/file"), "hello");
    },
    "sparse",
  );
  rejection("P2-17 ignored size", (f) => writeFileSync(f.file("file.tmp"), "changed"));
  rejection("P2-17 ignored mtime", (f) => utimesSync(f.file("file.tmp"), 1, 1));
  rejection("P2-17 ignored policy", (f) => f.parsed.options.ignored?.disposable?.push(".env"));
  rejection("P2-18 reopened", (f) =>
    Object.assign(f.observation.pulls[0] ?? {}, { state: "open" }),
  );
  rejection(
    "P2-18 remote tip deleted",
    (f) => f.git(f.remote, "update-ref", "-d", "refs/heads/main"),
    "detached",
  );
  rejection("P2-18 protected", (f) => f.parsed.options.refs.push("refs/heads/topic"));
  rejection(
    "P2-18 disabled",
    (f) =>
      writeFileSync(
        f.userConfigPath,
        JSON.stringify({ retire: "advise", autoRetireEnabled: false }),
      ),
    "auto",
  );
  rejection(
    "P2-18 label",
    (f) => {
      Object.assign(f.observation.pulls[0] ?? {}, { labels: ["hold"] });
      writeFileSync(
        f.userConfigPath,
        JSON.stringify({ retire: "auto", autoRetireEnabled: true, optOutLabels: ["hold"] }),
      );
    },
    "auto",
  );
  rejection("P2-19 owner", (f) => f.claims(true), "owner");
  rejection("P2-19 recent", (f) => {
    const date = new Date(Date.now() + 60000);
    utimesSync(f.file("exec"), date, date);
  });
  rejection("P2-19 nested", (f) => mkdirSync(f.file("dir/.git")));
  rejection("P2-19 revoked", (f) => f.revoke());
  rejection("P2-20 process", (f) => {
    f.fault.process = true;
  });
  rejection("P2-20 container", (f) => {
    f.fault.container = true;
  });
  for (const path of ["dir", "/proc/self/fd"])
    rejection("P2-20 mount " + path, (f) => {
      f.fault.mount =
        "999999 1 8:1 / " + (path === "dir" ? f.file(path) : path) + " rw - ext4 /dev/fixture rw\n";
    });
  rejection("P2-21 swapped", (f) => {
    renameSync(f.target, f.target + ".old");
    cpSync(f.target + ".old", f.target, { recursive: true, verbatimSymlinks: true });
  });

  void test("WL-missing-git-admin P2-12 retry keeps unchanged checkout under new admission", async (t) => {
    const f = fixture(t);
    const first = await f.run(() => {
      f.fault.process = true;
    });
    assert.equal(first.reason, "recovery-required");
    f.fault.process = false;
    const retry = await f.run();
    assert.equal(retry.reason, "recovery-required");
    assert.equal(retry.next, "echo repair");
    assert.equal(reasonExit(retry.reason, retry.mutated), 1);
    assert.deepEqual(snapshot(f.target), f.before());
    assert.equal(f.counts().releases, 1);
  });
});

void test("WL-missing-git-admin P2-22 partial unlink retains dispatch for inventory", async (t) => {
  const f = fixture(t);
  let calls = 0;
  const original = fs.unlinkSync;
  const hook = t.mock.method(fs, "unlinkSync", (path: fs.PathLike) => {
    if (String(path).startsWith("/proc/self/fd/") && ++calls === 2) throw new Error("partial");
    original(path);
  });
  try {
    const row = await f.run(() => syncBuiltinESMExports());
    assert.equal(row.reason, "remove-failed", JSON.stringify(row));
    assert.equal(reasonExit(row.reason, row.mutated), 1);
    assert.equal(row.next, "echo repair");
    assert.equal(calls, 2);
    assert.ok(existsSync(f.dispatch) && !existsSync(f.completed));
    assert.ok(existsSync(f.target));
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  const rows = await inventory({
    ...f.parsed.options,
    journalDir: f.journalDir,
    lockDir: f.lockDir,
  });
  assert.ok(rows.some((r) => r.reason === "recovery-required" && r.path === f.target));
});

void suite("missing Git admin retirement receipts", { concurrency: fixtureConcurrency }, () => {
  void test("WL-missing-git-admin registration-missing hints only for the recorded checkout", async (t) => {
    const f = fixture(t);
    const st = lstatSync(f.target, { bigint: true });
    const created = createSetupOwnerReceipt({
      projectId: "fixture",
      repoCommon: f.common,
      canonicalTarget: f.target,
      canonicalAdmin: f.admin,
      targetPin: { dev: String(st.dev), ino: String(st.ino), birthtimeNs: String(st.birthtimeNs) },
    });
    assert.ok(created.ok);
    rmSync(f.admin, { recursive: true });
    const plain = await f.run();
    assert.equal(plain.reason, "registration-missing");
    assert.match(plain.next, /worktree list/u);
    assert.ok(writeSetupOwnerReceipt({ journalRoot: f.journalDir, receipt: created.receipt }).ok);
    const before = snapshot(f.journalDir);
    const hint = await f.run();
    assert.equal(hint.reason, "registration-missing");
    assert.match(hint.next, /worktree recover --config FILE --target/u);
    assert.ok(hint.next.includes(f.target));
    assert.deepEqual(snapshot(f.journalDir), before);
    assert.equal(f.counts().releases, 0);
  });

  void test("WL-missing-git-admin unsafe repair falls back to inspection", async (t) => {
    const f = fixture(t);
    const row = await f.run(() => f.revoke(), "echo https://token:private@localhost/\u001b[31m\n");
    assert.equal(row.reason, "recovery-required");
    assert.match(row.next, /worktree list/u);
    assert.doesNotMatch(row.next, /private|\p{Cc}/u);
  });

  void test("WL-missing-git-admin P2-14 rejects reserved normalized blob keys in a sealed record", async (t) => {
    const f = fixture(t);
    const row = await f.run(() => {
      const path = f.recovery();
      const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      assert.ok(validateRecoveryRecord(record).ok);
      for (const key of ["__proto__", "constructor", "prototype"]) {
        record.normalizedBlobs = { [key]: "a".repeat(64) };
        assert.equal(validateRecoveryRecord(record).ok, false);
      }
      writeFileSync(path, JSON.stringify(record));
    });
    assert.equal(row.reason, "recovery-required");
    assert.equal(row.next, "echo repair");
    assert.deepEqual(snapshot(f.target), f.before());
  });
});

void test("WL-missing-git-admin P2-20 child device changes at removal preflight", async (t) => {
  const f = fixture(t);
  const original = fs.lstatSync;
  let visits = 0;
  const stat = t.mock.method(fs, "lstatSync", (path: fs.PathLike, options?: fs.StatOptions) => {
    const value = original(path, options);
    if (
      typeof path === "string" &&
      path.startsWith("/proc/self/fd/") &&
      path.endsWith("/exec") &&
      ++visits === 3 &&
      value !== undefined &&
      typeof value.dev === "bigint"
    )
      value.dev += 1n;
    return value;
  });
  try {
    const row = await f.run(() => syncBuiltinESMExports());
    assert.equal(visits, 3);
    assert.equal(row.reason, "recovery-required");
    assert.equal(row.next, "echo repair");
    assert.equal(reasonExit(row.reason, row.mutated), 1);
    assert.deepEqual(snapshot(f.target), f.before());
  } finally {
    stat.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const scenario of [
  "valid",
  "seal-unpin",
  "recovery-unpin",
  "seal-mutation",
  "changed-proof",
]) {
  void test(
    "WL-evidence-export-proof rechecks the complete set through missing-admin recovery " + scenario,
    async (t) => {
      const f = fixture(t);
      const policy = f.parsed.options.proof;
      assert.ok(policy);
      policy.mode = "set";
      policy.set = { requireChangeRequestLink: true };
      const member = {
        path: "report.tmp",
        sourcePath: "report.tmp",
        bytes: 3,
        kind: "file" as const,
        sha256: createHash("sha256").update("abc").digest("hex"),
      };
      const setDigest = computeSetDigest([member]);
      assert.ok(setDigest !== undefined);
      let calls = 0;
      let changed = false;
      let pinned = true;
      policy.store.verifyRef = async () => assert.fail("set proof downgraded");
      policy.store.verifyRun = async (runId, options) => {
        assert.equal(options?.requireChangeRequestLink, true);
        calls++;
        if (calls === 2 && scenario === "seal-mutation") writeFileSync(f.file("report.tmp"), "xyz");
        if (calls === 3 && scenario === "seal-unpin") pinned = false;
        if (changed) member.sha256 = createHash("sha256").update("xyz").digest("hex");
        const current = computeSetDigest([member]);
        assert.ok(current !== undefined);
        return {
          ok: true,
          version: 1,
          repo: policy.repo,
          runId,
          producer: "test",
          source: { worktree: f.target, branch: null, headSha: null, initialChangeRequest: "pr-1" },
          summary: { fileCount: 1, logicalBytes: 3 },
          setDigest: current,
          sourceSetDigest: current,
          members: [member],
          retention: {
            pins: pinned ? [{ pinId: "keep", expiresAt: null }] : [],
            changeRequest: null,
            earliestPruneAt: null,
          },
          linksVerified: true,
          sensitivityVerified: true,
          sensitivityOverrideApproved: false,
        };
      };
      const row = await f.run(() => {
        assert.ok(readFileSync(f.recovery(), "utf8").includes("set:v1:" + setDigest + ":run"));
        if (scenario === "recovery-unpin") pinned = false;
        if (scenario === "changed-proof") {
          // Simulate changed bytes with unchanged metadata and a fresh matching export.
          // Only the recorded digest can distinguish the two successful proofs.
          const read = fs.readSync;
          const hook = t.mock.method(fs, "readSync", (...args: Parameters<typeof read>) => {
            const n = read(...args);
            const buffer = args[1];
            if (n === 3 && Buffer.isBuffer(buffer) && buffer.subarray(0, 3).toString() === "abc") {
              buffer.write("xyz");
              changed = true;
            }
            return n;
          });
          syncBuiltinESMExports();
          t.after(() => {
            hook.mock.restore();
            syncBuiltinESMExports();
          });
        }
      });
      if (scenario === "changed-proof") assert.equal(changed, true);
      if (scenario === "valid" || scenario === "recovery-unpin" || scenario === "changed-proof") {
        assert.equal(
          row.reason,
          scenario === "valid" ? "retired" : "recovery-required",
          JSON.stringify({ row, calls }),
        );
        assert.ok(calls >= 4);
      } else {
        assert.equal(row.verdict, "keep", JSON.stringify({ row, calls }));
        assert.equal(f.counts().sealed, false);
        assert.ok(calls >= 2);
      }
    },
  );
}
