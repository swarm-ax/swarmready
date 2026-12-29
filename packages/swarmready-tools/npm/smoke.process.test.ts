import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runCommand, runCommandAsync } from "../../../tools/git.ts";

// smoke.sh guards every release. Run it against stub packages and check that
// each wrong worktree answer fails it, so a broken binary cannot pass.
type Answer = { stdout: string; status?: number; stderr?: string };
type Answers = {
  contract?: Answer;
  inventory?: Answer;
  retire?: Answer;
  scopedRetire?: Answer;
  fallback?: Answer;
  fallbackInventory?: Answer;
  fallbackRetire?: Answer;
  fallbackScopedRetire?: Answer;
};

const linux = "linux-x64-gnu";
const darwin = "darwin-arm64";
const ok = { stdout: '{"schema":1,"ok":true,"data":{},"error":null}' };
const inventoryOk = { stdout: '{"schema":1,"ok":true,"data":[{"verdict":"keep"}],"error":null}' };
const retireScript = '"/pkg/node_modules/@swarm-ax/swarmready-tools/dist/cli.js"';
const retireKeep = (reason: string, next = "swarmready worktree inventory --json"): Answer => ({
  stdout: JSON.stringify({
    schema: 1,
    ok: false,
    data: [{ verdict: "keep", reason, next }],
    error: { code: "WORKTREE_ACTION_REQUIRED" },
  }),
  status: 1,
});
const error = (code: string, status = 1) => ({
  stdout: `{"schema":1,"ok":false,"data":null,"error":{"code":"${code}"}}`,
  status,
});
const launcher = readFileSync(join(import.meta.dirname, "bin", "swarmready"), "utf8");
const smoke = join(import.meta.dirname, "smoke.sh");

function write(path: string, text: string, mode = 0o644) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}

function defaultRetire(simulated: string): Answer {
  if (simulated.startsWith("darwin-")) return retireKeep("platform-unsupported");
  return retireKeep("discovery-failed");
}

function defaultScopedRetire(simulated: string): Answer {
  return simulated === darwin ? defaultRetire(simulated) : error("WORKTREE_USAGE", 2);
}

function nativeShim(answers: Answers, simulated: string) {
  const contract = answers.contract ?? ok;
  const inventory = answers.inventory ?? inventoryOk;
  const retire = answers.retire ?? defaultRetire(simulated);
  const scoped = answers.scopedRetire ?? defaultScopedRetire(simulated);
  const scopedInvocation =
    simulated === darwin
      ? '[ "$5 $6 $7 $8 $9" = "--mode auto --process-visibility same-uid-visible --user-config" ] && [ -f "${10}" ]'
      : '[ "$5 $6" = "--process-visibility same-uid-visible" ]';
  const answer = ({ stdout, status = 0, stderr = "" }: Answer) =>
    `printf '%s\\n' '${stdout}'; if [ -n '${stderr}' ]; then echo '${stderr}' >&2; fi; exit ${status}`;
  return [
    "#!/bin/sh",
    // Native mode exposes no runtime to the native binary: fail if the smoke
    // put anything in runtime/ (#614).
    'if [ "$1" = worktree ]; then',
    '  for f in "${PATH%%:*}"/*; do',
    '    if [ -e "$f" ] || [ -L "$f" ]; then',
    `      echo '{"schema":1,"ok":false,"data":null,"error":{"code":"RUNTIME_ON_PATH"}}'; exit 1`,
    "    fi",
    "  done",
    "fi",
    'case "$1 $2" in',
    `  "evidence schema") echo '{"name":"evidence"}' ;;`,
    `  "agent-guard --help") echo '{"schema":1,"ok":true,"data":{"name":"agent-guard"},"error":null}' ;;`,
    `  "ci-classify --help") echo '{"schema":1,"ok":true,"data":{"name":"ci-classify"},"error":null}' ;;`,
    `  "config-ratchet --help") echo '{"schema":1,"ok":true,"data":{"name":"config-ratchet"},"error":null}' ;;`,
    `  "hotspots --help") echo '{"schema":1,"ok":true,"data":{"name":"hotspots"},"error":null}' ;;`,
    `  "token-audit --help") echo '{"schema":1,"ok":true,"data":{"name":"token-audit"},"error":null}' ;;`,
    `  "worktree contract") ${answer(contract)} ;;`,
    `  "worktree inventory") ${answer(inventory)} ;;`,
    '  "worktree retire")',
    `    if ${scopedInvocation}; then ${answer(scoped)}; fi`,
    `    ${answer(retire)} ;;`,
    "  *) exit 99 ;;",
    "esac",
    "",
  ].join("\n");
}

// The launcher picks its targets from /proc/self/maps. Point it at a file that
// maps the glibc loader, or at a missing file for macOS, so that any host
// simulates either platform.
function launcherFor(dir: string, simulated: string) {
  let maps = join(dir, "missing-maps");
  if (simulated === linux) {
    maps = join(dir, "maps");
    write(maps, "7f0000000000-7f0000001000 r--p 00000000 00:00 0 /lib64/ld-linux-x86-64.so.2\n");
  }
  return launcher.replaceAll("/proc/self/maps", maps);
}

function fallbackCli(answers: Answers, simulated: string) {
  const byCommand: Record<string, Answer> = {
    contract: answers.fallback ?? ok,
    inventory: answers.fallbackInventory ?? inventoryOk,
    retire: answers.fallbackRetire ?? defaultRetire(simulated),
  };
  return [
    'import { existsSync } from "node:fs";',
    "const [tool, command, , , ...flags] = process.argv.slice(2);",
    `const scoped = ${JSON.stringify(answers.fallbackScopedRetire ?? defaultScopedRetire(simulated))};`,
    simulated === darwin
      ? 'const optedIn = flags.slice(0, 5).join(" ") === "--mode auto --process-visibility same-uid-visible --user-config" && existsSync(flags[5]);'
      : 'const optedIn = flags.slice(0, 2).join(" ") === "--process-visibility same-uid-visible";',
    `const answers = ${JSON.stringify(byCommand)};`,
    'if (tool === "evidence" && command === "schema") console.log(\'{"name":"evidence"}\');',
    'else if (["agent-guard", "ci-classify", "config-ratchet", "hotspots", "token-audit"].includes(tool) && command === "--help") console.log(JSON.stringify({ schema: 1, ok: true, data: { name: tool }, error: null }));',
    'else if (tool === "worktree" && Object.hasOwn(answers, command)) {',
    "  const a = command === 'retire' && optedIn ? scoped : answers[command];",
    "  console.log(a.stdout);",
    "  if (a.stderr) console.error(a.stderr);",
    "  process.exitCode = a.status ?? 0;",
    "} else process.exitCode = 99;",
    "",
  ].join("\n");
}

function pack(dir: string, file: string, files: Record<string, [string, number?]>) {
  const stage = mkdtempSync(join(dir, "stage-"));
  for (const [path, [text, mode]] of Object.entries(files))
    write(join(stage, "package", path), text, mode);
  const result = runCommand(
    "tar",
    ["-czf", join(dir, "assets", file), "-C", stage, "package"],
    dir,
  );
  assert.equal(result.status, 0, result.stderr);
}

type Case = {
  name: string;
  answers: Answers;
  // smoke.sh takes the target as an argument, and the launcher simulates it.
  target?: string;
  runtime?: "node" | "bun";
  env?: string[];
  // The command that must fail, and its mode. Omit both for a passing case.
  fails?: [mode: "native" | "fallback", command: "contract" | "inventory" | "retire"];
};

async function runSmoke(
  root: string,
  { name, answers, target: simulated = linux, runtime = "node", env = [] }: Case,
) {
  const dir = join(root, name.replace(/\W+/gu, "-"));
  mkdirSync(join(dir, "assets"), { recursive: true });
  const version = "0.0.0-smoke";
  pack(dir, `swarm-ax-swarmready-tools-${version}.tgz`, {
    "package.json": [
      JSON.stringify({
        name: "@swarm-ax/swarmready-tools",
        version,
        type: "module",
        bin: {
          swarmready: "bin/swarmready",
          "swarmready-agent-guard": "bin/swarmready-agent-guard",
          "swarmready-ci-classify": "bin/swarmready-ci-classify",
          "swarmready-config-ratchet": "bin/swarmready-config-ratchet",
          "swarmready-evidence": "bin/swarmready-evidence",
          "swarmready-hotspots": "bin/swarmready-hotspots",
          "swarmready-token-audit": "bin/swarmready-token-audit",
        },
        exports: { "./evidence": "./dist/evidence/index.js" },
      }),
    ],
    "bin/swarmready": [launcherFor(dir, simulated), 0o755],
    "bin/swarmready-agent-guard": [launcherFor(dir, simulated), 0o755],
    "bin/swarmready-ci-classify": [launcherFor(dir, simulated), 0o755],
    "bin/swarmready-config-ratchet": [launcherFor(dir, simulated), 0o755],
    "bin/swarmready-evidence": [launcherFor(dir, simulated), 0o755],
    "bin/swarmready-hotspots": [launcherFor(dir, simulated), 0o755],
    "bin/swarmready-token-audit": [launcherFor(dir, simulated), 0o755],
    "dist/cli.js": [fallbackCli(answers, simulated)],
    "dist/evidence/index.js": ["export const createEvidenceStore = () => {};\n"],
  });
  pack(dir, `swarm-ax-swarmready-tools-${simulated}-${version}.tgz`, {
    "package.json": [JSON.stringify({ name: `@swarm-ax/swarmready-tools-${simulated}`, version })],
    "bin/swarmready": [nativeShim(answers, simulated), 0o755],
  });
  return runCommandAsync("env", [...env, "sh", smoke, "npm", simulated, runtime], dir, {
    timeout: 120000,
  });
}

// Signing and hooks that fail every commit, from both global and system config.
function hostileGit(root: string) {
  const hook = join(root, "hooks", "pre-commit");
  write(hook, "#!/bin/sh\necho hostile hook >&2\nexit 1\n", 0o755);
  write(join(root, "hooks", "commit-msg"), "#!/bin/sh\nexit 1\n", 0o755);
  const config = join(root, "home", ".gitconfig");
  write(
    config,
    "[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = /nonexistent/gpg\n" +
      `[core]\n\thooksPath = ${join(root, "hooks")}\n`,
  );
  return [
    "HOME=" + join(root, "home"),
    "GIT_CONFIG_GLOBAL=" + config,
    "GIT_CONFIG_SYSTEM=" + config,
  ];
}

void test("the release smoke fails every wrong worktree answer", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "tools-smoke-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.npm_config_cache = join(root, "npm-cache");
  const discovery = error("WORKTREE_DISCOVERY");
  const noCode = { stdout: '{"schema":1,"ok":false,"error":{}}', status: 1 };
  const fakeBunBin = join(root, "fake-bun");
  mkdirSync(fakeBunBin);
  symlinkSync(process.execPath, join(fakeBunBin, "bun"));
  const bunEnv = ["PATH=" + fakeBunBin + ":" + (process.env.PATH ?? "")];
  const canTestBun = !existsSync("/usr/bin/node") && !existsSync("/bin/node");
  const cases: Case[] = [
    { name: "good", answers: {} },
    { name: "good with hostile Git config", answers: {}, env: hostileGit(root) },
    ...(canTestBun
      ? [
          { name: "bun fallback linux", answers: {}, runtime: "bun" as const, env: bunEnv },
          {
            name: "bun fallback darwin",
            answers: {},
            target: darwin,
            runtime: "bun" as const,
            env: bunEnv,
          },
        ]
      : []),
    {
      name: "inventory usage error",
      answers: { inventory: error("WORKTREE_USAGE", 2) },
      fails: ["native", "inventory"],
    },
    {
      name: "inventory stale gate index",
      answers: { inventory: error("WORKTREE_GATE_INDEX") },
      fails: ["native", "inventory"],
    },
    {
      name: "inventory build checkout read",
      answers: { inventory: error("COMMAND_FAILED") },
      fails: ["native", "inventory"],
    },
    {
      name: "inventory discovery failure",
      answers: { inventory: discovery },
      fails: ["native", "inventory"],
    },
    {
      name: "inventory unsupported platform",
      answers: { inventory: error("UNSUPPORTED_PLATFORM") },
      fails: ["native", "inventory"],
    },
    {
      name: "inventory error without a code",
      answers: { inventory: noCode },
      fails: ["native", "inventory"],
    },
    {
      name: "inventory ok with exit 1",
      answers: { inventory: { ...inventoryOk, status: 1 } },
      fails: ["native", "inventory"],
    },
    {
      name: "inventory ok with zero rows",
      answers: { inventory: { stdout: '{"schema":1,"ok":true,"data":[],"error":null}' } },
      fails: ["native", "inventory"],
    },
    {
      name: "inventory ok with non-keep verdict",
      answers: {
        inventory: { stdout: '{"schema":1,"ok":true,"data":[{"verdict":"retired"}],"error":null}' },
      },
      fails: ["native", "inventory"],
    },
    {
      name: "fallback inventory discovery failure",
      answers: { fallbackInventory: discovery },
      fails: ["fallback", "inventory"],
    },
    {
      name: "contract ok with exit 1 and stderr",
      answers: { contract: { ...ok, status: 1, stderr: "noise" } },
      fails: ["native", "contract"],
    },
    {
      name: "contract ok with stderr",
      answers: { contract: { ...ok, stderr: "noise" } },
      fails: ["native", "contract"],
    },
    {
      name: "fallback contract stale gate index",
      answers: { fallback: error("WORKTREE_GATE_INDEX") },
      fails: ["fallback", "contract"],
    },
    {
      name: "native retire COMMAND_FAILED with exit 1",
      answers: { retire: error("COMMAND_FAILED") },
      fails: ["native", "retire"],
    },
    {
      name: "native retire wrong reason",
      answers: { retire: retireKeep("retire-unavailable", retireScript) },
      fails: ["native", "retire"],
    },
    {
      name: "native retire still requires Node",
      answers: { retire: retireKeep("runtime-unsupported", "swarmready worktree inventory") },
      fails: ["native", "retire"],
    },
    {
      name: "native retire with stderr",
      answers: { retire: { ...retireKeep("discovery-failed"), stderr: "noise" } },
      fails: ["native", "retire"],
    },
    {
      name: "fallback retire wrong reason",
      answers: { fallbackRetire: retireKeep("runtime-unsupported") },
      fails: ["fallback", "retire"],
    },
    {
      name: "native Linux accepts scoped visibility",
      answers: { scopedRetire: retireKeep("discovery-failed") },
      fails: ["native", "retire"],
    },
    {
      name: "fallback Linux accepts scoped visibility",
      answers: { fallbackScopedRetire: retireKeep("discovery-failed") },
      fails: ["fallback", "retire"],
    },
    {
      name: "native Darwin opt-in bypasses the platform gate",
      answers: { scopedRetire: ok },
      target: darwin,
      fails: ["native", "retire"],
    },
    {
      name: "fallback Darwin opt-in bypasses the platform gate",
      answers: { fallbackScopedRetire: ok },
      target: darwin,
      fails: ["fallback", "retire"],
    },
    // On macOS, contract uses Node with the native package installed.
    // Inventory runs the native binary.
    { name: "darwin good", answers: {}, target: darwin },
    {
      name: "darwin contract uses Node with the native package installed",
      answers: { contract: error("COMMAND_FAILED") },
      target: darwin,
    },
    {
      name: "darwin native inventory discovery failure",
      answers: { inventory: discovery },
      target: darwin,
      fails: ["native", "inventory"],
    },
    ...(
      [
        ["discovery failure", discovery],
        ["build checkout read", error("COMMAND_FAILED")],
        ["usage error", error("WORKTREE_USAGE", 2)],
        ["stale gate index", error("WORKTREE_GATE_INDEX")],
        ["error without a code", noCode],
        ["ok with exit 1", { ...inventoryOk, status: 1 }],
        ["ok with stderr", { ...inventoryOk, stderr: "noise" }],
      ] as const
    ).map(([name, fallbackInventory]): Case => ({
      name: "darwin fallback inventory " + name,
      answers: { fallbackInventory },
      target: darwin,
      fails: ["fallback", "inventory"],
    })),
    {
      name: "darwin Node contract discovery failure",
      answers: { fallback: discovery },
      target: darwin,
      fails: ["native", "contract"],
    },
    {
      name: "darwin native retire COMMAND_FAILED with exit 1",
      answers: { retire: error("COMMAND_FAILED") },
      target: darwin,
      fails: ["native", "retire"],
    },
    {
      name: "darwin native retire wrong reason",
      answers: { retire: retireKeep("runtime-unsupported", retireScript) },
      target: darwin,
      fails: ["native", "retire"],
    },
    {
      name: "darwin fallback retire wrong reason",
      answers: { fallbackRetire: retireKeep("retire-unavailable") },
      target: darwin,
      fails: ["fallback", "retire"],
    },
  ];
  const results = await Promise.all(
    cases.map(async (smokeCase) => ({ smokeCase, result: await runSmoke(root, smokeCase) })),
  );
  for (const { smokeCase, result } of results) {
    const { name, fails } = smokeCase;
    if (fails === undefined) {
      assert.equal(result.status, 0, name + "\n" + result.stdout + result.stderr);
      continue;
    }
    assert.notEqual(result.status, 0, name + " passed the smoke.");
    const [mode, command] = fails;
    assert.match(
      result.stderr,
      command === "retire"
        ? new RegExp(`^${mode} worktree retire \\([^)]+\\): expected `, "mu")
        : new RegExp(`^${mode} worktree ${command}: expected ok, exit 0`, "mu"),
      name + "\n" + result.stderr,
    );
  }
});
