import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { childProcess, execFileSync } from "../test/worktree-process.ts";
import { run, schema } from "../tools/worktree.ts";
import { parseResourceArgs, runWorktreeResource, type ResourceResult } from "./resource-cli.ts";
import {
  defaultResourceStateRoot,
  listProjectResources,
  readResourceRecord,
  writeResourceRecord,
} from "./resource-registry.ts";
import { isLoopbackPortAvailable } from "./resource-slots.ts";
import type { ProfileConfig, ProjectWorktreeConfig } from "./setup-config.ts";

const cliPath = join(import.meta.dirname, "..", "cli.ts");

function makeWorkDir(t: TestContext, prefix: string): string {
  const base =
    process.env.XDG_STATE_HOME !== undefined &&
    process.env.XDG_STATE_HOME !== "" &&
    !process.env.XDG_STATE_HOME.startsWith("/tmp")
      ? process.env.XDG_STATE_HOME
      : join(homedir(), ".local", "state");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(base, prefix));
  t.after(() => {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore cleanup chmod error.
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function gitEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    AGENT_EVIDENCE_ROOT_WITHIN: home,
    XDG_STATE_HOME: join(home, "state"),
    XDG_CONFIG_HOME: join(home, "config"),
    TMPDIR: "/tmp",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "fixture@localhost",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "fixture@localhost",
  };
}

async function findFreeBasePort(span = 20): Promise<number> {
  for (const candidate of [42100, 44100, 46100, 48100, 50100, 52100]) {
    let allFree = true;
    for (let offset = 0; offset < span; offset++) {
      if (!(await isLoopbackPortAvailable(candidate + offset))) {
        allFree = false;
        break;
      }
    }
    if (allFree) return candidate;
  }
  return 54100;
}

function initRepo(t: TestContext, prefix: string) {
  const root = makeWorkDir(t, prefix);
  const home = join(root, "home");
  const stateHome = join(home, "state");
  mkdirSync(stateHome, { recursive: true, mode: 0o700 });
  mkdirSync(join(home, "config"), { recursive: true, mode: 0o700 });
  const primary = join(root, "primary");
  mkdirSync(primary, { mode: 0o700 });
  const env = gitEnv(home);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: { ...process.env, ...env, AGENT_EVIDENCE_ROOT_WITHIN: home },
    });

  git(primary, "init", "-b", "main");
  writeFileSync(join(primary, "README.md"), "# demo\n");
  git(primary, "add", ".");
  git(primary, "commit", "-m", "init");

  const wtA = join(root, "wt-a");
  git(primary, "worktree", "add", "-b", "feat/a", wtA);

  const wtB = join(root, "wt-b");
  git(primary, "worktree", "add", "-b", "feat/b", wtB);

  const configDir = join(root, "cfg");
  mkdirSync(configDir, { mode: 0o700 });

  const writeConfig = (name: string, cfg: ProjectWorktreeConfig): string => {
    const file = join(configDir, name);
    writeFileSync(file, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    return file;
  };

  return { root, home, stateHome, env, primary, wtA, wtB, git, writeConfig };
}

function makeProfileConfig(
  basePort: number,
  overrides: {
    readonly projectId?: string;
    readonly profile?: Partial<ProfileConfig> | null;
  } = {},
): ProjectWorktreeConfig {
  const projectId = overrides.projectId ?? "demo-res";
  const profile: ProfileConfig | undefined =
    overrides.profile === null
      ? undefined
      : {
          allocate: "on-demand",
          projectId,
          slotCount: 6,
          ports: [
            { name: "api", base: basePort },
            { name: "web", base: basePort + 10 },
          ],
          sharedReservedSlots: [0],
          cachePath: ".worktree/profile.json",
          ...overrides.profile,
        };
  return {
    version: 1,
    projectId,
    exclude: [".worktree/records"],
    steps: [],
    ...(profile !== undefined ? { profile } : {}),
    commands: {
      setup: "swarmready worktree setup --config project.json",
      allocateRetry: "swarmready worktree resource --config project.json",
      inspectResource: "swarmready worktree resource --config project.json --check",
      applyProfileAfterStop: "swarmready worktree resource --config project.json --apply",
      releaseRetry: "swarmready worktree retire --apply",
    },
  };
}

function runCli(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return childProcess.spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    env: { ...process.env, ...env, AGENT_EVIDENCE_ROOT_WITHIN: env.HOME },
    encoding: "utf8",
  });
}

interface CliEnvelope {
  readonly schema: 1;
  readonly ok: boolean;
  readonly command: string;
  readonly data: ResourceResult | null;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly nextAction: string;
  } | null;
}

void test("worktree schema includes resource command and --slot N under 1024 bytes", () => {
  assert.ok(schema.commands.includes("resource"));
  assert.ok(schema.flags.includes("--slot N"));
  assert.ok(Buffer.byteLength(JSON.stringify(schema), "utf8") < 1024);
});

void test("worktree resource --check is zero-write, first ensure allocates lazily, and human mode is quiet", async (t) => {
  const { env, wtA, writeConfig } = initRepo(t, "w7-3b-lazy-");
  const basePort = await findFreeBasePort();
  const cfgPath = writeConfig("project.json", makeProfileConfig(basePort));
  const stateRoot = defaultResourceStateRoot(env) as string;
  const cachePath = join(wtA, ".worktree", "profile.json");

  // --check on unallocated checkout exits 1 with zero registry/cache writes and names allocate command.
  const preCheck = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtA, "--check", "--json"],
    wtA,
    env,
  );
  assert.equal(preCheck.status, 1, preCheck.stdout + preCheck.stderr);
  assert.equal(preCheck.stderr, "");
  const preBody = JSON.parse(preCheck.stdout) as CliEnvelope;
  assert.equal(preBody.ok, false);
  assert.ok(preBody.error !== null);
  assert.equal(preBody.error.code, "WORKTREE_ACTION_REQUIRED");
  assert.equal(preBody.error.nextAction, "swarmready worktree resource --config project.json");
  assert.ok(preBody.data !== null);
  assert.equal(preBody.data.ok, false);
  assert.equal(preBody.data.status, "unallocated");
  assert.equal(preBody.data.reason, "profile-incomplete");
  assert.equal(existsSync(stateRoot), false);
  assert.equal(existsSync(cachePath), false);

  // First call lazily allocates slot + writes durable owner record + local cache, quiet on human output.
  const quietAlloc = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtA],
    wtA,
    env,
  );
  assert.equal(quietAlloc.status, 0, quietAlloc.stdout + quietAlloc.stderr);
  assert.equal(quietAlloc.stdout, "");
  assert.equal(quietAlloc.stderr, "");
  assert.equal(existsSync(cachePath), true);

  // --check now exits 0 quietly in human mode and returns allocated JSON with --json.
  const checkHuman = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtA, "--check"],
    wtA,
    env,
  );
  assert.equal(checkHuman.status, 0, checkHuman.stdout + checkHuman.stderr);
  assert.equal(checkHuman.stdout, "");
  assert.equal(checkHuman.stderr, "");

  const checkJson = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtA, "--check", "--json"],
    wtA,
    env,
  );
  assert.equal(checkJson.status, 0, checkJson.stdout + checkJson.stderr);
  const checkBody = JSON.parse(checkJson.stdout) as CliEnvelope;
  assert.equal(checkBody.ok, true);
  assert.ok(checkBody.data !== null);
  assert.equal(checkBody.data.ok, true);
  assert.equal(checkBody.data.status, "allocated");
  assert.equal(typeof checkBody.data.slot, "number");
  assert.notEqual(checkBody.data.slot, 0);
  const slot = checkBody.data.slot as number;
  assert.deepEqual(checkBody.data.ports, {
    api: basePort + slot,
    web: basePort + 10 + slot,
  });

  // Durable owner record exists in external XDG_STATE_HOME registry and matches.
  const regRead = readResourceRecord({
    stateRoot,
    projectId: "demo-res",
    checkoutId: checkBody.data.checkoutId as string,
  });
  assert.equal(regRead.status, "found");
  assert.equal(regRead.record.slot, slot);

  // Direct run() dispatch returns [] when json === false and result object when json === true.
  const prevXdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = env.XDG_STATE_HOME;
  try {
    const directQuiet = await run(
      ["resource", "--config", cfgPath, "--target", wtA, "--check"],
      false,
    );
    assert.deepEqual(directQuiet, []);
    const directJson = (await run(
      ["resource", "--config", cfgPath, "--target", wtA],
      true,
    )) as ResourceResult;
    assert.equal(directJson.ok, true);
    assert.equal(directJson.action, "reused");
    assert.equal(directJson.slot, slot);
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
  }
});

void test("deleted cache is repaired with zero new slot allocation and foreign copied cache is ignored", async (t) => {
  const { env, wtA, wtB, writeConfig } = initRepo(t, "w7-3b-repair-foreign-");
  const basePort = await findFreeBasePort();
  const cfgPath = writeConfig("project.json", makeProfileConfig(basePort));
  const stateRoot = defaultResourceStateRoot(env) as string;

  // Allocate wtA first.
  const allocA = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtA, "--json"],
    wtA,
    env,
  );
  assert.equal(allocA.status, 0, allocA.stdout + allocA.stderr);
  const bodyA = JSON.parse(allocA.stdout) as CliEnvelope;
  const slotA = bodyA.data?.slot as number;
  const checkoutIdA = bodyA.data?.checkoutId as string;
  const cacheA = join(wtA, ".worktree", "profile.json");

  // Copy wtA's local cache into wtB (foreign copied cache).
  mkdirSync(join(wtB, ".worktree"), { recursive: true, mode: 0o700 });
  const cacheB = join(wtB, ".worktree", "profile.json");
  copyFileSync(cacheA, cacheB);

  // --check on wtB reports foreign-cache (exit 1) without writing or modifying wtA's record.
  const checkForeign = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtB, "--check", "--json"],
    wtB,
    env,
  );
  assert.equal(checkForeign.status, 1, checkForeign.stdout + checkForeign.stderr);
  const checkForeignBody = JSON.parse(checkForeign.stdout) as CliEnvelope;
  assert.ok(checkForeignBody.data !== null);
  assert.equal(checkForeignBody.data.status, "foreign-cache");
  assert.equal(checkForeignBody.data.reason, "profile-incomplete");
  assert.equal(
    checkForeignBody.error?.nextAction,
    "swarmready worktree resource --config project.json",
  );

  // Ensure on wtB ignores foreign cache and allocates wtB its own distinct slot.
  const allocB = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtB, "--json"],
    wtB,
    env,
  );
  assert.equal(allocB.status, 0, allocB.stdout + allocB.stderr);
  const bodyB = JSON.parse(allocB.stdout) as CliEnvelope;
  assert.equal(bodyB.ok, true);
  assert.ok(bodyB.data !== null);
  assert.equal(bodyB.data.action, "allocated");
  assert.equal(bodyB.data.foreignCacheIgnored, true);
  assert.notEqual(bodyB.data.slot, slotA);

  // wtA's registry record is untouched.
  const readA = readResourceRecord({ stateRoot, projectId: "demo-res", checkoutId: checkoutIdA });
  assert.equal(readA.status, "found");
  assert.equal(readA.record.slot, slotA);

  // Delete wtA's local cache: --check sees cache-missing (exit 1, zero writes), rerun repairs same slot.
  unlinkSync(cacheA);
  const checkMissing = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtA, "--check", "--json"],
    wtA,
    env,
  );
  assert.equal(checkMissing.status, 1, checkMissing.stdout + checkMissing.stderr);
  const checkMissingBody = JSON.parse(checkMissing.stdout) as CliEnvelope;
  assert.ok(checkMissingBody.data !== null);
  assert.equal(checkMissingBody.data.status, "cache-missing");
  assert.equal(checkMissingBody.data.reason, "profile-incomplete");
  assert.equal(existsSync(cacheA), false);

  const repaired = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtA, "--json"],
    wtA,
    env,
  );
  assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr);
  const repairedBody = JSON.parse(repaired.stdout) as CliEnvelope;
  assert.ok(repairedBody.data !== null);
  assert.equal(repairedBody.data.action, "repaired-cache");
  assert.equal(repairedBody.data.slot, slotA);
  assert.equal(existsSync(cacheA), true);

  const listed = listProjectResources({ stateRoot, projectId: "demo-res" });
  assert.equal(listed.ok, true);
  assert.equal(listed.records.length, 2);
});

void test("explicit --slot N allocates free slot and fails in 1 attempt on reserved or leased slot", async (t) => {
  const { env, wtA, wtB, writeConfig } = initRepo(t, "w7-3b-explicit-");
  const basePort = await findFreeBasePort();
  const cfgPath = writeConfig("project.json", makeProfileConfig(basePort));
  const stateRoot = defaultResourceStateRoot(env) as string;

  // Reserved slot 0 fails immediately with slot-unavailable and inspectResource command.
  const reservedRes = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtA, "--slot", "0", "--json"],
    wtA,
    env,
  );
  assert.equal(reservedRes.status, 1, reservedRes.stdout + reservedRes.stderr);
  const reservedBody = JSON.parse(reservedRes.stdout) as CliEnvelope;
  assert.ok(reservedBody.error !== null);
  assert.equal(reservedBody.error.code, "WORKTREE_ACTION_REQUIRED");
  assert.ok(reservedBody.data !== null);
  assert.equal(reservedBody.data.reason, "slot-unavailable");
  assert.equal(reservedBody.data.conflictKind, "reserved");
  assert.equal(
    reservedBody.error.nextAction,
    "swarmready worktree resource --config project.json --check",
  );
  // Zero fallback allocation occurred.
  assert.equal(existsSync(stateRoot), false);

  // Free slot 3 succeeds explicitly.
  const explicitA = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtA, "--slot", "3", "--json"],
    wtA,
    env,
  );
  assert.equal(explicitA.status, 0, explicitA.stdout + explicitA.stderr);
  const bodyA = JSON.parse(explicitA.stdout) as CliEnvelope;
  assert.ok(bodyA.data !== null);
  assert.equal(bodyA.data.slot, 3);
  assert.equal(bodyA.data.action, "allocated");

  // Leased slot 3 requested by wtB fails in 1 attempt with no fallback.
  const leasedB = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtB, "--slot", "3", "--json"],
    wtB,
    env,
  );
  assert.equal(leasedB.status, 1, leasedB.stdout + leasedB.stderr);
  const bodyB = JSON.parse(leasedB.stdout) as CliEnvelope;
  assert.ok(bodyB.data !== null);
  assert.equal(bodyB.data.reason, "slot-unavailable");
  assert.equal(bodyB.data.conflictKind, "leased");
  assert.equal(
    bodyB.error?.nextAction,
    "swarmready worktree resource --config project.json --check",
  );
  const listed = listProjectResources({ stateRoot, projectId: "demo-res" });
  assert.equal(listed.ok, true);
  assert.equal(listed.records.length, 1);
});

void test("config change defers while live or without --apply and applies atomically with --apply when stopped", async (t) => {
  const { env, wtA, writeConfig } = initRepo(t, "w7-3b-config-change-");
  const basePort = await findFreeBasePort(20);
  const cfgPath = writeConfig("project.json", makeProfileConfig(basePort));

  const first = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtA, "--slot", "2", "--json"],
    wtA,
    env,
  );
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const firstBody = JSON.parse(first.stdout) as CliEnvelope;
  const oldDigest = firstBody.data?.configDigest as string;
  const assignedApiPort = firstBody.data?.ports?.api as number;

  // Update profile config (changes configDigest by bumping slotCount).
  writeConfig("project.json", makeProfileConfig(basePort, { profile: { slotCount: 7 } }));

  // --check reports config-changed / profile-change-deferred with applyProfileAfterStop.
  const checkChanged = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtA, "--check", "--json"],
    wtA,
    env,
  );
  assert.equal(checkChanged.status, 1, checkChanged.stdout + checkChanged.stderr);
  const checkChangedBody = JSON.parse(checkChanged.stdout) as CliEnvelope;
  assert.ok(checkChangedBody.data !== null);
  assert.equal(checkChangedBody.data.status, "config-changed");
  assert.equal(checkChangedBody.data.reason, "profile-change-deferred");
  assert.equal(
    checkChangedBody.error?.nextAction,
    "swarmready worktree resource --config project.json --apply",
  );

  // Without --apply: defers cleanly.
  const noApply = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtA, "--json"],
    wtA,
    env,
  );
  assert.equal(noApply.status, 1, noApply.stdout + noApply.stderr);
  const noApplyBody = JSON.parse(noApply.stdout) as CliEnvelope;
  assert.ok(noApplyBody.data !== null);
  assert.equal(noApplyBody.data.reason, "profile-change-deferred");
  assert.equal(noApplyBody.data.live, false);
  assert.equal(
    noApplyBody.error?.nextAction,
    "swarmready worktree resource --config project.json --apply",
  );

  // With --apply while a real loopback listener holds the assigned port: defers (live: true).
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: assignedApiPort, exclusive: true }, () => resolve());
  });
  t.after(() => {
    try {
      server.close();
    } catch {
      // Ignore cleanup error.
    }
  });

  const liveApply = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtA, "--apply", "--json"],
    wtA,
    env,
  );
  assert.equal(liveApply.status, 1, liveApply.stdout + liveApply.stderr);
  const liveBody = JSON.parse(liveApply.stdout) as CliEnvelope;
  assert.ok(liveBody.data !== null);
  assert.equal(liveBody.data.reason, "profile-change-deferred");
  assert.equal(liveBody.data.live, true);
  assert.equal(
    liveBody.error?.nextAction,
    "swarmready worktree resource --config project.json --apply",
  );

  // Stop the listener; now --apply replaces atomically and updates cache + registry.
  await new Promise<void>((resolve) => server.close(() => resolve()));

  const applied = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtA, "--apply", "--json"],
    wtA,
    env,
  );
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  const appliedBody = JSON.parse(applied.stdout) as CliEnvelope;
  assert.equal(appliedBody.ok, true);
  assert.ok(appliedBody.data !== null);
  assert.equal(appliedBody.data.action, "replaced");
  assert.notEqual(appliedBody.data.configDigest, oldDigest);

  // Cache on disk reflects the new configDigest.
  const cached = JSON.parse(readFileSync(join(wtA, ".worktree", "profile.json"), "utf8")) as {
    configDigest: string;
  };
  assert.equal(cached.configDigest, appliedBody.data.configDigest);
});

void test("usage errors, missing profile block, primary target, symlinked target, bare repo, and /tmp target fail closed", async (t) => {
  const { root, env, primary, wtA, git, writeConfig } = initRepo(t, "w7-3b-errors-");
  const basePort = await findFreeBasePort();
  const cfgPath = writeConfig("project.json", makeProfileConfig(basePort));
  const noProfileCfg = writeConfig(
    "no-profile.json",
    makeProfileConfig(basePort, { profile: null }),
  );
  const badJsonCfg = join(root, "cfg", "bad.json");
  writeFileSync(badJsonCfg, "{not-json", { mode: 0o600 });

  // Usage errors (WORKTREE_USAGE, exit 2).
  for (const badArgs of [
    ["worktree", "resource", "--json"],
    ["worktree", "resource", "--config", cfgPath, "--check", "--slot", "1", "--json"],
    ["worktree", "resource", "--config", cfgPath, "--check", "--apply", "--json"],
    ["worktree", "resource", "--config", cfgPath, "--slot", "-1", "--json"],
    ["worktree", "resource", "--config", cfgPath, "--slot", "-0", "--json"],
    ["worktree", "resource", "--config", cfgPath, "--slot", "1.5", "--json"],
    ["worktree", "resource", "--config", cfgPath, "--slot", "1", "--slot", "2", "--json"],
    ["worktree", "resource", "--config", cfgPath, "--unknown", "--json"],
    ["worktree", "resource", "--config", "https://user:pass@localhost/cfg.json", "--json"],
  ]) {
    const res = runCli(badArgs, wtA, env);
    assert.equal(res.status, 2, badArgs.join(" ") + ": " + res.stdout + res.stderr);
    const body = JSON.parse(res.stdout) as CliEnvelope;
    assert.equal(body.error?.code, "WORKTREE_USAGE", badArgs.join(" "));
  }
  assert.throws(() => parseResourceArgs(["--config", "/a\0b/cfg.json"]), /WORKTREE_USAGE|Invalid/u);

  // Missing profile block -> WORKTREE_CONFIG (exit 2).
  const noProfRes = runCli(
    ["worktree", "resource", "--config", noProfileCfg, "--target", wtA, "--json"],
    wtA,
    env,
  );
  assert.equal(noProfRes.status, 2, noProfRes.stdout + noProfRes.stderr);
  const noProfBody = JSON.parse(noProfRes.stdout) as CliEnvelope;
  assert.equal(noProfBody.error?.code, "WORKTREE_CONFIG");
  assert.equal(noProfBody.data?.reason, "profile-not-configured");

  // Invalid config JSON -> WORKTREE_CONFIG (exit 2, setup-config-invalid).
  const badCfgRes = runCli(
    ["worktree", "resource", "--config", badJsonCfg, "--target", wtA, "--json"],
    wtA,
    env,
  );
  assert.equal(badCfgRes.status, 2, badCfgRes.stdout + badCfgRes.stderr);
  const badCfgBody = JSON.parse(badCfgRes.stdout) as CliEnvelope;
  assert.equal(badCfgBody.error?.code, "WORKTREE_CONFIG");
  assert.equal(badCfgBody.data?.reason, "setup-config-invalid");

  // Primary checkout rejected (target-is-primary, exit 1).
  const primaryRes = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", primary, "--json"],
    primary,
    env,
  );
  assert.equal(primaryRes.status, 1, primaryRes.stdout + primaryRes.stderr);
  const primaryBody = JSON.parse(primaryRes.stdout) as CliEnvelope;
  assert.equal(primaryBody.error?.code, "WORKTREE_ACTION_REQUIRED");
  assert.equal(primaryBody.data?.reason, "target-is-primary");

  // Symlinked target rejected (invalid-identity, exit 1).
  const symlinkTarget = join(root, "wt-a-link");
  symlinkSync(wtA, symlinkTarget);
  const symRes = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", symlinkTarget, "--json"],
    wtA,
    env,
  );
  assert.equal(symRes.status, 1, symRes.stdout + symRes.stderr);
  const symBody = JSON.parse(symRes.stdout) as CliEnvelope;
  assert.ok(symBody.data !== null);
  assert.equal(symBody.data.reason, "invalid-identity");
  assert.match(symBody.data.detail ?? "", /symlink/u);

  // Bare repo worktree rejected (invalid-identity, exit 1).
  const bareDir = join(root, "bare.git");
  git(root, "clone", "--bare", primary, bareDir);
  const bareWt = join(root, "wt-bare");
  git(bareDir, "worktree", "add", "-b", "bare-branch", bareWt);
  const bareRes = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", bareWt, "--json"],
    bareWt,
    env,
  );
  assert.equal(bareRes.status, 1, bareRes.stdout + bareRes.stderr);
  const bareBody = JSON.parse(bareRes.stdout) as CliEnvelope;
  assert.equal(bareBody.data?.reason, "invalid-identity");

  // Detached --separate-git-dir repo rejected (even with --source).
  const sepWork = join(root, "sep-work");
  const sepGit = join(root, "sep-gitdir");
  mkdirSync(sepWork, { mode: 0o700 });
  git(sepWork, "init", "-b", "main", "--separate-git-dir", sepGit);
  writeFileSync(join(sepWork, "README.md"), "# sep\n");
  git(sepWork, "add", ".");
  git(sepWork, "commit", "-m", "init");
  const sepWt = join(root, "wt-sep");
  git(sepWork, "worktree", "add", "-b", "sep-branch", sepWt);
  const sepRes = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", sepWt, "--source", sepWork, "--json"],
    sepWt,
    env,
  );
  assert.equal(sepRes.status, 1, sepRes.stdout + sepRes.stderr);
  const sepBody = JSON.parse(sepRes.stdout) as CliEnvelope;
  assert.equal(sepBody.data?.reason, "invalid-identity");

  // /tmp target rejected without --allow-tmp-target.
  const tmpRes = await runWorktreeResource({
    configPath: cfgPath,
    target: "/tmp/w7-3b-forbidden-target",
    env: { ...env, AGENT_EVIDENCE_ROOT_WITHIN: env.HOME },
  });
  assert.equal(tmpRes.ok, false);
  assert.equal(tmpRes.reason, "invalid-identity");
  assert.match(tmpRes.detail ?? "", /\/tmp/u);

  // Explicit --source pointing at real primary checkout succeeds cleanly.
  const explicitSrc = runCli(
    ["worktree", "resource", "--config", cfgPath, "--source", primary, "--target", wtA, "--json"],
    wtA,
    env,
  );
  assert.equal(explicitSrc.status, 0, explicitSrc.stdout + explicitSrc.stderr);
  const explicitSrcBody = JSON.parse(explicitSrc.stdout) as CliEnvelope;
  assert.equal(explicitSrcBody.ok, true);
  assert.equal(explicitSrcBody.data?.action, "allocated");

  // Failing profile.command emits one sanitized human line on stderr without leaking command output secrets.
  const secretCfg = writeConfig(
    "failing-hook.json",
    makeProfileConfig(basePort, {
      projectId: "demo-secret-hook",
      profile: {
        projectId: "demo-secret-hook",
        command: [
          process.execPath,
          "-e",
          'process.stdout.write("SECRET_TOKEN=super-secret-value\\n"); process.stderr.write("LEAK=do-not-show\\n"); process.exit(1);',
        ],
      },
    }),
  );
  const hookFail = runCli(
    ["worktree", "resource", "--config", secretCfg, "--target", wtA],
    wtA,
    env,
  );
  assert.equal(hookFail.status, 1, hookFail.stdout + hookFail.stderr);
  assert.equal(hookFail.stdout, "");
  assert.equal(hookFail.stderr.trimEnd().split("\n").length, 1);
  assert.equal(hookFail.stderr.includes("super-secret-value"), false);
  assert.equal(hookFail.stderr.includes("do-not-show"), false);
  assert.match(hookFail.stderr, /^WORKTREE_ACTION_REQUIRED /u);
  assert.ok(hookFail.stderr.includes("swarmready worktree resource --config project.json"));
});

void test("worktree resource: orphan record fails closed in both --check and ensure, and readFdinfo forwards to dirCheck", async (t) => {
  const { root, stateHome, env, wtA, writeConfig } = initRepo(t, "w7-3b-r1fix-");
  const basePort = await findFreeBasePort();
  const cfgPath = writeConfig("profile.json", makeProfileConfig(basePort));
  const stateRoot = defaultResourceStateRoot(env);
  assert.ok(stateRoot !== undefined);

  // Allocate wtA normally, then mark its registry record orphan.
  const alloc = runCli(
    ["worktree", "resource", "--config", cfgPath, "--target", wtA, "--json"],
    wtA,
    env,
  );
  assert.equal(alloc.status, 0, alloc.stdout + alloc.stderr);
  const allocBody = JSON.parse(alloc.stdout) as CliEnvelope;
  assert.equal(allocBody.ok, true);
  const checkoutId = allocBody.data?.checkoutId;
  assert.ok(checkoutId !== undefined);

  const rec = readResourceRecord({ stateRoot, projectId: "demo-res", checkoutId });
  assert.equal(rec.status, "found");
  assert.equal(
    writeResourceRecord({
      stateRoot,
      record: { ...rec.record, status: "orphan" },
    }).ok,
    true,
  );

  // Both --check and ensure must fail closed with exit 1, WORKTREE_ACTION_REQUIRED, reason resource-orphan.
  for (const args of [
    ["worktree", "resource", "--config", cfgPath, "--target", wtA, "--check", "--json"],
    ["worktree", "resource", "--config", cfgPath, "--target", wtA, "--json"],
  ]) {
    const res = runCli(args, wtA, env);
    assert.equal(res.status, 1, args.join(" ") + ": " + res.stdout + res.stderr);
    const body = JSON.parse(res.stdout) as CliEnvelope;
    assert.equal(body.ok, false);
    assert.equal(body.error?.code, "WORKTREE_ACTION_REQUIRED");
    assert.equal(body.data?.reason, "resource-orphan");
  }

  // Other #7: top-level options.readFdinfo forwards into sharedProfileOpts.dirCheck when unset.
  if (process.platform === "linux") {
    const nfsStateRoot = join(stateHome, "forwarded-fdinfo-state");
    let fdinfoCalls = 0;
    const fwdRes = await runWorktreeResource({
      configPath: cfgPath,
      target: wtA,
      stateRoot: nfsStateRoot,
      env: { ...env, AGENT_EVIDENCE_ROOT_WITHIN: env.HOME },
      readFdinfo: () => {
        fdinfoCalls++;
        return "mnt_id:\t99\n";
      },
      readMountinfo: () =>
        "21 1 0:4 / /proc rw,nosuid,nodev,noexec - proc proc rw\n" +
        "99 1 8:1 / / rw - ext4 /dev/sda1 rw\n",
      dirCheck: {
        readMountinfo: () =>
          "21 1 0:4 / /proc rw,nosuid,nodev,noexec - proc proc rw\n" +
          "99 1 0:99 / /mnt rw - nfs fileserver:/state rw\n",
      },
    });
    assert.equal(fwdRes.ok, false);
    assert.equal(fwdRes.reason, "registry-invalid");
    assert.match(fwdRes.detail ?? "", /unsupported filesystem nfs/u);
    assert.ok(fdinfoCalls >= 2, "readFdinfo must be called in both preflight and registry checks");
    assert.equal(existsSync(nfsStateRoot), false);

    // When dirCheck.readFdinfo is explicitly supplied, it takes precedence over options.readFdinfo.
    const overrideStateRoot = join(stateHome, "override-fdinfo-state");
    let dirCheckFdinfoCalls = 0;
    const overrideRes = await runWorktreeResource({
      configPath: cfgPath,
      target: wtA,
      stateRoot: overrideStateRoot,
      env: { ...env, AGENT_EVIDENCE_ROOT_WITHIN: env.HOME },
      readFdinfo: () => "mnt_id:\t99\n",
      readMountinfo: () =>
        "21 1 0:4 / /proc rw,nosuid,nodev,noexec - proc proc rw\n" +
        "99 1 8:1 / / rw - ext4 /dev/sda1 rw\n",
      dirCheck: {
        readFdinfo: () => {
          dirCheckFdinfoCalls++;
          return "mnt_id:\t88\n";
        },
        readMountinfo: () =>
          "21 1 0:4 / /proc rw,nosuid,nodev,noexec - proc proc rw\n" +
          "88 1 0:88 / /mnt rw - fuse.sshfs remote:/state rw\n" +
          "99 1 8:1 / / rw - ext4 /dev/sda1 rw\n",
      },
    });
    assert.equal(overrideRes.ok, false);
    assert.match(overrideRes.detail ?? "", /unsupported filesystem fuse\.sshfs/u);
    assert.ok(dirCheckFdinfoCalls >= 1);
    assert.equal(existsSync(overrideStateRoot), false);
  }
  assert.ok(root.length > 0);
});
