import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  linkSync,
  symlinkSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { createEvidenceStore } from "../evidence/create.ts";
import { childProcess } from "../test/worktree-process.ts";
import {
  adminAdmissionKey,
  admissionLockFilename,
  createLinuxAdmissionProvider,
  pathAdmissionKey,
  probeAdmissionHeld,
} from "./admission.ts";
import { advisoryCachePath, publishAdvisoryCache, readAdvisoryCache } from "./advisory.ts";
import { containerMounts } from "./containers.ts";
import { reasonExit, rowsError } from "./contract.ts";
import type { Forge, Observation } from "./forge.ts";
import { inventory } from "./inventory.ts";
import { defaultJournalDir } from "./journal.ts";
import {
  createDispatchRecord,
  dispatchRecordPath,
  terminalRecordPath,
  utf8PathBytes,
  writeDispatchRecord,
} from "./journal.ts";
import { loadRetireProject } from "./missing-admin-release.ts";
import { ownerReceiptPath } from "./owner-receipt.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";
import { alias, extendedAcl, privacyFixture } from "./process-privacy.test.ts";
import { captureCheckoutPins } from "./recovery.ts";
import { computeClosePlanSha256 } from "./release.ts";
import { computeCheckoutId, readResourceRecord } from "./resource-registry.ts";
import { retire, type RetireEnvironment, type RetireRuntimeOverrides } from "./retire.ts";
import { StalledWitnessError } from "./stall-witness.ts";

const cliPath = join(import.meta.dirname, "../cli.ts");
const { execFileSync, spawnSync } = childProcess;

const baseEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
delete baseEnv.SWARMREADY_NODE;
delete baseEnv.SWARMREADY_PACKAGE_ROOT;
delete baseEnv.SWARMREADY_LAUNCHER_NODE;

function nonTmpRoot(): string {
  const state = process.env.XDG_STATE_HOME;
  if (state !== undefined && state !== "" && !state.startsWith("/tmp")) {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    return state;
  }
  const fallback = join(homedir(), ".local", "state");
  mkdirSync(fallback, { recursive: true, mode: 0o700 });
  return fallback;
}

const baseMountinfo = [
  "20 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
  "21 20 0:4 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
].join("\n");

function first<T>(items: readonly T[], label?: string): T {
  const item = items[0];
  assert.ok(item !== undefined, label ?? "expected at least one item");
  return item;
}

function idleProcessMount() {
  return createLinuxProcessMountProvider({
    readMountinfo: () => baseMountinfo,
    processSource: () => ({
      paths: [],
      complete: true,
      partial: false,
      match: () => ({ active: false, exposed: false }),
    }),
  });
}

function ageRecursive(dir: string, past: Date): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) ageRecursive(full, past);
    else utimesSync(full, past, past);
  }
  utimesSync(dir, past, past);
}

function ageTree(rootDir: string, adminDir: string, ageHours = 48): void {
  const past = new Date(Date.now() - ageHours * 3600 * 1000);
  ageRecursive(rootDir, past);
  ageRecursive(adminDir, past);
}

interface RepoFixture {
  readonly root: string;
  readonly remote: string;
  readonly repo: string;
  readonly common: string;
  readonly head: string;
  readonly lockDir: string;
  readonly journalDir: string;
  readonly advisoryDir: string;
  readonly configDir: string;
  readonly env: RetireEnvironment;
  git(cwd: string, ...args: string[]): string;
  addDetached(name: string, ref?: string): { target: string; admin: string };
  addBranch(name: string, branch: string): { target: string; admin: string; head: string };
  baseFlags(extra?: string[]): string[];
  baseOverrides(extra?: Partial<RetireRuntimeOverrides>): RetireRuntimeOverrides;
}

function makeFixture(t: TestContext): RepoFixture {
  const root = realpathSync(mkdtempSync(join(nonTmpRoot(), "w6s5-2-e2e-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, "origin.git");
  const repo = join(root, "repo");
  const lockDir = join(root, "locks");
  const journalDir = join(root, "journal");
  const advisoryDir = join(root, "state", "swarmready");
  const configDir = join(root, "config", "swarmready");
  mkdirSync(lockDir, { mode: 0o700 });
  mkdirSync(journalDir, { mode: 0o700 });
  mkdirSync(advisoryDir, { recursive: true, mode: 0o700 });
  mkdirSync(configDir, { recursive: true, mode: 0o700 });

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, env: baseEnv, encoding: "utf8" }).trim();

  git(root, "init", "--bare", "-q", "-b", "main", remote);
  git(root, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "README.md"), "hello\n");
  git(repo, "add", "README.md");
  git(
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@localhost",
    "commit",
    "-q",
    "-m",
    "init",
  );
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "-u", "origin", "main");
  const head = git(repo, "rev-parse", "HEAD");
  const common = realpathSync(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"));

  const env: RetireEnvironment = {
    platform: "linux",
    runtime: { argv0: process.execPath, versions: { node: process.versions.node } },
    execPath: process.execPath,
    cwd: repo,
    script: cliPath,
    packageRoot: undefined,
    launcherNode: undefined,
    env: {
      ...baseEnv,
      XDG_STATE_HOME: join(root, "state"),
      XDG_CONFIG_HOME: join(root, "config"),
    },
  };

  const addDetached = (name: string, ref = "HEAD") => {
    const wt = join(root, name);
    git(repo, "worktree", "add", "-q", "--detach", wt, ref);
    const target = realpathSync(wt);
    const admin = realpathSync(git(target, "rev-parse", "--absolute-git-dir"));
    ageTree(target, admin);
    return { target, admin };
  };

  const addBranch = (name: string, branch: string) => {
    const wt = join(root, name);
    git(repo, "worktree", "add", "-q", "-b", branch, wt, "HEAD");
    const target = realpathSync(wt);
    const admin = realpathSync(git(target, "rev-parse", "--absolute-git-dir"));
    git(target, "push", "-q", "-u", "origin", branch);
    const bHead = git(target, "rev-parse", "HEAD");
    ageTree(target, admin);
    return { target, admin, head: bHead };
  };

  const baseFlags = (extra: string[] = []) => [
    "--repo-dir",
    repo,
    "--default-branch",
    "main",
    "--ownership",
    "none",
    "--min-idle-hours",
    "1",
    "--trusted-remote",
    "origin=" + remote,
    "--unknown-ignored-bytes",
    "1024",
    "--classify-command",
    "echo classify",
    "--export-command",
    "echo export",
    ...extra,
  ];

  const baseOverrides = (extra: Partial<RetireRuntimeOverrides> = {}): RetireRuntimeOverrides => ({
    processMount: idleProcessMount(),
    lockDir,
    journalDir,
    advisoryDir,
    ...extra,
  });

  return {
    root,
    remote,
    repo,
    common,
    head,
    lockDir,
    journalDir,
    advisoryDir,
    configDir,
    env,
    git,
    addDetached,
    addBranch,
    baseFlags,
    baseOverrides,
  };
}

function makeMergedForge(
  repository: string,
  pullsByBranch: Record<
    string,
    {
      head: string;
      state?: "open" | "merged" | "closed";
      labels?: string[];
      labelsComplete?: boolean;
      complete?: boolean;
      observedAt?: number;
      expiresAt?: number;
      upstream?: "present" | "deleted" | "unknown";
    }
  >,
  nowFn: () => number = Date.now,
): { forge: Forge; calls: string[] } {
  const calls: string[] = [];
  const forge: Forge = {
    repository,
    maxAgeMs: 60_000,
    now: nowFn,
    lookup(branch: string): Observation {
      calls.push(branch);
      const spec = pullsByBranch[branch];
      const t = nowFn();
      if (spec === undefined) {
        return {
          pulls: [],
          complete: true,
          observedAt: t,
          expiresAt: t + 60_000,
          upstream: "present",
        };
      }
      return {
        pulls: [
          {
            number: 42,
            repository,
            branch,
            state: spec.state ?? "merged",
            head: spec.head,
            labels: spec.labels ?? [],
            labelsComplete: spec.labelsComplete ?? true,
          },
        ],
        complete: spec.complete ?? true,
        observedAt: spec.observedAt ?? t,
        expiresAt: spec.expiresAt ?? t + 60_000,
        upstream: spec.upstream ?? "present",
      };
    },
  };
  return { forge, calls };
}

// =========================================================================
// 1. WL-clean-idle (positive full CLI retire!)
// =========================================================================
void test("WL-clean-idle positive full CLI retire removes clean aged checkout and preserves branch and peers", (t) => {
  const fx = makeFixture(t);
  const peer = fx.addDetached("wt-peer");
  const { target, admin } = fx.addDetached("wt-clean");

  // Give the index stale stat data (touch file mtime backward while keeping aged).
  const readme = join(target, "README.md");
  const older = new Date(Date.now() - 72 * 3600 * 1000);
  utimesSync(readme, older, older);

  const cliEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    XDG_STATE_HOME: join(fx.root, "state"),
    XDG_CONFIG_HOME: join(fx.root, "config"),
  };
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      new URL("../test/idle-process.ts", import.meta.url).href,
      cliPath,
      "worktree",
      "retire",
      ...fx.baseFlags(["--path", target, "--json"]),
    ],
    { cwd: fx.repo, env: cliEnv, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const envelope = JSON.parse(result.stdout) as {
    ok: boolean;
    data: { verdict: string; reason: string; next: string; path: string }[];
    error: unknown;
  };
  assert.equal(envelope.ok, true);
  assert.equal(envelope.error, null);
  assert.equal(envelope.data.length, 1);
  const row = first(envelope.data);
  assert.equal(row.verdict, "retired", JSON.stringify(envelope.data));
  assert.equal(row.reason, "retired");
  assert.match(row.next, /worktree list --porcelain/u);

  // Target and admin are gone; peer and main branch remain intact.
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(admin), false);
  assert.equal(existsSync(peer.target), true);
  assert.equal(fx.git(fx.repo, "rev-parse", "--verify", "refs/heads/main"), fx.head);
});

// =========================================================================
// 2. WL-shared-stash (leaves refs/stash untouched and out of diagnostics)
// =========================================================================
void test("WL-shared-stash retires checkout leaving refs/stash intact and omitted from output", async (t) => {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-clean-s");
  writeFileSync(join(target, "README.md"), "stashed edit\n");
  fx.git(
    target,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@localhost",
    "stash",
    "push",
    "-q",
    "-m",
    "shared-secret-stash",
  );
  const stashOid = fx.git(fx.repo, "rev-parse", "refs/stash");
  ageTree(target, realpathSync(fx.git(target, "rev-parse", "--absolute-git-dir")));

  const res = await retire(fx.baseFlags(["--path", target]), true, fx.env, fx.baseOverrides());
  assert.equal(res.rows.length, 1);
  const row = first(res.rows);
  assert.equal(row.verdict, "retired");
  assert.equal(row.reason, "retired");
  assert.equal(existsSync(target), false);
  assert.equal(fx.git(fx.repo, "rev-parse", "refs/stash"), stashOid);
  const serialized = JSON.stringify(res);
  assert.doesNotMatch(serialized, /stash/iu);
});

// =========================================================================
// 3. WL-live-retirement (explicit --path and landing --branch B --mode auto; never reads advisory)
// =========================================================================
void test("WL-live-retirement derives verdicts from live state for explicit --path and --branch B --mode auto", async (t) => {
  const fx = makeFixture(t);
  const dirty = fx.addDetached("wt-dirty-cached-eligible");
  writeFileSync(join(dirty.target, "README.md"), "live-edit\n");
  const clean = fx.addBranch("wt-landing", "feat/landed");

  // Write a misleading advisory cache claiming `dirty` is eligible and `clean` is not.
  const cacheFile = advisoryCachePath(fx.advisoryDir, utf8PathBytes(fx.common));
  writeFileSync(
    cacheFile,
    JSON.stringify({
      schema: 1,
      repo: "0".repeat(64),
      at: Math.floor(Date.now() / 1000),
      observed_at: new Date().toISOString(),
      ttl_seconds: 900,
      min_idle_hours: 1,
      count: 1,
      eligible: ["0000000000000000"],
    }),
    { mode: 0o600 },
  );

  // Explicit --path on live-dirty checkout -> Keep (tracked-edits) despite cache!
  const dirtyRes = await retire(
    fx.baseFlags(["--path", dirty.target]),
    true,
    fx.env,
    fx.baseOverrides(),
  );
  const dirtyRow = first(dirtyRes.rows);
  assert.equal(dirtyRow.verdict, "keep");
  assert.equal(dirtyRow.reason, "tracked-edits");
  assert.equal(existsSync(dirty.target), true);

  // Landing --branch feat/landed --mode auto with global switch enabled in user config -> Retired!
  const userCfg = join(fx.configDir, "worktree.json");
  writeFileSync(userCfg, JSON.stringify({ retire: "auto", autoRetireEnabled: true }) + "\n", {
    mode: 0o600,
  });
  const { forge } = makeMergedForge("owner/repo", { "feat/landed": { head: clean.head } });
  const landingRes = await retire(
    fx.baseFlags(["--branch", "feat/landed", "--mode", "auto", "--user-config", userCfg]),
    true,
    fx.env,
    fx.baseOverrides({ forge }),
  );
  assert.equal(landingRes.rows.length, 1);
  const landingRow = first(landingRes.rows);
  assert.equal(landingRow.verdict, "retired", JSON.stringify(landingRes.rows));
  assert.equal(landingRow.reason, "retired");
  assert.equal(existsSync(clean.target), false);
  // Local branch ref preserved after landing retirement.
  assert.equal(fx.git(fx.repo, "rev-parse", "--verify", "refs/heads/feat/landed"), clean.head);
});

void test("WL-process-container-revalidation keeps a checkout when a runtime reports a new bind", async (t) => {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-runtime-revalidation");
  const socket = join(fx.root, "runtime.sock");
  let mounted = false;
  let listRequests = 0;
  const server = createServer((req, res) => {
    if (req.url === "/containers/json") {
      listRequests++;
      res.end(JSON.stringify(mounted ? [{ Id: "c1" }] : []));
    } else if (req.url === "/containers/c1/json") {
      res.end(JSON.stringify({ Mounts: [{ Type: "bind", Source: target }] }));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const idle = idleProcessMount();
  const res = await retire(
    fx.baseFlags(["--path", target]),
    true,
    fx.env,
    fx.baseOverrides({
      processMount: {
        ...idle,
        async scanBatchWithSnapshot(candidates, allowlist) {
          const scan = await idle.scanBatchWithSnapshot(candidates, allowlist);
          const overlaps = await containerMounts([socket]);
          return {
            ...scan,
            view: {
              ...scan.view,
              match(path) {
                const container = overlaps(path);
                return { active: false, exposed: container, container };
              },
            },
          };
        },
      },
      onAfterRelease() {
        assert.equal(listRequests, 1);
        mounted = true;
      },
    }),
  );
  const row = first(res.rows);
  assert.equal(row.verdict, "keep");
  assert.equal(row.reason, "container-mount");
  assert.equal(listRequests, 2);
  assert.ok(existsSync(target));
});

void test("WL-process-privacy-revalidation keeps a checkout when privacy is lost after release", async (t) => {
  const changes = [
    { name: "directory mode", settings: () => ({ mode: 0o755 }) },
    { name: "directory owner", settings: (owner: number) => ({ owner: owner + 1 }) },
    { name: "extended ACL", settings: () => ({ acl: extendedAcl }) },
    {
      name: "overlapping bind mount",
      settings: (_owner: number, target: string) => ({ mounts: alias(target) }),
    },
    { name: "failed ACL inspection", settings: () => ({ aclStatus: 1 }) },
  ];
  for (const change of changes) {
    await t.test(change.name, async (subtest) => {
      const fx = makeFixture(subtest);
      const { target } = fx.addDetached("wt-privacy-revalidation");
      const idle = idleProcessMount();
      let scans = 0;
      let privacyChecks = 0;
      let settings: Partial<ReturnType<typeof privacyFixture>["settings"]> = {};
      const result = await retire(
        fx.baseFlags(["--path", target]),
        true,
        fx.env,
        fx.baseOverrides({
          processMount: {
            ...idle,
            async scanBatchWithSnapshot(candidates, allowlist) {
              scans++;
              const privacy = privacyFixture(subtest, target);
              Object.assign(privacy.settings, settings);
              const scan = await idle.scanBatchWithSnapshot(candidates, allowlist);
              return {
                ...scan,
                view: {
                  ...scan.view,
                  match(path, allow, admin) {
                    assert.equal(path, target);
                    privacyChecks++;
                    return privacy.check(allow, admin);
                  },
                },
              };
            },
          },
          onAfterRelease() {
            assert.equal(scans, 1);
            assert.equal(privacyChecks, 1);
            settings = change.settings(process.getuid?.() ?? 1000, target);
          },
        }),
      );
      const row = first(result.rows);
      assert.equal(scans, 2);
      assert.equal(privacyChecks, 2);
      assert.equal(row.verdict, "keep");
      assert.equal(row.reason, "unknown-checkout-process");
      if (change.name !== "failed ACL inspection") assert.ok(row.next.endsWith(' # "worker"'));
      assert.ok(existsSync(target));
    });
  }
});

// =========================================================================
// 4. WL-revalidation-race (state/HEAD/file changed during release or between Steps 5 and 6 -> kept!)
// =========================================================================
void test("WL-revalidation-race keeps checkout when file, lock, or HEAD changes between Steps 4, 5, and 6", async (t) => {
  // Variant A: tracked edit injected right after Step 4 release, before Step 5 revalidation.
  {
    const fx = makeFixture(t);
    const { target } = fx.addDetached("wt-race-step5");
    const res = await retire(
      fx.baseFlags(["--path", target]),
      true,
      fx.env,
      fx.baseOverrides({
        onAfterRelease: () => {
          writeFileSync(join(target, "README.md"), "race-during-release\n");
        },
      }),
    );
    assert.equal(res.rows.length, 1);
    const row = first(res.rows);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "tracked-edits");
    assert.equal(existsSync(target), true);
  }

  // Variant B: worktree locked right after Step 4 release, before Step 5 revalidation.
  {
    const fx = makeFixture(t);
    const { target } = fx.addDetached("wt-race-lock");
    const res = await retire(
      fx.baseFlags(["--path", target]),
      true,
      fx.env,
      fx.baseOverrides({
        onAfterRelease: () => {
          fx.git(fx.repo, "worktree", "lock", target);
        },
      }),
    );
    assert.equal(res.rows.length, 1);
    const row = first(res.rows);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "worktree-lock");
    assert.equal(existsSync(target), true);
  }

  // Variant C: tracked file edited between Step 5 and Step 6 (caught by Step 6.2 nsec check!).
  {
    const fx = makeFixture(t);
    const { target } = fx.addDetached("wt-race-step6");
    const res = await retire(
      fx.baseFlags(["--path", target]),
      true,
      fx.env,
      fx.baseOverrides({
        onBeforeSeal: () => {
          writeFileSync(join(target, "README.md"), "race-before-seal\n");
        },
      }),
    );
    assert.equal(res.rows.length, 1);
    const row = first(res.rows);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "tracked-edits");
    assert.equal(existsSync(target), true);
  }
});

// =========================================================================
// 5. WL-concurrent-retirement (live holder -> admission-timeout -> R; completed -> already-retired)
// =========================================================================
void test("WL-concurrent-retirement returns admission-timeout -> R when contender holds lock, and already-retired after release", async (t) => {
  const fx = makeFixture(t);
  const { target, admin } = fx.addDetached("wt-contended");
  const admission = createLinuxAdmissionProvider({ lockDir: fx.lockDir });
  const keys = [pathAdmissionKey(fx.common, target), adminAdmissionKey(fx.common, admin)];
  const hold = await admission.acquire(keys, "exclusive", performance.now() + 2000);
  assert.ok(hold);
  t.after(() => admission.release(hold));

  // Contender holds lock past admitBudgetMs -> admission-timeout -> R + fuser diagnostic, untouched!
  const timedOut = await retire(
    fx.baseFlags(["--path", target]),
    true,
    fx.env,
    fx.baseOverrides({ admitBudgetMs: 80 }),
  );
  assert.equal(timedOut.rows.length, 1);
  const timedOutRow = first(timedOut.rows);
  assert.equal(timedOutRow.verdict, "keep");
  assert.equal(timedOutRow.reason, "admission-timeout");
  assert.match(timedOutRow.next, /swarmready worktree retire .* --path /u);
  assert.match(timedOutRow.diagnostic ?? "", /^fuser -v /u);
  assert.equal(existsSync(target), true);

  // Release lock, retire once -> retired, then second invocation on same path -> already-retired or registration-missing!
  await admission.release(hold);
  const firstRes = await retire(fx.baseFlags(["--path", target]), true, fx.env, fx.baseOverrides());
  assert.equal(first(firstRes.rows).verdict, "retired");
  assert.equal(existsSync(target), false);
  const second = await retire(fx.baseFlags(["--path", target]), true, fx.env, fx.baseOverrides());
  const secondRow = first(second.rows);
  assert.equal(secondRow.verdict, "keep");
  assert.equal(secondRow.reason, "registration-missing");
});

// =========================================================================
// 6. WL-git-removal-failed (unforced removal failure -> remove-failed exit 1, B13 Branch 1 & 3, F19 batchHalted)
// =========================================================================
void test("WL-git-removal-failed classifies Branch 1, Branch 3 orphan -> recovery-required, and halts batch on F19", async (t) => {
  // Branch 1: dirty file injected right before Step 7 spawn -> unforced git remove fails (exit 128), checkout intact.
  {
    const fx = makeFixture(t);
    const { target } = fx.addDetached("wt-fail-b1");
    const res = await retire(
      fx.baseFlags(["--path", target]),
      true,
      fx.env,
      fx.baseOverrides({
        onBeforeRemove: () => {
          writeFileSync(join(target, "untracked-last-second.txt"), "keep\n");
        },
      }),
    );
    assert.equal(res.rows.length, 1);
    const row = first(res.rows);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "remove-failed");
    assert.equal(reasonExit(row.reason, row.mutated), 1);
    assert.ok(
      rowsError(
        res.rows.map((r) =>
          r.mutated === undefined
            ? { reason: r.reason, next: r.next }
            : { reason: r.reason, next: r.next, mutated: r.mutated },
        ),
      ) !== null,
    );
    assert.match(row.next, /swarmready worktree retire /u);
    assert.equal(existsSync(target), true);
  }

  // F19 surviving mutator -> batchHalted: second sibling is immediately halted (batch-halted -> R) and locks released!
  {
    const fx = makeFixture(t);
    const first = fx.addDetached("wt-f19-a");
    const second = fx.addDetached("wt-f19-b");
    const res = await retire(
      fx.baseFlags(["--apply", "--path", first.target, "--path", second.target]),
      true,
      fx.env,
      fx.baseOverrides({
        groupAlive: () => true,
        graceMs: 10,
      }),
    );
    assert.equal(res.rows.length, 2);
    const byPath = new Map(res.rows.map((r) => [r.path, r]));
    const firstRow = byPath.get(first.target);
    const secondRow = byPath.get(second.target);
    assert.ok(firstRow !== undefined);
    assert.ok(secondRow !== undefined);
    assert.equal(firstRow.reason, "remove-failed");
    assert.equal(reasonExit(firstRow.reason, firstRow.mutated), 1);
    assert.equal(secondRow.reason, "batch-halted");
    assert.match(secondRow.next, /swarmready worktree retire /u);
    // Untouched sibling still exists and its admission locks are free!
    assert.equal(existsSync(second.target), true);
    const secondLockState = await probeAdmissionHeld(
      [pathAdmissionKey(fx.common, second.target), adminAdmissionKey(fx.common, second.admin)],
      { lockDir: fx.lockDir },
    );
    assert.equal(secondLockState, "free");
  }

  // Branch 3 (B12 partial-removal orphan): target remains after registration/admin deleted ->
  // run 1 gives remove-failed -> H (exit 1); run 2 (explicit & unfiltered preview) gives recovery-required -> H (exit 1)!
  {
    const fx = makeFixture(t);
    const { target } = fx.addDetached("wt-orphan-b3");
    const res1 = await retire(
      fx.baseFlags(["--path", target]),
      true,
      fx.env,
      fx.baseOverrides({
        lstatPath: (p) =>
          p === target
            ? { status: "present", kind: "dir", dev: "1", ino: "2", birthtimeNs: "3" }
            : { status: "missing" },
      }),
    );
    const row1 = first(res1.rows);
    assert.equal(row1.reason, "remove-failed");
    assert.equal(reasonExit(row1.reason, row1.mutated), 1);
    // Recreate an orphan dir at target (simulating partial deletion where git dropped registration & admin).
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "leftover.txt"), "orphan\n");

    const res2Explicit = await retire(
      fx.baseFlags(["--path", target]),
      true,
      fx.env,
      fx.baseOverrides(),
    );
    const row2Explicit = first(res2Explicit.rows);
    assert.equal(row2Explicit.reason, "recovery-required");
    assert.equal(reasonExit(row2Explicit.reason), 1);

    const res2Preview = await retire(fx.baseFlags(), true, fx.env, fx.baseOverrides());
    assert.ok(
      res2Preview.rows.some((r) => r.reason === "recovery-required" && r.path === target),
      "unfiltered preview must surface B12 orphan as recovery-required",
    );
  }
});

// =========================================================================
// 7. WL-user-retirement-disabled (retire: "off" wins even on explicit --path!)
// =========================================================================
void test("WL-user-retirement-disabled keeps even explicit --path when user config sets retire: off", async (t) => {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-user-off");
  const userCfg = join(fx.configDir, "worktree.json");
  writeFileSync(userCfg, JSON.stringify({ retire: "off" }) + "\n", { mode: 0o600 });

  let gitCalls = 0;
  const res = await retire(
    fx.baseFlags(["--path", target, "--user-config", userCfg]),
    true,
    fx.env,
    fx.baseOverrides({
      preferenceCommand: "cat " + userCfg,
      runner: () => {
        gitCalls++;
        throw new Error("must not run Git discovery when user config sets retire: off");
      },
    }),
  );
  assert.equal(res.rows.length, 1);
  const resRow = first(res.rows);
  assert.equal(resRow.verdict, "keep");
  assert.equal(resRow.reason, "user-retirement-disabled");
  assert.equal(resRow.next, "cat " + userCfg);
  assert.equal(gitCalls, 0, "Step 1.3 retire: off must stop before Git discovery");
  assert.equal(existsSync(target), true);

  // Mid-run flip to retire: "off" between Step 3 and Step 4.1 (caught by Step 4.1, kills M11!).
  writeFileSync(userCfg, JSON.stringify({ retire: "advise" }) + "\n", { mode: 0o600 });
  {
    const basePM = idleProcessMount();
    let scanCalls = 0;
    let beforeSealCalled = false;
    const flipOnStep3PM: typeof basePM = {
      ...basePM,
      scanBatchWithSnapshot: async (candidates, allowlist) => {
        scanCalls++;
        if (scanCalls === 1) {
          writeFileSync(userCfg, JSON.stringify({ retire: "off" }) + "\n", { mode: 0o600 });
        }
        return basePM.scanBatchWithSnapshot(candidates, allowlist);
      },
    };
    const step4Flip = await retire(
      fx.baseFlags(["--path", target, "--user-config", userCfg]),
      true,
      fx.env,
      fx.baseOverrides({
        preferenceCommand: "cat " + userCfg,
        processMount: flipOnStep3PM,
        onBeforeSeal: () => {
          beforeSealCalled = true;
        },
      }),
    );
    const step4Row = first(step4Flip.rows);
    assert.equal(step4Row.verdict, "keep");
    assert.equal(step4Row.reason, "user-retirement-disabled");
    assert.equal(scanCalls, 1, "Step 4.1 must stop before Step 5 revalidation scan");
    assert.equal(beforeSealCalled, false, "Step 4.1 must stop before Step 6 seal");
    assert.equal(existsSync(target), true);
  }

  // Mid-run flip to retire: "off" between Step 5 and Step 6 (caught by Step 6.1) keeps checkout!
  writeFileSync(userCfg, JSON.stringify({ retire: "advise" }) + "\n", { mode: 0o600 });
  const midFlip = await retire(
    fx.baseFlags(["--path", target, "--user-config", userCfg]),
    true,
    fx.env,
    fx.baseOverrides({
      preferenceCommand: "cat " + userCfg,
      onBeforeSeal: () => {
        writeFileSync(userCfg, JSON.stringify({ retire: "off" }) + "\n", { mode: 0o600 });
      },
    }),
  );
  const midRow = first(midFlip.rows);
  assert.equal(midRow.verdict, "keep");
  assert.equal(midRow.reason, "user-retirement-disabled");
  assert.equal(existsSync(target), true);

  // Malformed user config -> unknown-retirement-preference -> P.
  writeFileSync(userCfg, "{not-json", { mode: 0o600 });
  const bad = await retire(
    fx.baseFlags(["--path", target, "--user-config", userCfg]),
    true,
    fx.env,
    fx.baseOverrides({ preferenceCommand: "cat " + userCfg }),
  );
  const badRow = first(bad.rows);
  assert.equal(badRow.reason, "unknown-retirement-preference");
  assert.equal(badRow.next, "cat " + userCfg);
  assert.equal(existsSync(target), true);
});

// =========================================================================
// 8. WL-automatic-retirement-opt-out (opt-out label, missing/stale labels, disabled global switch)
// =========================================================================
void test("WL-automatic-retirement-opt-out blocks --branch and --mode auto on global switch, opt-out label, and incomplete labels", async (t) => {
  const fx = makeFixture(t);
  const { target, head } = fx.addBranch("wt-auto-opt", "feat/opt-out");

  // 1. Disabled global switch -> automatic-retirement-opt-out -> R with ZERO forge calls!
  {
    const { forge, calls } = makeMergedForge("owner/repo", { "feat/opt-out": { head } });
    const res = await retire(
      fx.baseFlags(["--branch", "feat/opt-out", "--mode", "advise"]),
      true,
      fx.env,
      fx.baseOverrides({ forge, autoRetireEnabled: false }),
    );
    // --branch forces isAutomatic=true even when --mode advise is passed (non-downgradeable!).
    assert.equal(res.rows.length, 1);
    const row = first(res.rows);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "automatic-retirement-opt-out");
    assert.match(row.next, /swarmready worktree retire .* --path /u);
    assert.equal(calls.length, 0, "disabled global switch must make ZERO forge calls");
    assert.equal(existsSync(target), true);
  }

  // 2. Per-PR opt-out label -> automatic-retirement-opt-out -> R.
  {
    const { forge } = makeMergedForge("owner/repo", {
      "feat/opt-out": { head, labels: ["keep-worktree"] },
    });
    const res = await retire(
      fx.baseFlags(["--branch", "feat/opt-out", "--mode", "auto"]),
      true,
      fx.env,
      fx.baseOverrides({ forge, autoRetireEnabled: true, optOutLabels: ["keep-worktree"] }),
    );
    assert.equal(first(res.rows).reason, "automatic-retirement-opt-out");
    assert.equal(existsSync(target), true);
  }

  // 3. Incomplete labels -> automatic-retirement-opt-out -> R (never masked by unknown-pr!).
  {
    const { forge } = makeMergedForge("owner/repo", {
      "feat/opt-out": { head, labels: [], labelsComplete: false },
    });
    const res = await retire(
      fx.baseFlags(["--mode", "auto"]),
      true,
      fx.env,
      fx.baseOverrides({ forge, autoRetireEnabled: true }),
    );
    const branchRow = res.rows.find((r) => r.path === target);
    assert.equal(branchRow?.reason, "automatic-retirement-opt-out");
    assert.equal(existsSync(target), true);
  }

  // 4. Explicit R (--path without --mode auto / --branch) still retires cleanly!
  {
    const { forge } = makeMergedForge("owner/repo", {
      "feat/opt-out": { head, labels: ["keep-worktree"] },
    });
    const res = await retire(
      fx.baseFlags(["--path", target]),
      true,
      fx.env,
      fx.baseOverrides({ forge, autoRetireEnabled: false, optOutLabels: ["keep-worktree"] }),
    );
    assert.equal(first(res.rows).verdict, "retired");
    assert.equal(existsSync(target), false);
  }
});

// =========================================================================
// 9. WL-checkouts-on-pr-branch (multiple registrations on same branch)
// =========================================================================
void test("WL-checkouts-on-pr-branch evaluates all matching checkouts and retires only eligible ones", async (t) => {
  const fx = makeFixture(t);
  const first = fx.addBranch("wt-pr-1", "feat/shared-pr");
  // Create a second registration checked out on the same branch using --force worktree add.
  const wt2 = join(fx.root, "wt-pr-2");
  fx.git(fx.repo, "worktree", "add", "-q", "--force", wt2, "feat/shared-pr");
  const secondTarget = realpathSync(wt2);
  const secondAdmin = realpathSync(fx.git(secondTarget, "rev-parse", "--absolute-git-dir"));
  ageTree(secondTarget, secondAdmin);
  // Make the second checkout dirty so it has an independent Keep reason.
  writeFileSync(join(secondTarget, "README.md"), "dirty-sibling\n");

  const userCfg = join(fx.configDir, "worktree.json");
  writeFileSync(userCfg, JSON.stringify({ retire: "auto", autoRetireEnabled: true }) + "\n", {
    mode: 0o600,
  });
  const { forge } = makeMergedForge("owner/repo", { "feat/shared-pr": { head: first.head } });
  const res = await retire(
    fx.baseFlags(["--branch", "feat/shared-pr", "--mode", "auto", "--user-config", userCfg]),
    true,
    fx.env,
    fx.baseOverrides({ forge }),
  );
  assert.equal(res.rows.length, 2);
  const byPath = new Map(res.rows.map((r) => [r.path, r]));
  assert.equal(byPath.get(first.target)?.verdict, "retired", JSON.stringify(res.rows));
  assert.equal(byPath.get(secondTarget)?.verdict, "keep");
  assert.equal(byPath.get(secondTarget)?.reason, "tracked-edits");
  assert.equal(existsSync(first.target), false);
  assert.equal(existsSync(secondTarget), true);
});

// =========================================================================
// 10. WL-bulk-preview (zero mutations, scoped --apply --path ..., advisory only on complete unfiltered)
// =========================================================================
void test("WL-bulk-preview makes zero mutations, prints scoped --apply, and writes advisory only on unfiltered runs", async (t) => {
  const fx = makeFixture(t);
  const wt1 = fx.addDetached("wt-bulk-1");
  const wt2 = fx.addDetached("wt-bulk-2");
  const idx1Before = lstatSync(join(wt1.admin, "index")).mtimeMs;
  const idx2Before = lstatSync(join(wt2.admin, "index")).mtimeMs;

  // Step 1: Unfiltered preview -> zero mutations, both marked retire/eligible, scoped --apply command!
  const preview = await retire(fx.baseFlags(), true, fx.env, fx.baseOverrides());
  assert.equal(existsSync(wt1.target), true);
  assert.equal(existsSync(wt2.target), true);
  assert.equal(lstatSync(join(wt1.admin, "index")).mtimeMs, idx1Before);
  assert.equal(lstatSync(join(wt2.admin, "index")).mtimeMs, idx2Before);

  const row1 = preview.rows.find((r) => r.path === wt1.target);
  const row2 = preview.rows.find((r) => r.path === wt2.target);
  assert.ok(row1 !== undefined);
  assert.ok(row2 !== undefined);
  assert.equal(row1.verdict, "retire");
  assert.equal(row1.reason, "eligible");
  assert.equal(row2.verdict, "retire");
  assert.equal(row2.reason, "eligible");
  assert.match(row1.next, /--apply/u);
  assert.ok(row1.next.includes(wt1.target));
  assert.ok(row1.next.includes(wt2.target));

  // Complete unfiltered preview MUST publish advisory cache v1 with both detached paths.
  const cached = readAdvisoryCache({
    commonBytes: utf8PathBytes(fx.common),
    expectedMinIdleHours: 1,
    stateDir: fx.advisoryDir,
  });
  assert.ok(cached !== undefined);
  assert.equal(cached.schema, 1);
  assert.equal(cached.count, 2);

  // Step 2: Add a 3rd eligible checkout and lock wt2 after preview!
  const wt3 = fx.addDetached("wt-bulk-3");
  fx.git(fx.repo, "worktree", "lock", wt2.target);

  // Run scoped --apply --path wt1 --path wt2: retires wt1, keeps wt2 (worktree-lock), leaves wt3 untouched!
  const applied = await retire(
    fx.baseFlags(["--apply", "--path", wt1.target, "--path", wt2.target]),
    true,
    fx.env,
    fx.baseOverrides(),
  );
  assert.equal(applied.rows.length, 2);
  const appByPath = new Map(applied.rows.map((r) => [r.path, r]));
  assert.equal(appByPath.get(wt1.target)?.verdict, "retired");
  assert.equal(appByPath.get(wt2.target)?.verdict, "keep");
  assert.equal(appByPath.get(wt2.target)?.reason, "worktree-lock");
  assert.equal(existsSync(wt1.target), false);
  assert.equal(existsSync(wt2.target), true);
  assert.equal(existsSync(wt3.target), true);

  // Filtered --apply MUST NOT overwrite the advisory cache (count still 2 from unfiltered preview!).
  const cachedAfterApply = readAdvisoryCache({
    commonBytes: utf8PathBytes(fx.common),
    expectedMinIdleHours: 1,
    stateDir: fx.advisoryDir,
  });
  assert.equal(cachedAfterApply?.count, 2);
});

// =========================================================================
// 11. WL-invalid-advisory-cache (retire never reads advisory cache, even FIFO / bad mode)
// =========================================================================
void test("WL-invalid-advisory-cache retire never reads FIFO or non-0600 advisory cache and replaces atomically on unfiltered run", async (t) => {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-adv-fifo");
  const cachePath = advisoryCachePath(fx.advisoryDir, utf8PathBytes(fx.common));
  execFileSync("mkfifo", ["-m", "0644", cachePath]);

  // Explicit --path retire must NOT open/hang on FIFO and must NOT overwrite it.
  const explicitRes = await retire(
    fx.baseFlags(["--path", target]),
    true,
    fx.env,
    fx.baseOverrides(),
  );
  assert.equal(first(explicitRes.rows).verdict, "retired");
  assert.equal(lstatSync(cachePath).isFIFO(), true);

  // Complete unfiltered run atomically replaces FIFO with a valid 0600 schema v1 cache!
  const previewRes = await retire(fx.baseFlags(), true, fx.env, fx.baseOverrides());
  assert.ok(previewRes.rows.length >= 1);
  assert.equal(lstatSync(cachePath).isFile(), true);
  assert.equal(lstatSync(cachePath).mode & 0o7777, 0o600);
  const fresh = readAdvisoryCache({
    commonBytes: utf8PathBytes(fx.common),
    expectedMinIdleHours: 1,
    stateDir: fx.advisoryDir,
  });
  assert.ok(fresh !== undefined);
  assert.equal(fresh.count, 0);
});

// =========================================================================
// 12. WL-gate-agreement (parameterized: inventory Keep reason/next === retire Keep reason/next)
// =========================================================================
void test("WL-gate-agreement inventory and retire produce identical Keep reason and next with zero removals", async (t) => {
  const cases: {
    name: string;
    expectedReason: string;
    setup: (fx: RepoFixture) => string;
  }[] = [
    {
      name: "primary-checkout",
      expectedReason: "primary-checkout",
      setup: (fx) => fx.repo,
    },
    {
      name: "worktree-lock",
      expectedReason: "worktree-lock",
      setup: (fx) => {
        const wt = fx.addDetached("wt-ga-lock");
        fx.git(fx.repo, "worktree", "lock", wt.target);
        return wt.target;
      },
    },
    {
      name: "tracked-edits",
      expectedReason: "tracked-edits",
      setup: (fx) => {
        const wt = fx.addDetached("wt-ga-tracked");
        writeFileSync(join(wt.target, "README.md"), "modified\n");
        return wt.target;
      },
    },
    {
      name: "untracked-files",
      expectedReason: "untracked-files",
      setup: (fx) => {
        const wt = fx.addDetached("wt-ga-untracked");
        writeFileSync(join(wt.target, "new.txt"), "untracked\n");
        return wt.target;
      },
    },
    {
      name: "git-operation",
      expectedReason: "git-operation",
      setup: (fx) => {
        const wt = fx.addDetached("wt-ga-op");
        writeFileSync(join(wt.admin, "MERGE_HEAD"), fx.head + "\n");
        return wt.target;
      },
    },
    {
      name: "recent-activity",
      expectedReason: "recent-activity",
      setup: (fx) => {
        const wt = fx.addDetached("wt-ga-recent");
        const now = new Date();
        utimesSync(join(wt.target, "README.md"), now, now);
        return wt.target;
      },
    },
    {
      name: "nested-repository",
      expectedReason: "nested-repository",
      setup: (fx) => {
        const wt = fx.addDetached("wt-ga-nested");
        const nested = join(wt.target, "subrepo");
        fx.git(wt.target, "init", "-q", nested);
        writeFileSync(join(fx.common, "info", "exclude"), "subrepo/\n");
        ageTree(wt.target, wt.admin);
        return wt.target;
      },
    },
  ];

  for (const c of cases) {
    const fx = makeFixture(t);
    const target = c.setup(fx);
    const invRows = await inventory({
      repo: fx.repo,
      cwd: fx.repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 1,
      lookupTimeoutMs: 15000,
      trustedRemotes: new Map([["origin", fx.remote]]),
      ignored: {
        unknownBytes: 1024,
        classifyCommand: "echo classify",
        exportCommand: "echo export",
      },
      processMount: idleProcessMount(),
      journalDir: fx.journalDir,
      lockDir: fx.lockDir,
    });
    const invRow = invRows.find((r) => r.path === target);
    assert.ok(invRow !== undefined, c.name + " must exist in inventory");
    assert.equal(invRow.reason, c.expectedReason, c.name);

    const retRes = await retire(fx.baseFlags(["--path", target]), true, fx.env, fx.baseOverrides());
    assert.equal(retRes.rows.length, 1, c.name);
    const retRow = first(retRes.rows, c.name);
    assert.equal(retRow.verdict, "keep", c.name);
    assert.equal(retRow.reason, invRow.reason, c.name + " reason must agree");
    assert.equal(retRow.next, invRow.next, c.name + " next must agree");
    assert.equal(existsSync(target), true, c.name + " checkout must survive");
  }
});

// =========================================================================
// 13. WL-evidence-discard sidebar rejection on --mode auto / --branch / --apply
// =========================================================================
void test("WL-evidence-discard rejects confirmation on --mode auto, --branch, and --apply with discard-rejected -> E", async (t) => {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-discard-guard");
  const digest = "a".repeat(64);
  for (const extra of [
    ["--mode", "auto", "--path", target, "--discard-evidence", "out.log=" + digest],
    ["--branch", "feat", "--discard-evidence", "out.log=" + digest],
    ["--apply", "--path", target, "--discard-evidence", "out.log=" + digest],
  ]) {
    const res = await retire(fx.baseFlags(extra), true, fx.env, fx.baseOverrides());
    assert.equal(res.rows.length, 1, extra.join(" "));
    const row = first(res.rows, extra.join(" "));
    assert.equal(row.verdict, "keep", extra.join(" "));
    assert.equal(row.reason, "discard-rejected", extra.join(" "));
    assert.equal(row.next, "echo export", extra.join(" "));
    assert.equal(existsSync(target), true, extra.join(" "));
  }
});

// =========================================================================
// 14. WL-validation-children (retires two children Steps 4-7 before parent; dirty child blocks all 3)
// =========================================================================
void test("WL-validation-children retires two verified children before parent and keeps group when a child is dirty", async (t) => {
  // Positive case: two clean children under ignored dirs in parent -> both retired first, then parent!
  {
    const fx = makeFixture(t);
    writeFileSync(join(fx.common, "info", "exclude"), "val-child-1/\nval-child-2/\n");
    const parent = fx.addDetached("wt-val-parent");
    const child1Path = join(parent.target, "val-child-1");
    const child2Path = join(parent.target, "val-child-2");
    fx.git(fx.repo, "worktree", "add", "-q", "--detach", child1Path, "HEAD");
    fx.git(fx.repo, "worktree", "add", "-q", "--detach", child2Path, "HEAD");
    const child1Target = realpathSync(child1Path);
    const child2Target = realpathSync(child2Path);
    ageTree(child1Target, realpathSync(fx.git(child1Target, "rev-parse", "--absolute-git-dir")));
    ageTree(child2Target, realpathSync(fx.git(child2Target, "rev-parse", "--absolute-git-dir")));
    ageTree(parent.target, parent.admin);

    const flags = fx
      .baseFlags(["--path", parent.target])
      .map((v, i, arr) => (arr[i - 1] === "--min-idle-hours" ? "0" : v));
    const res = await retire(
      flags,
      true,
      fx.env,
      fx.baseOverrides({
        validationChildren: new Map([[parent.target, [child1Target, child2Target]]]),
      }),
    );
    assert.deepEqual(
      res.rows.map((r) => [r.path, r.verdict]),
      [
        [child1Target, "retired"],
        [child2Target, "retired"],
        [parent.target, "retired"],
      ],
      JSON.stringify(res.rows),
    );
    assert.equal(existsSync(child1Target), false);
    assert.equal(existsSync(child2Target), false);
    assert.equal(existsSync(parent.target), false);
  }

  // Negative case: dirty validation child keeps ALL THREE with zero removals!
  {
    const fx = makeFixture(t);
    writeFileSync(join(fx.common, "info", "exclude"), "val-child-1/\nval-child-2/\n");
    const parent = fx.addDetached("wt-val-parent-dirty");
    const child1Path = join(parent.target, "val-child-1");
    const child2Path = join(parent.target, "val-child-2");
    fx.git(fx.repo, "worktree", "add", "-q", "--detach", child1Path, "HEAD");
    fx.git(fx.repo, "worktree", "add", "-q", "--detach", child2Path, "HEAD");
    const child1Target = realpathSync(child1Path);
    const child2Target = realpathSync(child2Path);
    ageTree(child1Target, realpathSync(fx.git(child1Target, "rev-parse", "--absolute-git-dir")));
    ageTree(child2Target, realpathSync(fx.git(child2Target, "rev-parse", "--absolute-git-dir")));
    ageTree(parent.target, parent.admin);
    writeFileSync(join(child2Target, "README.md"), "dirty-child\n");

    const flags = fx
      .baseFlags(["--path", parent.target])
      .map((v, i, arr) => (arr[i - 1] === "--min-idle-hours" ? "0" : v));
    const res = await retire(
      flags,
      true,
      fx.env,
      fx.baseOverrides({
        validationChildren: new Map([[parent.target, [child1Target, child2Target]]]),
      }),
    );
    assert.equal(res.rows.length, 1);
    const row = first(res.rows);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "tracked-edits");
    assert.equal(existsSync(child1Target), true);
    assert.equal(existsSync(child2Target), true);
    assert.equal(existsSync(parent.target), true);
  }
});

void test("WL-invalid-advisory-cache unwritable advisory dir emits advisory-unavailable warning without changing exit 0", async (t) => {
  const fx = makeFixture(t);
  fx.addDetached("wt-adv-warn");
  chmodSync(fx.advisoryDir, 0o500);
  try {
    const res = await retire(fx.baseFlags(), true, fx.env, fx.baseOverrides());
    assert.equal(rowsError(res.rows.map((r) => ({ reason: r.reason, next: r.next }))), null);
    assert.equal(res.warnings.length, 1);
    assert.equal(first(res.warnings).code, "advisory-unavailable");
    assert.equal(readFileSync(join(fx.repo, "README.md"), "utf8"), "hello\n");
  } finally {
    chmodSync(fx.advisoryDir, 0o700);
  }
});

// =========================================================================
// rev662-r1 B1: stall witness respects lockDir/env.env.XDG_STATE_HOME over process.env
// and maps StalledWitnessError to admission-unavailable / inspection-timeout preserving diagnostic
// =========================================================================
void test("rev662-r1 B1: lockDir and env.env.XDG_STATE_HOME override /tmp process.env.XDG_STATE_HOME and preserve witness diagnostics", async (t) => {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-b1-tmp");
  const prevXdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = "/tmp/swarmready-b1-tmp-test";
  try {
    // 1. lockDir + env.env.XDG_STATE_HOME outside /tmp must override process.env.XDG_STATE_HOME=/tmp/...
    const res = await retire(fx.baseFlags(["--path", target]), true, fx.env, fx.baseOverrides());
    assert.equal(first(res.rows).verdict, "retired", JSON.stringify(res.rows));
    assert.equal(existsSync(target), false);

    // 2. Also without overrides.lockDir: env.env.XDG_STATE_HOME alone must override process.env.XDG_STATE_HOME=/tmp/...
    const wt2 = fx.addDetached("wt-b1-env-only");
    const envOnlyOverrides = fx.baseOverrides();
    const { lockDir: _dropLockDir, ...withoutLockDir } = envOnlyOverrides;
    const resEnv = await retire(fx.baseFlags(["--path", wt2.target]), true, fx.env, withoutLockDir);
    assert.equal(first(resEnv.rows).verdict, "retired", JSON.stringify(resEnv.rows));
    assert.equal(existsSync(wt2.target), false);
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
  }

  // 3. Unusable witness/flock/mountinfo (witnessPath === undefined) -> admission-unavailable (never discovery-failed), preserving diagnostic.
  const wt3 = fx.addDetached("wt-b1-unusable");
  const unavailDiag = "Stall witness directory or flock is unavailable.";
  const unavailRes = await retire(
    fx.baseFlags(["--path", wt3.target]),
    true,
    fx.env,
    fx.baseOverrides({
      stallWitness: {
        probeStalled: () => Promise.resolve("unknown"),
        gcStaleActive: () => Promise.resolve(),
        handleTimeout: () => Promise.resolve(),
        wrapHelper: () =>
          Promise.reject(new StalledWitnessError("path-abc", undefined, unavailDiag)),
      },
    }),
  );
  const unavailRow = first(unavailRes.rows);
  assert.equal(unavailRow.verdict, "keep");
  assert.equal(unavailRow.reason, "admission-unavailable");
  assert.equal(unavailRow.diagnostic, unavailDiag);
  assert.equal(unavailRow.message?.includes(unavailDiag), true, unavailRow.message);

  // 4. Stalled witness (witnessPath !== undefined) -> inspection-timeout (never discovery-failed), preserving diagnostic.
  const stalledPath = join(fx.lockDir, "witness", "stalled-path-abc.lock");
  const stalledDiag = "fuser -v " + stalledPath;
  const stalledRes = await retire(
    fx.baseFlags(["--path", wt3.target]),
    true,
    fx.env,
    fx.baseOverrides({
      stallWitness: {
        probeStalled: () => Promise.resolve("stalled"),
        gcStaleActive: () => Promise.resolve(),
        handleTimeout: () => Promise.resolve(),
        wrapHelper: () =>
          Promise.reject(new StalledWitnessError("path-abc", stalledPath, stalledDiag)),
      },
    }),
  );
  const stalledRow = first(stalledRes.rows);
  assert.equal(stalledRow.verdict, "keep");
  assert.equal(stalledRow.reason, "inspection-timeout");
  assert.equal(stalledRow.diagnostic, stalledDiag);
  assert.equal(stalledRow.message?.includes(stalledDiag), true, stalledRow.message);
});

// =========================================================================
// rev662-r1 F3: WL-bulk-preview computes applyCmd AFTER scanOrphanJournal findings
// =========================================================================
void test("rev662-r1 F3: WL-bulk-preview excludes orphan recovery-required targets from applyCmd and preserves branch-1-intact", async (t) => {
  const fx = makeFixture(t);
  const wtB4 = fx.addDetached("wt-f3-b4");
  const wtB1 = fx.addDetached("wt-f3-b1");
  const wtClean = fx.addDetached("wt-f3-clean");

  // Branch 4 mismatched-pin dispatch on wtB4 -> recovery-required.
  const pinB4 = await captureCheckoutPins(utf8PathBytes(wtB4.target), utf8PathBytes(wtB4.admin));
  assert.equal(pinB4.ok, true);
  const dispB4 = createDispatchRecord({
    commonBytes: utf8PathBytes(fx.common),
    canonicalTargetBytes: utf8PathBytes(wtB4.target),
    rawTargetBytes: utf8PathBytes(wtB4.target),
    canonicalAdminBytes: utf8PathBytes(wtB4.admin),
    branch: null,
    headOid: fx.head,
    pins: { ...pinB4.pins, target: { ...pinB4.pins.target, ino: "999999999999" } },
  });
  assert.equal(writeDispatchRecord(fx.journalDir, dispB4).ok, true);

  // Branch 1 intact dispatch on wtB1 -> stays eligible for live Step 2.5 reconciliation.
  const pinB1 = await captureCheckoutPins(utf8PathBytes(wtB1.target), utf8PathBytes(wtB1.admin));
  assert.equal(pinB1.ok, true);
  const dispB1 = createDispatchRecord({
    commonBytes: utf8PathBytes(fx.common),
    canonicalTargetBytes: utf8PathBytes(wtB1.target),
    rawTargetBytes: utf8PathBytes(wtB1.target),
    canonicalAdminBytes: utf8PathBytes(wtB1.admin),
    branch: null,
    headOid: fx.head,
    pins: pinB1.pins,
  });
  assert.equal(writeDispatchRecord(fx.journalDir, dispB1).ok, true);

  const res = await retire(fx.baseFlags(), true, fx.env, fx.baseOverrides());
  const rowB4 = res.rows.find((r) => r.path === wtB4.target);
  const rowB1 = res.rows.find((r) => r.path === wtB1.target);
  const rowClean = res.rows.find((r) => r.path === wtClean.target);
  assert.ok(rowB4 !== undefined);
  assert.ok(rowB1 !== undefined);
  assert.ok(rowClean !== undefined);
  assert.equal(rowB4.verdict, "keep");
  assert.equal(rowB4.reason, "recovery-required");
  assert.equal(rowB1.verdict, "retire");
  assert.equal(rowClean.verdict, "retire");
  assert.equal(
    rowClean.next.includes(wtB4.target),
    false,
    "applyCmd must NOT include recovery-required target wtB4: " + rowClean.next,
  );
  assert.equal(rowClean.next.includes(wtClean.target), true);
  assert.equal(rowClean.next.includes(wtB1.target), true);
  assert.equal(rowB1.next, rowClean.next);
});

// =========================================================================
// rev662-r1 F4: incomplete WL-bulk-preview & partial --mode auto must NOT overwrite advisory cache
// =========================================================================
void test("rev662-r1 F4: incomplete bulk preview and partial --mode auto do not overwrite advisory cache", async (t) => {
  // 1. Incomplete WL-bulk-preview (unreadable mountinfo -> unknown-checkout-process) preserves existing cache.
  {
    const fx = makeFixture(t);
    const wt1 = fx.addDetached("wt-f4-prev");
    const pub = publishAdvisoryCache({
      commonBytes: utf8PathBytes(fx.common),
      eligiblePaths: [utf8PathBytes(wt1.target)],
      minIdleHours: 1,
      completeUnfilteredRun: true,
      stateDir: fx.advisoryDir,
    });
    assert.equal(pub.ok, true);
    const brokenPM = createLinuxProcessMountProvider({
      readMountinfo: () => {
        throw new Error("EACCES");
      },
      processSource: () => ({ paths: [], complete: false, partial: true }),
    });
    const res = await retire(
      fx.baseFlags(),
      true,
      fx.env,
      fx.baseOverrides({ processMount: brokenPM }),
    );
    const row = res.rows.find((r) => r.path === wt1.target);
    assert.equal(row?.reason, "unknown-checkout-process");
    const after = readAdvisoryCache({
      commonBytes: utf8PathBytes(fx.common),
      expectedMinIdleHours: 1,
      stateDir: fx.advisoryDir,
    });
    assert.equal(after?.count, 1, "incomplete bulk preview must not overwrite existing cache");
  }

  // 2. Incomplete WL-bulk-preview (corrupt invalid-journal finding) preserves existing cache.
  {
    const fx = makeFixture(t);
    const wt1 = fx.addDetached("wt-f4-jcorrupt");
    const pub = publishAdvisoryCache({
      commonBytes: utf8PathBytes(fx.common),
      eligiblePaths: [utf8PathBytes(wt1.target)],
      minIdleHours: 1,
      completeUnfilteredRun: true,
      stateDir: fx.advisoryDir,
    });
    assert.equal(pub.ok, true);
    const badJournal = dispatchRecordPath(
      fx.journalDir,
      utf8PathBytes(fx.common),
      utf8PathBytes(wt1.target),
    );
    mkdirSync(join(badJournal, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(badJournal, "{corrupt-json", { mode: 0o600 });
    await retire(fx.baseFlags(), true, fx.env, fx.baseOverrides());
    const after = readAdvisoryCache({
      commonBytes: utf8PathBytes(fx.common),
      expectedMinIdleHours: 1,
      stateDir: fx.advisoryDir,
    });
    assert.equal(after?.count, 1, "bulk preview with invalid-journal must not overwrite cache");
  }

  // 3. Partial unfiltered --mode auto (one candidate hits admission-timeout) does not publish/overwrite cache.
  {
    const fx = makeFixture(t);
    const wtA = fx.addDetached("wt-f4-auto-a");
    const wtB = fx.addDetached("wt-f4-auto-b");
    const userCfg = join(fx.configDir, "worktree.json");
    writeFileSync(userCfg, JSON.stringify({ retire: "auto", autoRetireEnabled: true }) + "\n", {
      mode: 0o600,
    });
    const pub = publishAdvisoryCache({
      commonBytes: utf8PathBytes(fx.common),
      eligiblePaths: [utf8PathBytes(wtB.target)],
      minIdleHours: 1,
      completeUnfilteredRun: true,
      stateDir: fx.advisoryDir,
    });
    assert.equal(pub.ok, true);

    const adm = createLinuxAdmissionProvider({ lockDir: fx.lockDir });
    const holdB = await adm.acquire(
      [pathAdmissionKey(fx.common, wtB.target), adminAdmissionKey(fx.common, wtB.admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(holdB);
    try {
      const res = await retire(
        fx.baseFlags(["--mode", "auto", "--user-config", userCfg]),
        true,
        fx.env,
        fx.baseOverrides({ admitBudgetMs: 60 }),
      );
      const rowA = res.rows.find((r) => r.path === wtA.target);
      const rowB = res.rows.find((r) => r.path === wtB.target);
      assert.equal(rowA?.verdict, "retired");
      assert.equal(rowB?.reason, "admission-timeout");
      const after = readAdvisoryCache({
        commonBytes: utf8PathBytes(fx.common),
        expectedMinIdleHours: 1,
        stateDir: fx.advisoryDir,
      });
      assert.equal(
        after?.count,
        1,
        "partial --mode auto with admission-timeout must not overwrite cache",
      );
    } finally {
      await adm.release(holdB);
    }
  }
});

// =========================================================================
// rev662-r1 F6: containers: "none" skips runtimeSockets() / containerMounts()
// =========================================================================
void test("rev662-r1 F6: containers none actually skips container runtime socket queries and emits skipped-by-config", async (t) => {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-f6-containers");
  const sockPath = join(fx.root, "docker.sock");
  let socketRequests = 0;
  const server = createServer((req, res) => {
    socketRequests++;
    res.setHeader("content-type", "application/json");
    if (req.url === "/containers/json") {
      res.end(JSON.stringify([{ Id: "c1" }]));
      return;
    }
    if (req.url === "/containers/c1/json") {
      res.end(JSON.stringify({ Mounts: [{ Type: "bind", Source: target }] }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const userCfg = join(fx.configDir, "worktree.json");
  writeFileSync(userCfg, JSON.stringify({ retire: "advise", containers: "none" }) + "\n", {
    mode: 0o600,
  });

  const prevDockerHost = process.env.DOCKER_HOST;
  process.env.DOCKER_HOST = "unix://" + sockPath;
  try {
    // Pass real processMount (no processSource mock, only reading host mountinfo) to exercise observation.ts!
    const overrides = fx.baseOverrides();
    const { processMount: _dropMockPM, ...realMountOverrides } = overrides;
    const res = await retire(
      fx.baseFlags(["--user-config", userCfg]),
      true,
      fx.env,
      realMountOverrides,
    );
    const row = res.rows.find((r) => r.path === target);
    assert.ok(row !== undefined, JSON.stringify(res.rows));
    assert.equal(row.container_inspection, "skipped-by-config");
    assert.notEqual(
      row.reason,
      "container-mount",
      "containers: none must skip container runtime sockets",
    );
    assert.equal(socketRequests, 0, "containers: none must make 0 container socket requests");
  } finally {
    if (prevDockerHost === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = prevDockerHost;
  }
});

// =========================================================================
// rev662-r1 F7: buildCandidateItem !pinRes.ok early Keep, Step 4.1 !== true, and haltState before Pass 2
// =========================================================================
void test("rev662-r1 F7: !pinRes.ok returns early Keep, Step 4.1 rejects unset autoRetireEnabled, and Step 3 halt aborts Pass 2", async (t) => {
  // 1. buildCandidateItem returns early Keep row on !pinRes.ok (missing .git file) without entering Step 2.5/4/6.
  {
    const fx = makeFixture(t);
    const { target } = fx.addDetached("wt-f7-nopins");
    let step3Ran = false;
    let deletedGitFile = false;
    const basePM = idleProcessMount();
    const res = await retire(
      fx.baseFlags(["--path", target]),
      true,
      fx.env,
      fx.baseOverrides({
        stallWitness: {
          probeStalled: () => Promise.resolve("clear"),
          gcStaleActive: () => Promise.resolve(),
          handleTimeout: () => Promise.resolve(),
          wrapHelper: async (scope, run) => {
            if (scope.startsWith("repo-") && !deletedGitFile) {
              deletedGitFile = true;
              rmSync(join(target, ".git"), { force: true });
            }
            return run();
          },
        },
        processMount: {
          ...basePM,
          scanBatchWithSnapshot: (...args) => {
            step3Ran = true;
            return basePM.scanBatchWithSnapshot(...args);
          },
        },
      }),
    );
    const row = first(res.rows);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "checkout-changed");
    assert.equal(step3Ran, false, "buildCandidateItem !pinRes.ok must return early before Step 3");
  }

  // 2. Step 4.1 under --mode auto rejects mid-run unset autoRetireEnabled (not just explicit false).
  {
    const fx = makeFixture(t);
    const { target } = fx.addDetached("wt-f7-auto-unset");
    const userCfg = join(fx.configDir, "worktree.json");
    writeFileSync(userCfg, JSON.stringify({ retire: "auto", autoRetireEnabled: true }) + "\n", {
      mode: 0o600,
    });
    const basePM = idleProcessMount();
    let scanCalls = 0;
    let beforeSealCalled = false;
    const flipOnStep3PM: typeof basePM = {
      ...basePM,
      scanBatchWithSnapshot: async (candidates, allowlist) => {
        scanCalls++;
        if (scanCalls === 1) {
          // Remove autoRetireEnabled key (undefined, not false!)
          writeFileSync(userCfg, JSON.stringify({ retire: "advise" }) + "\n", { mode: 0o600 });
        }
        return basePM.scanBatchWithSnapshot(candidates, allowlist);
      },
    };
    const res = await retire(
      fx.baseFlags(["--mode", "auto", "--path", target, "--user-config", userCfg]),
      true,
      fx.env,
      fx.baseOverrides({
        processMount: flipOnStep3PM,
        onBeforeSeal: () => {
          beforeSealCalled = true;
        },
      }),
    );
    const row = first(res.rows);
    assert.equal(row.verdict, "keep");
    assert.equal(row.reason, "unverified-policy");
    assert.equal(scanCalls, 1, "Step 4.1 must stop before Step 5 when autoRetireEnabled is unset");
    assert.equal(beforeSealCalled, false);
    assert.equal(existsSync(target), true);
  }

  // 3. When Step 2.5 sets haltState.halted and remaining Pass 1 candidates fail Step 3 (step4Candidates.length === 0),
  // Pass 2 contended groups must immediately receive batch-halted instead of waiting for admitBudgetMs.
  {
    const fx = makeFixture(t);
    const wt2 = fx.addDetached("wt-f7-halt-0-dirty");
    const wt1 = fx.addDetached("wt-f7-halt-1-recfail");
    const wt3 = fx.addDetached("wt-f7-halt-2-pass2");
    // wt1 has an intact Branch 1 dispatch record -> Step 2.5 tries to write aborted terminal record -> fails with record-failed when journalDir is 0500!
    const pin1 = await captureCheckoutPins(utf8PathBytes(wt1.target), utf8PathBytes(wt1.admin));
    assert.equal(pin1.ok, true);
    const disp1 = createDispatchRecord({
      commonBytes: utf8PathBytes(fx.common),
      canonicalTargetBytes: utf8PathBytes(wt1.target),
      rawTargetBytes: utf8PathBytes(wt1.target),
      canonicalAdminBytes: utf8PathBytes(wt1.admin),
      branch: null,
      headOid: fx.head,
      pins: pin1.pins,
    });
    assert.equal(writeDispatchRecord(fx.journalDir, disp1).ok, true);
    // wt2 is dirty -> survives Step 2.5, fails Step 3 -> step4Candidates.length === 0!
    writeFileSync(join(wt2.target, "README.md"), "dirty-wt2\n");
    // Hold lock on wt3 so wt3 is contended for Pass 2!
    const adm = createLinuxAdmissionProvider({ lockDir: fx.lockDir });
    const hold3 = await adm.acquire(
      [pathAdmissionKey(fx.common, wt3.target), adminAdmissionKey(fx.common, wt3.admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold3);
    // Block only wt1's aborted terminal record write (EISDIR on rename) while keeping repo journal dir 0700
    // so wt2 passes Step 2.5 ("clear") into Step 3, wt1 fails Step 2.5 with record-failed (haltState.halted = true),
    // wt2 fails Step 3 with tracked-edits (step4Candidates.length === 0), and Pass 2 contender wt3 halts immediately!
    const blockedAbortedPath = terminalRecordPath(
      fx.journalDir,
      utf8PathBytes(fx.common),
      utf8PathBytes(wt1.target),
      "aborted",
    );
    mkdirSync(blockedAbortedPath, { recursive: true, mode: 0o700 });
    writeFileSync(join(blockedAbortedPath, "blocker"), "x");
    try {
      const res = await retire(
        fx.baseFlags(["--apply", "--path", wt2.target, "--path", wt1.target, "--path", wt3.target]),
        true,
        fx.env,
        fx.baseOverrides({ admitBudgetMs: 3000 }),
      );
      const byPath = new Map(res.rows.map((r) => [r.path, r]));
      assert.equal(byPath.get(wt1.target)?.reason, "record-failed");
      assert.equal(byPath.get(wt2.target)?.reason, "tracked-edits");
      assert.equal(
        byPath.get(wt3.target)?.reason,
        "batch-halted",
        "Pass 2 contender must receive batch-halted immediately, not admission-timeout",
      );
    } finally {
      rmSync(blockedAbortedPath, { recursive: true, force: true });
      await adm.release(hold3);
    }
  }
});

for (const change of ["", "writable", "config"])
  void test(
    "WL-process-container-revalidation read-only exception at removal, changed=" + String(change),
    async (t) => {
      const fx = makeFixture(t);
      const { target } = fx.addDetached("wt-scoped");
      const socket = join(fx.root, "runtime.sock");
      const config = join(fx.configDir, "worktree.json");
      writeFileSync(
        config,
        JSON.stringify({
          containerMountAllowlist: [
            { source: "/", destination: "/host", image: "prom/node-exporter", readOnly: true },
          ],
        }),
        { mode: 0o600 },
      );
      let writable = false;
      const server = createServer((req, res) =>
        res.end(
          JSON.stringify(
            req.url === "/containers/json"
              ? [{ Id: "c1", Image: "prom/node-exporter", Names: ["/metrics"] }]
              : { Mounts: [{ Type: "bind", Source: "/", Destination: "/host", RW: writable }] },
          ),
        ),
      );
      await new Promise<void>((resolve) => server.listen(socket, resolve));
      t.after(() => server.close());
      const idle = idleProcessMount();
      const result = await retire(
        fx.baseFlags(["--path", target, "--user-config", config]),
        true,
        fx.env,
        fx.baseOverrides({
          processMount: {
            ...idle,
            async scanBatchWithSnapshot(candidates, allow, options) {
              const scan = await idle.scanBatchWithSnapshot(candidates, allow);
              const mounts = await containerMounts(
                [socket],
                undefined,
                options?.containerMountAllowlist,
              );
              return {
                ...scan,
                view: {
                  ...scan.view,
                  match(path) {
                    return {
                      active: false,
                      exposed: mounts(path),
                      container: mounts(path),
                      containerMounts: mounts.matches([path]),
                    };
                  },
                },
              };
            },
          },
          onBeforeRemove() {
            writable = change === "writable";
            if (change === "config") writeFileSync(config, "{}");
          },
        }),
      );
      const row = first(result.rows);
      assert.equal(row.reason, change ? "container-mount" : "retired", JSON.stringify(row));
      if (change) assert.match(row.next, change === "config" ? /"ro"/u : /"rw"/u);
      assert.equal(existsSync(target), Boolean(change));
    },
  );

function hookFixture(t: TestContext, mode: string) {
  const fx = makeFixture(t);
  const { root, common, head, repo } = fx;
  const { target, admin } = fx.addDetached("configured");
  const env = { ...fx.env.env, AGENT_EVIDENCE_ROOT_WITHIN: root };
  const config = join(root, "project.json"),
    request = join(root, "request"),
    hook = join(root, "hook.cjs");
  const command = [process.execPath, hook];
  const projectId = "demo";
  writeFileSync(
    hook,
    `
    const fs=require("node:fs");
    const req=JSON.parse(fs.readFileSync(0,"utf8"));
    fs.writeFileSync(${JSON.stringify(request)},JSON.stringify(req));
    const mode=${JSON.stringify(mode)};
    const locks=${JSON.stringify([pathAdmissionKey(common, target), adminAdmissionKey(common, admin)].map((key) => join(root, "state/swarmready/worktree-locks", admissionLockFilename(key))))};
    for(const path of locks){
      if(!fs.existsSync(path) || require("node:child_process").spawnSync("/usr/bin/flock",["-sn",path,"true"]).status!==1)process.exit(2);
    }
    if(mode==="timeout")setTimeout(()=>{},30000);
    else if(mode==="invalid")console.log("bad");
    else {
      const blocked=mode==="retry";
      const preserve=["flag","default","unexpected"].includes(mode);
      const volume=preserve||mode==="completed";

      console.log(JSON.stringify({schema:1,planSha256:mode==="digest"?"0".repeat(64):req.planSha256,
        status:blocked?"retryable-failure":preserve?"preserved-by-policy":"released",remainingStepIds:blocked?["service"]:[],
        steps:[{id:"service",status:blocked?"blocked":"completed"},...(volume?[{id:"volume",status:preserve?"preserved by policy":"completed"}]:[])]}));
    }
  `,
  );
  writeFileSync(
    config,
    JSON.stringify({
      version: 1,
      projectId,
      steps: [],
      exclude: [],
      profile: {
        allocate: "on-demand",
        projectId,
        slotCount: 32,
        ports: [{ name: "api", base: 45301 }],
        cachePath: ".worktree/profile.json",
      },
      retire: {
        requiresStoppedServices: true,
        onFailure: "keep-worktree",
        removeCheckoutAfter: "recheck",
        preserveVolumesDefault: mode === "default",
        releaseHook: { command, timeoutMs: mode === "timeout" ? 500 : 5000, outputFormat: "json" },
      },
      commands: {
        setup: "setup",
        allocateRetry: "allocate",
        inspectResource: "inspect",
        applyProfileAfterStop: "apply",
        releaseRetry: "retry",
      },
    }),
    { mode: 0o600 },
  );
  const run = (args: string[], preload: string[] = []) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        new URL("../test/idle-process.ts", import.meta.url).href,
        ...preload,
        cliPath,
        "worktree",
        ...args,
        "--config",
        config,
        "--json",
      ],
      { cwd: repo, env, encoding: "utf8" },
    );
  for (const cmd of ["setup", "resource"]) {
    const r = run([cmd, "--target", target]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
  rmSync(join(target, ".worktree"), { recursive: true, force: true });
  if (mode === "link") {
    mkdirSync(join(root, "external", "records"), { recursive: true });
    // Insert the link after eligibility, before the allocation is read.
    writeFileSync(
      join(root, "link.mjs"),
      `
      import fs from "node:fs";
      import {syncBuiltinESMExports} from "node:module";
      const original=fs.lstatSync, link=${JSON.stringify(join(target, "a"))};
      fs.lstatSync=(path,...args)=>{
        if(String(path).includes("/close-") && !fs.existsSync(link))
          fs.symlinkSync(${JSON.stringify(join(root, "external"))},link);
        return original(path,...args);
      };
      syncBuiltinESMExports();
    `,
    );
  } else mkdirSync(join(target, "records"));
  ageTree(target, admin);
  const checkoutId = computeCheckoutId(target, common);
  const owner = readResourceRecord({ projectId, checkoutId, env });
  assert.equal(owner.status, "found");
  const journalRoot = defaultJournalDir(env);
  assert.ok(journalRoot !== undefined);
  const journal = dirname(ownerReceiptPath(journalRoot, Buffer.from(common), Buffer.from(target)));
  const plan = { ownerTarget: target, steps: [{ id: "service", ownerTarget: target }] };
  const volume = ["flag", "default", "unexpected", "completed", "released"].includes(mode);
  if (volume) plan.steps.push({ id: "volume", ownerTarget: target });
  const planSha256 = computeClosePlanSha256(plan);
  const fields = {
    head,
    branch: null,
    recordDir: mode === "link" ? "a/records" : "records",
    volumeStepIds: volume ? ["volume"] : [],
    planSha256,
  };
  const bindingSha256 = createHash("sha256")
    .update(JSON.stringify({ owner: owner.record, command, ...fields }))
    .digest("hex");
  if (mode !== "missing")
    writeFileSync(
      join(journal, "close-" + checkoutId + ".json"),
      JSON.stringify({ schema: 1, bindingSha256, ...fields, plan }),
      { mode: 0o600 },
    );
  function check(flags: string[], preload: string[] = []) {
    const r = run(["retire", ...fx.baseFlags(["--path", target, ...flags])], preload);
    const data = JSON.parse(r.stdout) as { data?: { reason: string; next: string }[] };
    assert.ok(data.data?.[0], r.stdout + r.stderr);
    return data.data[0];
  }
  return {
    head,
    journalRoot,
    owner: owner.path,
    baseFlags: (args: string[]) => fx.baseFlags(args),
    common,
    admin,
    target,
    planSha256,
    request,
    check,
    journal,
    config,
    run,
    root,
  };
}

void test("configured retire previews without dispatch and commits the admitted release receipt", (t) => {
  for (const mode of ["flag", "default"]) {
    const f = hookFixture(t, mode);
    const flags = mode === "flag" ? ["--preserve-volumes"] : [];
    const preview = f.check(flags);
    assert.equal(preview.reason, "eligible", JSON.stringify(preview));
    assert.match(preview.next, /--config/u);
    assert.ok(!existsSync(f.request) && existsSync(f.target));
    const result = f.check(["--apply", ...flags]);
    assert.equal(result.reason, "retired", JSON.stringify(result));
    assert.deepEqual(JSON.parse(readFileSync(f.request, "utf8")), {
      schema: 1,
      repoCommon: f.common,
      canonicalTarget: f.target,
      adminDir: f.admin,
      planSha256: f.planSha256,
      preserveVolumes: true,
      outstandingStepIds: ["service"],
    });
    assert.ok(!existsSync(f.target));
    assert.equal(
      (JSON.parse(readFileSync(f.owner, "utf8")) as { status: string }).status,
      "preserved-by-policy",
    );
    const receipt = first(readdirSync(f.journal).filter((name) => name.startsWith("release-")));
    assert.match(readFileSync(join(f.journal, receipt), "utf8"), /completed/u);
  }
});
void test("configured retire keeps checkouts on uncertain release", (t) => {
  for (const mode of ["missing", "retry", "digest", "invalid", "timeout", "swap"]) {
    const f = hookFixture(t, mode);
    const preload = join(f.root, "swap.mjs");
    writeFileSync(
      preload,
      `
      import fs from "node:fs";
      import {syncBuiltinESMExports} from "node:module";
      const original=fs.lstatSync, config=${JSON.stringify(f.config)};
      fs.lstatSync=(path,...args)=>{
        if(String(path).includes("/close-") && !fs.existsSync(config+".old")){
          fs.renameSync(config,config+".old");
          fs.copyFileSync(config+".old",config);
        }
        return original(path,...args);
      };
      syncBuiltinESMExports();
    `,
    );
    const result = f.check(["--apply"], mode === "swap" ? ["--import", preload] : []);
    assert.equal(
      result.reason,
      mode === "swap"
        ? "resource-ownership-unknown"
        : mode === "retry" || mode === "timeout"
          ? "release-failed"
          : "release-plan-invalid",
      mode + JSON.stringify(result),
    );
    assert.ok(existsSync(f.target));
    if (mode === "swap" || mode === "missing") assert.ok(!existsSync(f.request));
  }
});
void test("configured retire rejects unsafe configuration and malformed flags", (t) => {
  const f = hookFixture(t, "invalid");
  chmodSync(f.config, 0o620);
  for (const args of [
    [],
    ["--config", "x"],
    ["--config", ""],
    ["--config", "--apply"],
    ["--config", "https://user" + "@example.org"],
  ]) {
    const r = f.run(["retire", ...args]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, args.length === 0 ? /WORKTREE_CONFIG/u : /WORKTREE_USAGE/u);
  }
  assert.ok(existsSync(f.target) && !existsSync(f.request));
});

void test("configured retire rejects inconsistent volume receipts and linked record paths", (t) => {
  for (const mode of ["completed", "released", "unexpected", "link"]) {
    const f = hookFixture(t, mode);
    const result = f.check(
      ["--apply", ...(mode === "unexpected" ? [] : ["--preserve-volumes"])],
      mode === "link" ? ["--import", join(f.root, "link.mjs")] : [],
    );
    assert.equal(
      result.reason,
      mode === "link" ? "unsafe-record-entry" : "release-plan-invalid",
      mode + JSON.stringify(result),
    );
    assert.ok(existsSync(f.target) && existsSync(f.owner));
    if (mode === "link") assert.ok(!existsSync(f.request));
  }
});
void test("configured preview resolves aliases, respects automatic policy and reports missing registrations", async (t) => {
  const f = hookFixture(t, "preview");
  const preview = (args: string[], status: number, reason: string) => {
    const r = f.run(["retire", ...f.baseFlags(args)]);
    assert.equal(r.status, status, r.stdout + r.stderr);
    const rows = (JSON.parse(r.stdout) as { data: { reason: string; next: string }[] }).data;
    assert.equal(rows.length, 1);
    assert.equal(first(rows).reason, reason, r.stdout);
    return first(rows);
  };
  const alias = join(f.root, "alias");
  symlinkSync(f.target, alias);
  preview(["--path", alias], 0, "eligible");
  preview(["--branch", "feature"], 0, "unverified-policy");
  const user = join(f.root, "preferences");
  writeFileSync(user, JSON.stringify({ retire: "auto", autoRetireEnabled: false }), {
    mode: 0o600,
  });
  preview(["--branch", "feature", "--user-config", user], 0, "automatic-retirement-opt-out");
  preview(["--path", join(f.root, "unknown")], 1, "registration-missing");
  const pins = await captureCheckoutPins(utf8PathBytes(f.target), utf8PathBytes(f.admin));
  assert.equal(pins.ok, true);
  const record = createDispatchRecord({
    commonBytes: utf8PathBytes(f.common),
    canonicalTargetBytes: utf8PathBytes(f.target),
    rawTargetBytes: utf8PathBytes(f.target),
    canonicalAdminBytes: utf8PathBytes(f.admin),
    branch: null,
    headOid: f.head,
    pins: pins.pins,
  });
  rmSync(f.admin, { recursive: true });
  assert.match(preview(["--path", f.target], 1, "registration-missing").next, /recover/u);
  assert.ok(writeDispatchRecord(f.journalRoot, record).ok);
  preview(["--path", alias], 1, "recovery-required");
  assert.ok(!existsSync(f.request) && existsSync(f.target));
});
void test("retire rechecks raw project bytes, permissions and link count", (t) => {
  const { config } = hookFixture(t, "preview");
  const bytes = readFileSync(config, "utf8");
  const original = loadRetireProject(config);
  assert.ok(original.unchanged());
  writeFileSync(config, bytes.replace('"inspect"', '"INSPECT"'));
  assert.ok(!original.unchanged());
  const edited = loadRetireProject(config);
  chmodSync(config, 0o620);
  assert.ok(!edited.unchanged());
  chmodSync(config, 0o600);
  const restored = loadRetireProject(config);
  linkSync(config, config + ".link");
  assert.ok(!restored.unchanged());
});

function evidenceRetireFixture(t: TestContext, evidenceConfig?: Record<string, unknown>) {
  const fx = makeFixture(t);
  const { root, repo } = fx;
  const { target, admin } = fx.addDetached("wt-ev-cli");
  writeFileSync(join(target, ".gitignore"), "evidence/\n");
  fx.git(target, "add", ".gitignore");
  fx.git(
    target,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-m",
    "Ignore evidence",
  );
  const head = fx.git(target, "rev-parse", "HEAD");
  // Push HEAD to origin so the publication gate passes.
  fx.git(target, "push", "origin", head + ":refs/heads/published-ev");
  mkdirSync(join(target, "evidence"), { recursive: true });
  writeFileSync(join(target, "evidence", "a.txt"), "alpha-data\n");
  writeFileSync(join(target, "evidence", "b.txt"), "beta-data\n");
  ageTree(target, admin);

  const storeRoot = join(root, "evidence-store");
  const configPath = join(root, "retire-evidence.json");
  if (evidenceConfig !== undefined) {
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        projectId: "ev-demo",
        exclude: [],
        steps: [],
        retire: {
          requiresStoppedServices: true,
          evidence: evidenceConfig,
          onFailure: "keep-worktree",
          removeCheckoutAfter: "recheck",
        },
        commands: {
          setup: "setup",
          allocateRetry: "allocate",
          inspectResource: "inspect",
          applyProfileAfterStop: "apply",
          releaseRetry: "retry",
        },
      }),
      { mode: 0o600 },
    );
  }
  const previousWithin = process.env.AGENT_EVIDENCE_ROOT_WITHIN;
  process.env.AGENT_EVIDENCE_ROOT_WITHIN = root;
  t.after(() => {
    if (previousWithin === undefined) delete process.env.AGENT_EVIDENCE_ROOT_WITHIN;
    else process.env.AGENT_EVIDENCE_ROOT_WITHIN = previousWithin;
  });
  const repoStore = createEvidenceStore({
    root: storeRoot,
    quotas: { diskHeadroomBytes: 0 },
  }).openRepo({ worktree: target });

  const cliEnv: NodeJS.ProcessEnv = {
    ...fx.env.env,
    AGENT_EVIDENCE_ROOT_WITHIN: root,
  };
  writeFileSync(join(fx.configDir, "worktree.json"), JSON.stringify({ containers: "none" }), {
    mode: 0o600,
  });
  const runRetireCli = (
    extraFlags: readonly string[],
    extraEnv: NodeJS.ProcessEnv = {},
    cwdOverride?: string,
  ) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        new URL("../test/idle-process.ts", import.meta.url).href,
        cliPath,
        "worktree",
        "retire",
        ...fx.baseFlags([
          "--path",
          target,
          "--ignored-evidence",
          "evidence/*",
          ...(evidenceConfig === undefined ? [] : ["--config", configPath]),
          ...extraFlags,
        ]),
        "--json",
      ],
      { cwd: cwdOverride ?? repo, env: { ...cliEnv, ...extraEnv }, encoding: "utf8" },
    );

  return { root, repo, target, admin, storeRoot, configPath, repoStore, runRetireCli };
}

void test("WL-evidence-export-proof retire CLI verifies complete sets via supervised helper and retires valid checkouts", async (t) => {
  const f = evidenceRetireFixture(t);
  const proofFlags = [
    "--evidence-proof",
    "set",
    "--evidence-root",
    f.storeRoot,
    "--evidence-repo",
    f.repoStore.repo,
  ];
  const { runId } = await f.repoStore.putFiles({ producer: "e2e" }, [
    "evidence/a.txt",
    "evidence/b.txt",
  ]);
  await f.repoStore.pin({ runIds: [runId], ref: "pr-713", reason: "durable proof", days: null });
  const res = f.runRetireCli(proofFlags);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const row = first(
    (JSON.parse(res.stdout) as { data: { verdict: string; reason: string }[] }).data,
  );
  assert.equal(row.verdict, "retired", res.stdout);
  assert.equal(row.reason, "retired");
  assert.equal(existsSync(f.target), false);
});

void test("WL-evidence-export-proof retire CLI keeps on missing, partial, extra, tampered, stray, corrupt-link, override-rejected, and boundary-violating sets", async (t) => {
  // 1. Missing run / partial / extra / stray / tampered / corrupt link.
  {
    const f = evidenceRetireFixture(t);
    const proofFlags = [
      "--evidence-proof",
      "set",
      "--evidence-root",
      f.storeRoot,
      "--evidence-repo",
      f.repoStore.repo,
    ];
    const checkKeep = (label: string, extraEnv: NodeJS.ProcessEnv = {}) => {
      const res = f.runRetireCli(proofFlags, extraEnv);
      assert.equal(res.status, 0, label + ": " + res.stdout + res.stderr);
      const row = first(
        (JSON.parse(res.stdout) as { data: { verdict: string; reason: string }[] }).data,
      );
      assert.equal(row.verdict, "keep", label);
      assert.equal(row.reason, "evidence-export-proof", label);
      assert.equal(existsSync(f.target), true, label);
    };

    // Missing export.
    checkKeep("missing");

    // Partial set (only a.txt exported and pinned).
    const partial = await f.repoStore.putFiles({ producer: "e2e" }, ["evidence/a.txt"]);
    await f.repoStore.pin({ runIds: [partial.runId], ref: "pr-1", reason: "partial", days: null });
    checkKeep("partial");

    // Complete pinned set.
    const full = await f.repoStore.putFiles({ producer: "e2e" }, [
      "evidence/a.txt",
      "evidence/b.txt",
    ]);
    await f.repoStore.pin({ runIds: [full.runId], ref: "pr-1", reason: "full", days: null });

    // Store root outside AGENT_EVIDENCE_ROOT_WITHIN fails closed.
    const otherBoundary = join(f.root, "other-boundary");
    mkdirSync(otherBoundary, { recursive: true, mode: 0o700 });
    checkKeep("outside-boundary", { AGENT_EVIDENCE_ROOT_WITHIN: otherBoundary });

    // Extra unexported file in checkout.
    const extraFile = join(f.target, "evidence", "c.txt");
    writeFileSync(extraFile, "gamma\n");
    ageTree(f.target, f.admin);
    checkKeep("extra-checkout-file");
    rmSync(extraFile);
    ageTree(f.target, f.admin);

    // Stray unlisted file inside runs/<id>/files/.
    const stray = join(full.directory, "files", "unlisted.txt");
    writeFileSync(stray, "stray\n", { mode: 0o400 });
    checkKeep("stray-store-file");
    rmSync(stray);

    // Tampered stored file bytes (keep 0o400 mode so digest check catches it).
    const storedA = join(full.directory, "files", "evidence", "a.txt");
    const savedA = readFileSync(storedA);
    chmodSync(storedA, 0o600);
    writeFileSync(storedA, "tampered!!\n");
    chmodSync(storedA, 0o400);
    checkKeep("tampered-store-file");
    chmodSync(storedA, 0o600);
    writeFileSync(storedA, savedA);
    chmodSync(storedA, 0o400);

    // Corrupt required store link (links/by-day/...).
    const byDayDir = join(f.storeRoot, "v2", ...f.repoStore.repo.split("/"), "links", "by-day");
    const dayBucket = first(readdirSync(byDayDir));
    const linkPath = join(byDayDir, dayBucket, full.runId + ".json");
    const savedLink = readFileSync(linkPath);
    writeFileSync(linkPath, "{corrupt");
    checkKeep("corrupt-link");
    writeFileSync(linkPath, savedLink);
  }

  // 2. sensitivityOverride.approved === true is rejected by default and accepted only with config opt-in.
  {
    const f = evidenceRetireFixture(t, {
      verify: "set-v2",
      timeoutSeconds: 10,
      maxMiB: 16,
    });
    rmSync(join(f.target, "evidence", "b.txt"));
    const secretFile = join(f.target, "evidence", "a.txt");
    writeFileSync(
      secretFile,
      "-----BEGIN PRIVATE KEY-----\nfake-test-key\n-----END PRIVATE KEY-----\n",
    );
    ageTree(f.target, f.admin);
    const { runId } = await f.repoStore.putFiles(
      {
        producer: "e2e",
        approveSensitive: true,
        approvalReason: "owner approved fixture for test",
      },
      ["evidence/a.txt"],
    );
    await f.repoStore.pin({ runIds: [runId], ref: "pr-1", reason: "approved", days: null });
    const rootRepoFlags = ["--evidence-root", f.storeRoot, "--evidence-repo", f.repoStore.repo];
    // Default (allowSensitivityOverride omitted = false) rejects.
    const rejected = f.runRetireCli(rootRepoFlags);
    assert.equal(rejected.status, 0, rejected.stdout + rejected.stderr);
    assert.equal(
      first((JSON.parse(rejected.stdout) as { data: { reason: string }[] }).data).reason,
      "evidence-export-proof",
    );
    assert.equal(existsSync(f.target), true);

    // Explicit opt-in in config allows it and retires cleanly.
    const rawCfg = JSON.parse(readFileSync(f.configPath, "utf8")) as {
      retire: { evidence: Record<string, unknown> };
    };
    rawCfg.retire.evidence.allowSensitivityOverride = true;
    writeFileSync(f.configPath, JSON.stringify(rawCfg), { mode: 0o600 });
    const accepted = f.runRetireCli(rootRepoFlags);
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
    assert.equal(
      first((JSON.parse(accepted.stdout) as { data: { verdict: string; reason: string }[] }).data)
        .verdict,
      "retired",
    );
    assert.equal(existsSync(f.target), false);
  }
});

void test("WL-evidence-export-proof retire --config enforces set-v2, refuses downgrade, and stays fail-closed without root/repo", async (t) => {
  const f = evidenceRetireFixture(t, {
    verify: "set-v2",
    timeoutSeconds: 10,
    maxMiB: 16,
  });
  const { runId } = await f.repoStore.putFiles({ producer: "e2e" }, [
    "evidence/a.txt",
    "evidence/b.txt",
  ]);
  await f.repoStore.pin({ runIds: [runId], ref: "pr-713", reason: "durable proof", days: null });

  // Refuses downgrade to off or file (exit 2 WORKTREE_USAGE).
  for (const args of [
    ["--evidence-proof", "off"],
    [
      "--evidence-proof",
      "file",
      "--evidence-root",
      f.storeRoot,
      "--evidence-repo",
      f.repoStore.repo,
    ],
    ["--evidence-root", f.storeRoot],
    ["--evidence-repo", f.repoStore.repo],
  ]) {
    const res = f.runRetireCli(args);
    assert.equal(res.status, 2, JSON.stringify(args) + ": " + res.stdout + res.stderr);
    assert.match(res.stdout, /WORKTREE_USAGE/u);
    assert.equal(existsSync(f.target), true);
  }

  // Omitting --evidence-proof, --evidence-root, and --evidence-repo stays fail-closed on evidence files.
  const omitted = f.runRetireCli([]);
  assert.equal(omitted.status, 0, omitted.stdout + omitted.stderr);
  const omittedRow = first(
    (JSON.parse(omitted.stdout) as { data: { verdict: string; reason: string }[] }).data,
  );
  assert.equal(omittedRow.verdict, "keep");
  assert.equal(omittedRow.reason, "evidence-export-proof");
  assert.equal(existsSync(f.target), true);

  // Providing --evidence-root + --evidence-repo honors config verify: "set-v2" even when --evidence-proof is omitted.
  const honored = f.runRetireCli([
    "--evidence-root",
    f.storeRoot,
    "--evidence-repo",
    f.repoStore.repo,
  ]);
  assert.equal(honored.status, 0, honored.stdout + honored.stderr);
  assert.equal(
    first((JSON.parse(honored.stdout) as { data: { verdict: string }[] }).data).verdict,
    "retired",
  );
  assert.equal(existsSync(f.target), false);
});

void test("WL-stalled-fuse retire CLI kills stalled evidence-proof helper within timeoutSeconds", async (t) => {
  const f = evidenceRetireFixture(t, {
    verify: "set-v2",
    timeoutSeconds: 1,
    maxMiB: 16,
  });
  const { runId } = await f.repoStore.putFiles({ producer: "e2e" }, [
    "evidence/a.txt",
    "evidence/b.txt",
  ]);
  await f.repoStore.pin({ runIds: [runId], ref: "pr-713", reason: "durable proof", days: null });

  const stallHook = join(f.root, "stall-proof-worker.mjs");
  const startedMarker = join(f.root, "stall-started");
  const survivedMarker = join(f.root, "stall-survived");
  writeFileSync(
    stallHook,
    `
    import { writeFileSync } from "node:fs";
    if (process.argv.some((a) => String(a).includes('"op":"verifyRun"'))) {
      writeFileSync(${JSON.stringify(startedMarker)}, String(process.pid));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
      writeFileSync(${JSON.stringify(survivedMarker)}, "1");
    }
    `,
  );
  const res = f.runRetireCli(
    ["--evidence-root", f.storeRoot, "--evidence-repo", f.repoStore.repo],
    { NODE_OPTIONS: "--import " + stallHook },
  );
  assert.equal(existsSync(startedMarker), true, "stalled evidence-proof helper must have launched");
  const stalledPid = Number(readFileSync(startedMarker, "utf8").trim());
  assert.ok(Number.isInteger(stalledPid) && stalledPid > 1, "must record stalled helper PID");
  t.after(() => {
    try {
      process.kill(stalledPid, "SIGKILL");
    } catch {
      // Already terminated.
    }
  });
  const reapDeadline = Date.now() + 2000;
  let dead = false;
  while (Date.now() < reapDeadline) {
    try {
      process.kill(stalledPid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        dead = true;
        break;
      }
      throw error;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  assert.equal(dead, true, `stalled evidence-proof helper PID ${stalledPid} must terminate`);
  assert.equal(
    existsSync(survivedMarker),
    false,
    "stalled evidence-proof helper must be killed before its 15s stall finishes",
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const row = first(
    (JSON.parse(res.stdout) as { data: { verdict: string; reason: string }[] }).data,
  );
  assert.equal(row.verdict, "keep");
  assert.equal(row.reason, "ignored-inspection-failed");
  assert.equal(existsSync(f.target), true);
});

void test("WL-evidence-export-proof retire CLI anchors relative AGENT_EVIDENCE_ROOT_WITHIN against caller cwd", async (t) => {
  const f = evidenceRetireFixture(t);
  const proofFlags = [
    "--evidence-proof",
    "set",
    "--evidence-root",
    f.storeRoot,
    "--evidence-repo",
    f.repoStore.repo,
  ];
  const { runId } = await f.repoStore.putFiles({ producer: "e2e" }, [
    "evidence/a.txt",
    "evidence/b.txt",
  ]);
  await f.repoStore.pin({ runIds: [runId], ref: "pr-726", reason: "durable proof", days: null });

  // Caller cwd is f.repo; f.storeRoot lives outside f.repo (sibling under f.root).
  // Relative "." must stay anchored to f.repo and MUST NOT widen to "/" in the helper.
  const dotOutside = f.runRetireCli(proofFlags, { AGENT_EVIDENCE_ROOT_WITHIN: "." });
  assert.equal(dotOutside.status, 0, dotOutside.stdout + dotOutside.stderr);
  const dotOutsideRow = first(
    (JSON.parse(dotOutside.stdout) as { data: { verdict: string; reason: string }[] }).data,
  );
  assert.equal(dotOutsideRow.verdict, "keep");
  assert.equal(dotOutsideRow.reason, "evidence-export-proof");
  assert.equal(existsSync(f.target), true);

  // Empty boundary must remain fail-closed rather than resolving to cwd.
  const emptyBoundary = f.runRetireCli(proofFlags, { AGENT_EVIDENCE_ROOT_WITHIN: "" }, f.root);
  assert.equal(emptyBoundary.status, 0, emptyBoundary.stdout + emptyBoundary.stderr);
  const emptyRow = first(
    (JSON.parse(emptyBoundary.stdout) as { data: { verdict: string; reason: string }[] }).data,
  );
  assert.equal(emptyRow.verdict, "keep");
  assert.equal(emptyRow.reason, "evidence-export-proof");
  assert.equal(existsSync(f.target), true);

  // Symlink + ".." must keep physical kernel resolution instead of lexical collapse to f.root.
  const otherDir = join(f.root, "other-boundary");
  const otherChild = join(otherDir, "child");
  mkdirSync(otherChild, { recursive: true, mode: 0o700 });
  symlinkSync(otherChild, join(f.root, "escape"));
  const symlinkEscape = f.runRetireCli(
    proofFlags,
    { AGENT_EVIDENCE_ROOT_WITHIN: "escape/.." },
    f.root,
  );
  assert.equal(symlinkEscape.status, 0, symlinkEscape.stdout + symlinkEscape.stderr);
  const symlinkRow = first(
    (JSON.parse(symlinkEscape.stdout) as { data: { verdict: string; reason: string }[] }).data,
  );
  assert.equal(symlinkRow.verdict, "keep");
  assert.equal(symlinkRow.reason, "evidence-export-proof");
  assert.equal(existsSync(f.target), true);

  // When caller cwd is f.root (which contains f.storeRoot), relative "." allows the store and retires.
  const dotInside = f.runRetireCli(proofFlags, { AGENT_EVIDENCE_ROOT_WITHIN: "." }, f.root);
  assert.equal(dotInside.status, 0, dotInside.stdout + dotInside.stderr);
  const dotInsideRow = first(
    (JSON.parse(dotInside.stdout) as { data: { verdict: string; reason: string }[] }).data,
  );
  assert.equal(dotInsideRow.verdict, "retired");
  assert.equal(existsSync(f.target), false);
});

void test("WL-evidence-export-proof read-only proof helper creates no repo directories or markers on mismatch or missing marker", async (t) => {
  const f = evidenceRetireFixture(t);
  const snapshot = (dir: string) =>
    readdirSync(dir, { recursive: true, encoding: "utf8" }).sort((a, b) => a.localeCompare(b));

  // Create a store containing ONLY repo A's marker; f.target belongs to repo B (f.repoStore.repo).
  const readonlyStore = join(f.root, "readonly-store");
  const repoAKey = "github.com/example/repo-a";
  assert.notEqual(repoAKey, f.repoStore.repo);
  const storeA = createEvidenceStore({
    root: readonlyStore,
    quotas: { diskHeadroomBytes: 0 },
  }).openRepo(repoAKey);
  const { runId, manifest } = await storeA.withDurableRun({ producer: "e2e" }, async ({ dir }) => {
    writeFileSync(join(dir, "a.txt"), "alpha\n");
  });
  const fileA = first(manifest.files);
  const beforeMismatch = snapshot(readonlyStore);

  // CLI retire with repo A against checkout belonging to repo B fails closed with zero store writes.
  const cliRes = f.runRetireCli([
    "--evidence-proof",
    "set",
    "--evidence-root",
    readonlyStore,
    "--evidence-repo",
    repoAKey,
  ]);
  assert.equal(cliRes.status, 0, cliRes.stdout + cliRes.stderr);
  const cliRow = first(
    (JSON.parse(cliRes.stdout) as { data: { verdict: string; reason: string }[] }).data,
  );
  assert.equal(cliRow.verdict, "keep");
  assert.equal(cliRow.reason, "evidence-export-proof");
  assert.equal(existsSync(f.target), true);
  assert.deepEqual(snapshot(readonlyStore), beforeMismatch);
  assert.equal(existsSync(join(readonlyStore, "v2", ...f.repoStore.repo.split("/"))), false);

  const callWorker = (payload: Record<string, unknown>) =>
    spawnSync(process.execPath, [cliPath, "--worktree-evidence-proof", JSON.stringify(payload)], {
      encoding: "utf8",
      env: { ...process.env, AGENT_EVIDENCE_ROOT_WITHIN: f.root },
    });

  // Direct worker findRefs with mismatched repo creates zero directories or markers.
  const mismatchWorker = callWorker({
    op: "findRefs",
    root: readonlyStore,
    repo: repoAKey,
    filter: { worktree: f.target, path: "evidence/a.txt" },
  });
  assert.equal(mismatchWorker.status, 0, mismatchWorker.stderr);
  assert.deepEqual(JSON.parse(mismatchWorker.stdout), { ok: false });
  assert.deepEqual(snapshot(readonlyStore), beforeMismatch);

  // Remove repo A's .repo.json marker; worker must fail closed without recreating it.
  const repoAMarker = join(readonlyStore, "v2", ...repoAKey.split("/"), ".repo.json");
  rmSync(repoAMarker);
  const withoutMarker = snapshot(readonlyStore);
  for (const payload of [
    {
      op: "findRefs",
      root: readonlyStore,
      repo: repoAKey,
      filter: { worktree: f.target, path: "evidence/a.txt" },
    },
    {
      op: "verifyRef",
      root: readonlyStore,
      repo: repoAKey,
      ref: {
        version: 1,
        repo: repoAKey,
        runId,
        path: fileA.path,
        sha256: fileA.sha256,
      },
    },
    {
      op: "verifyRun",
      root: readonlyStore,
      repo: repoAKey,
      runId,
    },
  ]) {
    const res = callWorker(payload);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), { ok: false });
  }
  assert.equal(existsSync(repoAMarker), false);
  assert.deepEqual(snapshot(readonlyStore), withoutMarker);

  // Missing store root must not be created by the worker.
  const missingStoreRoot = join(f.root, "missing-readonly-store");
  const missingRes = callWorker({
    op: "verifyRun",
    root: missingStoreRoot,
    repo: repoAKey,
    runId,
  });
  assert.equal(missingRes.status, 0, missingRes.stderr);
  assert.deepEqual(JSON.parse(missingRes.stdout), { ok: false });
  assert.equal(existsSync(missingStoreRoot), false);
});

void test("WL-evidence-export-proof retire CLI fails closed on helper oversized output, invalid JSON, and non-zero exit", async (t) => {
  const f = evidenceRetireFixture(t, {
    verify: "set-v2",
    timeoutSeconds: 10,
    maxMiB: 16,
  });
  const { runId } = await f.repoStore.putFiles({ producer: "e2e" }, [
    "evidence/a.txt",
    "evidence/b.txt",
  ]);
  await f.repoStore.pin({ runIds: [runId], ref: "pr-726", reason: "durable proof", days: null });

  const cases: ReadonlyArray<readonly [string, string]> = [
    [
      "oversized",
      `
      const chunk = Buffer.alloc(1024 * 1024, 0x78);
      process.stdout.on("error", () => process.exit(0));
      for (let i = 0; i < 17; i++) {
        if (!process.stdout.write(chunk)) {
          await new Promise((r) => process.stdout.once("drain", r));
        }
      }
      process.exit(0);
      `,
    ],
    [
      "invalid-json",
      `
      writeSync(1, "{not-valid-json");
      process.exit(0);
      `,
    ],
    [
      "nonzero-exit",
      `
      process.exit(17);
      `,
    ],
  ];

  for (const [label, body] of cases) {
    const hookPath = join(f.root, `helper-error-${label}.mjs`);
    const markerPath = join(f.root, `helper-error-${label}.marker`);
    writeFileSync(
      hookPath,
      `
      import { writeFileSync, writeSync } from "node:fs";
      if (process.argv.some((a) => String(a).includes('"op":"verifyRun"'))) {
        writeFileSync(${JSON.stringify(markerPath)}, ${JSON.stringify(label)});
        ${body}
      }
      `,
    );
    const res = f.runRetireCli(
      ["--evidence-root", f.storeRoot, "--evidence-repo", f.repoStore.repo],
      { NODE_OPTIONS: "--import " + hookPath },
    );
    assert.equal(existsSync(markerPath), true, `${label}: hook must have intercepted helper`);
    assert.equal(res.status, 0, label + ": " + res.stdout + res.stderr);
    const row = first(
      (JSON.parse(res.stdout) as { data: { verdict: string; reason: string }[] }).data,
    );
    assert.equal(row.verdict, "keep", label);
    assert.equal(row.reason, "evidence-export-proof", label);
    assert.equal(existsSync(f.target), true, label);
  }

  // Without injected helper errors, the same valid checkout retires cleanly.
  const okRes = f.runRetireCli([
    "--evidence-root",
    f.storeRoot,
    "--evidence-repo",
    f.repoStore.repo,
  ]);
  assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);
  const okRow = first((JSON.parse(okRes.stdout) as { data: { verdict: string }[] }).data);
  assert.equal(okRow.verdict, "retired");
  assert.equal(existsSync(f.target), false);
});

void test("internal --worktree-evidence-proof rejects malformed payloads and headSha", () => {
  for (const payload of [
    "",
    "not-json",
    "{}",
    JSON.stringify({
      op: "findRefs",
      root: "/tmp/store",
      repo: "github.com/a/b",
      filter: { worktree: "/tmp/wt", path: "a.txt", headSha: "a".repeat(40) },
    }),
  ]) {
    const res = spawnSync(
      process.execPath,
      [cliPath, "--worktree-evidence-proof", ...(payload === "" ? [] : [payload])],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 2, payload + ": " + res.stdout + res.stderr);
    assert.match(res.stderr, /^USAGE /u);
  }
});
