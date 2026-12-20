import assert from "node:assert/strict";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runCommandAsync } from "./git.ts";
import { assertInside } from "./path-identity.ts";

const url = (path: string) => new URL(path, import.meta.url).href;
const preload = fileURLToPath(url("test-isolation.ts"));
const cli = fileURLToPath(url("../packages/swarmready-tools/src/cli.ts"));
const put = ["evidence", "put", "--repo", "sample/project", "result.txt", "--producer", "test"];
const runWithEnv = (boundary: string, env: Record<string, string>, args: string[], cwd: string) =>
  runCommandAsync(
    "env",
    [
      "-i",
      ...Object.entries(env).map(([key, value]) => key + "=" + value),
      "AGENT_EVIDENCE_ROOT_WITHIN=" + boundary,
      ...args,
    ],
    cwd,
    60000,
  );

const preloadTest = "test processes run with the isolation preload";
void test(preloadTest, () => {
  const hint = "Run tests through pnpm test or node --import ./tools/test-isolation.ts --test.";
  // Only the preload module sets this; environment variables cannot fake it.
  const signal = (globalThis as Record<symbol, unknown>)[Symbol.for("swarmready.testIsolation")];
  assert.ok(signal !== undefined, "The isolation preload did not run. " + hint);
  const { home, temp } = signal as { home: string; temp: string };
  assertInside(home, temp);
  assert.equal(tmpdir(), home);
  assert.equal(process.env.AGENT_EVIDENCE_ROOT_WITHIN, home, hint);
  for (const name of ["AGENT_EVIDENCE_ROOT", "AGENT_EVIDENCE_CONFIG"])
    assert.equal(process.env[name], undefined, name + " is set. " + hint);
  for (const name of ["XDG_STATE_HOME", "XDG_CONFIG_HOME"]) {
    const value = process.env[name];
    assert.ok(value !== undefined && value !== "", name + " is unset. " + hint);
    assertInside(value, home);
  }
  assert.equal(process.env.AGENT_EVIDENCE_NO_BACKGROUND_PRUNE, "1", hint);
});

void test("the preload check fails when only the environment is isolated", async () => {
  // This run's environment already has every variable the preload sets.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !["NODE_OPTIONS", "NODE_TEST_CONTEXT"].includes(entry[0]),
    ),
  );
  const only = ["--test", "--test-isolation=none", "--test-name-pattern=^" + preloadTest + "$"];
  const file = fileURLToPath(import.meta.url);
  const withoutPreload = await runWithEnv(
    tmpdir(),
    env,
    [process.execPath, ...only, file],
    tmpdir(),
  );
  assert.notEqual(withoutPreload.status, 0, withoutPreload.stdout + withoutPreload.stderr);
  assert.match(withoutPreload.stdout, /The isolation preload did not run/u);
  const withPreload = await runWithEnv(
    tmpdir(),
    env,
    [process.execPath, "--import", preload, ...only, file],
    tmpdir(),
  );
  assert.equal(withPreload.status, 0, withPreload.stdout + withPreload.stderr);
});

// Every row runs in a sandbox HOME, so the default store it guards is the
// sandbox's, never the host's.
type Sandbox = { root: string; home: string; tmp: string; link: string; decoy: string };
type Row = {
  name: string;
  // undefined leaves TMPDIR, TMP and TEMP all unset.
  tmp: (s: Sandbox) => string | undefined;
  config?: (s: Sandbox) => Record<string, string>;
};

function writeConfig(file: string, s: Sandbox) {
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, root: s.decoy }), { mode: 0o600 });
}
const rows: Row[] = [
  { name: "default TMPDIR", tmp: (s) => s.tmp },
  { name: "TMPDIR, TMP and TEMP unset", tmp: () => undefined },
  { name: "symlinked TMPDIR", tmp: (s) => s.link },
  { name: "symlinked TMPDIR ending in /.", tmp: (s) => s.link + "/." },
  { name: "TMPDIR with a trailing slash", tmp: (s) => s.tmp + "/" },
  {
    // The kernel resolves link/.. to physical; join() would collapse it to lexical.
    name: "TMPDIR through a symlink followed by /..",
    tmp: (s) => {
      const physical = join(s.root, "physical");
      const lexical = join(s.root, "lexical");
      mkdirSync(join(physical, "sub"), { recursive: true, mode: 0o700 });
      mkdirSync(lexical, { mode: 0o700 });
      symlinkSync(join(physical, "sub"), join(lexical, "link"));
      return lexical + "/link/..";
    },
  },
  {
    name: "TMPDIR inside ~/.local/state",
    tmp: (s) => {
      const tmp = join(s.home, ".local", "state", "tmp");
      mkdirSync(tmp, { recursive: true, mode: 0o700 });
      return tmp;
    },
  },
  {
    name: "caller AGENT_EVIDENCE_CONFIG",
    tmp: (s) => s.tmp,
    config: (s) => {
      const file = join(s.root, "caller", "config.json");
      writeConfig(file, s);
      return { AGENT_EVIDENCE_CONFIG: file };
    },
  },
  {
    name: "XDG config.json",
    tmp: (s) => s.tmp,
    config: (s) => {
      const xdg = join(s.root, "xdg-config");
      writeConfig(join(xdg, "agent-evidence", "config.json"), s);
      return { XDG_CONFIG_HOME: xdg };
    },
  },
  {
    name: "config.d fragment",
    tmp: (s) => s.tmp,
    config: (s) => {
      writeConfig(join(s.home, ".config", "agent-evidence", "config.d", "root.json"), s);
      return {};
    },
  },
];

function snapshot(path: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(path, { recursive: true, encoding: "utf8" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return [".", ...entries.sort()].map((entry) => {
    const info = lstatSync(join(path, entry));
    return [entry, info.mode, info.size, info.mtimeMs, info.ino].join(" ");
  });
}

void test(
  "no test-path evidence write reaches the default store or a configured one",
  { concurrency: Math.min(4, availableParallelism()) },
  async (t) => {
    const bin = join(mkdtempSync(join(tmpdir(), "isolation-bin-")), "swarmready");
    t.after(() => rmSync(join(bin, ".."), { recursive: true, force: true }));
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    writeFileSync(bin, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(cli)} "$@"\n`);
    chmodSync(bin, 0o700);
    // The preload's process spawns the put, as a test file spawns a CLI.
    const viaPreload = `import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { assertInside } from ${JSON.stringify(url("path-identity.ts"))};
const put = spawnSync(process.execPath, ${JSON.stringify([cli, ...put, "--json"])}, { encoding: "utf8" });
if (put.status !== 0) throw new Error(put.stdout + put.stderr);
assertInside(JSON.parse(put.stdout).data.directory, tmpdir());`;
    // native-smoke.ts runs the smoke without the preload.
    const smoke = `import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evidenceSmokeXdg } from ${JSON.stringify(url("../packages/swarmready-tools/evidence-smoke.ts"))};
const project = mkdtempSync(join(tmpdir(), "smoke-"));
try {
  const config = join(project, "config.json");
  writeFileSync(config, '{"schemaVersion":1}', { mode: 0o600 });
  writeFileSync(join(project, "result.txt"), "verified");
  evidenceSmokeXdg(${JSON.stringify(bin)}, project, config);
} finally {
  rmSync(project, { recursive: true, force: true });
}`;
    await Promise.all(
      rows.map((row) =>
        t.test(row.name, async () => {
          const root = mkdtempSync(join(tmpdir(), "isolation-"));
          try {
            const s: Sandbox = {
              root,
              home: join(root, "home"),
              tmp: join(root, "tmp"),
              link: join(root, "tmp-link"),
              decoy: join(root, "decoy"),
            };
            for (const dir of [s.home, s.tmp, s.decoy]) mkdirSync(dir, { mode: 0o700 });
            symlinkSync(s.tmp, s.link);
            const project = join(root, "project");
            mkdirSync(project);
            writeFileSync(join(project, "result.txt"), "verified");
            const tmp = row.tmp(s);
            const env = {
              PATH: process.env.PATH ?? "/usr/bin:/bin",
              HOME: s.home,
              ...(tmp === undefined ? {} : { TMPDIR: tmp }),
              ...row.config?.(s),
            };
            // The store resolveStoreRoot picks for this HOME without the preload.
            const state =
              process.platform === "darwin" ? "Library/Application Support" : ".local/state";
            const fallback = join(s.home, state, "agent-evidence");
            const before = [snapshot(fallback), snapshot(s.decoy)];
            for (const args of [
              [process.execPath, "--import", preload, "--input-type=module", "--eval", viaPreload],
              [process.execPath, "--input-type=module", "--eval", smoke],
            ]) {
              const result = await runWithEnv(root, env, args, project);
              assert.equal(result.status, 0, result.stdout + result.stderr);
            }
            assert.deepEqual([snapshot(fallback), snapshot(s.decoy)], before);
            // Control: without the preload the same put reaches the guarded
            // store, so the snapshots above can see a leak.
            const control = await runWithEnv(root, env, [process.execPath, cli, ...put], project);
            assert.equal(control.status, 0, control.stdout + control.stderr);
            const [guarded, unchanged] =
              row.config === undefined ? [fallback, before[0]] : [s.decoy, before[1]];
            assert.notDeepEqual(snapshot(guarded), unchanged);
          } finally {
            rmSync(root, { recursive: true, force: true });
          }
        }),
      ),
    );
  },
);
