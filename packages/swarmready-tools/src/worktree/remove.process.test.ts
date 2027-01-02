import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { shellQuote } from "../shared/output.ts";
import {
  childProcess,
  execFileSync,
  restoreGitTemplate,
  testGitPath,
} from "../test/worktree-process.ts";
import {
  adminAdmissionKey,
  createLinuxAdmissionProvider,
  pathAdmissionKey,
  probeAdmissionHeld,
} from "./admission.ts";
import { advisoryCachePath, readAdvisoryCache } from "./advisory.ts";
import { gitProgram, nodeProgram, requireProgram, withGitSelection } from "./git-program.ts";
import {
  groupHasLiveMembers,
  pinnedGitEnvironment,
  pinnedGitSettings,
  superviseMutator,
} from "./git.ts";
import {
  createDispatchRecord,
  dispatchRecordPath,
  readDispatchRecord,
  readTerminalRecord,
  terminalRecordPath,
  utf8PathBytes,
  writeDispatchRecord,
} from "./journal.ts";
import { isTmpPath } from "./lock-dir.ts";
import { nestedMountNext } from "./mounts.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";
import { captureCheckoutPins } from "./recovery.ts";
import { removeCandidate } from "./remove.ts";
import type { Step7LaunchPayload } from "./seal.ts";

const baseEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function nonTmpRoot(): string {
  for (const candidate of [
    process.env.XDG_STATE_HOME,
    process.env.RUNNER_TEMP,
    tmpdir(),
    "/var/tmp",
    homedir(),
  ]) {
    if (candidate === undefined || candidate === "") continue;
    try {
      const real = realpathSync(candidate);
      if (!isTmpPath(real)) return real;
    } catch {
      // Try next candidate.
    }
  }
  throw new Error("No writable local directory outside /tmp available for tests.");
}

const repoTemplate = { commit: { message: "init", files: { "tracked.txt": "hello world\n" } } };

function makeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(nonTmpRoot(), "w6s5-remove-")));
  t.after(() => {
    const restore = (p: string) => {
      try {
        const st = lstatSync(p);
        if (st.isDirectory()) {
          chmodSync(p, 0o700);
          for (const name of readdirSync(p)) restore(join(p, name));
        }
      } catch {
        // Ignore cleanup errors.
      }
    };
    restore(root);
    rmSync(root, { recursive: true, force: true });
  });
  const repo = join(root, "repo");
  const lockDir = join(root, "locks");
  const journalDir = join(root, "journal");
  mkdirSync(lockDir, { mode: 0o700 });
  mkdirSync(journalDir, { mode: 0o700 });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: baseEnv, stdio: ["ignore", "pipe", "pipe"] })
      .toString()
      .trim();

  restoreGitTemplate(repo, repoTemplate);

  const common = realpathSync(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  const head = git(repo, "rev-parse", "HEAD");
  return { root, repo, common, head, lockDir, journalDir, git };
}

function makePayloadAndDispatch(params: {
  common: string;
  target: string;
  admin: string;
  head: string;
  branch: string | null;
  pins: {
    target: { dev: string; ino: string; birthtimeNs: string };
    gitFile: { dev: string; ino: string; birthtimeNs: string };
    admin: { dev: string; ino: string; birthtimeNs: string };
  };
  lockFds: readonly number[];
  lockFiles: readonly string[];
  journalDir: string;
  overrides?: readonly string[];
  generation?: string;
}) {
  const dispatch = createDispatchRecord({
    commonBytes: utf8PathBytes(params.common),
    canonicalTargetBytes: utf8PathBytes(params.target),
    rawTargetBytes: utf8PathBytes(params.target),
    canonicalAdminBytes: utf8PathBytes(params.admin),
    branch: params.branch,
    headOid: params.head,
    pins: params.pins,
    lockFiles: params.lockFiles,
    ...(params.generation === undefined ? {} : { generation: params.generation }),
  });
  const written = writeDispatchRecord(params.journalDir, dispatch);
  assert.equal(written.ok, true);
  const payload: Step7LaunchPayload = {
    cwd: params.common,
    argv: [
      ...pinnedGitSettings,
      ...(params.overrides ?? []),
      "-C",
      params.common,
      "--git-dir=" + params.common,
      "worktree",
      "remove",
      "--",
      params.target,
    ],
    env: pinnedGitEnvironment(),
    lockFds: params.lockFds,
    canonicalTarget: params.target,
    canonicalAdmin: params.admin,
    headOid: params.head,
    branch: params.branch,
    attemptId: dispatch.attemptId,
  };
  return { payload, dispatch };
}

function makeRealGitWrapper(t: TestContext, dir: string, scriptBody: string) {
  const realGit = execFileSync("which", ["git"], { env: baseEnv }).toString().trim();
  const binDir = join(dir, "fake-bin-" + String(Math.random()).slice(2, 8));
  mkdirSync(binDir, { mode: 0o700 });
  const wrapper = join(binDir, "git");
  writeFileSync(wrapper, `#!/bin/sh\nREAL_GIT=${JSON.stringify(realGit)}\n${scriptBody}\n`, {
    mode: 0o700,
  });
  const oldPath = process.env.PATH;
  t.after(() => {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
  });
  process.env.PATH = binDir + ":" + (oldPath ?? "/usr/bin:/bin");
  return { binDir, wrapper, realGit };
}

const baseMountinfo = [
  "20 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
  "21 20 0:4 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
].join("\n");

// =========================================================================
// 1. #571: portable kill command in killGroups()
// =========================================================================
void test("#571 killGroups prints portable 'kill -s KILL -- -<pgid>' accepted by /bin/sh", async (t) => {
  const root = realpathSync(mkdtempSync(join(nonTmpRoot(), "w6s5-571-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gitUrl = pathToFileURL(join(import.meta.dirname, "git.ts")).href;
  const gitProgramUrl = pathToFileURL(join(import.meta.dirname, "git-program.ts")).href;

  // Trigger killGroups() in a standalone Node process by launching a child under
  // launchObserver + protectTransports(), intercepting SIGKILL with EPERM on exit,
  // and verifying stderr prints "kill -s KILL -- -<pgid>" (never "kill -KILL -- -<pgid>").
  const driver = [
    `import { launchObserver, protectTransports } from ${JSON.stringify(gitUrl)};`,
    `import { nodeProgram } from ${JSON.stringify(gitProgramUrl)};`,
    `const node = nodeProgram();`,
    `if (!node) process.exit(99);`,
    `protectTransports();`,
    `const { child } = launchObserver(node, ["-e", "setInterval(() => {}, 1000);"], "pipe");`,
    `const pid = child.pid;`,
    `const realKill = process.kill.bind(process);`,
    `process.kill = ((target, sig) => {`,
    `  if (target === -pid && sig === "SIGKILL") {`,
    `    const err = new Error("EPERM");`,
    `    err.code = "EPERM";`,
    `    throw err;`,
    `  }`,
    `  return realKill(target, sig);`,
    `});`,
    `process.stdout.write(String(pid) + "\\n");`,
    `process.on("exit", () => { try { realKill(-pid, "SIGKILL"); } catch {} });`,
    `process.exit(0);`,
  ].join("\n");

  const res = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve) => {
      const proc = childProcess.spawn(process.execPath, ["--input-type=module", "-e", driver], {
        cwd: root,
        env: baseEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
      proc.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
      proc.once("exit", (code) => resolve({ code, stdout, stderr }));
    },
  );

  const childPid = Number(res.stdout.trim());
  assert.ok(Number.isInteger(childPid) && childPid > 1, "expected child pid, stderr=" + res.stderr);
  assert.match(res.stderr, new RegExp(`Stop it with: kill -s KILL -- -${childPid}`, "u"));
  assert.doesNotMatch(res.stderr, /kill -KILL -- -/u);

  // Verify /bin/sh actually accepts "kill -s KILL -- -<pgid>" on our own spawned dummy group.
  const dummy = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
    detached: true,
    stdio: "ignore",
  });
  const dummyPid = dummy.pid;
  assert.ok(dummyPid !== undefined && dummyPid > 1);
  t.after(() => {
    try {
      dummy.kill("SIGKILL");
    } catch {
      // Already dead.
    }
  });
  execFileSync("/bin/sh", ["-c", `kill -s KILL -- -${dummyPid}`]);
  const exitSig = await new Promise<NodeJS.Signals | null>((resolve) => {
    dummy.once("exit", (_code, sig) => resolve(sig));
  });
  assert.equal(exitSig, "SIGKILL");
});

// =========================================================================
// 2. F31: zombie & grace handling in groupHasLiveMembers / superviseMutator
// =========================================================================
void test("F31 groupHasLiveMembers ignores Z/X members, detects live non-Z members, and fails closed on unreadable/EPERM", () => {
  const pgid = 42424;
  // Zombie leader (comm with spaces and parentheses) -> NOT live!
  assert.equal(
    groupHasLiveMembers(pgid, {
      platform: "linux",
      kill: () => true,
      readdir: () => ["2", "42424", "self", "99999"],
      readFile: (path) => {
        if (path === "/proc/2/stat") return "2 (kthreadd) S 0 0 0 0 -1 0";
        if (path === "/proc/42424/stat") return "42424 (git (worktree)) Z 1 42424 42424 0 -1 0";
        return "99999 (other) S 1 99999 99999 0 -1 0";
      },
    }),
    false,
  );

  const groupDeps = {
    platform: "linux" as const,
    kill: () => true,
    readdir: () => ["42424", "42425"],
    readFile: (path: string) => {
      if (path === "/proc/42424/stat") return "42424 (git) Z 1 42424 42424 0 -1 0";
      throw new Error("unreadable process");
    },
  };
  assert.equal(
    groupHasLiveMembers(pgid, {
      ...groupDeps,
      processGroup: (pid) => (pid === pgid ? pgid : 123),
    }),
    false,
    "a kernel-confirmed nonmember does not need a readable stat file",
  );
  assert.equal(
    groupHasLiveMembers(pgid, {
      ...groupDeps,
      processGroup: (pid) => (pid === pgid ? pgid : -2),
    }),
    true,
    "uncertain membership still fails closed",
  );

  // Live non-Z member (D-state or S-state) in same pgid -> IS live!
  for (const state of ["D", "S", "R", "T"]) {
    assert.equal(
      groupHasLiveMembers(pgid, {
        platform: "linux",
        kill: () => true,
        readdir: () => ["42424", "42425"],
        readFile: (path) => {
          if (path === "/proc/42424/stat") return "42424 (git) Z 1 42424 42424 0 -1 0";
          return `42425 (child) ${state} 42424 42424 42424 0 -1 0`;
        },
      }),
      true,
      "state " + state + " must be reported live",
    );
  }

  // EPERM on kill(-pgid, 0) -> fail closed (live = true).
  assert.equal(
    groupHasLiveMembers(pgid, {
      platform: "linux",
      kill: () => {
        const err = new Error("EPERM") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      },
    }),
    true,
  );

  // ESRCH on kill(-pgid, 0) -> dead (live = false).
  assert.equal(
    groupHasLiveMembers(pgid, {
      platform: "linux",
      kill: () => {
        const err = new Error("ESRCH") as NodeJS.ErrnoException;
        err.code = "ESRCH";
        throw err;
      },
    }),
    false,
  );

  // Unreadable /proc/<pid>/stat (EACCES) alongside a Z leader -> must still fail closed (live = true).
  assert.equal(
    groupHasLiveMembers(pgid, {
      platform: "linux",
      kill: () => true,
      readdir: () => ["42424", "42425"],
      readFile: (path) => {
        if (path === "/proc/42424/stat") return "42424 (git) Z 1 42424 42424 0 -1 0";
        const err = new Error("EACCES") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      },
    }),
    true,
  );

  // Unreadable /proc directory -> fail closed (live = true).
  assert.equal(
    groupHasLiveMembers(pgid, {
      platform: "linux",
      kill: () => true,
      readdir: () => {
        throw new Error("EACCES");
      },
    }),
    true,
  );

  // Process exists per kill(-pgid, 0) both before and after scan, but invisible in /proc (hidepid) -> fail closed!
  assert.equal(
    groupHasLiveMembers(pgid, {
      platform: "linux",
      kill: () => true,
      readdir: () => ["99999"],
      readFile: () => "99999 (other) S 1 99999 99999 0 -1 0",
    }),
    true,
  );

  // F3: Z leader visible in /proc while hidepid hides peers or /proc/self/mountinfo is unreadable -> fail closed (live = true).
  for (const mountinfo of [
    "21 20 0:4 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw,hidepid=2",
    "21 20 0:4 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw,hidepid=1",
    "21 20 0:4 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw,hidepid=invisible",
  ]) {
    assert.equal(
      groupHasLiveMembers(pgid, {
        platform: "linux",
        kill: () => true,
        readdir: () => ["42424", "99999"],
        readFile: (path) =>
          path === "/proc/42424/stat"
            ? "42424 (git) Z 1 42424 42424 0 -1 0"
            : "99999 (other) S 1 99999 99999 0 -1 0",
        readMountinfo: () => mountinfo,
      }),
      true,
      "hidepid mount must fail closed even when Z leader is visible: " + mountinfo,
    );
  }
  assert.equal(
    groupHasLiveMembers(pgid, {
      platform: "linux",
      kill: () => true,
      readdir: () => ["42424"],
      readFile: () => "42424 (git) Z 1 42424 42424 0 -1 0",
      readMountinfo: () => {
        throw new Error("EACCES");
      },
    }),
    true,
    "unreadable /proc/self/mountinfo must fail closed when Z leader is visible",
  );
  // Control: hidepid=off and hidepid=0 allow trusting Z-only scan.
  for (const opt of ["hidepid=off", "hidepid=0"]) {
    assert.equal(
      groupHasLiveMembers(pgid, {
        platform: "linux",
        kill: () => true,
        readdir: () => ["42424"],
        readFile: () => "42424 (git) Z 1 42424 42424 0 -1 0",
        readMountinfo: () => `21 20 0:4 / /proc rw,nosuid,nodev,noexec - proc proc rw,${opt}`,
      }),
      false,
      opt + " should allow trusting Z-only scan",
    );
  }

  // F5 (kills M5): non-Linux platform with live kill(-pgid, 0) fails closed (live = true).
  assert.equal(
    groupHasLiveMembers(pgid, {
      platform: "darwin",
      kill: () => true,
    }),
    true,
  );
});

void test("F31 superviseMutator does not report groupSurvived on real zombie/un-reaped child after SIGKILL, and reports groupSurvived on live survivor", async (t) => {
  const root = realpathSync(mkdtempSync(join(nonTmpRoot(), "w6s5-f31-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const node = requireProgram(nodeProgram());

  // 1. Real child with a real zombie child in the same process group:
  //    parent spawns a child that exits immediately and parent does NOT wait/reap it,
  //    leaving a genuine Z process in the process group while parent sleeps until timeout SIGKILL.
  //    On timeout, superviseMutator must NOT falsely report groupSurvived: true.
  const zombieMaker = [
    'const { spawn } = require("node:child_process");',
    'const c = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });',
    "setInterval(() => { void c.pid; }, 1000);",
  ].join("\n");
  const zRes = await superviseMutator(node, ["-e", zombieMaker], {
    cwd: root,
    env: baseEnv,
    timeoutMs: 120,
    graceMs: 200,
  });
  assert.equal(zRes.ok, false);
  assert.equal(zRes.timedOut, true);
  assert.equal(zRes.groupSurvived, false);

  // 2. Simulated un-reaped zombie where groupAlive reports false (only Z) and grace expires before leader reap:
  const unReapedRes = await superviseMutator(node, ["-e", "setInterval(() => {}, 1000);"], {
    cwd: root,
    env: baseEnv,
    timeoutMs: 80,
    graceMs: 0,
    groupAlive: () => false,
  });
  assert.equal(unReapedRes.ok, false);
  assert.equal(unReapedRes.timedOut, true);
  assert.equal(unReapedRes.groupSurvived, false);

  // 3. Truly live non-Z group member surviving SIGKILL -> reports groupSurvived: true without blocking.
  const liveRes = await superviseMutator(node, ["-e", "setInterval(() => {}, 1000);"], {
    cwd: root,
    env: baseEnv,
    timeoutMs: 80,
    graceMs: 80,
    groupAlive: () => true,
  });
  assert.equal(liveRes.ok, false);
  assert.equal(liveRes.timedOut, true);
  assert.equal(liveRes.groupSurvived, true);
});

// =========================================================================
// 3. Step 7 clean removal & B14 acceptance row 1 (unrelated foreign overlay)
// =========================================================================
void test("Step 7 clean unforced removal & B14 row 1: unrelated foreign overlay mounted during Step 7 still gives retired -> L", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, git } = makeFixture(t);
  const wt = join(root, "wt-clean");
  git(repo, "worktree", "add", "-b", "topic-b14", wt);
  const target = realpathSync(wt);
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
  assert.equal(pinRes.ok, true);

  const admission = createLinuxAdmissionProvider({ lockDir });
  const keys = [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)];
  const hold = await admission.acquire(keys, "exclusive", performance.now() + 2000);
  assert.ok(hold);
  t.after(() => admission.release(hold));

  const { payload, dispatch } = makePayloadAndDispatch({
    common,
    target,
    admin,
    head,
    branch: "topic-b14",
    pins: pinRes.pins,
    lockFds: admission.mutatorFds(hold),
    lockFiles: admission.lockPaths(hold),
    journalDir,
    generation: "gen-b14-1",
  });

  // Simulate an unrelated container starting during Step 7: adds a foreign overlay
  // (including opaque/non-local overlay & fuse container mounts) + nsfs.
  // In pre-git mode these global stacking/FUSE mounts fail; in B14 post-git mode they are ignored.
  const afterOverlayMountinfo = [
    baseMountinfo,
    "99 20 0:55 / /var/lib/containers/storage/overlay/abc/merged rw,relatime - overlay overlay rw,lowerdir=/var/lib/containers/l1,upperdir=/var/lib/containers/u1,workdir=/var/lib/containers/w1",
    "100 20 0:4 /net:[4026532200] /run/netns/c1 rw - nsfs nsfs rw",
    "101 20 0:56 / /run/containers/fuse-c1 rw,nosuid,nodev - fuse.fuse-overlayfs fuse-overlayfs rw,allow_other",
  ].join("\n");

  const events: string[] = [];
  const expectedCompletedPath = terminalRecordPath(
    journalDir,
    utf8PathBytes(common),
    utf8PathBytes(target),
    "completed",
  );
  let lockStateAtCommitTerminal: string | undefined;
  let completedExistsAtCommitTerminal: boolean | undefined;
  let lockStateAtReleaseLocks: string | undefined;
  let completedExistsAtReleaseLocks: boolean | undefined;
  const processMount = createLinuxProcessMountProvider({
    readMountinfo: () => afterOverlayMountinfo,
  });
  const baseline = createLinuxProcessMountProvider({
    readMountinfo: () => baseMountinfo,
  }).readMountSnapshot();

  const res = await withGitSelection(async () =>
    removeCandidate({
      repo,
      common,
      program: requireProgram(gitProgram()),
      payload,
      dispatchRecord: dispatch,
      baselineMountTable: baseline,
      admission,
      hold,
      processMount,
      journalDir,
      retryCommand: "R",
      onEvent: async (ev) => {
        events.push(ev);
        if (ev === "post:commit-terminal") {
          lockStateAtCommitTerminal = await probeAdmissionHeld(keys, { lockDir });
          completedExistsAtCommitTerminal = existsSync(expectedCompletedPath);
        } else if (ev === "post:release-locks") {
          lockStateAtReleaseLocks = await probeAdmissionHeld(keys, { lockDir });
          completedExistsAtReleaseLocks = existsSync(expectedCompletedPath);
        }
      },
    }),
  );

  assert.equal(res.ok, true);
  assert.equal(res.verdict, "retired");
  assert.equal(res.reason, "retired");
  assert.equal(res.exitCode, 0);
  assert.equal(res.mutated, true);
  assert.match(res.next, /git -C .* worktree list --porcelain/u);

  // Target and admin are gone, local branch still exists, dispatch removed, completed written.
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(admin), false);
  assert.equal(git(repo, "show-ref", "--verify", "--hash", "refs/heads/topic-b14"), head);
  assert.equal(
    readDispatchRecord(dispatchRecordPath(journalDir, utf8PathBytes(common), utf8PathBytes(target)))
      .status,
    "missing",
  );
  const completed = readTerminalRecord(
    terminalRecordPath(journalDir, utf8PathBytes(common), utf8PathBytes(target), "completed"),
    "completed",
  );
  assert.equal(completed.status, "ok");
  assert.equal(completed.record.attemptId, dispatch.attemptId);

  // Verify exact order: worktree-list -> diff6 -> lstat -> show-ref -> commit-terminal -> release-locks.
  assert.deepEqual(events, [
    "mutator:spawn",
    "post:worktree-list",
    "post:diff6",
    "post:lstat",
    "post:show-ref",
    "post:commit-terminal",
    "post:release-locks",
  ]);
  // F5 (kills M17): real kernel flock(2) is still held during commitTerminalRecord,
  // and completed-*.json is durably present before admission locks are released.
  assert.equal(lockStateAtCommitTerminal, "busy");
  assert.equal(completedExistsAtCommitTerminal, false);
  assert.equal(lockStateAtReleaseLocks, "busy");
  assert.equal(completedExistsAtReleaseLocks, true);
  // Locks were released strictly after completed sync.
  assert.equal(await admission.verifyHeld(hold), false);
  assert.equal(await probeAdmissionHeld(keys, { lockDir }), "free");
});

// =========================================================================
// 4. B14 acceptance row 2: new mount at or under target/admin -> remove-failed -> H with ZERO lstat
// =========================================================================
void test("B14 row 2: new mount at or under target or admin during Step 7 gives remove-failed -> H with ZERO lstat calls", async (t) => {
  for (const kind of ["under-target", "at-target", "under-admin"] as const) {
    const { root, repo, common, head, lockDir, journalDir, git } = makeFixture(t);
    const wt = join(root, "wt-mount-" + kind);
    git(repo, "worktree", "add", "--detach", wt, "HEAD");
    const target = realpathSync(wt);
    const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
    const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
    assert.equal(pinRes.ok, true);

    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold);
    t.after(() => admission.release(hold));

    const { payload, dispatch } = makePayloadAndDispatch({
      common,
      target,
      admin,
      head,
      branch: null,
      pins: pinRes.pins,
      lockFds: admission.mutatorFds(hold),
      lockFiles: admission.lockPaths(hold),
      journalDir,
    });

    const mountpoint =
      kind === "under-target" ? target + "/sub" : kind === "at-target" ? target : admin + "/sub";
    const afterMountinfo = [
      baseMountinfo,
      `77 20 0:99 / ${mountpoint} rw,relatime - tmpfs tmpfs rw`,
    ].join("\n");

    const baseline = createLinuxProcessMountProvider({
      readMountinfo: () => baseMountinfo,
    }).readMountSnapshot();
    const processMount = createLinuxProcessMountProvider({
      readMountinfo: () => afterMountinfo,
    });

    let lstatCalls = 0;
    const res = await withGitSelection(async () =>
      removeCandidate({
        repo,
        common,
        program: requireProgram(gitProgram()),
        payload,
        dispatchRecord: dispatch,
        baselineMountTable: baseline,
        admission,
        hold,
        processMount,
        journalDir,
        retryCommand: "R",
        recoveryCommand: "H-CONFIGURED",
        lstatPath: () => {
          lstatCalls++;
          return { status: "missing" };
        },
      }),
    );

    assert.equal(res.ok, false, kind);
    assert.equal(res.verdict, "keep", kind);
    assert.equal(res.reason, "remove-failed", kind);
    assert.equal(res.next, "H-CONFIGURED", kind);
    assert.equal(res.exitCode, 1, kind);
    assert.equal(lstatCalls, 0, kind + " must make ZERO in-process lstat calls");
    // Dispatch marker must be retained.
    assert.equal(
      readDispatchRecord(
        dispatchRecordPath(journalDir, utf8PathBytes(common), utf8PathBytes(target)),
      ).status,
      "ok",
      kind,
    );
  }
});

// =========================================================================
// 5. F29 7.3: diff #6 runs AFTER worktree list and IMMEDIATELY BEFORE lstat
// =========================================================================
void test("F29 7.3: diff #6 runs after worktree list and immediately before lstat (mount appearing during worktree list blocks with ZERO lstat)", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, git } = makeFixture(t);
  const wt = join(root, "wt-f29");
  git(repo, "worktree", "add", "--detach", wt, "HEAD");
  const target = realpathSync(wt);
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
  assert.equal(pinRes.ok, true);

  const admission = createLinuxAdmissionProvider({ lockDir });
  const hold = await admission.acquire(
    [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(hold);
  t.after(() => admission.release(hold));

  const { payload, dispatch } = makePayloadAndDispatch({
    common,
    target,
    admin,
    head,
    branch: null,
    pins: pinRes.pins,
    lockFds: admission.mutatorFds(hold),
    lockFiles: admission.lockPaths(hold),
    journalDir,
  });

  // Mount does NOT exist until worktree list has started!
  let worktreeListRan = false;
  const events: string[] = [];
  const baseline = createLinuxProcessMountProvider({
    readMountinfo: () => baseMountinfo,
  }).readMountSnapshot();
  const processMount = createLinuxProcessMountProvider({
    readMountinfo: () =>
      worktreeListRan
        ? baseMountinfo + `\n88 20 0:99 / ${target}/late rw - tmpfs tmpfs rw`
        : baseMountinfo,
  });

  let lstatCalls = 0;
  const res = await withGitSelection(async () =>
    removeCandidate({
      repo,
      common,
      program: requireProgram(gitProgram()),
      payload,
      dispatchRecord: dispatch,
      baselineMountTable: baseline,
      admission,
      hold,
      processMount,
      journalDir,
      retryCommand: "R",
      onEvent: (ev) => {
        events.push(ev);
        if (ev === "post:worktree-list") worktreeListRan = true;
      },
      lstatPath: () => {
        lstatCalls++;
        return { status: "missing" };
      },
    }),
  );

  assert.equal(res.ok, false);
  assert.equal(res.reason, "remove-failed");
  assert.equal(res.exitCode, 1);
  assert.equal(lstatCalls, 0);
  // Prove worktree-list preceded diff6 and lstat never ran.
  assert.deepEqual(events, ["mutator:spawn", "post:worktree-list", "post:diff6"]);
  // Built-in H uses ';' (not '&&') when recoveryCommand is unconfigured.
  assert.match(res.next, /;/u);
});

// =========================================================================
// 6. WL-git-removal-failed: B13 Branch 1 (aborted -> R) vs Branch 3/4 (retained -> H)
// =========================================================================
void test("WL-git-removal-failed B13 Branch 1 (intact checkout -> aborted -> R) and Branch 3 (partial orphan -> retained -> H)", async (t) => {
  // --- Branch 1: dirty file appears before Step 7 -> unforced git worktree remove exits 128, checkout intact ---
  {
    const { root, repo, common, head, lockDir, journalDir, git } = makeFixture(t);
    const wt = join(root, "wt-b13-1");
    git(repo, "worktree", "add", "--detach", wt, "HEAD");
    const target = realpathSync(wt);
    const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
    const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
    assert.equal(pinRes.ok, true);

    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold);
    t.after(() => admission.release(hold));

    const { payload, dispatch } = makePayloadAndDispatch({
      common,
      target,
      admin,
      head,
      branch: null,
      pins: pinRes.pins,
      lockFds: admission.mutatorFds(hold),
      lockFiles: admission.lockPaths(hold),
      journalDir,
    });

    // Mutate tracked file right before Step 7 so unforced git worktree remove refuses (exit 128).
    writeFileSync(join(target, "tracked.txt"), "dirty-after-seal\n");

    const processMount = createLinuxProcessMountProvider({ readMountinfo: () => baseMountinfo });
    const baseline = processMount.readMountSnapshot();

    const res = await withGitSelection(async () =>
      removeCandidate({
        repo,
        common,
        program: requireProgram(gitProgram()),
        payload,
        dispatchRecord: dispatch,
        baselineMountTable: baseline,
        admission,
        hold,
        processMount,
        journalDir,
        retryCommand: "RETRY-R",
      }),
    );

    assert.equal(res.ok, false);
    assert.equal(res.verdict, "keep");
    assert.equal(res.reason, "remove-failed");
    assert.equal(res.next, "RETRY-R");
    assert.equal(res.exitCode, 1);
    assert.equal(res.mutated, true);
    assert.equal(res.branch, 1);
    assert.equal(existsSync(target), true);
    assert.equal(
      readDispatchRecord(
        dispatchRecordPath(journalDir, utf8PathBytes(common), utf8PathBytes(target)),
      ).status,
      "missing",
    );
    const aborted = readTerminalRecord(
      terminalRecordPath(journalDir, utf8PathBytes(common), utf8PathBytes(target), "aborted"),
      "aborted",
    );
    assert.equal(aborted.status, "ok");
  }

  // --- Branch 3: partial removal (admin & registration deleted, target dir remains -> exit 255 -> retain dispatch -> H) ---
  {
    const { root, repo, common, head, lockDir, journalDir, git } = makeFixture(t);
    const wt = join(root, "wt-b13-3");
    git(repo, "worktree", "add", "--detach", wt, "HEAD");
    const target = realpathSync(wt);
    const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
    const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
    assert.equal(pinRes.ok, true);

    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold);
    t.after(() => admission.release(hold));

    const { payload, dispatch } = makePayloadAndDispatch({
      common,
      target,
      admin,
      head,
      branch: null,
      pins: pinRes.pins,
      lockFds: admission.mutatorFds(hold),
      lockFiles: admission.lockPaths(hold),
      journalDir,
    });

    // Wrapper git that simulates a partial removal: removes admin dir (deregistering the worktree)
    // while leaving target dir on disk and exiting 255.
    makeRealGitWrapper(
      t,
      root,
      `case "$*" in
        *"worktree remove"*)
          rm -rf ${JSON.stringify(admin)}
          echo "failed to delete target" >&2
          exit 255
          ;;
        *)
          exec "$REAL_GIT" "$@"
          ;;
      esac`,
    );

    const processMount = createLinuxProcessMountProvider({ readMountinfo: () => baseMountinfo });
    const baseline = processMount.readMountSnapshot();

    const res = await withGitSelection(async () =>
      removeCandidate({
        repo,
        common,
        program: requireProgram(gitProgram()),
        payload,
        dispatchRecord: dispatch,
        baselineMountTable: baseline,
        admission,
        hold,
        processMount,
        journalDir,
        retryCommand: "RETRY-R",
        recoveryCommand: "RECOVERY-H",
      }),
    );

    assert.equal(res.ok, false);
    assert.equal(res.verdict, "keep");
    assert.equal(res.reason, "remove-failed");
    assert.equal(res.next, "RECOVERY-H");
    assert.equal(res.exitCode, 1);
    assert.equal(res.mutated, true);
    assert.equal(res.branch, 3);
    assert.equal(existsSync(target), true);
    assert.equal(
      readDispatchRecord(
        dispatchRecordPath(journalDir, utf8PathBytes(common), utf8PathBytes(target)),
      ).status,
      "ok",
    );
  }
});

// =========================================================================
// 7. F19 surviving mutator: closes parent FDs without LOCK_UN, retains dispatch, halts batch
// =========================================================================
void test("WL-git-removal-failed F19 surviving mutator closes parent FDs without LOCK_UN, retains dispatch, and signals batchHalted", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, git } = makeFixture(t);
  const wt1 = join(root, "wt-f19-1");
  const wt2 = join(root, "wt-f19-2");
  git(repo, "worktree", "add", "--detach", wt1, "HEAD");
  git(repo, "worktree", "add", "--detach", wt2, "HEAD");
  const target1 = realpathSync(wt1);
  const admin1 = realpathSync(git(wt1, "rev-parse", "--absolute-git-dir"));
  const target2 = realpathSync(wt2);
  const admin2 = realpathSync(git(wt2, "rev-parse", "--absolute-git-dir"));
  const pin1 = await captureCheckoutPins(utf8PathBytes(target1), utf8PathBytes(admin1));
  assert.equal(pin1.ok, true);

  const admission = createLinuxAdmissionProvider({ lockDir });
  const keys1 = [pathAdmissionKey(common, target1), adminAdmissionKey(common, admin1)];
  const keys2 = [pathAdmissionKey(common, target2), adminAdmissionKey(common, admin2)];
  const hold1 = await admission.acquire(keys1, "exclusive", performance.now() + 2000);
  const hold2 = await admission.acquire(keys2, "exclusive", performance.now() + 2000);
  assert.ok(hold1 && hold2);
  t.after(async () => {
    await admission.release(hold1);
    await admission.release(hold2);
  });

  const { payload, dispatch } = makePayloadAndDispatch({
    common,
    target: target1,
    admin: admin1,
    head,
    branch: null,
    pins: pin1.pins,
    lockFds: admission.mutatorFds(hold1),
    lockFiles: admission.lockPaths(hold1),
    journalDir,
  });

  // Spawn a detached sleeper child via setsid inside our fake git that inherits FDs 3 and 4
  // (simulating an unkillable/D-state descendant still holding flock(2) open) and writes its PID.
  const survivorPidFile = join(root, "survivor.pid");
  makeRealGitWrapper(
    t,
    root,
    `case "$*" in
      *"worktree remove"*)
        /usr/bin/setsid sleep 30 </dev/null >/dev/null 2>&1 &
        printf '%s' "$!" > ${JSON.stringify(survivorPidFile)}
        exec sleep 30
        ;;
      *)
        exec "$REAL_GIT" "$@"
        ;;
    esac`,
  );
  t.after(() => {
    if (existsSync(survivorPidFile)) {
      const spid = Number(readFileSync(survivorPidFile, "utf8").trim());
      if (Number.isInteger(spid) && spid > 1) {
        try {
          process.kill(spid, "SIGKILL");
        } catch {
          // Already dead.
        }
      }
    }
  });

  const processMount = createLinuxProcessMountProvider({ readMountinfo: () => baseMountinfo });
  const baseline = processMount.readMountSnapshot();

  const res = await withGitSelection(async () =>
    removeCandidate({
      repo,
      common,
      program: requireProgram(gitProgram()),
      payload,
      dispatchRecord: dispatch,
      baselineMountTable: baseline,
      admission,
      hold: hold1,
      processMount,
      journalDir,
      commitBudgetMs: 400,
      graceMs: 60,
      groupAlive: () => true,
      retryCommand: "R",
      recoveryCommand: "H-F19",
    }),
  );

  assert.equal(res.ok, false);
  assert.equal(res.reason, "remove-failed");
  assert.equal(res.next, "H-F19");
  assert.equal(res.exitCode, 1);
  assert.equal(res.mutated, true);
  assert.equal(res.batchHalted, true);

  // Parent closed its own FDs for candidate 1 without LOCK_UN, so surviving child STILL holds flock(2)!
  assert.equal(await admission.verifyHeld(hold1), false);
  assert.equal(existsSync(survivorPidFile), true);
  assert.equal(await probeAdmissionHeld(keys1, { lockDir }), "busy");

  // Dispatch record must be retained.
  assert.equal(
    readDispatchRecord(
      dispatchRecordPath(journalDir, utf8PathBytes(common), utf8PathBytes(target1)),
    ).status,
    "ok",
  );

  // Batch caller releases untouched sibling's locks immediately on batchHalted.
  await admission.release(hold2);
  assert.equal(await probeAdmissionHeld(keys2, { lockDir }), "free");

  // Once our test kills the surviving descendant, candidate 1's kernel flock releases automatically.
  const spid = Number(readFileSync(survivorPidFile, "utf8").trim());
  process.kill(spid, "SIGKILL");
  const deadline = performance.now() + 2000;
  let state = await probeAdmissionHeld(keys1, { lockDir });
  while (state === "busy" && performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    state = await probeAdmissionHeld(keys1, { lockDir });
  }
  assert.equal(state, "free");
});

// =========================================================================
// 8. record-failed on completion write/sync failure halts batch
// =========================================================================
void test("Step 7 completion write failure returns record-failed -> H with exit 1 and batchHalted: true", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, git } = makeFixture(t);
  const wt = join(root, "wt-recfail");
  git(repo, "worktree", "add", "--detach", wt, "HEAD");
  const target = realpathSync(wt);
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
  assert.equal(pinRes.ok, true);

  const admission = createLinuxAdmissionProvider({ lockDir });
  const hold = await admission.acquire(
    [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(hold);
  t.after(() => admission.release(hold));

  const { payload, dispatch } = makePayloadAndDispatch({
    common,
    target,
    admin,
    head,
    branch: null,
    pins: pinRes.pins,
    lockFds: admission.mutatorFds(hold),
    lockFiles: admission.lockPaths(hold),
    journalDir,
  });

  const processMount = createLinuxProcessMountProvider({ readMountinfo: () => baseMountinfo });
  const baseline = processMount.readMountSnapshot();

  // Make the repo journal directory read-only right before Step 7 completion write.
  const repoJournalDir = join(
    journalDir,
    dispatch.commonHex.length > 0 ? (readdirSync(journalDir)[0] ?? "") : "",
  );
  assert.ok(repoJournalDir !== journalDir);

  const res = await withGitSelection(async () =>
    removeCandidate({
      repo,
      common,
      program: requireProgram(gitProgram()),
      payload,
      dispatchRecord: dispatch,
      baselineMountTable: baseline,
      admission,
      hold,
      processMount,
      journalDir,
      retryCommand: "R",
      recoveryCommand: "H-RECORD",
      onEvent: (ev) => {
        if (ev === "post:commit-terminal") chmodSync(repoJournalDir, 0o500);
      },
    }),
  );

  assert.equal(res.ok, false);
  assert.equal(res.verdict, "keep");
  assert.equal(res.reason, "record-failed");
  assert.equal(res.next, "H-RECORD");
  assert.equal(res.exitCode, 1);
  assert.equal(res.mutated, true);
  assert.equal(res.batchHalted, true);
});

// =========================================================================
// 9. Unusable-environment matrix
// =========================================================================
void test("Step 7 unusable-environment matrix (unreadable mountinfo, stalled Git, missing flock, FIFO advisory, ENOENT/non-executable target)", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, git } = makeFixture(t);

  // 9a. Unreadable mountinfo during post-check -> remove-failed -> H with ZERO lstat calls.
  {
    const wt = join(root, "wt-nomount");
    git(repo, "worktree", "add", "--detach", wt, "HEAD");
    const target = realpathSync(wt);
    const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
    const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
    assert.equal(pinRes.ok, true);

    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold);
    t.after(() => admission.release(hold));

    const { payload, dispatch } = makePayloadAndDispatch({
      common,
      target,
      admin,
      head,
      branch: null,
      pins: pinRes.pins,
      lockFds: admission.mutatorFds(hold),
      lockFiles: admission.lockPaths(hold),
      journalDir,
    });

    const baseline = createLinuxProcessMountProvider({
      readMountinfo: () => baseMountinfo,
    }).readMountSnapshot();
    const brokenMount = createLinuxProcessMountProvider({
      readMountinfo: () => {
        throw new Error("EACCES: mountinfo unreadable");
      },
    });
    let lstatCalls = 0;
    const res = await withGitSelection(async () =>
      removeCandidate({
        repo,
        common,
        program: requireProgram(gitProgram()),
        payload,
        dispatchRecord: dispatch,
        baselineMountTable: baseline,
        admission,
        hold,
        processMount: brokenMount,
        journalDir,
        retryCommand: "R",
        recoveryCommand: "H-NOMOUNT",
        lstatPath: () => {
          lstatCalls++;
          return { status: "missing" };
        },
      }),
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, "remove-failed");
    assert.equal(res.next, "H-NOMOUNT");
    assert.equal(lstatCalls, 0);
  }

  // 9b. Missing flock -> admission.acquire rejects with AdmissionUnavailableError; probeAdmissionHeld returns "unknown".
  {
    const noFlock = createLinuxAdmissionProvider({ lockDir, flock: null });
    await assert.rejects(
      noFlock.acquire([pathAdmissionKey(common, repo)], "exclusive", performance.now() + 100),
      /flock is not available/u,
    );
    assert.equal(
      await probeAdmissionHeld([pathAdmissionKey(common, repo)], { lockDir, flock: null }),
      "unknown",
    );
  }

  // 9c. FIFO in advisory path -> readAdvisoryCache returns undefined without hanging.
  {
    const advDir = join(root, "adv-fifo");
    mkdirSync(advDir, { mode: 0o700 });
    const fifo = advisoryCachePath(advDir, utf8PathBytes(common));
    execFileSync("mkfifo", ["-m", "0600", fifo]);
    assert.equal(
      readAdvisoryCache({ commonBytes: utf8PathBytes(common), stateDir: advDir }),
      undefined,
    );
  }

  // 9d. Non-executable target (chmod 0o000) & ENOENT unregistered target fail closed with remove-failed (exit 1).
  {
    const wt = join(root, "wt-nonexec");
    git(repo, "worktree", "add", "--detach", wt, "HEAD");
    const target = realpathSync(wt);
    const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
    const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
    assert.equal(pinRes.ok, true);

    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold);
    t.after(() => admission.release(hold));

    const { payload, dispatch } = makePayloadAndDispatch({
      common,
      target,
      admin,
      head,
      branch: null,
      pins: pinRes.pins,
      lockFds: admission.mutatorFds(hold),
      lockFiles: admission.lockPaths(hold),
      journalDir,
    });

    // Make target non-executable (0o000) so git worktree remove fails with EACCES.
    chmodSync(target, 0o000);
    t.after(() => {
      try {
        chmodSync(target, 0o700);
      } catch {
        // Ignore cleanup errors.
      }
    });
    const processMount = createLinuxProcessMountProvider({ readMountinfo: () => baseMountinfo });
    const baseline = processMount.readMountSnapshot();

    const res = await withGitSelection(async () =>
      removeCandidate({
        repo,
        common,
        program: requireProgram(gitProgram()),
        payload,
        dispatchRecord: dispatch,
        baselineMountTable: baseline,
        admission,
        hold,
        processMount,
        journalDir,
        retryCommand: "R-NONEXEC",
        recoveryCommand: "H-NONEXEC",
      }),
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, "remove-failed");
    assert.equal(res.exitCode, 1);
  }

  {
    // ENOENT target (never registered / removed admin & target) fails git worktree remove cleanly.
    const ghostTarget = join(root, "wt-enoent-ghost");
    const ghostAdmin = join(common, "worktrees", "wt-enoent-ghost");
    const fakePin = { dev: "1", ino: "2", birthtimeNs: "3" };
    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, ghostTarget), adminAdmissionKey(common, ghostAdmin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold);
    t.after(() => admission.release(hold));

    const { payload, dispatch } = makePayloadAndDispatch({
      common,
      target: ghostTarget,
      admin: ghostAdmin,
      head,
      branch: null,
      pins: { target: fakePin, gitFile: fakePin, admin: fakePin },
      lockFds: admission.mutatorFds(hold),
      lockFiles: admission.lockPaths(hold),
      journalDir,
    });

    const processMount = createLinuxProcessMountProvider({ readMountinfo: () => baseMountinfo });
    const baseline = processMount.readMountSnapshot();

    const res = await withGitSelection(async () =>
      removeCandidate({
        repo,
        common,
        program: requireProgram(gitProgram()),
        payload,
        dispatchRecord: dispatch,
        baselineMountTable: baseline,
        admission,
        hold,
        processMount,
        journalDir,
        retryCommand: "R-ENOENT",
        recoveryCommand: "H-ENOENT",
      }),
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, "remove-failed");
    assert.equal(res.exitCode, 1);
    assert.equal(res.next, "H-ENOENT");
  }

  // 9e-0. Missing Git on PATH -> withGitSelection yields undefined; requireProgram fails closed.
  {
    const emptyBin = join(root, "empty-bin");
    mkdirSync(emptyBin, { mode: 0o700 });
    const savedPath = process.env.PATH;
    try {
      process.env.PATH = emptyBin;
      await withGitSelection(() => {
        assert.equal(gitProgram(), undefined);
        assert.throws(() => requireProgram(gitProgram()), /executable in an absolute PATH/u);
      });
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
    }
  }

  // 9e-1. Forbidden --force flag in payload is rejected before spawning Git.
  {
    const wt = join(root, "wt-noforce");
    git(repo, "worktree", "add", "--detach", wt, "HEAD");
    const target = realpathSync(wt);
    const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
    const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
    assert.equal(pinRes.ok, true);

    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold);
    t.after(() => admission.release(hold));

    const { payload, dispatch } = makePayloadAndDispatch({
      common,
      target,
      admin,
      head,
      branch: null,
      pins: pinRes.pins,
      lockFds: admission.mutatorFds(hold),
      lockFiles: admission.lockPaths(hold),
      journalDir,
    });
    const forcedPayload: Step7LaunchPayload = {
      ...payload,
      argv: [
        ...pinnedGitSettings,
        "-C",
        common,
        "--git-dir=" + common,
        "--force",
        "worktree",
        "remove",
        "--",
        target,
      ],
    };
    const processMount = createLinuxProcessMountProvider({ readMountinfo: () => baseMountinfo });
    const baseline = processMount.readMountSnapshot();
    const res = await withGitSelection(async () =>
      removeCandidate({
        repo,
        common,
        program: requireProgram(gitProgram()),
        payload: forcedPayload,
        dispatchRecord: dispatch,
        baselineMountTable: baseline,
        admission,
        hold,
        processMount,
        journalDir,
        retryCommand: "R-NOFORCE",
      }),
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, "remove-failed");
    assert.equal(res.mutated, false);
    assert.equal(existsSync(target), true);
  }

  // 9e-2. Unwritable journal dir -> writeDispatchRecord fails with record-failed (no throw).
  {
    const badJournal = join(root, "unwritable-journal");
    mkdirSync(badJournal, { mode: 0o500 });
    t.after(() => {
      try {
        chmodSync(badJournal, 0o700);
      } catch {
        // Ignore cleanup errors.
      }
    });
    const fakePin = { dev: "1", ino: "2", birthtimeNs: "3" };
    const dispatch = createDispatchRecord({
      commonBytes: utf8PathBytes(common),
      canonicalTargetBytes: utf8PathBytes(join(root, "wt-badj")),
      rawTargetBytes: utf8PathBytes(join(root, "wt-badj")),
      canonicalAdminBytes: utf8PathBytes(join(common, "worktrees", "wt-badj")),
      branch: null,
      headOid: head,
      pins: { target: fakePin, gitFile: fakePin, admin: fakePin },
    });
    const w = writeDispatchRecord(badJournal, dispatch);
    assert.equal(w.ok, false);
    assert.equal(w.reason, "record-failed");
  }

  // 9e. Stalled Git (missing/stalled Git on commit deadline) -> killed cleanly, Branch 1 aborted -> R.
  {
    const wt = join(root, "wt-stalled-git");
    git(repo, "worktree", "add", "--detach", wt, "HEAD");
    const target = realpathSync(wt);
    const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
    const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
    assert.equal(pinRes.ok, true);

    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold);
    t.after(() => admission.release(hold));

    const { payload, dispatch } = makePayloadAndDispatch({
      common,
      target,
      admin,
      head,
      branch: null,
      pins: pinRes.pins,
      lockFds: admission.mutatorFds(hold),
      lockFiles: admission.lockPaths(hold),
      journalDir,
    });

    makeRealGitWrapper(
      t,
      root,
      `case "$*" in
        *"worktree remove"*)
          exec sleep 30
          ;;
        *)
          exec "$REAL_GIT" "$@"
          ;;
      esac`,
    );

    const processMount = createLinuxProcessMountProvider({ readMountinfo: () => baseMountinfo });
    const baseline = processMount.readMountSnapshot();

    const res = await withGitSelection(async () =>
      removeCandidate({
        repo,
        common,
        program: requireProgram(gitProgram()),
        payload,
        dispatchRecord: dispatch,
        baselineMountTable: baseline,
        admission,
        hold,
        processMount,
        journalDir,
        commitBudgetMs: 120,
        graceMs: 200,
        retryCommand: "R-STALLED",
      }),
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, "remove-failed");
    assert.equal(res.next, "R-STALLED");
    assert.equal(res.exitCode, 1);
    assert.equal(res.branch, 1);
    assert.equal(res.batchHalted, undefined);
  }

  // 9f. Stale/outside-pass Git handle rejected without spawning.
  {
    const gitBin = await testGitPath();
    assert.ok(gitBin !== undefined && gitBin !== "");
    let staleGit: ReturnType<typeof gitProgram>;
    await withGitSelection(() => {
      staleGit = gitProgram();
    });
    assert.ok(staleGit);
    const wt = join(root, "wt-stale-handle");
    git(repo, "worktree", "add", "--detach", wt, "HEAD");
    const target = realpathSync(wt);
    const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
    const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
    assert.equal(pinRes.ok, true);

    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold);
    t.after(() => admission.release(hold));

    const { payload, dispatch } = makePayloadAndDispatch({
      common,
      target,
      admin,
      head,
      branch: null,
      pins: pinRes.pins,
      lockFds: admission.mutatorFds(hold),
      lockFiles: admission.lockPaths(hold),
      journalDir,
    });

    const processMount = createLinuxProcessMountProvider({ readMountinfo: () => baseMountinfo });
    const baseline = processMount.readMountSnapshot();

    const res = await removeCandidate({
      repo,
      common,
      program: staleGit,
      payload,
      dispatchRecord: dispatch,
      baselineMountTable: baseline,
      admission,
      hold,
      processMount,
      journalDir,
      retryCommand: "R-STALE",
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "remove-failed");
    assert.equal(res.mutated, false);
    assert.equal(existsSync(target), true);
  }
});

// =========================================================================
// 10. B1: validateStep7Payload strict allowlist blocks every argv/env/path bypass with 0 Git spawns
// =========================================================================
void test("B1 validateStep7Payload rejects every argv, env, and path/symlink bypass with mutated: false and zero Git spawns", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, git } = makeFixture(t);
  const otherRepo = join(root, "other-repo");
  mkdirSync(otherRepo, { mode: 0o700 });
  git(otherRepo, "init", "-b", "main");
  writeFileSync(join(otherRepo, "o.txt"), "o\n");
  git(otherRepo, "add", "o.txt");
  git(
    otherRepo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-m",
    "init",
  );
  const otherCommon = realpathSync(
    git(otherRepo, "rev-parse", "--path-format=absolute", "--git-common-dir"),
  );
  const evilBin = join(root, "evil-bin");
  mkdirSync(evilBin, { mode: 0o700 });

  const spawnMarker = join(root, "git-spawned.marker");
  makeRealGitWrapper(
    t,
    root,
    `echo "SPAWNED $*" >> ${JSON.stringify(spawnMarker)}\nexec "$REAL_GIT" "$@"`,
  );

  const wt = join(root, "wt-b1");
  git(repo, "worktree", "add", "--detach", wt, "HEAD");
  const target = realpathSync(wt);
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  writeFileSync(join(target, "tracked.txt"), "DIRTY\n");
  const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
  assert.equal(pinRes.ok, true);

  const processMount = createLinuxProcessMountProvider({ readMountinfo: () => baseMountinfo });
  const baseline = processMount.readMountSnapshot();

  const runRejectedCase = async (
    label: string,
    build: (base: Step7LaunchPayload) => {
      payload: Step7LaunchPayload;
      effectiveCommon?: string;
      effectiveTarget?: string;
      effectiveAdmin?: string;
    },
  ) => {
    rmSync(spawnMarker, { force: true });
    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold, label);
    try {
      const makeBasePayload = (): Step7LaunchPayload => ({
        cwd: common,
        argv: [
          ...pinnedGitSettings,
          "-C",
          common,
          "--git-dir=" + common,
          "worktree",
          "remove",
          "--",
          target,
        ],
        env: pinnedGitEnvironment(),
        lockFds: admission.mutatorFds(hold),
        canonicalTarget: target,
        canonicalAdmin: admin,
        headOid: head,
        branch: null,
        attemptId: "b1-" + label,
      });
      const built = build(makeBasePayload());
      const effCommon = built.effectiveCommon ?? common;
      const effTarget = built.effectiveTarget ?? built.payload.canonicalTarget;
      const effAdmin = built.effectiveAdmin ?? built.payload.canonicalAdmin;
      const dispatch = createDispatchRecord({
        commonBytes: utf8PathBytes(effCommon),
        canonicalTargetBytes: utf8PathBytes(effTarget),
        rawTargetBytes: utf8PathBytes(effTarget),
        canonicalAdminBytes: utf8PathBytes(effAdmin),
        branch: null,
        headOid: head,
        pins: pinRes.pins,
        lockFiles: admission.lockPaths(hold),
      });
      assert.equal(writeDispatchRecord(journalDir, dispatch).ok, true, label);
      const payload: Step7LaunchPayload = { ...built.payload, attemptId: dispatch.attemptId };
      const res = await withGitSelection(async () =>
        removeCandidate({
          repo,
          common: effCommon,
          program: requireProgram(gitProgram()),
          payload,
          dispatchRecord: dispatch,
          baselineMountTable: baseline,
          admission,
          hold,
          processMount,
          journalDir,
          retryCommand: "R-B1",
        }),
      );
      assert.equal(res.ok, false, label);
      assert.equal(res.reason, "remove-failed", label);
      assert.equal(res.mutated, false, label + " must fail before spawning Git");
      assert.equal(
        existsSync(spawnMarker),
        false,
        label + " must make ZERO Git spawns (marker was created)",
      );
      assert.equal(existsSync(target), true, label + " must preserve target");
    } finally {
      await admission.release(hold);
    }
  };

  const bypassArgvs: [string, string[]][] = [
    [
      "--force=true",
      [
        ...pinnedGitSettings,
        "-C",
        common,
        "--git-dir=" + common,
        "--force=true",
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "--for",
      [
        ...pinnedGitSettings,
        "-C",
        common,
        "--git-dir=" + common,
        "--for",
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "-ff",
      [
        ...pinnedGitSettings,
        "-C",
        common,
        "--git-dir=" + common,
        "-ff",
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "-C_target",
      [
        ...pinnedGitSettings,
        "-C",
        target,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "dup_--git-dir_other",
      [
        ...pinnedGitSettings,
        "-C",
        common,
        "--git-dir=" + common,
        "--git-dir=" + otherCommon,
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "dup_--git-dir_same",
      [
        ...pinnedGitSettings,
        "-C",
        common,
        "--git-dir=" + common,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "space_--git-dir",
      [
        ...pinnedGitSettings,
        "-C",
        common,
        "--git-dir=" + common,
        "--git-dir",
        otherCommon,
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "--work-tree",
      [
        ...pinnedGitSettings,
        "-C",
        common,
        "--git-dir=" + common,
        "--work-tree=" + target,
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "--exec-path",
      [
        ...pinnedGitSettings,
        "-C",
        common,
        "--git-dir=" + common,
        "--exec-path=" + evilBin,
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "--config-env",
      [
        ...pinnedGitSettings,
        "-C",
        common,
        "--git-dir=" + common,
        "--config-env=core.fsmonitor=FOO",
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "--bare",
      [
        ...pinnedGitSettings,
        "-C",
        common,
        "--git-dir=" + common,
        "--bare",
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "-c_core.fsmonitor",
      [
        ...pinnedGitSettings,
        "-c",
        "core.fsmonitor=sh -c true",
        "-C",
        common,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "-c_core.worktree",
      [
        ...pinnedGitSettings,
        "-c",
        "core.worktree=" + target,
        "-C",
        common,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "-c_core.hooksPath",
      [
        ...pinnedGitSettings,
        "-c",
        "core.hooksPath=" + evilBin,
        "-C",
        common,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "-c_core.attributesFile",
      [
        ...pinnedGitSettings,
        "-c",
        "core.attributesFile=/tmp/a",
        "-C",
        common,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "-c_core.excludesFile",
      [
        ...pinnedGitSettings,
        "-c",
        "core.excludesFile=/tmp/e",
        "-C",
        common,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "-c_alias",
      [
        ...pinnedGitSettings,
        "-c",
        "alias.worktree=!true",
        "-C",
        common,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "-c_filter_nonempty",
      [
        ...pinnedGitSettings,
        "-c",
        "filter.evil.clean=sh -c 'echo ok'",
        "-C",
        common,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "-c_filter_required_true",
      [
        ...pinnedGitSettings,
        "-c",
        "filter.evil.required=true",
        "-C",
        common,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
    [
      "no_pinned_settings",
      ["-C", common, "--git-dir=" + common, "worktree", "remove", "--", target],
    ],
    [
      "missing_-C",
      [...pinnedGitSettings, "--git-dir=" + common, "worktree", "remove", "--", target],
    ],
    [
      "dup_-C",
      [
        ...pinnedGitSettings,
        "-C",
        common,
        "-C",
        common,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        target,
      ],
    ],
  ];

  for (const [label, argv] of bypassArgvs) {
    await runRejectedCase(label, (base) => ({ payload: { ...base, argv } }));
  }

  // Env bypasses: extra GIT_* keys and tampered pinned GIT_* keys.
  for (const [label, extraEnv] of [
    ["env_GIT_EXEC_PATH", { GIT_EXEC_PATH: evilBin }],
    ["env_GIT_DIR", { GIT_DIR: otherCommon }],
    ["env_GIT_WORK_TREE", { GIT_WORK_TREE: target }],
    ["env_GIT_CONFIG_PARAMETERS", { GIT_CONFIG_PARAMETERS: "'core.fsmonitor=true'" }],
    ["env_GIT_CONFIG_COUNT", { GIT_CONFIG_COUNT: "1" }],
    ["env_tampered_GIT_CONFIG_GLOBAL", { GIT_CONFIG_GLOBAL: "/tmp/evil.gitconfig" }],
  ] as [string, Record<string, string>][]) {
    await runRejectedCase(label, (base) => ({
      payload: { ...base, env: { ...base.env, ...extraEnv } },
    }));
  }

  // Path canonicalization & symlink bypasses.
  await runRejectedCase("trailing_slash_target", (base) => {
    const bad = target + "/";
    return {
      payload: {
        ...base,
        canonicalTarget: bad,
        argv: [
          ...pinnedGitSettings,
          "-C",
          common,
          "--git-dir=" + common,
          "worktree",
          "remove",
          "--",
          bad,
        ],
      },
    };
  });
  await runRejectedCase("dotdot_target", (base) => {
    const bad = target + "/../wt-b1";
    return {
      payload: {
        ...base,
        canonicalTarget: bad,
        argv: [
          ...pinnedGitSettings,
          "-C",
          common,
          "--git-dir=" + common,
          "worktree",
          "remove",
          "--",
          bad,
        ],
      },
    };
  });
  const symlinkAlias = join(root, "wt-b1-alias");
  symlinkSync(target, symlinkAlias);
  await runRejectedCase("symlink_target", (base) => ({
    payload: {
      ...base,
      canonicalTarget: symlinkAlias,
      argv: [
        ...pinnedGitSettings,
        "-C",
        common,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        symlinkAlias,
      ],
    },
  }));
  const symlinkAdmin = join(root, "admin-b1-alias");
  symlinkSync(admin, symlinkAdmin);
  await runRejectedCase("symlink_admin", (base) => ({
    payload: { ...base, canonicalAdmin: symlinkAdmin },
  }));
  const symlinkCommon = join(root, "common-b1-alias");
  symlinkSync(common, symlinkCommon);
  await runRejectedCase("symlink_common", (base) => ({
    effectiveCommon: symlinkCommon,
    payload: {
      ...base,
      cwd: symlinkCommon,
      argv: [
        ...pinnedGitSettings,
        "-C",
        symlinkCommon,
        "--git-dir=" + symlinkCommon,
        "worktree",
        "remove",
        "--",
        target,
      ],
    },
  }));
  await runRejectedCase("relative_target", (base) => ({
    effectiveTarget: target,
    payload: {
      ...base,
      canonicalTarget: "relative/wt",
      argv: [
        ...pinnedGitSettings,
        "-C",
        common,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        "relative/wt",
      ],
    },
  }));
  await runRejectedCase("nul_in_target", (base) => ({
    effectiveTarget: target,
    payload: {
      ...base,
      canonicalTarget: target + "\0x",
      argv: [
        ...pinnedGitSettings,
        "-C",
        common,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        target + "\0x",
      ],
    },
  }));

  // Positive control: allowed treeConfig filter disable overrides pass validation and reach Git.
  rmSync(spawnMarker, { force: true });
  const okAdmission = createLinuxAdmissionProvider({ lockDir });
  const okHold = await okAdmission.acquire(
    [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(okHold);
  try {
    const { payload: okPayload, dispatch: okDispatch } = makePayloadAndDispatch({
      common,
      target,
      admin,
      head,
      branch: null,
      pins: pinRes.pins,
      lockFds: okAdmission.mutatorFds(okHold),
      lockFiles: okAdmission.lockPaths(okHold),
      journalDir,
      overrides: [
        "-c",
        "filter.evil.clean=",
        "-c",
        "filter.evil.process=",
        "-c",
        "filter.evil.required=false",
      ],
    });
    const okRes = await withGitSelection(async () =>
      removeCandidate({
        repo,
        common,
        program: requireProgram(gitProgram()),
        payload: okPayload,
        dispatchRecord: okDispatch,
        baselineMountTable: baseline,
        admission: okAdmission,
        hold: okHold,
        processMount,
        journalDir,
        retryCommand: "R-B1-OK",
      }),
    );
    // Worktree is dirty so unforced Git refuses (Branch 1), proving payload passed validation and spawned Git.
    assert.equal(okRes.ok, false);
    assert.equal(okRes.mutated, true);
    assert.equal(okRes.branch, 1);
    assert.equal(existsSync(spawnMarker), true);
    assert.equal(existsSync(target), true);
  } finally {
    await okAdmission.release(okHold);
  }
});

// =========================================================================
// 11. F2: pre-spawn guards return record-failed -> H and batchHalted: true on unwritable journal dir
// =========================================================================
void test("F2 pre-spawn guards fail closed with record-failed -> H and batchHalted: true when journal dir is unwritable (0500)", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, git } = makeFixture(t);
  const wt = join(root, "wt-f2");
  git(repo, "worktree", "add", "--detach", wt, "HEAD");
  const target = realpathSync(wt);
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
  assert.equal(pinRes.ok, true);

  let revokedGit: ReturnType<typeof gitProgram>;
  await withGitSelection(() => {
    revokedGit = gitProgram();
  });
  assert.ok(revokedGit);
  const revokedHandle = revokedGit;

  const processMount = createLinuxProcessMountProvider({ readMountinfo: () => baseMountinfo });
  const baseline = processMount.readMountSnapshot();

  for (const mode of ["revoked-handle", "bad-payload"] as const) {
    const admission = createLinuxAdmissionProvider({ lockDir });
    const keys = [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)];
    const hold = await admission.acquire(keys, "exclusive", performance.now() + 2000);
    assert.ok(hold, mode);
    const { payload, dispatch } = makePayloadAndDispatch({
      common,
      target,
      admin,
      head,
      branch: null,
      pins: pinRes.pins,
      lockFds: admission.mutatorFds(hold),
      lockFiles: admission.lockPaths(hold),
      journalDir,
    });
    const repoJournalEntry = readdirSync(journalDir)[0];
    assert.ok(repoJournalEntry !== undefined && repoJournalEntry !== "", mode);
    const repoJournalDir = join(journalDir, repoJournalEntry);
    chmodSync(repoJournalDir, 0o500);
    try {
      const badPayload: Step7LaunchPayload =
        mode === "bad-payload"
          ? {
              ...payload,
              argv: [
                ...pinnedGitSettings,
                "-C",
                common,
                "--git-dir=" + common,
                "--force",
                "worktree",
                "remove",
                "--",
                target,
              ],
            }
          : payload;
      const res = await withGitSelection(async () =>
        removeCandidate({
          repo,
          common,
          program: mode === "revoked-handle" ? revokedHandle : requireProgram(gitProgram()),
          payload: badPayload,
          dispatchRecord: dispatch,
          baselineMountTable: baseline,
          admission,
          hold,
          processMount,
          journalDir,
          retryCommand: "R-F2",
          recoveryCommand: "H-F2",
        }),
      );
      assert.equal(res.ok, false, mode);
      assert.equal(res.reason, "record-failed", mode);
      assert.equal(res.next, "H-F2", mode);
      assert.equal(res.exitCode, 1, mode);
      assert.equal(res.mutated, false, mode);
      assert.equal(res.batchHalted, true, mode);
      assert.equal(await probeAdmissionHeld(keys, { lockDir }), "free", mode);
    } finally {
      chmodSync(repoJournalDir, 0o700);
      await admission.release(hold);
    }
  }
});

// =========================================================================
// 12. O1 & O2: stderrTail sanitization and NaN post-budget fail-closed
// =========================================================================
void test("O1 & O2: stderrTail redacts URL userinfo and control chars; NaN postBudgetMs fails closed before post-list", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, git } = makeFixture(t);
  const wt = join(root, "wt-o1");
  git(repo, "worktree", "add", "--detach", wt, "HEAD");
  const target = realpathSync(wt);
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
  assert.equal(pinRes.ok, true);

  makeRealGitWrapper(
    t,
    root,
    `case "$*" in
      *"worktree remove"*)
        printf '\\033[31mfatal: https://secret-token@localhost/repo.git\\nline2\\033[0m\\n' >&2
        exit 128
        ;;
      *)
        exec "$REAL_GIT" "$@"
        ;;
    esac`,
  );

  const admission = createLinuxAdmissionProvider({ lockDir });
  const hold = await admission.acquire(
    [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(hold);
  t.after(() => admission.release(hold));

  const { payload, dispatch } = makePayloadAndDispatch({
    common,
    target,
    admin,
    head,
    branch: null,
    pins: pinRes.pins,
    lockFds: admission.mutatorFds(hold),
    lockFiles: admission.lockPaths(hold),
    journalDir,
  });
  const processMount = createLinuxProcessMountProvider({ readMountinfo: () => baseMountinfo });
  const baseline = processMount.readMountSnapshot();

  const res = await withGitSelection(async () =>
    removeCandidate({
      repo,
      common,
      program: requireProgram(gitProgram()),
      payload,
      dispatchRecord: dispatch,
      baselineMountTable: baseline,
      admission,
      hold,
      processMount,
      journalDir,
      retryCommand: "R-O1",
    }),
  );
  assert.equal(res.ok, false);
  assert.equal(res.branch, 1);
  assert.doesNotMatch(res.detail, /secret-token/u);
  let hasControlChar = false;
  for (let i = 0; i < res.detail.length; i++) {
    const code = res.detail.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) hasControlChar = true;
  }
  assert.equal(hasControlChar, false, "detail must not contain ASCII control characters");
  const abortedPath = terminalRecordPath(
    journalDir,
    utf8PathBytes(common),
    utf8PathBytes(target),
    "aborted",
  );
  const abortedRaw = readFileSync(abortedPath, "utf8");
  assert.doesNotMatch(abortedRaw, /secret-token/u);

  // O2: NaN postBudgetMs fails closed BEFORE spawning post:worktree-list.
  const wt2 = join(root, "wt-o2");
  git(repo, "worktree", "add", "--detach", wt2, "HEAD");
  const target2 = realpathSync(wt2);
  const admin2 = realpathSync(git(wt2, "rev-parse", "--absolute-git-dir"));
  const pinRes2 = await captureCheckoutPins(utf8PathBytes(target2), utf8PathBytes(admin2));
  assert.equal(pinRes2.ok, true);
  const hold2 = await admission.acquire(
    [pathAdmissionKey(common, target2), adminAdmissionKey(common, admin2)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(hold2);
  t.after(() => admission.release(hold2));
  const { payload: payload2, dispatch: dispatch2 } = makePayloadAndDispatch({
    common,
    target: target2,
    admin: admin2,
    head,
    branch: null,
    pins: pinRes2.pins,
    lockFds: admission.mutatorFds(hold2),
    lockFiles: admission.lockPaths(hold2),
    journalDir,
  });
  const events2: string[] = [];
  const res2 = await withGitSelection(async () =>
    removeCandidate({
      repo,
      common,
      program: requireProgram(gitProgram()),
      payload: payload2,
      dispatchRecord: dispatch2,
      baselineMountTable: baseline,
      admission,
      hold: hold2,
      processMount,
      journalDir,
      postBudgetMs: Number.NaN,
      retryCommand: "R-O2",
      onEvent: (ev) => {
        events2.push(ev);
      },
    }),
  );
  assert.equal(res2.ok, false);
  assert.equal(res2.reason, "remove-failed");
  assert.equal(events2.includes("post:worktree-list"), false);
});

// =========================================================================
// 13. #661 hardening regressions (F-r2-1, F-r2-2, F-r2-3, O-r2-1, O-r2-3)
// =========================================================================
void test("#661 F-r2-1/F-r2-2/F-r2-3/O-r2-1/O-r2-3 hardening regressions", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, git } = makeFixture(t);
  const wt = join(root, "wt-661");
  git(repo, "worktree", "add", "--detach", wt, "HEAD");
  const target = realpathSync(wt);
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  writeFileSync(join(target, "dirty.txt"), "keep-me\n");
  const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
  assert.equal(pinRes.ok, true);

  const spawnMarker = join(root, "git-661-spawned");
  const evilBin = join(root, "evil-bin-661");
  mkdirSync(evilBin, { mode: 0o700 });
  makeRealGitWrapper(
    t,
    root,
    `case "$*" in
      *"worktree remove"*)
        printf 'spawned' > ${JSON.stringify(spawnMarker)}
        exec "$REAL_GIT" "$@"
        ;;
      *)
        exec "$REAL_GIT" "$@"
        ;;
    esac`,
  );
  const processMount = createLinuxProcessMountProvider({ readMountinfo: () => baseMountinfo });
  const baseline = processMount.readMountSnapshot();

  const runRejected = async (
    label: string,
    mutate: (base: Step7LaunchPayload) => {
      payload: Step7LaunchPayload;
      effectiveCommon?: string;
    },
  ) => {
    rmSync(spawnMarker, { force: true });
    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold, label);
    try {
      const { payload: basePayload, dispatch } = makePayloadAndDispatch({
        common,
        target,
        admin,
        head,
        branch: null,
        pins: pinRes.pins,
        lockFds: admission.mutatorFds(hold),
        lockFiles: admission.lockPaths(hold),
        journalDir,
      });
      const built = mutate(basePayload);
      const res = await withGitSelection(async () =>
        removeCandidate({
          repo,
          common: built.effectiveCommon ?? common,
          program: requireProgram(gitProgram()),
          payload: built.payload,
          dispatchRecord: dispatch,
          baselineMountTable: baseline,
          admission,
          hold,
          processMount,
          journalDir,
          retryCommand: "R-661",
        }),
      );
      assert.equal(res.ok, false, label);
      assert.equal(res.reason, "remove-failed", label);
      assert.equal(res.mutated, false, label + " must fail pre-spawn with mutated: false");
      assert.equal(existsSync(spawnMarker), false, label + " must not spawn Git");
      assert.equal(existsSync(target), true, label + " must preserve checkout");
    } finally {
      await admission.release(hold);
    }
  };

  // F-r2-1: prototype-inherited GIT_EXEC_PATH on env must be rejected pre-spawn.
  await runRejected("env_proto_GIT_EXEC_PATH", (base) => {
    const protoEnv = Object.create({ GIT_EXEC_PATH: evilBin }) as NodeJS.ProcessEnv;
    Object.assign(protoEnv, base.env);
    return { payload: { ...base, env: protoEnv } };
  });

  // F-r2-1: TOCTOU getter on env.GIT_EXEC_PATH (undefined on 1st read, evilBin on 2nd)
  // must never reach superviseMutator because a single flat snapshot is validated & passed.
  {
    rmSync(spawnMarker, { force: true });
    const envProbe = join(root, "env-probe-661");
    makeRealGitWrapper(
      t,
      root,
      `case "$*" in
        *"worktree remove"*)
          printf '%s' "\${GIT_EXEC_PATH:-UNSET}" > ${JSON.stringify(envProbe)}
          exec "$REAL_GIT" "$@"
          ;;
        *)
          exec "$REAL_GIT" "$@"
          ;;
      esac`,
    );
    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold);
    try {
      const { payload: basePayload, dispatch } = makePayloadAndDispatch({
        common,
        target,
        admin,
        head,
        branch: null,
        pins: pinRes.pins,
        lockFds: admission.mutatorFds(hold),
        lockFiles: admission.lockPaths(hold),
        journalDir,
      });
      const toctouEnv: NodeJS.ProcessEnv = { ...basePayload.env };
      let reads = 0;
      Object.defineProperty(toctouEnv, "GIT_EXEC_PATH", {
        enumerable: true,
        get() {
          reads++;
          return reads === 1 ? undefined : evilBin;
        },
      });
      await withGitSelection(async () =>
        removeCandidate({
          repo,
          common,
          program: requireProgram(gitProgram()),
          payload: { ...basePayload, env: toctouEnv },
          dispatchRecord: dispatch,
          baselineMountTable: baseline,
          admission,
          hold,
          processMount,
          journalDir,
          retryCommand: "R-661-TOCTOU-ENV",
        }),
      );
      assert.equal(reads, 1, "env_getter_toctou_GIT_EXEC_PATH must read each env key at most once");
      if (existsSync(envProbe)) {
        assert.equal(readFileSync(envProbe, "utf8"), "UNSET");
      }
    } finally {
      await admission.release(hold);
    }
  }

  // F-r2-1: TOCTOU getter on argv that returns a valid token first then "--force" on 2nd read
  // must read argv ONCE so "--force" can never reach superviseMutator.
  {
    const argvProbe = join(root, "argv-probe-661");
    makeRealGitWrapper(
      t,
      root,
      `case "$*" in
        *"worktree remove"*)
          printf '%s' "$*" > ${JSON.stringify(argvProbe)}
          exec "$REAL_GIT" "$@"
          ;;
        *)
          exec "$REAL_GIT" "$@"
          ;;
      esac`,
    );
    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold);
    try {
      const { payload: basePayload, dispatch } = makePayloadAndDispatch({
        common,
        target,
        admin,
        head,
        branch: null,
        pins: pinRes.pins,
        lockFds: admission.mutatorFds(hold),
        lockFiles: admission.lockPaths(hold),
        journalDir,
      });
      const toctouArgv = [...basePayload.argv];
      const firstToken = toctouArgv[0] ?? "--no-optional-locks";
      let argvReads = 0;
      Object.defineProperty(toctouArgv, 0, {
        enumerable: true,
        get() {
          argvReads++;
          return argvReads === 1 ? firstToken : "--force";
        },
      });
      await withGitSelection(async () =>
        removeCandidate({
          repo,
          common,
          program: requireProgram(gitProgram()),
          payload: { ...basePayload, argv: toctouArgv },
          dispatchRecord: dispatch,
          baselineMountTable: baseline,
          admission,
          hold,
          processMount,
          journalDir,
          retryCommand: "R-661-TOCTOU-ARGV",
        }),
      );
      assert.equal(argvReads, 1, "argv_getter_force must read each argv slot at most once");
      assert.equal(existsSync(target), true, "dirty worktree must not be force-removed");
      if (existsSync(argvProbe)) {
        assert.doesNotMatch(readFileSync(argvProbe, "utf8"), /--force/u);
      }
    } finally {
      await admission.release(hold);
    }
  }

  // Restore marker wrapper for the remaining pre-spawn rejection cases.
  makeRealGitWrapper(
    t,
    root,
    `case "$*" in
      *"worktree remove"*)
        printf 'spawned' > ${JSON.stringify(spawnMarker)}
        exec "$REAL_GIT" "$@"
        ;;
      *)
        exec "$REAL_GIT" "$@"
        ;;
    esac`,
  );

  const loaderKeys = [
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LD_AUDIT",
    "GCONV_PATH",
    "LD_DEBUG_OUTPUT",
    "HOSTALIASES",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "DYLD_FALLBACK_FRAMEWORK_PATH",
  ] as const;
  for (const key of loaderKeys) {
    await runRejected(key, (base) => ({
      payload: { ...base, env: { ...base.env, [key]: "fixture-value" } },
    }));
  }

  // Pinning strips the same overrides the validator rejects.
  {
    const saved = new Map<string, string | undefined>();
    for (const k of loaderKeys) {
      saved.set(k, process.env[k]);
      process.env[k] = "fixture-value";
    }
    try {
      const pinned = pinnedGitEnvironment();
      for (const k of loaderKeys) {
        assert.equal(pinned[k], undefined, "pinnedGitEnvironment must strip " + k);
      }
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  // F-r2-2: missing common directory fails pre-spawn with mutated: false.
  const missingCommon = join(root, "no-such-common.git");
  await runRejected("common_ENOENT", (base) => ({
    effectiveCommon: missingCommon,
    payload: {
      ...base,
      cwd: missingCommon,
      argv: [
        ...pinnedGitSettings,
        "-C",
        missingCommon,
        "--git-dir=" + missingCommon,
        "worktree",
        "remove",
        "--",
        target,
      ],
    },
  }));

  // F-r2-3: ANSI bytes in filter driver name and .smudge= rejected pre-spawn.
  await runRejected("ansi_driver_name", (base) => ({
    payload: {
      ...base,
      argv: [
        ...pinnedGitSettings,
        "-c",
        "filter.evil\u001b[31m.clean=",
        "-C",
        common,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        target,
      ],
    },
  }));
  await runRejected("disallowed_smudge_override", (base) => ({
    payload: {
      ...base,
      argv: [
        ...pinnedGitSettings,
        "-c",
        "filter.lfs.smudge=",
        "-C",
        common,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        target,
      ],
    },
  }));
  await runRejected("whitespace_only_driver_name", (base) => ({
    payload: {
      ...base,
      argv: [
        ...pinnedGitSettings,
        "-c",
        "filter.   .clean=",
        "-C",
        common,
        "--git-dir=" + common,
        "worktree",
        "remove",
        "--",
        target,
      ],
    },
  }));

  // F1 (#661 F-r2-3 regression): legitimate filter driver name containing space (0x20) is allowed.
  {
    rmSync(spawnMarker, { force: true });
    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold);
    try {
      const { payload, dispatch } = makePayloadAndDispatch({
        common,
        target,
        admin,
        head,
        branch: null,
        pins: pinRes.pins,
        lockFds: admission.mutatorFds(hold),
        lockFiles: admission.lockPaths(hold),
        journalDir,
      });
      await withGitSelection(async () =>
        removeCandidate({
          repo,
          common,
          program: requireProgram(gitProgram()),
          payload: {
            ...payload,
            argv: [
              ...pinnedGitSettings,
              "-c",
              "filter.with space.clean=",
              "-c",
              "filter.with space.process=",
              "-c",
              "filter.with space.required=false",
              "-C",
              common,
              "--git-dir=" + common,
              "worktree",
              "remove",
              "--",
              target,
            ],
          },
          dispatchRecord: dispatch,
          baselineMountTable: baseline,
          admission,
          hold,
          processMount,
          journalDir,
          retryCommand: "R-661-F1-SPACE",
        }),
      );
      assert.equal(
        existsSync(spawnMarker),
        true,
        "F1: filter.with space.clean= must be allowed to spawn git worktree remove",
      );
    } finally {
      await admission.release(hold);
    }
  }

  // O-r2-1: procHidesPeers() must fail closed when /proc mount root (fields[3]) is not "/".
  assert.equal(
    groupHasLiveMembers(42424, {
      platform: "linux",
      kill: () => true,
      readdir: () => ["42424"],
      readFile: () => "42424 (git) Z 1 42424 42424 0 -1 0",
      readMountinfo: () => "21 20 0:4 /sub /proc rw,nosuid,nodev,noexec,relatime - proc proc rw\n",
    }),
    true,
    "O-r2-1: non-root /proc mount must fail closed",
  );

  // O-r2-3: sanitizeStderrTail strips OSC (BEL & ST) and C1 CSI (\u009b) escapes.
  makeRealGitWrapper(
    t,
    root,
    `case "$*" in
      *"worktree remove"*)
        printf '\\033]0;evil-title\\007\\033]2;evil-st\\033\\\\\\302\\23331mfatal: clean-msg\\302\\2330m\\n' >&2
        exit 128
        ;;
      *)
        exec "$REAL_GIT" "$@"
        ;;
    esac`,
  );
  {
    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold);
    try {
      const { payload, dispatch } = makePayloadAndDispatch({
        common,
        target,
        admin,
        head,
        branch: null,
        pins: pinRes.pins,
        lockFds: admission.mutatorFds(hold),
        lockFiles: admission.lockPaths(hold),
        journalDir,
      });
      const res = await withGitSelection(async () =>
        removeCandidate({
          repo,
          common,
          program: requireProgram(gitProgram()),
          payload,
          dispatchRecord: dispatch,
          baselineMountTable: baseline,
          admission,
          hold,
          processMount,
          journalDir,
          retryCommand: "R-661-O-r2-3",
        }),
      );
      assert.equal(res.ok, false);
      assert.doesNotMatch(res.detail, /evil-title|evil-st/u);
      assert.equal(res.detail.includes("\u001b"), false);
      assert.equal(res.detail.includes("\u009b"), false);
      assert.match(res.detail, /fatal: clean-msg/u);
    } finally {
      await admission.release(hold);
    }
  }
});

void test("WL-process-container-mount before Git starts keeps the checkout with exit code zero", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, git } = makeFixture(t);
  const wt = join(root, "wt-container");
  git(repo, "worktree", "add", "--detach", wt, "HEAD");
  const target = realpathSync(wt);
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
  assert.equal(pinRes.ok, true);

  const admission = createLinuxAdmissionProvider({ lockDir });
  const hold = await admission.acquire(
    [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(hold);
  t.after(() => admission.release(hold));

  const { payload, dispatch } = makePayloadAndDispatch({
    common,
    target,
    admin,
    head,
    branch: null,
    pins: pinRes.pins,
    lockFds: admission.mutatorFds(hold),
    lockFiles: admission.lockPaths(hold),
    journalDir,
  });
  const processMount = createLinuxProcessMountProvider({
    readMountinfo: () => baseMountinfo,
    processSource: () => ({
      paths: [],
      complete: true,
      partial: false,
      match: () => ({ active: false, exposed: true, container: true }),
    }),
  });
  const baseline = processMount.readMountSnapshot();

  const res = await withGitSelection(async () =>
    removeCandidate({
      repo,
      common,
      program: requireProgram(gitProgram()),
      payload,
      dispatchRecord: dispatch,
      baselineMountTable: baseline,
      admission,
      hold,
      processMount: { ...processMount, hasMountExceptions: true },
      journalDir,
      retryCommand: "R",
    }),
  );
  assert.equal(res.ok, false);
  assert.equal(res.reason, "container-mount");
  assert.equal(res.exitCode, 0);
  assert.equal(res.mutated, false);
  assert.ok(existsSync(target));
});

void test("T7: pre-removal mount-exception scan disambiguates every non-container failure with exitCode 0 and preserves remove-failed on payload error", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, git } = makeFixture(t);
  const wt = join(root, "wt-pre-removal");
  git(repo, "worktree", "add", "--detach", wt, "HEAD");
  const target = realpathSync(wt);
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  const pinRes = await captureCheckoutPins(utf8PathBytes(target), utf8PathBytes(admin));
  assert.equal(pinRes.ok, true);

  const procNext = "lsof -nP +D " + shellQuote(target);
  const nestedPath = join(target, "submount");
  const uncertainValue = { reason: "container-probe-failed" };

  interface PreRemovalCase {
    readonly name: string;
    readonly scan: () => Promise<{
      readonly view: {
        readonly paths: string[];
        readonly complete: boolean;
        readonly partial?: boolean;
        readonly failure?: string;
        readonly match?: () => {
          readonly active: boolean;
          readonly exposed: boolean;
          readonly container?: boolean;
          readonly nested?: string;
          readonly uncertain?: unknown;
        };
      };
      readonly observedAt: number;
      readonly mountTable:
        | ReturnType<ReturnType<typeof createLinuxProcessMountProvider>["readMountSnapshot"]>
        | undefined;
    }>;
    readonly expectedReason: "nested-mount" | "checkout-process" | "unknown-checkout-process";
    readonly expectedNext: string;
    readonly expectedDetail: string;
  }

  const baseProvider = createLinuxProcessMountProvider({
    readMountinfo: () => baseMountinfo,
    processSource: () => ({ paths: [], complete: true, partial: false }),
  });
  const baseline = baseProvider.readMountSnapshot();

  const cases: readonly PreRemovalCase[] = [
    {
      name: "mountTable === undefined",
      scan: () =>
        Promise.resolve({
          view: {
            paths: [],
            complete: true,
            partial: false,
            match: () => ({ active: false, exposed: false }),
          },
          observedAt: performance.now(),
          mountTable: undefined,
        }),
      expectedReason: "unknown-checkout-process",
      expectedNext: procNext + " # Unreadable or invalid /proc/self/mountinfo",
      expectedDetail: "Pre-removal mountinfo snapshot unavailable.",
    },
    {
      name: "view.failure !== undefined",
      scan: () =>
        Promise.resolve({
          view: { paths: [], complete: false, partial: true, failure: "procfs unreadable" },
          observedAt: performance.now(),
          mountTable: baseline,
        }),
      expectedReason: "unknown-checkout-process",
      expectedNext: procNext + " # procfs unreadable",
      expectedDetail: "Pre-removal process scan failed: procfs unreadable",
    },
    {
      name: "match === undefined",
      scan: () =>
        Promise.resolve({
          view: { paths: [], complete: true, partial: false },
          observedAt: performance.now(),
          mountTable: baseline,
        }),
      expectedReason: "unknown-checkout-process",
      expectedNext: procNext + " # missing process scan match",
      expectedDetail: "Pre-removal process scan returned no match.",
    },
    {
      name: "match.nested !== undefined",
      scan: () =>
        Promise.resolve({
          view: {
            paths: [],
            complete: true,
            partial: false,
            match: () => ({ active: false, exposed: false, nested: nestedPath }),
          },
          observedAt: performance.now(),
          mountTable: baseline,
        }),
      expectedReason: "nested-mount",
      expectedNext: nestedMountNext(nestedPath),
      expectedDetail: "Nested mount before removal.",
    },
    {
      name: "match.active === true",
      scan: () =>
        Promise.resolve({
          view: {
            paths: [],
            complete: true,
            partial: false,
            match: () => ({ active: true, exposed: false }),
          },
          observedAt: performance.now(),
          mountTable: baseline,
        }),
      expectedReason: "checkout-process",
      expectedNext: procNext,
      expectedDetail: "Active process holds checkout before removal.",
    },
    {
      name: "match.uncertain !== undefined",
      scan: () =>
        Promise.resolve({
          view: {
            paths: [],
            complete: true,
            partial: false,
            match: () => ({ active: false, exposed: false, uncertain: uncertainValue }),
          },
          observedAt: performance.now(),
          mountTable: baseline,
        }),
      expectedReason: "unknown-checkout-process",
      expectedNext: procNext + " # " + JSON.stringify(uncertainValue),
      expectedDetail: "Uncertain process or container mount before removal.",
    },
    {
      name: "view.partial === true",
      scan: () =>
        Promise.resolve({
          view: {
            paths: [],
            complete: false,
            partial: true,
            match: () => ({ active: false, exposed: false }),
          },
          observedAt: performance.now(),
          mountTable: baseline,
        }),
      expectedReason: "unknown-checkout-process",
      expectedNext: procNext,
      expectedDetail: "Incomplete process scan before removal.",
    },
    {
      name: "scanBatchWithSnapshot throws",
      scan: () => Promise.reject(new Error("SECRET_RAW_SCAN_MESSAGE")),
      expectedReason: "unknown-checkout-process",
      expectedNext: procNext + " # pre-removal process scan failed",
      expectedDetail: "Pre-removal process scan threw before removal.",
    },
    {
      name: "view.match throws",
      scan: () =>
        Promise.resolve({
          view: {
            paths: [],
            complete: true,
            partial: false,
            match: () => {
              throw new Error("SECRET_RAW_MATCH_MESSAGE");
            },
          },
          observedAt: performance.now(),
          mountTable: baseline,
        }),
      expectedReason: "unknown-checkout-process",
      expectedNext: procNext + " # pre-removal process scan failed",
      expectedDetail: "Pre-removal process scan threw before removal.",
    },
  ];

  const admission = createLinuxAdmissionProvider({ lockDir });

  for (let i = 0; i < cases.length; i++) {
    const tc = cases[i] as PreRemovalCase;
    const caseJournal = join(journalDir, "case-" + String(i));
    mkdirSync(caseJournal, { mode: 0o700 });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold, tc.name);
    const { payload, dispatch } = makePayloadAndDispatch({
      common,
      target,
      admin,
      head,
      branch: null,
      pins: pinRes.pins,
      lockFds: admission.mutatorFds(hold),
      lockFiles: admission.lockPaths(hold),
      journalDir: caseJournal,
    });

    const res = await withGitSelection(async () =>
      removeCandidate({
        repo,
        common,
        program: requireProgram(gitProgram()),
        payload,
        dispatchRecord: dispatch,
        baselineMountTable: baseline,
        admission,
        hold,
        processMount: {
          ...baseProvider,
          hasMountExceptions: true,
          scanBatchWithSnapshot: tc.scan as typeof baseProvider.scanBatchWithSnapshot,
        },
        journalDir: caseJournal,
        retryCommand: "R-T7",
      }),
    );

    assert.equal(res.ok, false, tc.name);
    assert.equal(res.reason, tc.expectedReason, tc.name);
    assert.equal(res.next, tc.expectedNext, tc.name);
    assert.equal(res.detail, tc.expectedDetail, tc.name);
    assert.equal(res.exitCode, 0, tc.name);
    assert.equal(res.mutated, false, tc.name);
    assert.equal(res.next.includes("SECRET_RAW_"), false, tc.name);
    assert.ok(existsSync(target), tc.name);
  }

  // True pre-spawn payload error still returns remove-failed with exitCode 1.
  const badJournal = join(journalDir, "case-bad-payload");
  mkdirSync(badJournal, { mode: 0o700 });
  const badHold = await admission.acquire(
    [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(badHold);
  const { payload: badPayload, dispatch: badDispatch } = makePayloadAndDispatch({
    common,
    target,
    admin,
    head,
    branch: null,
    pins: pinRes.pins,
    lockFds: admission.mutatorFds(badHold),
    lockFiles: admission.lockPaths(badHold),
    journalDir: badJournal,
  });
  const badRes = await withGitSelection(async () =>
    removeCandidate({
      repo,
      common,
      program: requireProgram(gitProgram()),
      payload: { ...badPayload, cwd: "/nonexistent-cwd" },
      dispatchRecord: badDispatch,
      baselineMountTable: baseline,
      admission,
      hold: badHold,
      processMount: { ...baseProvider, hasMountExceptions: true },
      journalDir: badJournal,
      retryCommand: "R-T7-BAD",
    }),
  );
  assert.equal(badRes.ok, false);
  assert.equal(badRes.reason, "remove-failed");
  assert.equal(badRes.exitCode, 1);
  assert.equal(badRes.mutated, false);
});
