import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { childProcess, execFileSync, persistentFixtureRoot } from "../test/worktree-process.ts";
import { contract, reasonExit } from "./contract.ts";
import { resolveProgram } from "./git-program.ts";
import { superviseSetupCommand } from "./git.ts";
import { utf8PathBytes } from "./journal.ts";
import {
  captureGitFilePin,
  captureTargetPin,
  ownerReceiptPath,
  readSetupOwnerReceipt,
  verifyTargetPinMatches,
} from "./owner-receipt.ts";
import { computeCheckoutId } from "./resource-registry.ts";
import type { ProjectWorktreeConfig } from "./setup-config.ts";
import { fingerprintFilePath } from "./setup-fingerprint.ts";
import { runWorktreeSetup, type RunWorktreeSetupOptions } from "./setup.ts";

const cliPath = join(import.meta.dirname, "..", "cli.ts");

function makeWorkDir(
  t: { after: (fn: () => void) => void },
  prefix: string,
  base = tmpdir(),
): string {
  const dir = realpathSync(mkdtempSync(join(base, prefix)));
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
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "fixture@localhost",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "fixture@localhost",
  };
}

function makeStateDir(t: { after: (fn: () => void) => void }): string {
  return makeWorkDir(t, "setup-state-", persistentFixtureRoot());
}

function initRepo(t: { after: (fn: () => void) => void }, prefix: string, base = tmpdir()) {
  const root = makeWorkDir(t, prefix, base);
  const home = makeStateDir(t);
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
  writeFileSync(join(primary, "package.json"), '{"name":"demo"}\n');
  writeFileSync(join(primary, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  git(primary, "add", ".");
  git(primary, "commit", "-m", "init");

  const wtCreate = join(root, "wt-create");
  git(primary, "worktree", "add", "-b", "feat/create", wtCreate);

  const wtAttach = join(root, "wt-attach");
  git(primary, "worktree", "add", "-b", "feat/attach", wtAttach);

  const configDir = join(root, "cfg");
  mkdirSync(configDir, { mode: 0o700 });

  const writeConfig = (name: string, cfg: ProjectWorktreeConfig): string => {
    const file = join(configDir, name);
    writeFileSync(file, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    return file;
  };

  const runSetup = (opts: Omit<RunWorktreeSetupOptions, "env">) =>
    runWorktreeSetup({
      allowTmpTarget: true,
      ...opts,
      env: { ...process.env, ...env, AGENT_EVIDENCE_ROOT_WITHIN: home },
    });

  return { root, home, stateHome, env, primary, wtCreate, wtAttach, git, writeConfig, runSetup };
}

function baseCommands(setup = "swarmready worktree setup --config /path/to/cfg.json") {
  return {
    setup,
    allocateRetry: "swarmready worktree setup --retry-allocate",
    inspectResource: "swarmready worktree inventory --json",
    applyProfileAfterStop: "swarmready worktree setup --apply-profile",
    releaseRetry: "swarmready worktree retire --apply",
  };
}

function runSetupCli(args: string[], cwd: string, env: NodeJS.ProcessEnv, allowTmpTarget = true) {
  return childProcess.spawnSync(
    process.execPath,
    [cliPath, "worktree", "setup", ...(allowTmpTarget ? ["--allow-tmp-target"] : []), ...args],
    {
      cwd,
      env: { ...process.env, ...env, AGENT_EVIDENCE_ROOT_WITHIN: env.HOME },
      encoding: "utf8",
    },
  );
}

void test("contract exposes setup exit-1 reasons and config error exit 2", () => {
  const c = contract();
  for (const reason of [
    "setup-incomplete",
    "setup-source-missing",
    "setup-symlink-escape",
    "setup-copy-failed",
    "setup-install-failed",
    "setup-target-invalid",
    "setup-target-is-primary",
    "setup-target-tmp",
    "setup-source-invalid",
    "setup-exclusion-violation",
  ]) {
    assert.ok(c.setup.reasons.includes(reason), reason);
    assert.equal(reasonExit(reason), 1, reason);
  }
  assert.deepEqual(c.setup.configError, {
    reason: "setup-config-invalid",
    code: "WORKTREE_CONFIG",
    exit: 2,
  });
  assert.equal(c.exit.errors.WORKTREE_CONFIG, 2);
});

void test("WL-setup-dispatch, WL-setup-preserve, WL-setup-overwrite, WL-setup-merge, WL-setup-exclusions via CLI", (t) => {
  const { env, primary, wtCreate, wtAttach, writeConfig } = initRepo(t, "w7-2b-dispatch-");

  writeFileSync(join(primary, ".env.local"), "TOKEN=primary-value\n", { mode: 0o600 });
  writeFileSync(join(primary, "generated.cfg"), "GEN=from-primary\n", { mode: 0o600 });
  mkdirSync(join(primary, ".worktree", "records"), { recursive: true, mode: 0o700 });
  mkdirSync(join(primary, ".worktree", "notes"), { recursive: true, mode: 0o700 });
  writeFileSync(join(primary, ".worktree", "notes", "shared.txt"), "SHARED\n", { mode: 0o600 });
  writeFileSync(join(primary, ".worktree", "records", "owner.json"), '{"owner":"primary"}\n', {
    mode: 0o600,
  });
  writeFileSync(join(primary, ".worktree", "temp.secret"), "TOP_SECRET\n", { mode: 0o600 });
  symlinkSync("notes/shared.txt", join(primary, ".worktree", "shared-link"));

  // Pre-seed local edits on wtCreate to verify preserve vs overwrite.
  writeFileSync(join(wtCreate, ".env.local"), "TOKEN=local-edit\n", { mode: 0o600 });
  writeFileSync(join(wtCreate, "generated.cfg"), "GEN=stale\n", { mode: 0o600 });
  mkdirSync(join(wtCreate, ".worktree", "notes"), { recursive: true, mode: 0o700 });
  writeFileSync(join(wtCreate, ".worktree", "notes", "local.txt"), "LOCAL\n", { mode: 0o600 });

  const cfgPath = writeConfig("dispatch.json", {
    version: 1,
    projectId: "demo",
    exclude: [".worktree/records", "*.secret"],
    steps: [
      {
        kind: "copy",
        id: "preserve-env",
        from: "primary",
        paths: [".env.local"],
        existing: "preserve",
        missing: "fail",
      },
      {
        kind: "copy",
        id: "overwrite-cfg",
        from: "primary",
        paths: ["generated.cfg"],
        existing: "overwrite",
        missing: "fail",
      },
      {
        kind: "merge",
        id: "merge-wt",
        from: "primary",
        sourceDir: ".worktree",
        targetDir: ".worktree",
        missing: "skip",
        fileMode: 0o600,
        dirMode: 0o700,
        symlinks: "preserve",
      },
    ],
    commands: baseCommands(),
  });

  // Create & attach both dispatch cleanly.
  const r1 = runSetupCli(["--config", cfgPath, "--target", wtCreate, "--json"], wtCreate, env);
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  const env1 = JSON.parse(r1.stdout) as { ok: boolean; data: { ok: boolean; sourceMode: string } };
  assert.equal(env1.ok, true);
  assert.equal(env1.data.sourceMode, "common-dir");

  const r2 = runSetupCli(["--config", cfgPath, "--target", wtAttach, "--json"], wtAttach, env);
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);

  // Preserve kept local edit on wtCreate, copied on wtAttach.
  assert.equal(readFileSync(join(wtCreate, ".env.local"), "utf8"), "TOKEN=local-edit\n");
  assert.equal(readFileSync(join(wtAttach, ".env.local"), "utf8"), "TOKEN=primary-value\n");
  // Overwrite produced byte-identical files on both.
  assert.equal(readFileSync(join(wtCreate, "generated.cfg"), "utf8"), "GEN=from-primary\n");
  assert.equal(readFileSync(join(wtAttach, "generated.cfg"), "utf8"), "GEN=from-primary\n");
  // Merge copied shared entry + symlink, kept local entry, excluded owner records & secrets.
  assert.equal(
    readFileSync(join(wtCreate, ".worktree", "notes", "shared.txt"), "utf8"),
    "SHARED\n",
  );
  assert.equal(
    readFileSync(join(wtAttach, ".worktree", "notes", "shared.txt"), "utf8"),
    "SHARED\n",
  );
  assert.equal(readFileSync(join(wtCreate, ".worktree", "notes", "local.txt"), "utf8"), "LOCAL\n");
  assert.equal(readlinkSync(join(wtAttach, ".worktree", "shared-link")), "notes/shared.txt");
  assert.throws(() => lstatSync(join(wtCreate, ".worktree", "records")));
  assert.throws(() => lstatSync(join(wtAttach, ".worktree", "records")));
  assert.throws(() => lstatSync(join(wtCreate, ".worktree", "temp.secret")));
  assert.throws(() => lstatSync(join(wtAttach, ".worktree", "temp.secret")));
  assert.equal(Number(lstatSync(join(wtAttach, ".env.local")).mode & 0o777), 0o600);
});

void test("WL-setup-legacy-revision dispatches external config when repo has no setup script", async (t) => {
  const { root, stateHome, primary, git, env, writeConfig, runSetup } = initRepo(
    t,
    "w7-2b-legacy-",
    persistentFixtureRoot(),
  );
  const legacyWt = join(root, "wt-legacy");
  git(primary, "worktree", "add", "--detach", legacyWt, "HEAD");
  writeFileSync(join(primary, ".env.legacy"), "LEGACY=ok\n", { mode: 0o600 });

  const cfgPath = writeConfig("legacy.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "copy",
        id: "copy-legacy",
        from: "primary",
        paths: [".env.legacy"],
        existing: "preserve",
        missing: "fail",
      },
    ],
    commands: baseCommands(),
  });

  const res = await runSetup({
    configPath: cfgPath,
    target: legacyWt,
    stateHome,
    allowTmpTarget: false,
  });
  assert.equal(res.ok, true);
  assert.equal(readFileSync(join(legacyWt, ".env.legacy"), "utf8"), "LEGACY=ok\n");

  const args = ["--config", cfgPath, "--check", "--json"];
  const persistent = runSetupCli([...args, "--target", legacyWt], primary, env, false);
  assert.equal(persistent.status, 0, persistent.stderr);

  const temporary = runSetupCli(
    [...args, "--target", "/tmp/setup-test-target"],
    primary,
    env,
    false,
  );
  assert.equal(temporary.status, 1, temporary.stderr);
  const rejection = JSON.parse(temporary.stdout) as { data: { reason: string } };
  assert.equal(rejection.data.reason, "setup-target-tmp");
});

void test("WL-setup-source handles explicit --source, common-dir fallback, bare, and --separate-git-dir", async (t) => {
  const { root, stateHome, primary, wtCreate, git, writeConfig, runSetup } = initRepo(
    t,
    "w7-2b-source-",
  );
  writeFileSync(join(primary, ".env.src"), "SRC=1\n", { mode: 0o600 });

  const cfgPath = writeConfig("source.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "copy",
        id: "copy-src",
        from: "primary",
        paths: [".env.src"],
        existing: "preserve",
        missing: "fail",
      },
    ],
    commands: baseCommands(),
  });

  // Explicit --source works.
  const explicitRes = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    source: primary,
    stateHome,
  });
  assert.equal(explicitRes.ok, true);
  assert.equal(explicitRes.sourceMode, "explicit");
  assert.equal(readFileSync(join(wtCreate, ".env.src"), "utf8"), "SRC=1\n");

  // Bare repo without --source fails before any copy.
  const bareDir = join(root, "bare.git");
  const bareWt = join(root, "bare-wt");
  git(root, "clone", "--bare", primary, bareDir);
  git(bareDir, "worktree", "add", "-b", "bare-branch", bareWt);
  const bareRes = await runSetup({
    configPath: cfgPath,
    target: bareWt,
    stateHome,
  });
  assert.equal(bareRes.ok, false);
  assert.equal(bareRes.reason, "setup-source-invalid");
  assert.throws(() => lstatSync(join(bareWt, ".env.src")));

  // --separate-git-dir without --source fails before any copy.
  const sepGit = join(root, "sep.git");
  const sepPrimary = join(root, "sep-primary");
  const sepWt = join(root, "sep-wt");
  mkdirSync(sepPrimary, { mode: 0o700 });
  git(sepPrimary, "init", "--separate-git-dir", sepGit, "-b", "main");
  writeFileSync(join(sepPrimary, "README.md"), "sep\n");
  git(sepPrimary, "add", ".");
  git(sepPrimary, "commit", "-m", "init");
  git(sepPrimary, "worktree", "add", "-b", "sep-branch", sepWt);
  const sepRes = await runSetup({
    configPath: cfgPath,
    target: sepWt,
    stateHome,
  });
  assert.equal(sepRes.ok, false);
  assert.equal(sepRes.reason, "setup-source-invalid");
  assert.throws(() => lstatSync(join(sepWt, ".env.src")));
});

void test("WL-setup-primary runs install-only commands on exact primary and refuses primary subdir", async (t) => {
  const { stateHome, env, primary, writeConfig, runSetup } = initRepo(t, "w7-2b-primary-");
  const subDir = join(primary, "sub");
  mkdirSync(subDir, { mode: 0o700 });
  writeFileSync(join(primary, ".env.secret"), "SECRET=1\n", { mode: 0o600 });
  const calls: string[] = [];

  const cfgPath = writeConfig("primary.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "copy",
        id: "copy-env",
        from: "primary",
        paths: [".env.secret"],
        existing: "overwrite",
        missing: "fail",
      },
      {
        kind: "command",
        id: "install-deps",
        command: ["node", "-e", "process.exit(0)"],
        timeoutMs: 5000,
        phase: "install",
      },
      {
        kind: "command",
        id: "post-step",
        command: ["node", "-e", "process.exit(0)"],
        timeoutMs: 5000,
        phase: "post-install",
      },
    ],
    commands: baseCommands(),
  });

  // Exact primary succeeds quietly in CLI human mode and runs install-only.
  const cliPrimary = runSetupCli(["--config", cfgPath, "--target", primary], primary, env);
  assert.equal(cliPrimary.status, 0, cliPrimary.stderr);
  assert.equal(cliPrimary.stdout, "");
  assert.equal(cliPrimary.stderr, "");

  const exactRes = await runSetup({
    configPath: cfgPath,
    target: primary,
    stateHome,
    runCommand: async (cmd) => {
      calls.push(cmd.join(" "));
      return {
        ok: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
        groupSurvived: false,
        stdout: "",
        stderr: "",
        truncated: false,
      };
    },
  });
  assert.equal(exactRes.ok, true);
  assert.equal(exactRes.mode, "primary");
  assert.deepEqual(
    exactRes.completed.map((s) => s.id),
    ["install-deps"],
  );
  assert.equal(calls.length, 1);

  // Subdirectory of primary MUST still fail closed with setup-target-is-primary exit 1.
  const subCli = runSetupCli(["--config", cfgPath, "--target", subDir, "--json"], primary, env);
  assert.equal(subCli.status, 1);
  const subJson = JSON.parse(subCli.stdout) as { ok: boolean; data: { reason: string } };
  assert.equal(subJson.ok, false);
  assert.equal(subJson.data.reason, "setup-target-is-primary");
});

void test("WL-setup-readiness checks missing/stale state read-only and succeeds quietly after setup", (t) => {
  const { env, primary, wtCreate, writeConfig } = initRepo(t, "w7-2b-ready-");
  writeFileSync(join(primary, ".env.app"), "APP=1\n", { mode: 0o600 });

  const cfgPath = writeConfig("ready.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "copy",
        id: "copy-app",
        from: "primary",
        paths: [".env.app"],
        existing: "preserve",
        missing: "fail",
      },
      {
        kind: "command",
        id: "install",
        command: [
          process.execPath,
          "-e",
          'const fs=require("node:fs"); fs.mkdirSync("node_modules",{recursive:true}); fs.writeFileSync("node_modules/.ok","ok");',
        ],
        timeoutMs: 10000,
        phase: "install",
        fingerprint: {
          inputs: ["package.json", "pnpm-lock.yaml"],
          toolchainCommands: [[process.execPath, "-v"]],
          installedPaths: ["node_modules/.ok"],
        },
      },
    ],
    commands: baseCommands("swarmready worktree setup --config ready.json"),
  });

  // --check before setup exits 1 and names the setup command, without writing anything.
  const before = runSetupCli(["--config", cfgPath, "--target", wtCreate, "--check"], wtCreate, env);
  assert.equal(before.status, 1);
  assert.equal(before.stdout, "");
  assert.match(before.stderr, /swarmready worktree setup --config ready\.json/u);
  assert.throws(() => lstatSync(join(wtCreate, ".env.app")));

  // Run setup -> exits 0 silently (stdout and stderr both empty).
  const run1 = runSetupCli(["--config", cfgPath, "--target", wtCreate], wtCreate, env);
  assert.equal(run1.status, 0, run1.stderr);
  assert.equal(run1.stdout, "");
  assert.equal(run1.stderr, "");

  // --check after setup exits 0 silently.
  const after = runSetupCli(["--config", cfgPath, "--target", wtCreate, "--check"], wtCreate, env);
  assert.equal(after.status, 0, after.stderr);
  assert.equal(after.stdout, "");
  assert.equal(after.stderr, "");

  // Re-run setup twice -> succeeds quietly both times.
  for (let i = 0; i < 2; i++) {
    const again = runSetupCli(["--config", cfgPath, "--target", wtCreate], wtCreate, env);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(again.stdout, "");
    assert.equal(again.stderr, "");
  }
});

void test("WL-setup-install-retry retries once on token match / onAnyNonZero, never >1 retry, and stops before copy on failure", async (t) => {
  const { stateHome, primary, wtCreate, writeConfig, runSetup } = initRepo(t, "w7-2b-retry-");
  writeFileSync(join(primary, ".env.after"), "AFTER=1\n", { mode: 0o600 });

  // 1. onTokens match retries once with withoutArgs and succeeds.
  const tokenCfg = writeConfig("retry-token.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "command",
        id: "install",
        command: ["pnpm", "install", "--prefer-offline"],
        timeoutMs: 5000,
        phase: "install",
        retry: {
          onTokens: ["ERR_TRANSIENT"],
          withoutArgs: ["--prefer-offline"],
          maxRetries: 1,
        },
      },
      {
        kind: "copy",
        id: "after-copy",
        from: "primary",
        paths: [".env.after"],
        existing: "preserve",
        missing: "fail",
      },
    ],
    commands: baseCommands(),
  });
  const tokenCalls: string[][] = [];
  const tokenRes = await runSetup({
    configPath: tokenCfg,
    target: wtCreate,
    stateHome,
    runCommand: async (cmd) => {
      tokenCalls.push([...cmd]);
      if (tokenCalls.length === 1) {
        return {
          ok: false,
          exitCode: 1,
          signal: null,
          timedOut: false,
          groupSurvived: false,
          stdout: "",
          stderr: "hit ERR_TRANSIENT during fetch",
          truncated: false,
        };
      }
      return {
        ok: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
        groupSurvived: false,
        stdout: "",
        stderr: "",
        truncated: false,
      };
    },
  });
  assert.equal(tokenRes.ok, true);
  assert.deepEqual(tokenCalls, [
    ["pnpm", "install", "--prefer-offline"],
    ["pnpm", "install"],
  ]);
  assert.equal(tokenRes.completed[0]?.retried, true);
  assert.equal(readFileSync(join(wtCreate, ".env.after"), "utf8"), "AFTER=1\n");

  // 2. Non-matching token aborts without retry and skips copy.
  rmSync(join(wtCreate, ".env.after"));
  const noMatchCalls: string[][] = [];
  const noMatchRes = await runSetup({
    configPath: tokenCfg,
    target: wtCreate,
    stateHome,
    runCommand: async (cmd) => {
      noMatchCalls.push([...cmd]);
      return {
        ok: false,
        exitCode: 1,
        signal: null,
        timedOut: false,
        groupSurvived: false,
        stdout: "unrelated failure",
        stderr: "",
        truncated: false,
      };
    },
  });
  assert.equal(noMatchRes.ok, false);
  assert.equal(noMatchRes.reason, "setup-install-failed");
  assert.equal(noMatchCalls.length, 1);
  assert.deepEqual(noMatchRes.pending, ["after-copy"]);
  assert.throws(() => lstatSync(join(wtCreate, ".env.after")));

  // 3. onAnyNonZero + replaceArgs retries exactly once; failed fallback stops before copy.
  const anyCfg = writeConfig("retry-any.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "command",
        id: "install",
        command: ["pnpm", "install", "--frozen-lockfile"],
        timeoutMs: 5000,
        phase: "install",
        retry: {
          onAnyNonZero: true,
          replaceArgs: ["--offline"],
          maxRetries: 1,
        },
      },
      {
        kind: "copy",
        id: "after-copy",
        from: "primary",
        paths: [".env.after"],
        existing: "preserve",
        missing: "fail",
      },
    ],
    commands: baseCommands(),
  });
  const anyCalls: string[][] = [];
  const anyRes = await runSetup({
    configPath: anyCfg,
    target: wtCreate,
    stateHome,
    runCommand: async (cmd) => {
      anyCalls.push([...cmd]);
      return {
        ok: false,
        exitCode: 2,
        signal: null,
        timedOut: false,
        groupSurvived: false,
        stdout: "",
        stderr: "still failing",
        truncated: false,
      };
    },
  });
  assert.equal(anyRes.ok, false);
  assert.equal(anyRes.reason, "setup-install-failed");
  assert.deepEqual(anyCalls, [
    ["pnpm", "install", "--frozen-lockfile"],
    ["pnpm", "--offline"],
  ]);
  assert.equal(anyRes.failed?.retried, true);
  assert.deepEqual(anyRes.pending, ["after-copy"]);
  assert.throws(() => lstatSync(join(wtCreate, ".env.after")));
});

void test("WL-setup-fingerprint invalidates on lockfile/manifest/toolchain drift, skips mid-install mutation, handles missing installedPaths, and isolates checkouts", async (t) => {
  const { stateHome, wtCreate, wtAttach, writeConfig, runSetup } = initRepo(t, "w7-2b-fp-");
  const cfgPath = writeConfig("fp.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "command",
        id: "install",
        command: ["mock-install"],
        timeoutMs: 5000,
        phase: "install",
        fingerprint: {
          inputs: ["package.json", "pnpm-lock.yaml"],
          toolchainCommands: [["node", "-v"]],
          installedPaths: ["node_modules/.ok"],
        },
      },
    ],
    commands: baseCommands(),
  });

  let toolVersion = "v24.0.0\n";
  let installRuns = 0;
  let mutateDuringInstall = false;
  const runToolchain = async () => ({ ok: true, stdout: toolVersion });
  const runCmd = async (_cmd: readonly [string, ...string[]], cwd: string) => {
    installRuns++;
    mkdirSync(join(cwd, "node_modules"), { recursive: true, mode: 0o700 });
    writeFileSync(join(cwd, "node_modules", ".ok"), "installed\n");
    if (mutateDuringInstall) {
      writeFileSync(join(cwd, "pnpm-lock.yaml"), "lockfileVersion: 10\n");
    }
    return {
      ok: true,
      exitCode: 0,
      signal: null,
      timedOut: false,
      groupSurvived: false,
      stdout: "",
      stderr: "",
      truncated: false,
    };
  };

  // First run installs and writes fingerprint.
  const r1 = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    runCommand: runCmd,
    runToolchain,
  });
  assert.equal(r1.ok, true);
  assert.equal(installRuns, 1);
  assert.equal(r1.completed[0]?.status, "completed");

  // Second run skips install (fresh).
  const r2 = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    runCommand: runCmd,
    runToolchain,
  });
  assert.equal(r2.ok, true);
  assert.equal(installRuns, 1);
  assert.equal(r2.completed[0]?.status, "fresh");

  // Other checkout is independent (must install).
  const rOther = await runSetup({
    configPath: cfgPath,
    target: wtAttach,
    stateHome,
    runCommand: runCmd,
    runToolchain,
  });
  assert.equal(rOther.ok, true);
  assert.equal(installRuns, 2);

  // Toolchain drift invalidates.
  toolVersion = "v24.1.0\n";
  const rTool = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    runCommand: runCmd,
    runToolchain,
  });
  assert.equal(rTool.ok, true);
  assert.equal(installRuns, 3);

  // Missing installedPaths forces reinstall.
  rmSync(join(wtCreate, "node_modules", ".ok"));
  const rMiss = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    runCommand: runCmd,
    runToolchain,
  });
  assert.equal(rMiss.ok, true);
  assert.equal(installRuns, 4);

  // Mid-install mutation skips fingerprint update so next run re-installs.
  rmSync(fingerprintFilePath(wtCreate, "install", stateHome));
  mutateDuringInstall = true;
  const rDrift = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    runCommand: runCmd,
    runToolchain,
  });
  assert.equal(rDrift.ok, true);
  assert.equal(installRuns, 5);
  assert.throws(() => lstatSync(fingerprintFilePath(wtCreate, "install", stateHome)));

  // Next run re-runs and writes cleanly.
  mutateDuringInstall = false;
  const rRecover = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    runCommand: runCmd,
    runToolchain,
  });
  assert.equal(rRecover.ok, true);
  assert.equal(installRuns, 6);
  assert.ok(lstatSync(fingerprintFilePath(wtCreate, "install", stateHome)).isFile());
});

void test("WL-setup-fingerprint keeps independent per-step fingerprints across multiple command steps (#723)", async (t) => {
  const { stateHome, wtCreate, writeConfig, runSetup } = initRepo(t, "w7-2b-fp-multi-");
  writeFileSync(join(wtCreate, "step-a.lock"), "a-v1\n");
  writeFileSync(join(wtCreate, "step-b.lock"), "b-v1\n");

  const cfgPath = writeConfig("fp-multi.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "command",
        id: "install-deps",
        command: ["mock-a"],
        timeoutMs: 5000,
        phase: "install",
        fingerprint: {
          inputs: ["step-a.lock"],
          toolchainCommands: [["node", "-v"]],
          installedPaths: ["out-a/.ok"],
        },
      },
      {
        kind: "command",
        id: "install-tools",
        command: ["mock-b"],
        timeoutMs: 5000,
        phase: "install",
        fingerprint: {
          inputs: ["step-b.lock"],
          toolchainCommands: [["node", "-v"]],
          installedPaths: ["out-b/.ok"],
        },
      },
    ],
    commands: baseCommands(),
  });

  const runs: string[] = [];
  const runToolchain = async () => ({ ok: true, stdout: "v24.0.0\n" });
  const runCmd = async (cmd: readonly [string, ...string[]], cwd: string) => {
    runs.push(cmd[0]);
    const dir = cmd[0] === "mock-a" ? "out-a" : "out-b";
    mkdirSync(join(cwd, dir), { recursive: true, mode: 0o700 });
    writeFileSync(join(cwd, dir, ".ok"), "installed\n");
    return {
      ok: true,
      exitCode: 0,
      signal: null,
      timedOut: false,
      groupSurvived: false,
      stdout: "",
      stderr: "",
      truncated: false,
    };
  };

  // Initial setup runs both steps and writes two distinct fingerprint files.
  const s1 = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    runCommand: runCmd,
    runToolchain,
  });
  assert.equal(s1.ok, true);
  assert.deepEqual(runs, ["mock-a", "mock-b"]);
  assert.deepEqual(
    s1.completed.map((c) => [c.id, c.status]),
    [
      ["install-deps", "completed"],
      ["install-tools", "completed"],
    ],
  );
  assert.notEqual(
    fingerprintFilePath(wtCreate, "install-deps", stateHome),
    fingerprintFilePath(wtCreate, "install-tools", stateHome),
  );

  // Follow-up check reports BOTH steps fresh (neither overwrote the other).
  const c1 = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    check: true,
    runCommand: runCmd,
    runToolchain,
  });
  assert.equal(c1.ok, true);
  assert.deepEqual(
    c1.completed.map((c) => [c.id, c.status]),
    [
      ["install-deps", "fresh"],
      ["install-tools", "fresh"],
    ],
  );

  // Changing only the first step's input invalidates ONLY install-deps.
  writeFileSync(join(wtCreate, "step-a.lock"), "a-v2\n");
  const c2 = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    check: true,
    runCommand: runCmd,
    runToolchain,
  });
  assert.equal(c2.ok, false);
  assert.equal(c2.failed?.id, "install-deps");
  assert.equal(c2.failed.status, "stale");
  assert.deepEqual(
    c2.completed.map((c) => [c.id, c.status]),
    [["install-tools", "fresh"]],
  );

  runs.length = 0;
  const s2 = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    runCommand: runCmd,
    runToolchain,
  });
  assert.equal(s2.ok, true);
  assert.deepEqual(runs, ["mock-a"]);
  assert.deepEqual(
    s2.completed.map((c) => [c.id, c.status]),
    [
      ["install-deps", "completed"],
      ["install-tools", "fresh"],
    ],
  );

  // Changing only the second step's input invalidates ONLY install-tools.
  writeFileSync(join(wtCreate, "step-b.lock"), "b-v2\n");
  const c3 = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    check: true,
    runCommand: runCmd,
    runToolchain,
  });
  assert.equal(c3.ok, false);
  assert.equal(c3.failed?.id, "install-tools");
  assert.equal(c3.failed.status, "stale");
  assert.deepEqual(
    c3.completed.map((c) => [c.id, c.status]),
    [["install-deps", "fresh"]],
  );

  runs.length = 0;
  const s3 = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    runCommand: runCmd,
    runToolchain,
  });
  assert.equal(s3.ok, true);
  assert.deepEqual(runs, ["mock-b"]);
  assert.deepEqual(
    s3.completed.map((c) => [c.id, c.status]),
    [
      ["install-deps", "fresh"],
      ["install-tools", "completed"],
    ],
  );

  // Final check reports both fresh again.
  const c4 = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    check: true,
    runCommand: runCmd,
    runToolchain,
  });
  assert.equal(c4.ok, true);
  assert.deepEqual(
    c4.completed.map((c) => [c.id, c.status]),
    [
      ["install-deps", "fresh"],
      ["install-tools", "fresh"],
    ],
  );
});

void test("WL-setup-required-files stops with zero copies on missing source and reports completed/failed/pending without file contents", async (t) => {
  const { stateHome, primary, wtCreate, writeConfig, runSetup } = initRepo(t, "w7-2b-req-");
  const secretBody = "SUPER_SECRET_CANARY_VALUE_987654\n";
  writeFileSync(join(primary, "first.env"), secretBody, { mode: 0o600 });
  writeFileSync(join(primary, "second.env"), secretBody, { mode: 0o600 });
  writeFileSync(join(primary, "third.env"), secretBody, { mode: 0o600 });

  // Missing last required source -> zero copies.
  const missingCfg = writeConfig("missing.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "copy",
        id: "req-copy",
        from: "primary",
        paths: ["first.env", "does-not-exist.env"],
        existing: "preserve",
        missing: "fail",
      },
    ],
    commands: baseCommands(),
  });
  const missingRes = await runSetup({
    configPath: missingCfg,
    target: wtCreate,
    stateHome,
  });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.reason, "setup-source-missing");
  assert.throws(() => lstatSync(join(wtCreate, "first.env")));

  // Failing 2nd write (destination is a directory) -> reports completed/failed/pending with zero file contents.
  mkdirSync(join(wtCreate, "second.env"), { mode: 0o700 });
  const failWriteCfg = writeConfig("fail-write.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "copy",
        id: "req-copy",
        from: "primary",
        paths: ["first.env", "second.env", "third.env"],
        existing: "overwrite",
        missing: "fail",
      },
      {
        kind: "command",
        id: "post-cmd",
        command: ["node", "-e", "process.exit(0)"],
        timeoutMs: 5000,
        phase: "post-install",
      },
    ],
    commands: baseCommands(),
  });
  const failRes = await runSetup({
    configPath: failWriteCfg,
    target: wtCreate,
    stateHome,
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.reason, "setup-copy-failed");
  assert.deepEqual(
    failRes.completed.map((s) => s.path),
    ["first.env"],
  );
  assert.equal(failRes.failed?.path, "second.env");
  assert.deepEqual(failRes.pending, ["third.env", "post-cmd"]);
  assert.ok(!JSON.stringify(failRes).includes("SUPER_SECRET_CANARY_VALUE_987654"));
});

void test("invalid --config returns exit 2 with WORKTREE_CONFIG / setup-config-invalid", (t) => {
  const { root, env, wtCreate } = initRepo(t, "w7-2b-badcfg-");
  const badCfg = join(root, "bad.json");
  writeFileSync(badCfg, '{"version":999}\n', { mode: 0o600 });

  const res = runSetupCli(["--config", badCfg, "--target", wtCreate, "--json"], wtCreate, env);
  assert.equal(res.status, 2);
  const parsed = JSON.parse(res.stdout) as {
    ok: boolean;
    data: { reason: string };
    error: { code: string };
  };
  assert.equal(parsed.ok, false);
  assert.equal(parsed.data.reason, "setup-config-invalid");
  assert.equal(parsed.error.code, "WORKTREE_CONFIG");
});

void test("real command timeout terminates command without retrying and fails with setup-install-failed", (t) => {
  const { env, wtCreate, writeConfig } = initRepo(t, "w7-2b-timeout-");
  const cfgPath = writeConfig("timeout.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "command",
        id: "slow-install",
        command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        timeoutMs: 150,
        phase: "install",
        retry: {
          onAnyNonZero: true,
          maxRetries: 1,
        },
      },
    ],
    commands: baseCommands(),
  });
  const res = runSetupCli(["--config", cfgPath, "--target", wtCreate, "--json"], wtCreate, env);
  assert.equal(res.status, 1);
  const parsed = JSON.parse(res.stdout) as {
    ok: boolean;
    data: { reason: string; failed: { retried?: boolean; detail?: string } };
  };
  assert.equal(parsed.ok, false);
  assert.equal(parsed.data.reason, "setup-install-failed");
  assert.equal(parsed.data.failed.retried, false);
  assert.match(parsed.data.failed.detail ?? "", /timed out/u);
});

void test("command cwd symlink escape fails closed without spawning", async (t) => {
  const { root, stateHome, wtCreate, writeConfig, runSetup } = initRepo(t, "w7-2b-cwd-");
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  symlinkSync(outside, join(wtCreate, "escape-dir"));

  const cfgPath = writeConfig("cwd-escape.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "command",
        id: "escaped-cmd",
        command: ["node", "-e", "process.exit(0)"],
        cwd: "escape-dir",
        timeoutMs: 5000,
        phase: "install",
      },
    ],
    commands: baseCommands(),
  });
  let spawned = false;
  const res = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    runCommand: async () => {
      spawned = true;
      return {
        ok: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
        groupSurvived: false,
        stdout: "",
        stderr: "",
        truncated: false,
      };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "setup-symlink-escape");
  assert.equal(spawned, false);
});

void test("the durable setup state fixture stays outside /tmp", (t) => {
  const dir = makeStateDir(t);
  assert.equal(dirname(dir).startsWith("/tmp"), false);
});

void test("B1: failing command output never leaks secrets into human stderr or --json output", (t) => {
  const { env, wtCreate, writeConfig } = initRepo(t, "w7-2b-b1-");
  const cfgPath = writeConfig("leak.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "command",
        id: "leak-cmd",
        command: [
          process.execPath,
          "-e",
          'console.error("Authorization: Bearer SECRET_TOKEN_123 API_KEY=SECRET_KEY_456 " + ["https://u:URLPASS_789", "host.test/x"].join("@")); console.log("STDOUT_SECRET_000"); process.exit(7);',
        ],
        timeoutMs: 5000,
        phase: "install",
        retry: {
          onTokens: ["ERR_NEVER"],
          maxRetries: 1,
        },
      },
    ],
    commands: baseCommands(),
  });

  const human = runSetupCli(["--config", cfgPath, "--target", wtCreate], wtCreate, env);
  assert.equal(human.status, 1);
  assert.equal(human.stdout, "");
  for (const secret of ["SECRET_TOKEN_123", "SECRET_KEY_456", "URLPASS_789", "STDOUT_SECRET_000"]) {
    assert.ok(!human.stderr.includes(secret), "human stderr leaked " + secret);
  }
  assert.match(human.stderr, /leak-cmd/u);
  assert.match(human.stderr, /exit 7/u);
  assert.match(human.stderr, /\d+\s*B/u);

  const json = runSetupCli(["--config", cfgPath, "--target", wtCreate, "--json"], wtCreate, env);
  assert.equal(json.status, 1);
  for (const secret of ["SECRET_TOKEN_123", "SECRET_KEY_456", "URLPASS_789", "STDOUT_SECRET_000"]) {
    assert.ok(!json.stdout.includes(secret), "json stdout leaked " + secret);
    assert.ok(!json.stderr.includes(secret), "json stderr leaked " + secret);
  }
  const parsed = JSON.parse(json.stdout) as {
    ok: boolean;
    data: { detail?: string; failed?: { detail?: string; retried?: boolean } };
  };
  assert.equal(parsed.ok, false);
  assert.equal(parsed.data.failed?.retried, false);
  assert.match(parsed.data.detail ?? "", /exit 7/u);
  assert.match(parsed.data.detail ?? "", /stdout \d+ B/u);
  assert.match(parsed.data.detail ?? "", /stderr \d+ B/u);
});

void test("B2a: merge --check skips symlinked and non-directory targetDir and nested symlinks without traversing", async (t) => {
  const { root, stateHome, primary, wtCreate, writeConfig, runSetup } = initRepo(t, "w7-2b-b2a-");
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  mkdirSync(join(primary, "src-dir", "nested"), { recursive: true, mode: 0o700 });
  writeFileSync(join(primary, "src-dir", "a.txt"), "A\n", { mode: 0o600 });
  writeFileSync(join(primary, "src-dir", "nested", "b.txt"), "B\n", { mode: 0o600 });

  const cfgPath = writeConfig("merge-targets.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "merge",
        id: "m-out",
        from: "primary",
        sourceDir: "src-dir",
        targetDir: "dst-out",
        missing: "fail",
        fileMode: 0o600,
        dirMode: 0o700,
        symlinks: "preserve",
      },
      {
        kind: "merge",
        id: "m-in",
        from: "primary",
        sourceDir: "src-dir",
        targetDir: "dst-in",
        missing: "fail",
        fileMode: 0o600,
        dirMode: 0o700,
        symlinks: "preserve",
      },
      {
        kind: "merge",
        id: "m-file",
        from: "primary",
        sourceDir: "src-dir",
        targetDir: "dst-file",
        missing: "fail",
        fileMode: 0o600,
        dirMode: 0o700,
        symlinks: "preserve",
      },
      {
        kind: "merge",
        id: "m-nested",
        from: "primary",
        sourceDir: "src-dir",
        targetDir: "dst-nested",
        missing: "fail",
        fileMode: 0o600,
        dirMode: 0o700,
        symlinks: "preserve",
      },
    ],
    commands: baseCommands(),
  });

  // targetDir is an outside symlink.
  symlinkSync(outside, join(wtCreate, "dst-out"));
  // targetDir is an inside symlink pointing to an empty real directory.
  mkdirSync(join(wtCreate, "real-empty"), { mode: 0o700 });
  symlinkSync("real-empty", join(wtCreate, "dst-in"));
  // targetDir is a regular file.
  writeFileSync(join(wtCreate, "dst-file"), "keep-me\n", { mode: 0o600 });
  // targetDir has a nested dangling/outside symlink where source has a dir.
  mkdirSync(join(wtCreate, "dst-nested"), { mode: 0o700 });
  symlinkSync(join(outside, "does-not-exist"), join(wtCreate, "dst-nested", "nested"));

  const setupRes = await runSetup({ configPath: cfgPath, target: wtCreate, stateHome });
  assert.equal(setupRes.ok, true, setupRes.detail);
  const checkRes = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    check: true,
  });
  assert.equal(checkRes.ok, true, checkRes.detail);
});

void test("B2b: merge --check matches excludes on symlinked sourceDir alias and excluded source symlink target", async (t) => {
  const { stateHome, primary, wtCreate, writeConfig, runSetup } = initRepo(t, "w7-2b-b2b-");
  mkdirSync(join(primary, "real-cfg"), { mode: 0o700 });
  writeFileSync(join(primary, "real-cfg", "keep.txt"), "KEEP\n", { mode: 0o600 });
  writeFileSync(join(primary, "real-cfg", "secret.txt"), "SECRET\n", { mode: 0o600 });
  symlinkSync("secret.txt", join(primary, "real-cfg", "secret-link"));
  symlinkSync("real-cfg", join(primary, "cfg-link"));

  const cfgPath = writeConfig("merge-alias.json", {
    version: 1,
    projectId: "demo",
    exclude: ["cfg-link/secret.txt"],
    steps: [
      {
        kind: "merge",
        id: "merge-alias",
        from: "primary",
        sourceDir: "cfg-link",
        targetDir: "dest-cfg",
        missing: "fail",
        fileMode: 0o600,
        dirMode: 0o700,
        symlinks: "preserve",
      },
    ],
    commands: baseCommands(),
  });

  const setupRes = await runSetup({ configPath: cfgPath, target: wtCreate, stateHome });
  assert.equal(setupRes.ok, true, setupRes.detail);
  assert.equal(readFileSync(join(wtCreate, "dest-cfg", "keep.txt"), "utf8"), "KEEP\n");
  assert.throws(() => lstatSync(join(wtCreate, "dest-cfg", "secret.txt")));
  assert.throws(() => lstatSync(join(wtCreate, "dest-cfg", "secret-link")));

  const checkRes = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    check: true,
  });
  assert.equal(checkRes.ok, true, checkRes.detail);
});

void test("B2c: copy --check honors preserve dangling symlinks, rejects overwrite non-regular targets, and rejects symlinked parents", async (t) => {
  const { stateHome, primary, wtCreate, writeConfig, runSetup } = initRepo(t, "w7-2b-b2c-");
  writeFileSync(join(primary, ".env.pres"), "P=1\n", { mode: 0o600 });
  writeFileSync(join(primary, ".env.over"), "O=1\n", { mode: 0o600 });
  mkdirSync(join(primary, "sub"), { mode: 0o700 });
  writeFileSync(join(primary, "sub", "item.env"), "I=1\n", { mode: 0o600 });

  // 1. preserve keeps dangling symlink -> setup and --check both pass.
  symlinkSync("nonexistent-target", join(wtCreate, ".env.pres"));
  const presCfg = writeConfig("copy-pres.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "copy",
        id: "c-pres",
        from: "primary",
        paths: [".env.pres"],
        existing: "preserve",
        missing: "fail",
      },
    ],
    commands: baseCommands(),
  });
  const presSetup = await runSetup({ configPath: presCfg, target: wtCreate, stateHome });
  assert.equal(presSetup.ok, true, presSetup.detail);
  const presCheck = await runSetup({
    configPath: presCfg,
    target: wtCreate,
    stateHome,
    check: true,
  });
  assert.equal(presCheck.ok, true, presCheck.detail);

  // 2. preserve rejects symlinked parent directory.
  mkdirSync(join(wtCreate, "real-sub"), { mode: 0o700 });
  writeFileSync(join(wtCreate, "real-sub", "item.env"), "LOCAL\n", { mode: 0o600 });
  symlinkSync("real-sub", join(wtCreate, "sub"));
  const parentCfg = writeConfig("copy-parent.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "copy",
        id: "c-parent",
        from: "primary",
        paths: ["sub/item.env"],
        existing: "preserve",
        missing: "fail",
      },
    ],
    commands: baseCommands(),
  });
  const parentCheck = await runSetup({
    configPath: parentCfg,
    target: wtCreate,
    stateHome,
    check: true,
  });
  assert.equal(parentCheck.ok, false);
  assert.equal(parentCheck.reason, "setup-symlink-escape");

  // 3. overwrite rejects directory, inside symlink, and symlinked parent destinations.
  const overCfg = writeConfig("copy-over.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "copy",
        id: "c-over",
        from: "primary",
        paths: [".env.over"],
        existing: "overwrite",
        missing: "fail",
      },
    ],
    commands: baseCommands(),
  });
  mkdirSync(join(wtCreate, ".env.over"), { mode: 0o700 });
  const dirCheck = await runSetup({
    configPath: overCfg,
    target: wtCreate,
    stateHome,
    check: true,
  });
  assert.equal(dirCheck.ok, false);
  rmSync(join(wtCreate, ".env.over"), { recursive: true });
  writeFileSync(join(wtCreate, "target-file"), "X\n", { mode: 0o600 });
  symlinkSync("target-file", join(wtCreate, ".env.over"));
  const linkCheck = await runSetup({
    configPath: overCfg,
    target: wtCreate,
    stateHome,
    check: true,
  });
  assert.equal(linkCheck.ok, false);
  const overParentCfg = writeConfig("copy-over-parent.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "copy",
        id: "c-over-parent",
        from: "primary",
        paths: ["sub/item.env"],
        existing: "overwrite",
        missing: "fail",
      },
    ],
    commands: baseCommands(),
  });
  const overParentCheck = await runSetup({
    configPath: overParentCfg,
    target: wtCreate,
    stateHome,
    check: true,
  });
  assert.equal(overParentCheck.ok, false);
  assert.equal(overParentCheck.reason, "setup-symlink-escape");
});

void test("B3: resolveExecutable allows leading ./ at root and preserves setup-symlink-escape", (t) => {
  const { env, wtCreate, writeConfig } = initRepo(t, "w7-2b-b3-");
  mkdirSync(join(wtCreate, "scripts"), { mode: 0o700 });
  const okScript = join(wtCreate, "scripts", "ok.sh");
  writeFileSync(okScript, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  chmodSync(okScript, 0o700);
  symlinkSync("/bin/sh", join(wtCreate, "scripts", "escape.sh"));

  const okCfg = writeConfig("exec-dot-slash.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "command",
        id: "dot-slash",
        command: ["./scripts/ok.sh"],
        timeoutMs: 5000,
        phase: "install",
      },
    ],
    commands: baseCommands(),
  });
  const okRes = runSetupCli(["--config", okCfg, "--target", wtCreate], wtCreate, env);
  assert.equal(okRes.status, 0, okRes.stderr);

  const escapeCfg = writeConfig("exec-escape.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "command",
        id: "escape-cmd",
        command: ["scripts/escape.sh"],
        timeoutMs: 5000,
        phase: "install",
      },
    ],
    commands: baseCommands(),
  });
  const escapeRes = runSetupCli(
    ["--config", escapeCfg, "--target", wtCreate, "--json"],
    wtCreate,
    env,
  );
  assert.equal(escapeRes.status, 1);
  const parsed = JSON.parse(escapeRes.stdout) as { ok: boolean; data: { reason: string } };
  assert.equal(parsed.ok, false);
  assert.equal(parsed.data.reason, "setup-symlink-escape");
});

void test("F2: superviseSetupCommand drains output after reaping lingering descendant, toolchain reports failure before truncation, and primary --check maps input-escape", async (t) => {
  const { root, stateHome, env, primary, wtCreate, writeConfig, runSetup } = initRepo(
    t,
    "w7-2b-f2-",
  );

  // 1. superviseSetupCommand drains pipe output after reaping lingering grandchild on nonzero leader exit.
  const nodeProg = await resolveProgram(process.execPath, process.env.PATH ?? "");
  assert.ok(nodeProg !== undefined);
  const drainRes = await superviseSetupCommand(
    nodeProg,
    [
      "-e",
      'const { spawn } = require("node:child_process"); const c = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: ["ignore","inherit","inherit"] }); console.error("ERR_DRAIN_TOKEN"); c.unref(); process.exit(1);',
    ],
    {
      cwd: wtCreate,
      env: { ...process.env, ...env },
      timeoutMs: 5000,
      maxOutputBytes: 65536,
      captureMode: "tail",
    },
  );
  assert.equal(drainRes.ok, false);
  assert.equal(drainRes.exitCode, 1);
  assert.equal(drainRes.groupSurvived, false);
  assert.match(drainRes.stderr, /ERR_DRAIN_TOKEN/u);

  // 2. makeDefaultToolchainRunner checks !res.ok before res.truncated.
  const noiseCfg = writeConfig("fp-noise.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "command",
        id: "install",
        command: [process.execPath, "-e", "process.exit(0)"],
        timeoutMs: 5000,
        phase: "install",
        fingerprint: {
          inputs: ["package.json"],
          toolchainCommands: [
            [process.execPath, "-e", 'process.stderr.write("e".repeat(80000)); process.exit(1);'],
          ],
          installedPaths: ["package.json"],
        },
      },
    ],
    commands: baseCommands(),
  });
  const noiseRes = await runSetup({
    configPath: noiseCfg,
    target: wtCreate,
    stateHome,
    check: true,
  });
  assert.equal(noiseRes.ok, false);
  assert.equal(noiseRes.reason, "setup-incomplete");
  assert.match(noiseRes.detail ?? "", /toolchain-failed/u);
  assert.ok(!(noiseRes.detail ?? "").includes("toolchain-output-too-large"));

  // 3. exactPrimary --check maps input-escape (symlinked input parent) to setup-symlink-escape.
  const outsideDir = join(root, "outside-fp");
  mkdirSync(outsideDir, { mode: 0o700 });
  writeFileSync(join(outsideDir, "lock.yaml"), "outside\n", { mode: 0o600 });
  symlinkSync(outsideDir, join(primary, "escape-fp-dir"));
  const primaryEscCfg = writeConfig("primary-escape.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "command",
        id: "install",
        command: [process.execPath, "-e", "process.exit(0)"],
        timeoutMs: 5000,
        phase: "install",
        fingerprint: {
          inputs: ["escape-fp-dir/lock.yaml"],
          toolchainCommands: [],
          installedPaths: ["package.json"],
        },
      },
    ],
    commands: baseCommands(),
  });
  const primaryEscRes = await runSetup({
    configPath: primaryEscCfg,
    target: primary,
    stateHome,
    check: true,
  });
  assert.equal(primaryEscRes.ok, false);
  assert.equal(primaryEscRes.mode, "primary");
  assert.equal(primaryEscRes.reason, "setup-symlink-escape");
});

void test("F3: timedOut with non-null exitCode 124 never retries", async (t) => {
  const { stateHome, wtCreate, writeConfig, runSetup } = initRepo(t, "w7-2b-f3-");
  const cfgPath = writeConfig("timeout-124.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "command",
        id: "install",
        command: ["mock-install"],
        timeoutMs: 5000,
        phase: "install",
        retry: {
          onAnyNonZero: true,
          maxRetries: 1,
        },
      },
    ],
    commands: baseCommands(),
  });
  let calls = 0;
  const res = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    runCommand: async () => {
      calls++;
      return {
        ok: false,
        exitCode: 124,
        signal: null,
        timedOut: true,
        groupSurvived: false,
        stdout: "",
        stderr: "ERR_TRANSIENT",
        truncated: false,
      };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(calls, 1);
  assert.equal(res.failed?.retried, false);
  assert.match(res.failed.detail ?? "", /timed out/u);
});

void test("#671: setup --check fails closed with setup-exclusion-violation on .git inside merge sourceDir", async (t) => {
  const { primary, stateHome, wtCreate, writeConfig, runSetup } = initRepo(t, "w7-3b-671-");
  mkdirSync(join(primary, ".worktree", "nested", ".git"), { recursive: true, mode: 0o700 });
  writeFileSync(join(primary, ".worktree", "nested", ".git", "HEAD"), "ref: refs/heads/main\n", {
    mode: 0o600,
  });
  mkdirSync(join(wtCreate, ".worktree", "nested"), { recursive: true, mode: 0o700 });

  const cfgPath = writeConfig("merge-dotgit.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "merge",
        id: "merge-wt",
        from: "primary",
        sourceDir: ".worktree",
        targetDir: ".worktree",
        missing: "fail",
        fileMode: 0o600,
        dirMode: 0o700,
        symlinks: "preserve",
      },
    ],
    commands: baseCommands(),
  });

  const checkRes = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    check: true,
  });
  assert.equal(checkRes.ok, false);
  assert.equal(checkRes.mode, "check");
  assert.equal(checkRes.reason, "setup-exclusion-violation");
  assert.match(checkRes.detail ?? "", /\.git/u);

  const applyRes = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
  });
  assert.equal(applyRes.ok, false);
  assert.equal(applyRes.reason, "setup-exclusion-violation");
});

void test("#671: setup --check returns setup-exclusion-violation when merge targetDir is absent and sourceDir contains .git", async (t) => {
  const { primary, stateHome, wtCreate, writeConfig, runSetup } = initRepo(t, "w7-3b-671-absent-");
  mkdirSync(join(primary, ".worktree", "nested", ".git"), { recursive: true, mode: 0o700 });
  writeFileSync(join(primary, ".worktree", "nested", ".git", "HEAD"), "ref: refs/heads/main\n", {
    mode: 0o600,
  });
  // Intentionally leave wtCreate/.worktree absent so targetDir does not exist yet.
  assert.equal(existsSync(join(wtCreate, ".worktree")), false);

  const cfgPath = writeConfig("merge-dotgit-absent.json", {
    version: 1,
    projectId: "demo",
    exclude: [],
    steps: [
      {
        kind: "merge",
        id: "merge-wt",
        from: "primary",
        sourceDir: ".worktree",
        targetDir: ".worktree",
        missing: "fail",
        fileMode: 0o600,
        dirMode: 0o700,
        symlinks: "preserve",
      },
    ],
    commands: baseCommands(),
  });

  const checkRes = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    check: true,
  });
  assert.equal(checkRes.ok, false);
  assert.equal(checkRes.mode, "check");
  assert.equal(checkRes.reason, "setup-exclusion-violation");
  assert.match(checkRes.detail ?? "", /\.git/u);

  const applyRes = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
  });
  assert.equal(applyRes.ok, false);
  assert.equal(applyRes.reason, "setup-exclusion-violation");
});

void test("W8-1: setup writes SetupOwnerReceipt with targetPin and gitFilePin; --check and primary write zero receipts", async (t) => {
  const { stateHome, primary, wtCreate, git, writeConfig, runSetup } = initRepo(
    t,
    "w8-1-setup-receipt-",
  );
  const journalRoot = join(stateHome, "custom-journal");
  writeFileSync(join(primary, ".env.sample"), "KEY=1\n", { mode: 0o600 });

  const cfgPath = writeConfig("receipt.json", {
    version: 1,
    projectId: "demo-w8",
    exclude: [],
    steps: [
      {
        kind: "copy",
        id: "copy-sample",
        from: "primary",
        paths: [".env.sample"],
        existing: "preserve",
        missing: "fail",
      },
    ],
    commands: {
      ...baseCommands(),
      repair: "swarmready worktree recover --config /path/to/cfg.json",
    },
  });

  // --check must be strictly zero-write and never create journalRoot.
  const checkRes = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    journalRoot,
    check: true,
  });
  assert.equal(checkRes.ok, false);
  assert.equal(existsSync(journalRoot), false);

  // Primary checkout setup must not write a linked-worktree owner receipt.
  const primaryRes = await runSetup({
    configPath: cfgPath,
    target: primary,
    stateHome,
    journalRoot,
  });
  assert.equal(primaryRes.ok, true);
  assert.equal(primaryRes.mode, "primary");
  assert.equal(existsSync(journalRoot), false);

  // Successful non-primary setup writes SetupOwnerReceipt outside target and admin,
  // without altering the public SetupResult shape.
  const setupRes = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    journalRoot,
  });
  assert.equal(setupRes.ok, true);
  assert.equal("ownerReceiptPath" in setupRes, false);

  const repoCommon = join(primary, ".git");
  const expectedReceiptPath = ownerReceiptPath(
    journalRoot,
    utf8PathBytes(repoCommon),
    utf8PathBytes(wtCreate),
  );
  assert.equal(lstatSync(expectedReceiptPath).mode & 0o777, 0o600);
  const loaded = readSetupOwnerReceipt({
    journalRoot,
    repoCommon,
    canonicalTarget: wtCreate,
  });
  assert.equal(loaded.status, "ok");
  assert.equal(loaded.receipt.projectId, "demo-w8");
  assert.equal(loaded.receipt.ownerId, computeCheckoutId(wtCreate, repoCommon));

  const liveTargetPin = captureTargetPin(wtCreate, { allowTmpfsForTest: true });
  assert.equal(liveTargetPin.ok, true);
  assert.equal(verifyTargetPinMatches(liveTargetPin.pin, loaded.receipt.targetPin), true);

  const liveGitPin = captureGitFilePin(wtCreate);
  assert.equal(liveGitPin.ok, true);
  assert.ok(loaded.receipt.gitFilePin !== undefined);
  assert.equal(verifyTargetPinMatches(liveGitPin.pin, loaded.receipt.gitFilePin), true);

  // Replacing the target worktree directory at the same path causes setup to fail closed on owner-conflict.
  git(primary, "worktree", "remove", "--force", wtCreate);
  git(primary, "worktree", "add", wtCreate, "feat/create");
  const replacedRes = await runSetup({
    configPath: cfgPath,
    target: wtCreate,
    stateHome,
    journalRoot,
  });
  assert.equal(replacedRes.ok, false);
  assert.equal(replacedRes.reason, "setup-install-failed");
  assert.match(replacedRes.detail ?? "", /owner receipt/iu);
});

void test("W8-1: CLI worktree setup --json keeps exact public keys and persists default owner receipt", (t) => {
  const { env, stateHome, primary, wtCreate, writeConfig } = initRepo(t, "w8-1-cli-schema-");
  writeFileSync(join(primary, ".env.sample"), "KEY=1\n", { mode: 0o600 });

  const cfgPath = writeConfig("cli-schema.json", {
    version: 1,
    projectId: "demo-w8-cli",
    exclude: [],
    steps: [
      {
        kind: "copy",
        id: "copy-sample",
        from: "primary",
        paths: [".env.sample"],
        existing: "preserve",
        missing: "fail",
      },
    ],
    commands: baseCommands(),
  });

  const defaultJournal = join(stateHome, "swarmready", "journal");
  mkdirSync(defaultJournal, { recursive: true, mode: 0o700 });
  chmodSync(defaultJournal, 0o700);

  const res = runSetupCli(["--config", cfgPath, "--target", wtCreate, "--json"], wtCreate, env);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout) as {
    ok: boolean;
    data: Record<string, unknown>;
  };
  assert.equal(parsed.ok, true);
  assert.deepEqual(Object.keys(parsed.data).sort(), [
    "canonicalPrimary",
    "canonicalTarget",
    "completed",
    "mode",
    "ok",
    "pending",
    "projectId",
    "sourceMode",
  ]);
  assert.equal("ownerReceiptPath" in parsed.data, false);

  const repoCommon = join(primary, ".git");
  const expectedPath = ownerReceiptPath(
    defaultJournal,
    utf8PathBytes(repoCommon),
    utf8PathBytes(wtCreate),
  );
  assert.equal(lstatSync(expectedPath).mode & 0o777, 0o600);
  const loaded = readSetupOwnerReceipt({
    journalRoot: defaultJournal,
    repoCommon,
    canonicalTarget: wtCreate,
  });
  assert.equal(loaded.status, "ok");
  assert.equal(loaded.receipt.projectId, "demo-w8-cli");
});

void test("W8-1: CLI and API fail closed when default owner receipt persistence fails, while primary and --check keep early exits", async (t) => {
  const { env, home, stateHome, primary, wtCreate, writeConfig } = initRepo(t, "w8-1-fail-closed-");
  writeFileSync(join(primary, ".env.sample"), "KEY=1\n", { mode: 0o600 });
  const setupCmd = "swarmready worktree setup --config /path/to/fail-closed.json";

  const cfgPath = writeConfig("fail-closed.json", {
    version: 1,
    projectId: "demo-w8-fail",
    exclude: [],
    steps: [
      {
        kind: "copy",
        id: "copy-sample",
        from: "primary",
        paths: [".env.sample"],
        existing: "preserve",
        missing: "fail",
      },
    ],
    commands: baseCommands(setupCmd),
  });

  // 1. Default journal directory ($XDG_STATE_HOME/swarmready/journal) with mode 0755 must fail closed via CLI.
  const defaultJournal = join(stateHome, "swarmready", "journal");
  mkdirSync(defaultJournal, { recursive: true, mode: 0o700 });
  chmodSync(defaultJournal, 0o755);

  const badModeCli = runSetupCli(
    ["--config", cfgPath, "--target", wtCreate, "--json"],
    wtCreate,
    env,
  );
  assert.equal(badModeCli.status, 1, badModeCli.stdout + badModeCli.stderr);
  const badModeJson = JSON.parse(badModeCli.stdout) as {
    ok: boolean;
    data: { ok: boolean; reason?: string; detail?: string; next?: string };
    error: { code: string; message: string; nextAction: string } | null;
  };
  assert.equal(badModeJson.ok, false);
  assert.equal(badModeJson.data.ok, false);
  assert.equal(badModeJson.data.reason, "setup-install-failed");
  assert.match(badModeJson.data.detail ?? "", /owner receipt/iu);
  assert.equal(badModeJson.data.next, setupCmd);
  assert.equal(badModeJson.error?.nextAction, setupCmd);

  // Early exits for exact primary and --check remain intact even while default journal is mode 0755.
  const primaryCli = runSetupCli(
    ["--config", cfgPath, "--target", primary, "--json"],
    primary,
    env,
  );
  assert.equal(primaryCli.status, 0, primaryCli.stdout + primaryCli.stderr);
  const primaryJson = JSON.parse(primaryCli.stdout) as {
    ok: boolean;
    data: { ok: boolean; mode: string };
  };
  assert.equal(primaryJson.ok, true);
  assert.equal(primaryJson.data.mode, "primary");

  const checkCli = runSetupCli(
    ["--config", cfgPath, "--target", wtCreate, "--check"],
    wtCreate,
    env,
  );
  assert.equal(checkCli.status, 0, checkCli.stderr);

  // 2. Default journal root under /tmp must fail closed via CLI.
  const tmpEnv: NodeJS.ProcessEnv = {
    ...env,
    XDG_STATE_HOME: "/tmp/swarmready-w8-1-invalid-state",
  };
  const tmpCli = runSetupCli(
    ["--config", cfgPath, "--target", wtCreate, "--json"],
    wtCreate,
    tmpEnv,
  );
  assert.equal(tmpCli.status, 1, tmpCli.stdout + tmpCli.stderr);
  const tmpJson = JSON.parse(tmpCli.stdout) as {
    ok: boolean;
    data: { ok: boolean; reason?: string; detail?: string; next?: string };
  };
  assert.equal(tmpJson.ok, false);
  assert.equal(tmpJson.data.ok, false);
  assert.equal(tmpJson.data.reason, "setup-install-failed");
  assert.match(tmpJson.data.detail ?? "", /\/tmp/u);
  assert.equal(tmpJson.data.next, setupCmd);

  // 3. Missing journal root (no journalRoot, no stateHome, unset XDG_STATE_HOME and HOME) must fail closed.
  const unsetEnv: NodeJS.ProcessEnv = {
    ...env,
    AGENT_EVIDENCE_ROOT_WITHIN: home,
  };
  delete unsetEnv.XDG_STATE_HOME;
  delete unsetEnv.HOME;
  const unsetRes = await runWorktreeSetup({
    allowTmpTarget: true,
    configPath: cfgPath,
    target: wtCreate,
    env: unsetEnv,
  });
  assert.equal(unsetRes.ok, false);
  assert.equal(unsetRes.reason, "setup-install-failed");
  assert.match(unsetRes.detail ?? "", /journal root/iu);
  assert.equal(unsetRes.next, setupCmd);

  chmodSync(defaultJournal, 0o700);

  // 4. Unreadable linked .git metadata fails closed even without explicit journalRoot.
  const corruptGitCfg = writeConfig("corrupt-git.json", {
    version: 1,
    projectId: "demo-w8-badmeta",
    exclude: [],
    steps: [
      {
        kind: "command",
        id: "corrupt-dotgit",
        command: [
          process.execPath,
          "-e",
          'require("node:fs").writeFileSync(".git", "not-a-gitdir-pointer\\n");',
        ],
        timeoutMs: 5000,
        phase: "install",
      },
    ],
    commands: baseCommands(setupCmd),
  });
  const badMetaCli = runSetupCli(
    ["--config", corruptGitCfg, "--target", wtCreate, "--json"],
    wtCreate,
    env,
  );
  assert.equal(badMetaCli.status, 1, badMetaCli.stdout + badMetaCli.stderr);
  const badMetaJson = JSON.parse(badMetaCli.stdout) as {
    ok: boolean;
    data: { ok: boolean; reason?: string; detail?: string; next?: string };
  };
  assert.equal(badMetaJson.ok, false);
  assert.equal(badMetaJson.data.reason, "setup-target-invalid");
  assert.match(badMetaJson.data.detail ?? "", /owner receipt/iu);
  assert.equal(badMetaJson.data.next, setupCmd);
});
