import assert from "node:assert/strict";
import { once } from "node:events";
import {
  openSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { runCommand, runCommandAsync } from "../../tools/git.ts";
import { evidenceSmoke } from "./evidence-smoke.ts";
import { nativeSmokeCacheRoot } from "./native-smoke-cache.ts";
import { inventorySmoke } from "./npm/inventory-smoke.ts";
import { sessionsFixture } from "./sessions-fixture.ts";

const cwd = import.meta.dirname;
const dir = mkdtempSync(join(tmpdir(), "native-"));
function run(command: string, args: string[], status = 0, at = cwd, input?: string) {
  const result = runCommand(command, args, at, input);
  const output = result.stdout + result.stderr;
  assert.equal(result.status, status, command + " " + args.join(" ") + "\n" + output);
  return result;
}
async function holderPid(path: string, held: Promise<{ stderr: string }>) {
  const deadline = performance.now() + 30000;
  const exited = held.then((result) => result.stderr.trim().replace(/\s+/gu, " "));
  while (performance.now() < deadline) {
    // The holder creates the file before its write becomes visible.
    if (existsSync(path)) {
      const pid = readFileSync(path, "utf8").trim();
      if (/^[1-9]\d*$/u.test(pid) && Number(pid) <= 2147483647) return pid;
    }
    const error = await Promise.race([delay(10), exited]);
    if (error !== undefined)
      throw new Error("Lock holder exited before writing a valid PID to " + path + ". " + error);
  }
  throw new Error("Timed out waiting for the lock holder to write a valid PID to " + path + ".");
}

function designCriteriaSmoke(bin: string, emptyPath: string) {
  const repo = mkdtempSync(join(dir, "design-criteria-"));
  try {
    const file = "docs/designs/proposal.md";
    mkdirSync(join(repo, "docs/designs"), { recursive: true });
    mkdirSync(join(repo, ".swarmready"));
    writeFileSync(
      join(repo, ".swarmready/design-criteria.json"),
      JSON.stringify({
        schemaVersion: 1,
        criteria: [
          {
            id: "offline-first",
            action: "add",
            category: "architecture",
            title: "Offline first",
            statement: "Core commands run without network access.",
          },
        ],
      }),
    );

    function compare(args: string[], status: number, input?: string) {
      const flags = ["design-criteria", ...args, "--no-user-config"];
      const node = run(process.execPath, [join(cwd, "src/cli.ts"), ...flags], status, repo, input);
      const native = run("env", ["PATH=" + emptyPath, bin, ...flags], status, repo, input);
      assert.deepEqual(native, node, flags.join(" "));
      return native.stdout;
    }

    assert.match(compare(["show", "--id", "offline-first"], 0), /Core commands run/u);
    const scaffold = compare(["scaffold"], 0);
    const complete = scaffold.replaceAll(
      /^(\| `([^\n]*?)` \|) <met, gap, or na> \| <evidence or reason> \|$/gmu,
      "$1 met | Verified the $2 requirement locally. |",
    );
    const proposal = join(repo, file);
    writeFileSync(proposal, complete);
    assert.equal(compare(["check", file], 0), "");
    writeFileSync(proposal, complete.replace(/^\| `offline-first`.*\n/gmu, ""));
    compare(["check", file, "--json"], 1);
    assert.match(compare(["scaffold", "--missing", file], 0), /^\| `offline-first`/u);

    const event = JSON.stringify({
      hook_event_name: "PostToolUse",
      tool_name: "Edit",
      tool_input: { file_path: file },
    });
    compare(["hook"], 2, event);
    compare(["hook", "--json"], 2, event);
    compare(["hook", "--advisory", "--json"], 0, event);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

async function runnerPoolSmoke(bin: string) {
  const config = join(dir, "runner-pool.json");
  const self = "example-org/repo-a";
  const peer = "example-org/repo-b";
  writeFileSync(
    config,
    JSON.stringify({
      schema: "runner-pool-v1",
      poolCapacity: 12,
      burstReserve: 2,
      maxRunsPerRepo: 4,
      requestTimeoutMs: 1000,
      totalTimeoutMs: 5000,
      maxConcurrency: 1,
      repos: [
        { repo: self, weight: 0.5 },
        { repo: peer, weight: 0.5 },
      ],
    }),
  );
  let mode = "burst";
  let unexpectedRequest = false;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const isPeer = url.pathname.startsWith("/repos/" + peer + "/");
    if (
      req.headers.authorization !== "Bearer fixture-token" ||
      (!isPeer && !url.pathname.startsWith("/repos/" + self + "/"))
    ) {
      unexpectedRequest = true;
      res.writeHead(400).end();
      return;
    }
    if (isPeer && mode === "request-timeout") return;
    if (isPeer && mode === "http-429") {
      res.writeHead(429).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    const active = isPeer && mode === "yield" && url.searchParams.get("status") === "in_progress";
    const jobs = Array.from({ length: 4 }, (_, i) => ({ id: i + 1, status: "queued" }));
    res.end(
      JSON.stringify(
        url.pathname.endsWith("/jobs")
          ? { total_count: jobs.length, jobs }
          : { total_count: Number(active), workflow_runs: active ? [{ id: 1 }] : [] },
      ),
    );
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    async function compare(subcommand: string, flags: string[] = []) {
      const args = [
        "runner-pool",
        subcommand,
        "--config",
        config,
        "--self",
        self,
        "--json",
        ...flags,
      ];
      const env = [
        "AGENT_EVIDENCE_ROOT_WITHIN=" + dir,
        "GITHUB_RUN_ID=",
        "POOL_SMOKE_TOKEN=fixture-token",
      ];
      async function read(command: string[], at: string) {
        const result = await runCommandAsync("env", [...env, ...command, ...args], at, 10000);
        assert.equal(unexpectedRequest, false, "Unexpected runner-pool API request.");
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.equal(result.stderr, "");
        const parsed = JSON.parse(result.stdout) as {
          data: {
            snapshot?: { elapsedMs?: number };
            decision?: {
              targetCap: number;
              degradedReason: string | null;
              allowSecondLane: boolean;
            };
          };
          warnings: { code: string }[];
        };
        // Wall time varies between processes.
        if (parsed.data.snapshot) delete parsed.data.snapshot.elapsedMs;
        return parsed;
      }
      const expected = await read([process.execPath, "src/cli.ts"], cwd);
      const actual = await read([bin], dir);
      assert.deepEqual(actual, expected);
      return actual;
    }
    await compare("check");
    for (const [scenario, cap, reason] of [
      ["burst", 10, null],
      ["yield", 6, null],
      ["http-429", 6, "http-429"],
      ["request-timeout", 6, "request-timeout"],
    ] as const) {
      mode = scenario;
      const { data, warnings } = await compare("budget", [
        "--api-url",
        "http://127.0.0.1:" + address.port,
        "--token-env",
        "POOL_SMOKE_TOKEN",
        "--ideal-shards",
        "4",
        "--max-two-lane-shards",
        "4",
        "--first-lane-pending",
      ]);
      assert.ok(data.decision);
      assert.equal(data.decision.targetCap, cap);
      assert.equal(data.decision.degradedReason, reason);
      assert.equal(data.decision.allowSecondLane, scenario === "burst");
      assert.deepEqual(
        warnings.map(({ code }) => code),
        reason ? ["RUNNER_POOL_DEGRADED"] : [],
      );
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// Compare native config-ratchet with Node in a repository that has no node_modules,
// so the preset, protected rules and plugin names must come from the embedded data.
function configRatchetSmoke(bin: string) {
  const repo = join(dir, "ratchet-repo");
  const node = join(cwd, "src", "cli.ts");
  const fragments = join(repo, ".swarmready", "config-ratchet", ".oxlintrc.json");
  const preset = "./node_modules/@swarm-ax/swarmready/presets/strict.json";
  function commit(files: Record<string, string>) {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text);
    run("git", ["add", "--all"], 0, repo);
    const identity = ["-c", "user.name=T", "-c", "user.email=test@localhost"];
    run("git", [...identity, "commit", "-qm", "fixture"], 0, repo);
  }
  function compare(status: number, ...args: string[]) {
    const expected = run(process.execPath, [node, "config-ratchet", ...args], status, repo);
    for (const command of [[bin, "config-ratchet"], [bin + "-config-ratchet"]]) {
      const [file = "", ...prefix] = command;
      const actual = run(file, [...prefix, ...args], status, repo);
      assert.deepEqual([actual.stdout, actual.stderr], [expected.stdout, expected.stderr]);
    }
    return expected;
  }
  mkdirSync(fragments, { recursive: true });
  run("git", ["init", "-q", "-b", "main", repo]);
  commit({
    ".oxlintrc.json": `\uFEFF{ // JSONC\n "extends": ["${preset}",], /* , */ "options": {"typeAware": true},
      "rules": {"max-params": ["error", {"max": 3}], "import-x/no-relative-parent-imports": 2},}`,
    "package.json": '{"scripts":{"lint":"oxlint ."}}',
  });
  run("git", ["switch", "-qc", "change"], 0, repo);
  const quiet = compare(0, "--base", "main");
  assert.deepEqual([quiet.stdout, quiet.stderr], ["", ""]);
  commit({
    ".oxlintrc.json": JSON.stringify({
      rules: { "max-params": ["error", { max: 9 }], "import/no-relative-parent-imports": "warn" },
      overrides: [{ files: ["src/**"], rules: { complexity: "off" } }],
      ignorePatterns: ["https://user:s3cret@host/x"],
    }),
    ".eslintignore": "src/\u2028é/\n",
    "package.json": JSON.stringify({ scripts: { lint: "oxlint --ignore-pattern 'a b' ." } }),
  });
  const weakened = compare(1, "--base", "main");
  assert.equal(weakened.stdout, "");
  for (const change of [
    '["ignore-line","src/\\u2028é/"]',
    '["ignore-order",[],["<redacted-url>"]]',
    '["lint-flag-added","--ignore-pattern","a b"]',
    '["options","eslint/max-params",[{"max":3}],[{"max":9}]]',
    '["override","eslint/complexity","off",["src/**"],[]]',
    '["plugin","import"]',
    '["rule","import/no-relative-parent-imports","warn"]',
    '["setting","typeAware"]',
  ])
    assert.ok(weakened.stderr.includes(change), change + "\n" + weakened.stderr);
  const json = JSON.parse(compare(1, "--base", "main", "--json").stdout) as {
    error: { code: string };
    data: { regressions: unknown[] };
  };
  assert.equal(json.error.code, "CONFIG_RATCHET_REGRESSION");
  assert.equal(json.data.regressions.length, 8);
  const change = ["rule", "import/no-relative-parent-imports", "warn"];
  commit({
    ".swarmready/config-ratchet/.oxlintrc.json/import.json": JSON.stringify({
      change,
      reason: "r",
    }),
  });
  assert.match(
    compare(1, "--base", "main").stdout,
    /^swarmready-config-ratchet: applied [^\n]*import\.json[^\n]*\n$/u,
  );
  // The preset is missing from Git, so removing it is a change only the embedded copy can show.
  const guard = '"rules":{"swarmready/no-policy-suppression":["error",{"rules":["eqeqeq"]}]}';
  run("git", ["switch", "-qC", "preset", "main"], 0, repo);
  commit({ ".oxlintrc.json": `{"extends":["${preset}"],${guard}}` });
  run("git", ["branch", "-f", "main", "HEAD"], 0, repo);
  commit({ ".oxlintrc.json": `{${guard}}` });
  assert.match(compare(1, "--base", "main").stderr, /\["rule","eslint\/eqeqeq","unset"\]/u);
  commit({ ".oxlintrc.json": "{} /*" });
  assert.match(compare(2, "--base", "main").stderr, /invalid JSON object[^\n]*\n$/u);
}

try {
  process.env.AGENT_EVIDENCE_ROOT = join(dir, "store");
  process.env.AGENT_EVIDENCE_ROOT_WITHIN = dir;
  process.env.XDG_STATE_HOME = join(dir, "state");
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  const bin = join(dir, "swarmready");
  const probe = join(dir, "probe");
  const configProbe = join(dir, "config-probe");
  const emptyPath = join(dir, "empty-path");
  mkdirSync(emptyPath);
  const fixtureEnv = ["PATH=" + emptyPath];
  const fractionalCase = "fractional-map";
  const fractionalFromNode = runCommand(
    "env",
    [...fixtureEnv, process.execPath, join(cwd, "native-probe.ts"), fractionalCase],
    dir,
  );
  assert.deepEqual(fractionalFromNode, { status: 0, stdout: "1.29\n", stderr: "" });
  // Installed binaries run without their build checkout. Build from a copy and
  // delete it, so no check below can read the sources.
  const source = join(dir, "source");
  const pkg = join(source, "packages", "swarmready-tools");
  cpSync(join(cwd, "src"), join(pkg, "src"), { recursive: true });
  cpSync(join(cwd, "package.json"), join(pkg, "package.json"));
  cpSync(join(cwd, "..", "..", "tsconfig.json"), join(source, "tsconfig.json"));
  symlinkSync(join(cwd, "node_modules"), join(pkg, "node_modules"));
  symlinkSync(join(cwd, "..", "..", "node_modules"), join(source, "node_modules"));

  const ffi = join(dir, "ffi");
  run("bash", ["native/build-ffi.sh", ffi]);
  const builds = [
    { entry: "native-probe.ts", output: probe, at: cwd, ffi: true },
    { entry: "native-config-probe.ts", output: configProbe, at: cwd },
    { entry: "src/cli.ts", output: bin, at: pkg, ffi: true },
  ];
  const cacheRoot = nativeSmokeCacheRoot(process.env.SWARMREADY_NATIVE_SMOKE_CACHE);
  // Wait for every compiler before the temporary directory is removed, even on failure.
  const results = await Promise.allSettled(
    builds.map(async ({ entry, output, at, ffi: usesFfi }) => {
      const cache = output + "-build";
      const compilerCache =
        cacheRoot === undefined ? join(cache, "scriptc-cache") : join(cacheRoot, basename(output));
      const result = await runCommandAsync(
        "env",
        [
          "SCRIPTC_STATE_DIR=" + join(cache, "state"),
          "SCRIPTC_CACHE_DIR=" + compilerCache,
          "ZIG_LOCAL_CACHE_DIR=" + join(cache, "zig-cache"),
          "scriptc",
          "build",
          entry,
          "--optimization",
          "release",
          "--node-islands",
          "off",
          ...(usesFfi === true ? ["--ffi", join(ffi, "ffi.json")] : []),
          "-o",
          output,
        ],
        at,
      );
      assert.equal(
        result.status,
        0,
        "scriptc build " + entry + "\n" + result.stdout + result.stderr,
      );
    }),
  );
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
  assert.deepEqual(
    runCommand("env", [...fixtureEnv, probe, fractionalCase], dir),
    fractionalFromNode,
    "The release build must preserve fractional Map arithmetic. Reproduce: pnpm --filter @swarm-ax/swarmready-tools exec node native-smoke.ts",
  );
  run(probe, [join(dir, "store")]);
  run(probe, ["observer"]);
  // The coverage gate misses some runtime copies, so compare the configuration
  // loader's observable results with Node.
  const data = join(dir, "config-data");
  const fromNode = run(process.execPath, ["native-config-probe.ts", data]);
  assert.match(fromNode.stdout, /^refused short\.invalid EVIDENCE_RESTRICTED config\.hostname$/mu);
  assert.match(fromNode.stdout, /^refused policy EVIDENCE_RESTRICTED probe$/mu);
  assert.match(
    fromNode.stdout,
    /^runner a .*"command":"probe evidence put".*"code":"EVIDENCE_RESTRICTED".*"nextAction":"Submit a sanitized copy or omit the file\. Don't submit customer data\.".*"exitCode":1/mu,
  );
  assert.match(
    fromNode.stdout,
    /^runner b .*"code":"EVIDENCE_RESTRICTED".*"message":"Sensitive evidence refused: b \(consumer\)\.".*"nextAction":"Submit a sanitized copy or omit the file\.".*"exitCode":1/mu,
  );
  const compiled = runCommand(configProbe, [data], cwd);
  assert.deepEqual(
    [compiled.status, compiled.stdout, compiled.stderr],
    [0, fromNode.stdout, fromNode.stderr],
    "native-config-probe.ts differs from Node. Reproduce: pnpm --filter @swarm-ax/swarmready-tools exec node native-smoke.ts",
  );
  rmSync(source, { recursive: true });
  symlinkSync(bin, bin + "-agent-guard");
  symlinkSync(bin, bin + "-ci-classify");
  symlinkSync(bin, bin + "-config-ratchet");
  symlinkSync(bin, bin + "-evidence");
  symlinkSync(bin, bin + "-hotspots");
  symlinkSync(bin, bin + "-token-audit");
  // Verify native readFileSync(0, "utf8") for agent-guard on piped stdin.
  const allowPayload = JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "gh pr checks 12" },
  });
  const blockPayload = JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "pkill node" },
  });
  for (const [cmd, args] of [
    [bin, ["agent-guard"]],
    [bin + "-agent-guard", []],
  ] as const) {
    const allowed = run(cmd, [...args], 0, cwd, allowPayload);
    assert.deepEqual([allowed.stdout, allowed.stderr], ["", ""]);
    const blocked = run(cmd, [...args], 2, cwd, blockPayload);
    assert.equal(blocked.stdout, "");
    assert.match(blocked.stderr, /^Blocked "pkill node"\. Shared host:/u);
  }
  const blockedJson = run(bin, ["agent-guard", "--json"], 1, cwd, blockPayload);
  assert.equal(blockedJson.stderr, "");
  assert.equal(
    (JSON.parse(blockedJson.stdout) as { error?: { code?: string } }).error?.code,
    "AGENT_GUARD_BLOCKED",
  );
  // Verify native spawnSync stdin forwarding for hotspots via git check-attr --stdin.
  const hotspotsRepo = join(dir, "hotspots-repo");
  mkdirSync(hotspotsRepo);
  run("git", ["init", "-q", "-b", "main", hotspotsRepo]);
  writeFileSync(join(hotspotsRepo, ".gitattributes"), "generated.txt linguist-generated=true\n");
  for (let i = 1; i <= 4; i += 1) {
    writeFileSync(join(hotspotsRepo, "settings.json"), `{"v":${i}}\n`);
    writeFileSync(join(hotspotsRepo, "generated.txt"), `${i}\n`);
    run("git", ["add", "--all"], 0, hotspotsRepo);
    run(
      "env",
      [
        "GIT_AUTHOR_DATE=2026-01-04T0" + i + ":00:00Z",
        "GIT_COMMITTER_DATE=2026-01-04T0" + i + ":00:00Z",
        "git",
        "-c",
        "user.name=T",
        "-c",
        "user.email=test@localhost",
        "commit",
        "-qm",
        "c" + i,
      ],
      0,
      hotspotsRepo,
    );
  }
  for (const [cmd, args] of [
    [bin, ["hotspots", "--ref", "main"]],
    [bin + "-hotspots", ["--ref", "main"]],
  ] as const) {
    const found = run(cmd, [...args], 0, hotspotsRepo);
    assert.equal(found.stderr, "");
    assert.match(found.stdout, /"settings\.json": 4 commits within 48h\./u);
    assert.equal(found.stdout.includes("generated.txt"), false);
  }
  const blocking = run(bin, ["hotspots", "--ref", "main", "--blocking"], 1, hotspotsRepo);
  assert.equal(blocking.stderr, "");
  assert.match(blocking.stdout, /"settings\.json": 4 commits within 48h\./u);
  const quiet = run(
    bin,
    ["hotspots", "--ref", "main", "--min-touches", "5", "--blocking"],
    0,
    hotspotsRepo,
  );
  assert.deepEqual([quiet.stdout, quiet.stderr], ["", ""]);
  const hotspotsJson = run(bin, ["hotspots", "--ref", "main", "--json"], 0, hotspotsRepo);
  assert.equal(hotspotsJson.stderr, "");
  const hotspotsData = JSON.parse(hotspotsJson.stdout) as {
    ok: boolean;
    command: string;
    data: { findings: { path: string }[] };
  };
  assert.equal(hotspotsData.ok, true);
  assert.equal(hotspotsData.command, "swarmready hotspots");
  assert.deepEqual(
    hotspotsData.data.findings.map((entry) => entry.path),
    ["settings.json"],
  );
  // Verify native streaming transcript parsing and alias dispatch for token-audit.
  const auditDir = join(dir, "token-audit-claude");
  mkdirSync(auditDir);
  writeFileSync(
    join(auditDir, "session.jsonl"),
    JSON.stringify({
      timestamp: new Date().toISOString(),
      type: "assistant",
      message: {
        id: "native-smoke-1",
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 50,
          cache_read_input_tokens: 1000,
          output_tokens: 20,
        },
      },
    }) + "\n",
  );
  for (const [cmd, args] of [
    [bin, ["token-audit", "--provider", "claude", "--root", "claude=" + auditDir, "--json"]],
    [bin + "-token-audit", ["--provider", "claude", "--root", "claude=" + auditDir, "--json"]],
  ] as const) {
    const audit = run(cmd, [...args], 0, cwd);
    assert.equal(audit.stderr, "");
    const auditData = JSON.parse(audit.stdout) as {
      ok: boolean;
      command: string;
      data: { providers: { claude?: { calls: number; weightedCost: number } } };
    };
    assert.equal(auditData.ok, true);
    assert.equal(auditData.command, "swarmready token-audit");
    const claude = auditData.data.providers.claude;
    assert.ok(claude !== undefined);
    assert.equal(claude.calls, 1);
    assert.equal(claude.weightedCost, 400);
  }
  // Verify native testId extraction by capture index from a consumer signature:
  // a capture before testId, an escaped paren, classes holding brackets and a
  // lookbehind must not shift the index.
  const ciDir = join(dir, "ci-classify");
  mkdirSync(ciDir);
  const ciLog = join(ciDir, "job.log");
  writeFileSync(
    ciLog,
    "##[group]Run pnpm test\n##[endgroup]\n(retry) [flaky] tests/cart.test.ts::loads-cart passed on retry\n##[error]Process completed with exit code 1.\n",
  );
  const ciSignatures = join(ciDir, "signatures.json");
  writeFileSync(
    ciSignatures,
    JSON.stringify([
      {
        id: "flaky-retry",
        classification: "intermittent-test",
        pattern: String.raw`^(\(retry\)) [[(]flaky[\])] (?<=\] )(?<testId>\S+) passed on retry$`,
      },
    ]),
  );
  const ciArgs = ["--complete", "--signatures", ciSignatures, ciLog];
  const ciExpected = {
    classification: "intermittent-test",
    complete: true,
    signatures: ["flaky-retry"],
    testIds: ["tests/cart.test.ts::loads-cart"],
    summary: "CI failure: intermittent-test (1 matching signatures, 1 test IDs).",
  };
  const ciNode = run(process.execPath, ["src/cli.ts", "ci-classify", ...ciArgs]);
  for (const [cmd, args] of [
    [bin, ["ci-classify", ...ciArgs]],
    [bin + "-ci-classify", ciArgs],
  ] as const) {
    const classified = run(cmd, [...args]);
    assert.deepEqual(JSON.parse(classified.stdout), ciExpected);
    assert.equal(classified.stderr, ciExpected.summary + "\n");
    assert.deepEqual([classified.stdout, classified.stderr], [ciNode.stdout, ciNode.stderr]);
  }
  const ciJson = run(bin, ["ci-classify", "--json", ...ciArgs]);
  assert.equal(ciJson.stderr, "");
  assert.deepEqual(JSON.parse(ciJson.stdout), {
    schema: 1,
    ok: true,
    command: "swarmready ci-classify",
    data: ciExpected,
    warnings: [],
    error: null,
  });
  // Invalid UTF-8 makes the sample incomplete under the native decoder too.
  const ciBinary = join(ciDir, "binary.log");
  writeFileSync(ciBinary, Buffer.from([0xff, 0xfe, 0x0a]));
  const incomplete = run(bin, ["ci-classify", "--complete", ciBinary]);
  assert.equal((JSON.parse(incomplete.stdout) as { complete: boolean }).complete, false);
  const ciMissing = run(bin + "-ci-classify", ["--signatures", join(ciDir, "absent.json")], 1);
  assert.equal(ciMissing.stdout, "");
  assert.match(
    ciMissing.stderr,
    /^Cannot read [^\n]*absent\.json: [^\n]* Usage: swarmready-ci-classify [^\n]*\n$/u,
  );
  configRatchetSmoke(bin);
  await runnerPoolSmoke(bin);
  designCriteriaSmoke(bin, emptyPath);
  assert.equal(
    run(bin, ["worktree", "contract", "--json"]).stdout,
    run(process.execPath, ["src/cli.ts", "worktree", "contract", "--json"]).stdout,
    "The native worktree contract differs from Node without the build checkout.",
  );
  for (const args of [[], ["{"], ["{}"], ["[1]"], ["null", "relative"]]) {
    const result = run(bin, ["--worktree-process-scan", ...args], 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^USAGE [^\r\n]*swarmready worktree inventory[^\r\n]*\n$/u);
  }
  await inventorySmoke(bin, join(cwd, "src", "cli.ts"));
  const sessions = sessionsFixture(mkdtempSync(join(dir, "sessions-")));
  try {
    const args = [
      "worktree",
      "sessions",
      "--harness",
      "t3",
      "--repo-dir",
      sessions.repo,
      "--state",
      sessions.state,
      "--json",
    ];
    const node = run(process.execPath, ["src/cli.ts", ...args]);
    const native = run(bin, args);
    assert.equal(node.stderr, "");
    const parsed = JSON.parse(node.stdout) as {
      data: {
        complete: boolean;
        sessions: {
          id: string;
          state: string;
          settled: boolean;
          path?: string;
          checkout?: string;
        }[];
      };
    };
    assert.equal(parsed.data.complete, true);
    const byId = new Map(parsed.data.sessions.map((row) => [row.id, row]));
    assert.equal(byId.get("archivedChild")?.state, "closed");
    assert.equal(byId.get("archivedChild")?.settled, true);
    assert.equal(byId.get("archivedChild")?.path, sessions.linked);
    assert.equal(byId.get("settled")?.state, "completed");
    assert.equal(byId.get("settled")?.settled, true);
    assert.equal(byId.get("settled")?.path, sessions.linked);
    assert.equal(byId.get("stale")?.state, "completed");
    assert.equal(byId.get("stale")?.settled, true);
    assert.equal(byId.get("stale")?.checkout, "none");
    assert.equal(byId.get("stale")?.path, undefined);
    const timestamp = /"observed_at":"\d{4}-\d{2}-\d{2}T[\d:.]+Z"/u;
    assert.match(native.stdout, timestamp);
    assert.deepEqual(
      [native.stdout.replace(timestamp, ""), native.stderr],
      [node.stdout.replace(timestamp, ""), node.stderr],
    );
    const requested = [...args];
    for (const id of ["elsewhere", "elsewhere", "nonexistent"]) requested.push("--thread-id", id);
    const expected = run(process.execPath, ["src/cli.ts", ...requested]);
    const actual = run(bin, requested);
    assert.match(expected.stdout, /"id":"elsewhere".*"checkout":"none"/u);
    assert.doesNotMatch(expected.stdout, /private-title/u);
    assert.deepEqual(
      [actual.stdout.replace(timestamp, ""), actual.stderr],
      [expected.stdout.replace(timestamp, ""), expected.stderr],
    );
  } finally {
    sessions.writer.close();
  }
  if (process.platform === "linux") {
    const repo = join(dir, "repo");
    const topic = join(dir, "topic");
    run("git", ["init", "-q", "-b", "main", repo]);
    run("git", [
      "-C",
      repo,
      "-c",
      "user.name=T",
      "-c",
      "user.email=test@localhost",
      "commit",
      "-qm",
      "init",
      "--allow-empty",
    ]);
    run("git", ["-C", repo, "worktree", "add", "-q", "--detach", topic]);
    async function withPipe(command: string, args: string[]) {
      const result = await runCommandAsync(
        "/bin/sh",
        ["-c", 'exec 3>&1; "$@"; exit $?', "inventory", command, ...args],
        repo,
        10000,
      );
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    }
    // Hold a live reference and check both the CLI worker and supervised re-entry.
    const fd = openSync(join(topic, ".git"), "r");
    try {
      assert.match(
        await withPipe(bin, ["--worktree-process-scan", "null", topic]),
        /"active":true/u,
      );
      assert.match(await withPipe(probe, ["check-fds", "null", topic]), /"active":true/u);
      assert.match(await withPipe(probe, ["scan", topic]), /"active":true/u);
    } finally {
      closeSync(fd);
    }
  }
  if (process.platform === "linux") {
    // Keep the exact linked binary for both retirement checks after cleanup.
    if (process.argv.includes("--stage-retirement")) {
      const artifacts = join(cwd, "npm", "retirement");
      mkdirSync(artifacts);
      cpSync(bin, join(artifacts, "swarmready"));
    }
  } else {
    const retire = run(bin, ["worktree", "retire", "--repo-dir", dir, "--json"], 1);
    const parsed = JSON.parse(retire.stdout) as {
      error?: { code?: string };
      data: { reason: string }[];
    };
    assert.equal(parsed.error?.code, "WORKTREE_ACTION_REQUIRED");
    assert.equal(parsed.data[0]?.reason, "platform-unsupported");
  }
  for (const [args, status] of [
    [["schema"], 0],
    [["evidence", "put", "--json"], 2],
    [["evidence", "put"], 2],
    [["unknown"], 2],
  ] as const) {
    const actual = run(bin, [...args], status);
    const expected = run(process.execPath, ["src/cli.ts", ...args], status);
    assert.deepEqual([actual.stdout, actual.stderr], [expected.stdout, expected.stderr]);
  }
  assert.equal(
    run(bin + "-evidence", ["--help", "--json"]).stdout,
    run(process.execPath, ["src/cli.ts", "evidence", "--help", "--json"]).stdout,
  );
  // The native entry must reject paths that are inside only by spelling.
  const boundary = join(dir, "boundary");
  const outside = join(dir, "outside");
  mkdirSync(boundary);
  symlinkSync(dir, join(boundary, "link"));
  for (const args of [
    [bin, "evidence", "list", "--repo", "sample/project"],
    [bin + "-evidence", "put", "--repo", "sample/project", "result.txt", "--producer", "test"],
  ] as const) {
    const result = run(
      "env",
      [
        "AGENT_EVIDENCE_ROOT_WITHIN=" + boundary,
        "AGENT_EVIDENCE_ROOT=" + join(boundary, "link", "outside"),
        ...args,
        "--json",
      ],
      1,
    );
    const error = (JSON.parse(result.stdout) as { error: { code: string; nextAction: string } })
      .error;
    assert.equal(error.code, "EVIDENCE_ROOT_OUTSIDE_BOUNDARY");
    assert.match(error.nextAction, /AGENT_EVIDENCE_ROOT=/u);
    assert.equal(existsSync(outside), false);
  }
  evidenceSmoke(bin, dir);
  // Each runtime must report the other's live lock holder.
  const lock = join(dir, "lock.sqlite");
  const node = [process.execPath, "native-probe.ts"];
  for (const [holder, contender] of [
    [node, [probe]],
    [[probe], node],
  ]) {
    const ready = join(dir, "ready");
    const release = join(dir, "release");
    rmSync(ready, { force: true });
    rmSync(release, { force: true });
    const [command = "", ...prefix] = holder ?? [];
    const held = runCommandAsync(command, [...prefix, "hold", lock, ready, release], cwd, {
      timeout: 60000,
    });
    const pid = await holderPid(ready, held);
    const [other = "", ...otherPrefix] = contender ?? [];
    assert.match(
      run(other, [...otherPrefix, "contend", lock]).stdout,
      new RegExp("PID " + pid + " "),
    );
    writeFileSync(release, "");
    assert.equal((await held).status, 0);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
