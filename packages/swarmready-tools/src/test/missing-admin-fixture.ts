import assert from "node:assert/strict";
import {
  existsSync,
  readdirSync,
  readlinkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";

import { createLinuxAdmissionProvider } from "../worktree/admission.ts";
import { reasonExit } from "../worktree/contract.ts";
import type { ProofPolicy } from "../worktree/export-proof.ts";
import type { Observation } from "../worktree/forge.ts";
import { runtimeProgram } from "../worktree/git-program.ts";
import { dispatchRecordPath, terminalRecordPath } from "../worktree/journal.ts";
import { createLinuxProcessMountProvider } from "../worktree/process-mount.ts";
import { computeClosePlanSha256 } from "../worktree/release-hook.ts";
import {
  executeRetire,
  parseRetireArgs,
  type ParsedRetireArgs,
  type RetireRow,
} from "../worktree/retire-run.ts";
import { retireEnvironment } from "../worktree/retire.ts";
import {
  execFileSync,
  lockFixtureRoot,
  missingAdminGitTemplate,
  restoreGitTemplate,
} from "./worktree-process.ts";

export function snapshot(target: string): [string, number, number, string | Buffer | null][] {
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

const remoteTemplate = { initArgs: ["--bare"] };

interface Fixture {
  run(change?: () => void, repair?: string): Promise<RetireRow>;
  dispatch: string;
  completed: string;
  committed(): boolean;
  recovery(): string;
  before(): ReturnType<typeof snapshot> | undefined;
  fault: { process: boolean; container: boolean; mount: string; lateLock: boolean };
  loseLock(): void;
  claims(active: boolean): void;
  remote: string;
  target: string;
  admin: string;
  common: string;
  repo: string;
  root: string;
  git(cwd: string, ...args: string[]): string;
  file(name: string): string;
  outside: string;
  lockDir: string;
  journalDir: string;
  userConfigPath: string;
  parsed: ParsedRetireArgs;
  observation: Observation;
  revoke(): void;
  counts(): { releases: number; spawns: number; sealed: boolean };
}

export function fixture(t: TestContext, variant = "attached", base = lockFixtureRoot()): Fixture {
  const root = mkdtempSync(join(base, "w8-retire-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo"),
    target = join(root, "linked"),
    common = join(repo, ".git"),
    outside = join(root, "outside");
  const lockDir = join(root, "locks"),
    journalDir = join(root, "journal"),
    userConfigPath = join(root, "user.json");
  for (const dir of [lockDir, journalDir, outside]) mkdirSync(dir, { mode: 0o700 });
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
  restoreGitTemplate(repo, missingAdminGitTemplate);
  const head = git(repo, "rev-parse", "HEAD");
  const remote = join(root, "remote.git");
  restoreGitTemplate(remote, remoteTemplate);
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

export function rejection(name: string, change: (f: Fixture) => void, variant = "attached"): void {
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
