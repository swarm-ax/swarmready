import assert from "node:assert/strict";
import { once } from "node:events";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, suite, test } from "node:test";

import { Ajv2020 } from "ajv/dist/2020.js";

import { shellQuote } from "../shared/output.ts";
import {
  childProcess,
  execFileSync,
  fixtureConcurrency,
  inspectGit,
  spawn,
} from "../test/worktree-process.ts";
import { github } from "./forge.ts";
import { gates } from "./gates.generated.ts";
import { gate as ownerGate } from "./gates/orchestration-owner.ts";
import { gitProgram, programPath, requireProgram, resolveProgram } from "./git-program.ts";
import { lookupIdentities } from "./identity-batch.ts";
import { gateVerdicts, inventory } from "./inventory.ts";
import { linuxPaths, processObservation } from "./observation.ts";
import { ownershipPass } from "./ownership.ts";
import type { StallWitnessProvider } from "./platform.ts";
import { registrations } from "./registrations.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "ownership-")));
after(() => rmSync(root, { recursive: true, force: true }));
const repo = join(root, "repo"),
  topic = join(root, "topic"),
  detached = join(root, "detached");
mkdirSync(repo);
function git(...args: string[]) {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
git("init", "-b", "main");
git(
  "-c",
  "user.name=Test",
  "-c",
  "user.email=test@localhost",
  "commit",
  "--allow-empty",
  "-m",
  "Initial",
);
git("worktree", "add", "-b", "topic", topic);
git("worktree", "add", "--force", join(root, "second"), "topic");
git("worktree", "add", "--detach", detached);
const admin = (path: string) => git("-C", path, "rev-parse", "--absolute-git-dir");
const head = git("rev-parse", "HEAD");
const sub = join(topic, "sub");
mkdirSync(sub);
const file = join(root, "snapshot file"),
  config = join(root, "config");
// The tree gates run first and keep recently modified checkouts.
const now = Math.floor(Date.now() / 1000) * 1000 + 48 * 3600000;
const stamp = (delta: number) => new Date(now + delta).toISOString();
const ids = ["plan-store", "harness:fixture"];
const sources = ids.map((id) => ({ id, status: "ok" }));
const policy = { repo: "org/project", requiredSources: ids, maxAgeMs: 1000, file };
const snapshot = {
  repo: policy.repo,
  observed_at: stamp(-1000),
  valid_until: stamp(1000),
  complete: true,
  sources,
  claims: [],
};
const active = { state: "active", owner_ref: "opaque" };
const branch = "refs/heads/topic";
const pr = { forge: "github", repo: policy.repo, id: "7", head_sha: head };
const options = {
  repo,
  cwd: repo,
  defaultBranch: "main",
  refs: [],
  patterns: [],
  ownership: config,
  now: () => now,
  processes: () => [],
};
// The fixture repo, linked worktrees, and HEAD never change after setup.
// Memoize read-only runner responses so ownership and simulated-process tests
// do not re-spawn the same Git queries hundreds of times. Tests that check
// live Git behavior pass `cacheGit = false`.
const gitCache = new Map<string, Promise<Buffer>>();
function cachedGit(cwd: string, args: string[], ceiling?: string): Promise<Buffer> {
  const key = JSON.stringify([cwd, ceiling ?? null, args]);
  let pending = gitCache.get(key);
  if (pending === undefined) {
    pending = inspectGit(cwd, args, ceiling).catch((error: unknown) => {
      gitCache.delete(key);
      throw error;
    });
    gitCache.set(key, pending);
  }
  return pending.then((buffer) => Buffer.from(buffer));
}
const identityCache = new Map<string, ReturnType<typeof lookupIdentities>>();
function cachedIdentityLookup(data: string[]) {
  const program = gitProgram() ?? null;
  const key = JSON.stringify([program === null ? null : programPath(program), data]);
  let pending = identityCache.get(key);
  if (pending === undefined) {
    pending = lookupIdentities(data, program).catch((error: unknown) => {
      identityCache.delete(key);
      throw error;
    });
    identityCache.set(key, pending);
  }
  return pending.then((result) => ({
    ...result,
    stdout: Buffer.from(result.stdout),
    stderr: Buffer.from(result.stderr),
  }));
}
async function inspect(
  change: object = {},
  overrides: object = {},
  settings: object = {},
  raw?: string,
  cacheGit = true,
) {
  writeFileSync(config, JSON.stringify({ ...policy, ...settings }));
  writeFileSync(file, raw ?? JSON.stringify({ ...snapshot, ...change }));
  const rows = await inventory(
    { ...options, ...(cacheGit ? { identityLookup: cachedIdentityLookup } : {}), ...overrides },
    cacheGit ? cachedGit : undefined,
  );
  for (const row of rows) assert.equal(row.verdict, "keep");
  return rows;
}
// Simulated process views read one unchanging policy and snapshot, so tests
// that run at the same time share these files read-only.
const staticConfig = join(root, "static config"),
  staticFile = join(root, "static snapshot");
writeFileSync(staticConfig, JSON.stringify({ ...policy, file: staticFile }));
writeFileSync(staticFile, JSON.stringify(snapshot));
async function inspectStatic(overrides: object) {
  const rows = await inventory(
    { ...options, ownership: staticConfig, identityLookup: cachedIdentityLookup, ...overrides },
    cachedGit,
  );
  for (const row of rows) assert.equal(row.verdict, "keep");
  return rows;
}
// Later gates, such as publication, decide a row that passes the process gate.
// Report it as inspection-incomplete, the reason when every gate passes.
const later = new Set(
  gates.filter((gate) => gate.order > ownerGate.order).flatMap((gate) => gate.reasons),
);
type Row = Awaited<ReturnType<typeof inventory>>[number];
function passed(row: Row) {
  return later.has(row.reason) ? { ...row, reason: "inspection-incomplete" } : row;
}
function candidate(rows: Row[], path = topic) {
  const row = rows.find((r) => r.path === path);
  assert.ok(row);
  return passed(row);
}
const owned = "WL-active-orchestration-owner ";
const unknown = "WL-unknown-orchestration-owner ";
const busy = "WL-checkout-process ";
const query = "cat " + shellQuote(file);
for (const [name, selector, path] of [
  ["thread path", { path: topic }, topic],
  ["delegate admin_dir", { admin_dir: admin(topic) }, topic],
  ["detached delegate path", { path: detached }, detached],
  ["detached thread admin_dir", { admin_dir: admin(detached) }, detached],
  ["detached PR at exact HEAD", { pr }, detached],
] as const)
  void test(owned + name, async () => {
    const row = candidate(await inspect({ claims: [{ ...active, ...selector }] }), path);
    assert.equal(row.reason, "active-orchestration-owner");
    assert.equal(row.next, query);
  });
for (const item of ["in progress", "pending", "blocked"])
  for (const [key, selector] of Object.entries({ branch: { branch }, pr: { pr } }))
    void test(owned + item + " " + key + " covers every matching checkout", async () => {
      const rows = await inspect({ claims: [{ ...selector, state: "active", owner_ref: item }] });
      const matches = rows.filter((r) => r.branch === "topic");
      assert.equal(matches.length, 2);
      for (const row of matches) assert.equal(row.reason, "active-orchestration-owner");
      assert.equal(
        candidate(rows, detached).reason,
        key === "branch" ? "inspection-incomplete" : "active-orchestration-owner",
      );
    });
for (const [name, change] of Object.entries({
  "missing observed_at": { observed_at: undefined },
  "missing valid_until": { valid_until: undefined },
  "invalid observed_at": { observed_at: "2026-02-30T00:00:00.000Z" },
  "invalid valid_until": { valid_until: "tomorrow" },
  "future observation": { observed_at: stamp(1) },
  "elapsed validity": { valid_until: stamp(0) },
  "excessive age": { observed_at: stamp(-1001) },
  "wrong repository": { repo: "other/project" },
  "empty sources": { sources: [] },
  "missing plan-store": { sources: sources.slice(1) },
  "missing harness:fixture": { sources: sources.slice(0, 1) },
  "duplicate source IDs": { sources: [...sources, ...sources] },
  "failed extra source": { sources: [...sources, { id: "other", status: "failed" }] },
  "incomplete with all sources ok": { complete: false },
  "incomplete with matching clear": {
    complete: false,
    claims: [{ ...active, branch, state: "clear" }],
  },
  "explicit unknown": { claims: [{ ...active, branch, state: "unknown" }] },
  "conflicting claims": {
    claims: [
      { ...active, branch },
      { ...active, branch, state: "clear" },
    ],
  },
  "invalid state": { claims: [{ ...active, path: repo, state: "done" }] },
  "invalid full branch": { claims: [{ ...active, branch: "refs/heads/a..b" }] },
  "noncanonical admin_dir": { claims: [{ ...active, admin_dir: admin(topic) + "/." }] },
  "missing PR identifier": { claims: [{ ...active, pr: { ...pr, id: undefined } }] },
  "missing selector": { claims: [active] },
  "multiple selectors": { claims: [{ ...active, path: repo, branch: "refs/heads/main" }] },
  "noncanonical path": { claims: [{ ...active, path: repo + "/../repo" }] },
  "short branch": { claims: [{ ...active, branch: "other" }] },
  "missing owner_ref": { claims: [{ state: "active", path: repo }] },
  ...Object.fromEntries(
    Object.entries({
      abbreviated: head.slice(0, 8),
      malformed: "z".repeat(head.length),
      "wrong object format": "a".repeat(head.length === 40 ? 64 : 40),
    }).map(([kind, head_sha]) => [
      kind + " head_sha on unrelated PR",
      { claims: [{ ...active, pr: { ...pr, id: "9", head_sha } }] },
    ]),
  ),
}))
  void test(unknown + name, async () => {
    const row = candidate(await inspect(change));
    assert.equal(row.reason, "unknown-orchestration-owner");
    assert.equal(row.next, query);
  });
void test(unknown + "missing GitHub lookup for a PR without head_sha names the claim", async () => {
  const row = candidate(
    await inspect({ claims: [{ ...active, pr: { ...pr, id: "9", head_sha: undefined } }] }),
  );
  assert.equal(row.reason, "unknown-orchestration-owner");
  assert.match(row.next, /PR #9 \(owner_ref opaque\).*--github-repo org\/project/u);
});
for (const [name, settings] of Object.entries({
  "empty required set": { requiredSources: [] },
  "nonpositive maximum age": { maxAgeMs: 0 },
  "missing file": { file: file + ".missing" },
}))
  void test(unknown + name, async () =>
    assert.equal(candidate(await inspect({}, {}, settings)).reason, "unknown-orchestration-owner"),
  );
for (const [name, ownership] of [
  ["unset", undefined],
  ["failed configuration", file + ".missing"],
] as const)
  void test(unknown + name, async () =>
    assert.equal(candidate(await inspect({}, { ownership })).reason, "unknown-orchestration-owner"),
  );
const producer = join(root, "producer.cjs"),
  calls = join(root, "calls");
writeFileSync(
  producer,
  `const fs=require("node:fs");fs.appendFileSync(process.argv[2],"x");process.stdout.write(fs.readFileSync(process.argv[3]));process.exitCode=Number(process.argv[4]);`,
);
for (const [name, exit, output] of [
  [
    "detached harness failed to report delegate, exit zero",
    0,
    JSON.stringify({
      ...snapshot,
      complete: false,
      sources: [sources[0], { id: ids[1], status: "failed" }],
    }),
  ],
  ["nonzero exit with clear envelope", 1, JSON.stringify(snapshot)],
  ["malformed output", 0, "{"],
  ["multiple envelopes", 0, JSON.stringify(snapshot).repeat(2)],
  ["adapter error", 0, ""],
  ["adapter timeout", 0, ""],
  ["one query per pass", 0, JSON.stringify(snapshot)],
] as const)
  void test(unknown + name, async () => {
    const command =
      name === "adapter error"
        ? [join(root, "absent")]
        : name === "adapter timeout"
          ? [process.execPath, "-e", "for (;;) {}"]
          : [process.execPath, producer, calls, file, String(exit), "{repo-dir}"];
    const settings = { file: undefined, command, timeoutMs: name === "adapter timeout" ? 1 : 5000 };
    writeFileSync(calls, "");
    const run = async () => candidate(await inspect({}, {}, settings, output), detached);
    const row = await run();
    if (name === "one query per pass") {
      assert.equal(row.reason, "inspection-incomplete");
      await run();
      assert.equal(readFileSync(calls, "utf8"), "xx");
    } else {
      assert.equal(row.reason, "unknown-orchestration-owner");
      assert.equal(
        row.next,
        command.map((s) => shellQuote(s === "{repo-dir}" ? repo : s)).join(" "),
      );
    }
  });
void test(unknown + "fresh complete unmatched passes without clear", async () => {
  assert.equal(
    candidate(
      await inspect({ claims: [{ ...active, pr: { ...pr, head_sha: "a".repeat(head.length) } }] }),
      detached,
    ).reason,
    "inspection-incomplete",
  );
});
void test(unknown + "matching clear", async () =>
  assert.equal(
    candidate(await inspect({ claims: [{ ...active, branch, state: "clear" }] })).reason,
    "inspection-incomplete",
  ),
);
for (const ownership of ["none", config])
  void test(
    unknown + (ownership === "none" ? "explicit none" : "snapshot") + " preserves independent keep",
    async () => {
      const row = candidate(await inspect({}, { ownership, refs: [branch] }));
      assert.equal(row.ownership, ownership === "none" ? "none" : "snapshot");
      assert.equal(row.reason, "protected-branch");
    },
  );
void test(unknown + "final observation predates release", async () =>
  assert.equal(
    candidate(await inspect({}, { releasedAt: now })).reason,
    "unknown-orchestration-owner",
  ),
);
// The supervised scan runs in a child. The inspector that started it is not a reference.
void test(
  busy + "inspector cwd in the checkout",
  { skip: process.platform !== "linux" },
  async (t) => {
    const cwd = process.cwd();
    process.chdir(sub);
    t.after(() => {
      process.chdir(cwd);
    });
    const { reason } = candidate(await inspect({}, { processes: undefined }, {}, undefined, false));
    assert.notEqual(reason, "checkout-process");
  },
);
void test(busy + "another process with cwd in subdirectory", async (t) => {
  const child = spawn(
    process.execPath,
    ["-e", "console.log(process.cwd()); process.stdin.resume()"],
    { cwd: sub },
  );
  t.after(() => {
    child.kill();
  });
  const data: unknown = (await once(child.stdout, "data"))[0];
  const processes = () => [String(data).trim()];
  assert.equal(candidate(await inspect({}, { processes })).reason, "checkout-process");
  if (process.platform === "linux")
    assert.equal(
      candidate(await inspect({}, { processes: undefined }, {}, undefined, false)).reason,
      "checkout-process",
    );
});
void test(busy + "open file", async () =>
  assert.equal(
    candidate(await inspect({}, { processes: () => [join(topic, ".git")], ownership: "none" }))
      .reason,
    "checkout-process",
  ),
);
void test(busy + "unavailable inspection", async () =>
  assert.equal(
    candidate(
      await inspect(
        {},
        {
          processes: () => {
            throw new Error();
          },
        },
      ),
    ).reason,
    "unknown-checkout-process",
  ),
);
void test(busy + "sibling prefix and read-only inspection", async () => {
  const metadata = () =>
    [topic, admin(topic), join(admin(topic), "index")].map((p) => statSync(p).mtimeMs);
  const before = metadata();
  assert.equal(
    candidate(await inspect({}, { processes: () => [topic + "-other"] }, {}, undefined, false))
      .reason,
    "inspection-incomplete",
  );
  assert.deepEqual(metadata(), before);
});
void test(unknown + "foreign PR at the same commit does not match", async () => {
  assert.equal(
    candidate(
      await inspect({ claims: [{ ...active, pr: { ...pr, repo: "other/project" } }] }),
      detached,
    ).reason,
    "inspection-incomplete",
  );
});
// Gates run over every candidate in turn, so check the pass itself between two candidates.
void test(unknown + "snapshot expires between candidates", async () => {
  await inspect({ observed_at: stamp(0) });
  let time = now;
  const pass = await ownershipPass({ ...options, now: () => time }, head.length);
  const [entry] = registrations(await inspectGit(repo, ["worktree", "list", "--porcelain", "-z"]));
  assert.ok(entry);
  assert.equal(pass.check({ entry, target: topic, admin: undefined }), "clear");
  time += 1000;
  assert.equal(pass.check({ entry, target: topic, admin: undefined }), "unknown");
});
// A retry that dropped the allowlist would fall back to the default exceptions.
void test(unknown + "retry keeps the ownership and process flags", async () => {
  for (const [allowlist, flag] of [
    [[], "none"],
    [["systemd", "dbus-daemon"], shellQuote("systemd,dbus-daemon")],
  ] as const) {
    const row = candidate(
      await inspect({}, { now: () => Date.now(), processAllowlist: [...allowlist] }),
    );
    assert.equal(row.reason, "recent-activity");
    assert.ok(row.next.includes(" --ownership " + shellQuote(config) + " "), row.next);
    assert.ok(row.next.includes(" --process-allowlist " + flag + " "), row.next);
  }
});
void test(unknown + "CLI reports explicit none in text and JSON", () => {
  const cli = (...flags: string[]) =>
    execFileSync(
      process.execPath,
      [
        join(import.meta.dirname, "../cli.ts"),
        "worktree",
        "inventory",
        "--ownership",
        "none",
        ...flags,
      ],
      { cwd: repo, encoding: "utf8" },
    );
  assert.match(cli(), /ownership=none/u);
  assert.match(cli("--json"), /"ownership":"none"/u);
});
void test(owned + "thread cwd inside checkout", async () =>
  assert.equal(
    candidate(await inspect({ claims: [{ ...active, path: sub }] })).reason,
    "active-orchestration-owner",
  ),
);
void test(owned + "case-insensitive PR repository", async () =>
  assert.equal(
    candidate(
      await inspect({ claims: [{ ...active, pr: { ...pr, repo: "Org/Project" } }] }),
      detached,
    ).reason,
    "active-orchestration-owner",
  ),
);
void test(busy + "cwd at checkout root", async () =>
  assert.equal(
    candidate(await inspect({}, { processes: () => [topic] })).reason,
    "checkout-process",
  ),
);
void test(
  busy + "real child holds an open file from outside",
  { skip: process.platform !== "linux" },
  async (t) => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        "console.log(require('node:fs').openSync(process.argv[1],'r')); process.stdin.resume()",
        join(topic, ".git"),
      ],
      { cwd: repo },
    );
    t.after(() => {
      child.kill();
    });
    await once(child.stdout, "data");
    assert.equal(
      candidate(await inspect({}, { processes: undefined }, {}, undefined, false)).reason,
      "checkout-process",
    );
  },
);
void test(owned + "200 branch claims use no Git subprocess", async () => {
  const claims = Array.from({ length: 200 }, (_, i) => ({
    ...active,
    branch: "refs/heads/other-" + i,
  }));
  writeFileSync(config, JSON.stringify(policy));
  writeFileSync(file, JSON.stringify({ ...snapshot, claims }));
  let lookups = 0;
  const rows = await inventory(options, (cwd, args) => {
    if (args[0] === "check-ref-format" && args[1]?.startsWith("refs/heads/other-") === true)
      lookups++;
    return inspectGit(cwd, args);
  });
  assert.equal(lookups, 0);
  assert.equal(candidate(rows).reason, "inspection-incomplete");
});
for (const kind of ["ignores SIGTERM", "grandchild holds stdout"])
  void test(unknown + "timeout when producer " + kind, async () => {
    const marker = join(root, kind);
    const child =
      "const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(process.argv[1],'started');setTimeout(()=>fs.writeFileSync(process.argv[1],'finished'),3000)";
    const script =
      kind === "ignores SIGTERM"
        ? child
        : "require('node:child_process').spawn(process.execPath,['-e',process.argv[2],process.argv[1]],{stdio:'inherit'}).unref(); require('node:fs').writeFileSync(process.argv[1],'started')";
    const command = [process.execPath, "-e", script, marker, child];
    const row = candidate(await inspect({}, {}, { command, timeoutMs: 1000, file: undefined }));
    assert.equal(row.reason, "unknown-orchestration-owner");
    assert.equal(readFileSync(marker, "utf8"), "started");
  });
const schema = JSON.parse(
  readFileSync(join(import.meta.dirname, "ownership.v1.schema.json"), "utf8"),
) as object;
const validateShape = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);
const unresolved = { forge: pr.forge, repo: pr.repo, id: pr.id };

void test("WL-active-orchestration-owner protects a fork by detached HEAD or branch name", async () => {
  const envelope = { ...snapshot, claims: [{ ...active, pr: unresolved }] };
  assert.equal(validateShape(envelope), true);
  writeFileSync(config, JSON.stringify(policy));
  writeFileSync(file, JSON.stringify(envelope));
  let time = now;
  let calls = 0;
  const forge = github(
    policy.repo,
    100,
    500,
    () => time,
    async () => {
      calls++;
      return JSON.stringify({
        data: {
          repository: {
            p7: {
              number: 7,
              headRefName: "topic",
              headRefOid: head,
              isCrossRepository: true,
              state: "CLOSED",
            },
          },
        },
      });
    },
  );
  const pass = await ownershipPass({ ...options, forge, now: () => time }, head.length);
  assert.equal(pass.mode, "snapshot");
  const [entry] = registrations(await cachedGit(repo, ["worktree", "list", "--porcelain", "-z"]));
  assert.ok(entry);
  const check = (branch: string | null, head: string) =>
    pass.check({ entry: { ...entry, branch, head }, admin: undefined, target: undefined });
  const differentHead = (head[0] === "a" ? "b" : "a").repeat(head.length);
  assert.equal(check(null, head), "active");
  assert.equal(check("topic", differentHead), "active");
  assert.equal(check("unrelated", differentHead), "clear");
  time += 500;
  assert.equal(check("unrelated", differentHead), "unknown");
  assert.equal(calls, 1);
  writeFileSync(file, JSON.stringify({ ...envelope, claims: [{ ...active, pr }] }));
  assert.equal((await ownershipPass({ ...options, forge }, head.length)).mode, "snapshot");
  assert.equal(calls, 1);
});

void test(
  unknown + "an unresolvable PR identifies the affected claim and recovery step",
  async () => {
    writeFileSync(config, JSON.stringify(policy));
    const forge = github(
      policy.repo,
      100,
      500,
      () => now,
      async () =>
        JSON.stringify({
          data: {
            repository: {
              p7: {
                number: 7,
                headRefName: "topic",
                headRefOid: head,
                isCrossRepository: false,
                state: "OPEN",
              },
              p42: null,
            },
          },
          errors: [{ type: "NOT_FOUND", path: ["repository", "p42"] }],
        }),
    );
    for (const [claimForge, action] of [
      ["github", /gh pr view 42 --repo .*github\.com\/org\/project/u],
      ["other-forge", /Set its full head_sha in the ownership producer/u],
    ] as const) {
      writeFileSync(
        file,
        JSON.stringify({
          ...snapshot,
          claims: [
            { ...active, pr: unresolved },
            { ...active, owner_ref: "task-42", pr: { ...unresolved, forge: claimForge, id: 42 } },
          ],
        }),
      );
      const pass = await ownershipPass({ ...options, forge }, head.length);
      assert.equal(pass.mode, "unknown");
      assert.match(pass.next, /PR #42 .*owner_ref task-42/u);
      assert.match(pass.next, action);
      const [entry] = registrations(
        await cachedGit(repo, ["worktree", "list", "--porcelain", "-z"]),
      );
      assert.ok(entry);
      assert.equal(pass.check({ entry, admin: undefined, target: undefined }), "unknown");
    }
  },
);

const goodSource = { id: "plan-store", status: "ok" };
for (const [name, valid, change] of [
  ["valid envelope", true, {}],
  ["newline owner_ref", false, { claims: [{ ...active, branch, owner_ref: "bad\nref" }] }],
  [
    "leap day",
    true,
    { observed_at: "2024-02-29T12:00:00.000Z", valid_until: "2024-02-29T12:00:01.000Z" },
  ],
  [
    "duplicate with extra field",
    false,
    { sources: [...sources, { ...goodSource, detail: "other" }] },
  ],
  [
    "extra source field",
    false,
    { sources: [...sources.slice(1), { ...goodSource, detail: "other" }] },
  ],
  ["BOM-only source", false, { sources: [...sources, { id: "\uFEFF", status: "ok" }] }],
  ["February 30", false, { observed_at: "2026-02-30T12:00:00.000Z" }],
  ["nonleap century", false, { observed_at: "1900-02-29T12:00:00.000Z" }],
  ["newline timestamp", false, { observed_at: stamp(0) + "\n" }],
  ["leap second", false, { observed_at: "2016-12-31T23:59:60.000Z" }],
  ["canonical path", true, { claims: [{ ...active, path: topic }] }],
  ["newline path", false, { claims: [{ ...active, path: topic + "\n" }] }],
  ["newline branch", false, { claims: [{ ...active, branch: branch + "\n" }] }],
  ["nested branch", true, { claims: [{ ...active, branch: "refs/heads/team/task" }] }],
  ["valid PR", true, { claims: [{ ...active, pr }] }],
  ["missing forge", false, { claims: [{ ...active, pr: { ...pr, forge: undefined } }] }],
  ["newline SHA", false, { claims: [{ ...active, pr: { ...pr, head_sha: head + "\n" } }] }],
  ["unsafe integer", false, { claims: [{ ...active, pr: { ...pr, id: 2 ** 60 } }] }],
  ["unclaimed clear", true, { unclaimed: "clear" }],
  ["unclaimed unknown", true, { unclaimed: "unknown" }],
  ["unclaimed active", false, { unclaimed: "active" }],
  ["unclaimed null", false, { unclaimed: null }],
  ["unclaimed empty", false, { unclaimed: "" }],
  ["unclaimed number", false, { unclaimed: 123 }],
  [
    "require_clear_pin true with pinned clear",
    true,
    {
      require_clear_pin: true,
      claims: [
        {
          ...active,
          state: "clear",
          path: topic,
          checkout_pin: {
            target: { dev: "1", ino: "2", birthtime_ns: "3" },
            git_file: { dev: "1", ino: "4", birthtime_ns: "5" },
          },
        },
      ],
    },
  ],
  [
    "require_clear_pin false with unpinned clear",
    true,
    {
      require_clear_pin: false,
      claims: [{ ...active, state: "clear", path: topic }],
    },
  ],
  [
    "require_clear_pin true with unpinned clear",
    false,
    {
      require_clear_pin: true,
      claims: [{ ...active, state: "clear", path: topic }],
    },
  ],
  [
    "require_clear_pin true with active branch",
    true,
    {
      require_clear_pin: true,
      claims: [{ ...active, branch }],
    },
  ],
  ["require_clear_pin string", false, { require_clear_pin: "true" }],
  ["require_clear_pin null", false, { require_clear_pin: null }],
  [
    "checkout_pin path with target and git_file",
    true,
    {
      claims: [
        {
          ...active,
          path: topic,
          checkout_pin: {
            target: { dev: "0", ino: "0", birthtime_ns: "1" },
            git_file: { dev: "1", ino: "4", birthtime_ns: "5" },
          },
        },
      ],
    },
  ],
  [
    "checkout_pin path with optional admin",
    true,
    {
      claims: [
        {
          ...active,
          path: topic,
          checkout_pin: {
            target: { dev: "1", ino: "2", birthtime_ns: "3" },
            git_file: { dev: "1", ino: "4", birthtime_ns: "5" },
            admin: { dev: "1", ino: "6", birthtime_ns: "7" },
          },
        },
      ],
    },
  ],
  [
    "checkout_pin path missing git_file",
    false,
    {
      claims: [
        {
          ...active,
          path: topic,
          checkout_pin: { target: { dev: "1", ino: "2", birthtime_ns: "3" } },
        },
      ],
    },
  ],
  [
    "checkout_pin path missing target",
    false,
    {
      claims: [
        {
          ...active,
          path: topic,
          checkout_pin: { git_file: { dev: "1", ino: "4", birthtime_ns: "5" } },
        },
      ],
    },
  ],
  [
    "checkout_pin admin_dir with admin",
    true,
    {
      claims: [
        {
          ...active,
          admin_dir: admin(topic),
          checkout_pin: { admin: { dev: "1", ino: "6", birthtime_ns: "7" } },
        },
      ],
    },
  ],
  [
    "checkout_pin admin_dir with optional target and git_file",
    true,
    {
      claims: [
        {
          ...active,
          admin_dir: admin(topic),
          checkout_pin: {
            admin: { dev: "1", ino: "6", birthtime_ns: "7" },
            target: { dev: "1", ino: "2", birthtime_ns: "3" },
            git_file: { dev: "1", ino: "4", birthtime_ns: "5" },
          },
        },
      ],
    },
  ],
  [
    "checkout_pin admin_dir missing admin",
    false,
    {
      claims: [
        {
          ...active,
          admin_dir: admin(topic),
          checkout_pin: {
            target: { dev: "1", ino: "2", birthtime_ns: "3" },
            git_file: { dev: "1", ino: "4", birthtime_ns: "5" },
          },
        },
      ],
    },
  ],
  [
    "checkout_pin rejected on branch",
    false,
    {
      claims: [
        {
          ...active,
          branch,
          checkout_pin: {
            target: { dev: "1", ino: "2", birthtime_ns: "3" },
            git_file: { dev: "1", ino: "4", birthtime_ns: "5" },
          },
        },
      ],
    },
  ],
  [
    "checkout_pin rejected on pr",
    false,
    {
      claims: [
        {
          ...active,
          pr,
          checkout_pin: {
            target: { dev: "1", ino: "2", birthtime_ns: "3" },
            git_file: { dev: "1", ino: "4", birthtime_ns: "5" },
          },
        },
      ],
    },
  ],
  [
    "checkout_pin rejects zero birthtime_ns",
    false,
    {
      claims: [
        {
          ...active,
          path: topic,
          checkout_pin: {
            target: { dev: "1", ino: "2", birthtime_ns: "0" },
            git_file: { dev: "1", ino: "4", birthtime_ns: "5" },
          },
        },
      ],
    },
  ],
  [
    "checkout_pin rejects extra checkout_pin key",
    false,
    {
      claims: [
        {
          ...active,
          path: topic,
          checkout_pin: {
            target: { dev: "1", ino: "2", birthtime_ns: "3" },
            git_file: { dev: "1", ino: "4", birthtime_ns: "5" },
            extra: { dev: "1", ino: "6", birthtime_ns: "7" },
          },
        },
      ],
    },
  ],
  [
    "checkout_pin rejects extra inode_pin key",
    false,
    {
      claims: [
        {
          ...active,
          path: topic,
          checkout_pin: {
            target: { dev: "1", ino: "2", birthtime_ns: "3", extra: "4" },
            git_file: { dev: "1", ino: "4", birthtime_ns: "5" },
          },
        },
      ],
    },
  ],
  [
    "checkout_pin rejects leading zero dev",
    false,
    {
      claims: [
        {
          ...active,
          path: topic,
          checkout_pin: {
            target: { dev: "01", ino: "2", birthtime_ns: "3" },
            git_file: { dev: "1", ino: "4", birthtime_ns: "5" },
          },
        },
      ],
    },
  ],
  ["unknown root key", false, { notes: "x" }],
  ["root schema key", false, { schema: 1 }],
  ["unknown PR key", false, { claims: [{ ...active, pr: { ...pr, url: "x" } }] }],
  ["closed-world clear branch", true, { claims: [{ ...active, state: "clear", branch }] }],
  [
    "closed-world clear PR",
    true,
    { unclaimed: "clear", claims: [{ ...active, state: "clear", pr }] },
  ],
  [
    "open-world clear path",
    true,
    { unclaimed: "unknown", claims: [{ ...active, state: "clear", path: topic }] },
  ],
  [
    "open-world clear admin_dir",
    true,
    { unclaimed: "unknown", claims: [{ ...active, state: "clear", admin_dir: admin(topic) }] },
  ],
  [
    "open-world clear branch",
    false,
    { unclaimed: "unknown", claims: [{ ...active, state: "clear", branch }] },
  ],
  [
    "open-world clear PR",
    false,
    { unclaimed: "unknown", claims: [{ ...active, state: "clear", pr }] },
  ],
  ["open-world active branch", true, { unclaimed: "unknown", claims: [{ ...active, branch }] }],
  ...[
    "/bad",
    "bad/",
    "a//b",
    "a..b",
    "bad.",
    "x/.hidden",
    "x.lock/y",
    "a@{b",
    "a b",
    "a:b",
    "a?b",
    "a[b",
    "a*b",
    "a^b",
    "a~b",
    "a\\b",
    "a\u007fb",
  ].map(
    (name) =>
      [
        "invalid ref " + JSON.stringify(name),
        false,
        { claims: [{ ...active, branch: "refs/heads/" + name }] },
      ] as const,
  ),
] as const)
  void test(unknown + "schema parity " + name, async () => {
    const envelope = JSON.parse(JSON.stringify({ ...snapshot, ...change })) as typeof snapshot;
    const row = candidate(await inspect(envelope, { now: () => Date.parse(envelope.observed_at) }));
    assert.equal(validateShape(envelope), valid, "schema");
    assert.equal(row.ownership === "snapshot", valid, "consumer");
  });

const unattributed = query + " # unclaimed=unknown; attribute checkout or wait for idle";
const clear = { ...active, state: "clear" };
for (const [name, claims, reason, next] of [
  ["no claim", [], "unknown-orchestration-owner", unattributed],
  ["exact clear path", [{ ...clear, path: topic }], "inspection-incomplete", undefined],
  [
    "exact clear admin_dir",
    [{ ...clear, admin_dir: admin(topic) }],
    "inspection-incomplete",
    undefined,
  ],
  ["nested clear path", [{ ...clear, path: sub }], "unknown-orchestration-owner", unattributed],
  ["nested active path", [{ ...active, path: sub }], "active-orchestration-owner", query],
  [
    "active and clear",
    [
      { ...active, path: topic },
      { ...clear, path: topic },
    ],
    "unknown-orchestration-owner",
    query,
  ],
  [
    "clear, active branch, clear",
    [
      { ...clear, path: topic },
      { ...active, branch },
      { ...clear, admin_dir: admin(topic) },
    ],
    "unknown-orchestration-owner",
    query,
  ],
] as const)
  void test(unknown + "open world " + name, async () => {
    const row = candidate(await inspect({ unclaimed: "unknown", claims }));
    assert.equal(row.reason, reason);
    assert.equal(row.ownership, "snapshot");
    if (next !== undefined) assert.equal(row.next, next);
    assert.doesNotMatch(row.next, /--ownership none/u);
  });
void test(unknown + "open world needs admin identity and freshness", async () => {
  await inspect({
    unclaimed: "unknown",
    claims: [
      { ...clear, path: topic },
      { ...clear, admin_dir: admin(detached) },
    ],
  });
  let time = now;
  const pass = await ownershipPass({ ...options, now: () => time }, head.length);
  const [entry] = registrations(await inspectGit(repo, ["worktree", "list", "--porcelain", "-z"]));
  assert.ok(entry);
  assert.equal(pass.check({ entry, target: topic, admin: undefined }), "unknown");
  assert.equal(pass.check({ entry, target: topic, admin: admin(topic) }), "clear");
  time = now + 1000;
  assert.deepEqual(pass.inspect({ entry, target: topic, admin: admin(topic) }), {
    state: "unknown",
    next: query,
  });
});
void test(unknown + "invalid policy points to the configuration", async () => {
  assert.equal(candidate(await inspect({}, {}, { maxAgeMs: 0 })).next, "cat " + shellQuote(config));
});
void test(unknown + "admin claim without verified admin identity", async () => {
  await inspect({ claims: [{ ...active, admin_dir: admin(topic) }] });
  const pass = await ownershipPass(options, head.length);
  const [entry] = registrations(await inspectGit(repo, ["worktree", "list", "--porcelain", "-z"]));
  assert.ok(entry);
  assert.equal(pass.check({ entry, target: topic, admin: undefined }), "unknown");
});

void test(unknown + "checkout_pin bidirectional truth table and fail-closed pins", async () => {
  const g1 = {
    target: { dev: "10", ino: "100", birthtimeNs: "1000" },
    gitFile: { dev: "10", ino: "101", birthtimeNs: "1001" },
    admin: { dev: "10", ino: "102", birthtimeNs: "1002" },
  };
  const g2 = {
    target: { dev: "10", ino: "200", birthtimeNs: "2000" },
    gitFile: { dev: "10", ino: "201", birthtimeNs: "2001" },
    admin: { dev: "10", ino: "202", birthtimeNs: "2002" },
  };
  const emptyDirReuse = {
    target: g1.target,
    gitFile: g2.gitFile,
    admin: g2.admin,
  };
  const pinJson = (p: typeof g1) => ({
    target: { dev: p.target.dev, ino: p.target.ino, birthtime_ns: p.target.birthtimeNs },
    git_file: { dev: p.gitFile.dev, ino: p.gitFile.ino, birthtime_ns: p.gitFile.birthtimeNs },
  });
  const adminPinJson = (p: typeof g1) => ({
    admin: { dev: p.admin.dev, ino: p.admin.ino, birthtime_ns: p.admin.birthtimeNs },
  });
  const [entry] = registrations(await inspectGit(repo, ["worktree", "list", "--porcelain", "-z"]));
  assert.ok(entry);
  const runCase = async (
    unclaimed: "clear" | "unknown",
    claims: object[],
    pins?: {
      target: { dev: string; ino: string; birthtimeNs: string };
      gitFile: { dev: string; ino: string; birthtimeNs: string };
      admin: { dev: string; ino: string; birthtimeNs: string };
    },
    recoverPins?: {
      targetPin: { dev: string; ino: string; birthtimeNs: string };
      gitFilePin?: { dev: string; ino: string; birthtimeNs: string } | undefined;
    },
  ) => {
    writeFileSync(config, JSON.stringify(policy));
    writeFileSync(file, JSON.stringify({ ...snapshot, unclaimed, claims }));
    const pass = await ownershipPass(options, head.length);
    assert.equal(pass.mode, "snapshot");
    return pass.inspect({ entry, target: topic, admin: admin(topic), pins, ...recoverPins });
  };
  const mismatchClear = query + " # checkout_pin mismatch; attribute live checkout generation";
  const mismatchOther = query + " # checkout_pin mismatch; verify checkout generation";

  // Matching pinned clear passes.
  assert.deepEqual(
    await runCase("unknown", [{ ...clear, path: topic, checkout_pin: pinJson(g2) }], g2),
    { state: "clear", next: query },
  );
  // G1 clear vs live G2 fails closed under both unclaimed=unknown and unclaimed=clear.
  for (const unclaimed of ["unknown", "clear"] as const) {
    assert.deepEqual(
      await runCase(unclaimed, [{ ...clear, path: topic, checkout_pin: pinJson(g1) }], g2),
      { state: "unknown", next: mismatchClear },
    );
    // Reverse direction: G2 clear vs restored live G1.
    assert.deepEqual(
      await runCase(unclaimed, [{ ...clear, path: topic, checkout_pin: pinJson(g2) }], g1),
      { state: "unknown", next: mismatchClear },
    );
  }
  // Empty directory reuse (same target inode, renewed .git file).
  assert.deepEqual(
    await runCase("unknown", [{ ...clear, path: topic, checkout_pin: pinJson(g1) }], emptyDirReuse),
    { state: "unknown", next: mismatchClear },
  );
  // Stale clear(G1) + matching clear(G2) clears G2.
  assert.deepEqual(
    await runCase(
      "unknown",
      [
        { ...clear, path: topic, checkout_pin: pinJson(g1) },
        { ...clear, owner_ref: "new", path: topic, checkout_pin: pinJson(g2) },
      ],
      g2,
    ),
    { state: "clear", next: query },
  );
  // Stale clear(G1) + unpinned clear stays unknown.
  assert.deepEqual(
    await runCase(
      "unknown",
      [
        { ...clear, path: topic, checkout_pin: pinJson(g1) },
        { ...clear, owner_ref: "legacy", path: topic },
      ],
      g2,
    ),
    { state: "unknown", next: mismatchClear },
  );
  // Stale clear(G1) + matching clear(G2) + unpinned clear stays unknown.
  assert.deepEqual(
    await runCase(
      "unknown",
      [
        { ...clear, path: topic, checkout_pin: pinJson(g1) },
        { ...clear, owner_ref: "new", path: topic, checkout_pin: pinJson(g2) },
        { ...clear, owner_ref: "legacy", path: topic },
      ],
      g2,
    ),
    { state: "unknown", next: mismatchClear },
  );
  // Mismatched active or unknown pin always yields unknown.
  for (const st of ["active", "unknown"] as const) {
    assert.deepEqual(
      await runCase(
        "unknown",
        [
          { ...active, state: st, path: topic, checkout_pin: pinJson(g1) },
          { ...clear, owner_ref: "new", path: topic, checkout_pin: pinJson(g2) },
        ],
        g2,
      ),
      { state: "unknown", next: mismatchOther },
    );
    assert.deepEqual(
      await runCase(
        "clear",
        [{ ...active, state: st, path: topic, checkout_pin: pinJson(g1) }],
        g2,
      ),
      { state: "unknown", next: mismatchOther },
    );
  }
  // Pinned path claim matches exact root only, never a descendant.
  assert.deepEqual(
    await runCase("unknown", [{ ...active, path: sub, checkout_pin: pinJson(g1) }], g2),
    { state: "unknown", next: unattributed },
  );
  // Missing live pins or zero birthtimeNs fails closed.
  assert.deepEqual(
    await runCase("unknown", [{ ...clear, path: topic, checkout_pin: pinJson(g1) }], undefined),
    { state: "unknown", next: query },
  );
  assert.deepEqual(
    await runCase("unknown", [{ ...clear, path: topic, checkout_pin: pinJson(g1) }], {
      ...g1,
      gitFile: { ...g1.gitFile, birthtimeNs: "0" },
    }),
    { state: "unknown", next: query },
  );
  // Recover mode: path pin passes without admin; admin pin fails closed without admin.
  assert.deepEqual(
    await runCase("unknown", [{ ...clear, path: topic, checkout_pin: pinJson(g1) }], undefined, {
      targetPin: g1.target,
      gitFilePin: g1.gitFile,
    }),
    { state: "clear", next: query },
  );
  assert.deepEqual(
    await runCase(
      "unknown",
      [{ ...clear, admin_dir: admin(topic), checkout_pin: adminPinJson(g1) }],
      undefined,
      { targetPin: g1.target, gitFilePin: g1.gitFile },
    ),
    { state: "unknown", next: query },
  );
});
void test(unknown + "producer ignores inherited Git environment", async () => {
  const previous = process.env.GIT_DIR;
  try {
    process.env.GIT_DIR = "/unrelated";
    const command = [
      process.execPath,
      "-e",
      "if(!process.env.GIT_DIR && process.env.GIT_OPTIONAL_LOCKS==='0') process.stdout.write(require('node:fs').readFileSync(process.argv[1]))",
      file,
    ];
    assert.equal(
      candidate(
        await inspect({}, {}, { file: undefined, command, timeoutMs: 5000 }, undefined, false),
      ).reason,
      "inspection-incomplete",
    );
  } finally {
    if (previous === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previous;
  }
});

const leader = process.pid === 2149 ? "2148" : "2149";
const task = "/proc/" + leader + "/task/";
const worker = task + "2150";
async function threadView(cwd: string, fd: string, exited = false, unreadable = "") {
  const check = (path: string) => {
    if (path === unreadable) throw Object.assign(new Error(), { code: "EACCES" });
    if (exited && path === task + leader + "/cwd")
      throw Object.assign(new Error(), { code: "ENOENT" });
  };
  const fs = {
    read: (path: string) => {
      check(path);
      if (path.endsWith("status")) return "NSpid:\t" + process.pid;
      if (path.endsWith("/stat")) return "1 (w) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n";
      if (path.endsWith("/maps")) return "";
      return (
        "10 1 8:1 / / rw - ext4 disk rw\n52 10 0:25 / /proc rw - proc proc rw\n" +
        (path.startsWith(task) ? "61 10 8:1 " + topic + " /workspace rw - ext4 disk rw\n" : "")
      );
    },
    list: (path: string) => {
      check(path);
      if (path === "/proc") return ["1", String(process.pid), leader];
      if (path + "/" === task) return [leader, "2150"];
      if (path === "/proc/1/task") return ["1"];
      return path === worker + "/fd" || (!exited && path === task + leader + "/fd") ? ["9"] : [];
    },
    link: (path: string) => {
      check(path);
      if (path.endsWith("ns/pid")) return "pid:[4026531836]";
      if (path.endsWith("/ns/mnt")) return path.startsWith(task) ? "mnt:[2]" : "mnt:[1]";
      if (path.endsWith("/fd/9")) return fd;
      return path === worker + "/cwd" ? cwd : "/";
    },
    // A worker in another directory has another identity, and procfs applies
    // the same access check to stat and readlink.
    stat: (path: string) => {
      check(path);
      return { dev: 1n, ino: cwd !== "/" && (path === worker + "/cwd" || path === cwd) ? 2n : 1n };
    },
  };
  const processes = () => linuxPaths(fs);
  return candidate(await inspectStatic({ processes })).reason;
}
void suite("simulated thread views", { concurrency: fixtureConcurrency }, () => {
  void test(busy + "complete idle thread view passes", async () =>
    assert.equal(await threadView("/", "/"), "inspection-incomplete"),
  );
  void test(busy + "mount namespace remaps cwd under a checkout", async () =>
    assert.equal(await threadView("/workspace/sub", "/"), "checkout-process"),
  );
  void test(busy + "mount namespace remaps an open descriptor", async () =>
    assert.equal(await threadView("/", "/workspace/.git"), "checkout-process"),
  );
  void test(busy + "CLONE_FS worker cwd differs from leader", async () =>
    assert.equal(await threadView(sub, "/"), "checkout-process"),
  );
  void test(busy + "pthread_exit leaves a worker holding an fd", async () =>
    assert.equal(await threadView("/", join(topic, ".git"), true), "checkout-process"),
  );
  void test(busy + "unreadable worker fails closed", async () =>
    assert.equal(await threadView("/", "/", false, worker + "/cwd"), "unknown-checkout-process"),
  );
  void test(busy + "unreadable namespace ancestor fails closed", async () =>
    assert.equal(
      await threadView("/workspace/sub", "/", false, task + leader + "/mountinfo"),
      "unknown-checkout-process",
    ),
  );
});
void test(
  busy + "real private bind mount",
  { skip: process.platform !== "linux" || process.getuid?.() !== 0 },
  async (t) => {
    // capability: The Linux kernel must permit a private bwrap mount namespace.
    if (childProcess.spawnSync("bwrap", ["--ro-bind", "/", "/", "true"]).status !== 0) {
      t.skip("Private bind mount unavailable");
      return;
    }
    const child = spawn(
      "bwrap",
      [
        "--die-with-parent",
        "--ro-bind",
        "/",
        "/",
        "--tmpfs",
        "/mnt",
        "--ro-bind",
        topic,
        "/mnt/work",
        "--chdir",
        "/mnt/work/sub",
        process.execPath,
        "-e",
        "console.log(process.cwd());process.stdin.resume()",
      ],
      { cwd: repo },
    );
    t.after(() => {
      child.stdin.end();
    });
    const ready = await new Promise<boolean>((resolve) => {
      child.once("error", () => resolve(false));
      child.once("exit", () => resolve(false));
      child.stdout.once("data", () => resolve(true));
    });
    if (!ready) {
      assert.fail("The privileged bind mount fixture did not start");
    }
    assert.equal(
      candidate(await inspect({}, { processes: undefined }, {}, undefined, false)).reason,
      "checkout-process",
    );
  },
);

interface MountFixture {
  mount?: string;
  shared?: boolean;
  cwd?: string;
  exe?: string;
  fds?: readonly string[];
  taskError?: string;
}

// Simulate an otherwise idle host. Use the real Git registration as the candidate.
async function mountReason({
  mount = "",
  shared = false,
  cwd = "/",
  exe = "/usr/bin/example",
  fds = [],
  taskError,
}: MountFixture) {
  const table = "10 1 8:1 / / rw - ext4 /dev/root rw\n52 10 0:25 / /proc rw - proc proc rw\n";
  const processDir = "/proc/" + leader;
  const belongs = (path: string) => path.startsWith(processDir + "/");
  const missing = (code: string): never => {
    throw Object.assign(new Error(code), { code });
  };
  const fs = {
    read(path: string) {
      if (path.endsWith("/status")) return "NSpid:\t" + process.pid;
      if (path.endsWith("/stat")) return "1 (w) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n";
      if (path.endsWith("/mountinfo")) return table + (shared || belongs(path) ? mount : "");
      return missing("ENOENT");
    },
    list(path: string) {
      if (path === "/proc") return ["1", String(process.pid), leader];
      if (path === "/proc/1/task") return ["1"];
      if (path === processDir + "/task")
        return taskError === undefined ? [leader] : missing(taskError);
      if (path.endsWith("/fd")) return belongs(path) ? fds.map((_, index) => String(index)) : [];
      return missing("ENOENT");
    },
    link(path: string) {
      if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
      if (path.endsWith("/ns/mnt")) return shared || !belongs(path) ? "mnt:[1]" : "mnt:[2]";
      if (path.endsWith("/root")) return "/";
      if (path.endsWith("/cwd")) return belongs(path) ? cwd : "/";
      if (path.endsWith("/exe")) return belongs(path) ? exe : "/usr/bin/init";
      if (path.includes("/fd/")) return fds[Number(path.split("/").at(-1))] ?? missing("ENOENT");
      return missing("ENOENT");
    },
    stat(path: string) {
      if (path.endsWith(" (deleted)") || path.includes("/dmabuf:")) return missing("ENOENT");
      // The bind exposes only sub, so no ancestor has the checkout root's inode.
      return { dev: 1n, ino: 1n };
    },
  };
  return candidate(await inspectStatic({ ownership: "none", processes: () => linuxPaths(fs) }))
    .reason;
}
const bindSub = "61 10 8:1 " + sub + " /app rw - ext4 /dev/root rw\n";
void suite("simulated mount references", { concurrency: fixtureConcurrency }, () => {
  for (const [name, settings] of [
    ["subdirectory bind cwd", { mount: bindSub, cwd: "/app" }],
    ["subdirectory bind fd only", { mount: bindSub, fds: ["/app/file"] }],
    [
      "overlay lowerdir checkout",
      {
        mount:
          "62 10 0:51 / /app rw - overlay overlay rw,lowerdir=/base:" +
          topic +
          ",upperdir=/upper,workdir=/work\n",
        cwd: "/app/sub",
      },
    ],
    ["same-namespace subdirectory bind", { mount: bindSub, shared: true, cwd: "/app" }],
    ["deleted open file in checkout", { fds: [join(sub, "gone") + " (deleted)"] }],
    ["running executable only", { exe: join(topic, "bin", "worker") }],
  ] as const)
    void test(busy + name, async () =>
      assert.equal(await mountReason(settings), "checkout-process"),
    );
});
const pseudoFiles = [
  "/memfd:systemd-udevd (deleted)",
  "anon_inode:[eventpoll]",
  "/dmabuf:123",
  "socket:[55]",
  "pipe:[42]",
];
void suite("simulated descriptors", { concurrency: fixtureConcurrency }, () => {
  void test(busy + "non-path descriptors on an idle host", async () =>
    assert.equal(await mountReason({ fds: pseudoFiles }), "inspection-incomplete"),
  );
  for (const fd of pseudoFiles)
    void test(busy + "non-path descriptor " + fd, async () =>
      assert.equal(await mountReason({ fds: [fd] }), "inspection-incomplete"),
    );
  void test(busy + "vanished process", async () =>
    assert.equal(await mountReason({ taskError: "ENOENT" }), "inspection-incomplete"),
  );
  void test(busy + "unreadable task list", async () =>
    assert.equal(await mountReason({ taskError: "EACCES" }), "unknown-checkout-process"),
  );
});

const used = "checkout-process",
  uncertain = "unknown-checkout-process",
  idle = "inspection-incomplete";
const ordinary = "10 1 8:1 / / rw - ext4 /dev/root rw\n";
const nfs = "11 1 0:43 / / rw - nfs4 server:/export rw\n";
const overlay = (opts: string) => "62 10 0:51 / /app rw - overlay overlay rw," + opts + "\n";
interface DesignFixture extends MountFixture {
  own?: string;
  foreign?: string;
  root?: string;
  worker?: string;
  dead?: boolean;
  maps?: string;
  fault?: string;
  mismatch?: string;
  transient?: boolean;
  otherDevice?: boolean;
  churn?: boolean;
  nsFault?: boolean;
  namespaceDenied?: boolean;
  rootDenied?: boolean;
  vanished?: boolean;
  user?: string;
  name?: string;
  privateDir?: boolean;
  mountOptions?: string;
  pidNamespace?: string;
}
async function design(f: DesignFixture) {
  const base = "/proc/" + leader;
  const procMount = "52 10 0:25 / /proc rw - proc proc " + (f.mountOptions ?? "rw") + "\n";
  const own = (f.own ?? ordinary) + procMount + (f.shared === true ? (f.mount ?? "") : "");
  const other = (f.foreign ?? ordinary) + (f.mount ?? "");
  const fail = (code: string): never => {
    throw Object.assign(new Error(code), { code });
  };
  let reads = 0,
    misses = 0;
  const fs = {
    read(path: string) {
      if (path.endsWith("/status"))
        return (
          "Name:\t" +
          (f.name ?? "worker") +
          (path.startsWith(base) && f.user === "" ? "" : "\nUid:\t" + (f.user ?? "1000")) +
          "\nNSpid:\t" +
          process.pid
        );
      if (path.endsWith("/stat")) return "1 (w) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n";
      if (path.endsWith("/maps"))
        return path.startsWith(base) ? (f.fault === "maps" ? fail("EACCES") : (f.maps ?? "")) : "";
      if (path.endsWith("/mountinfo")) {
        if (path.startsWith(base)) {
          if (f.dead === true && path.startsWith(task + leader + "/")) return fail("EINVAL");
          if (f.nsFault === true) return fail("EACCES");
          return other;
        }
        return (
          own +
          (f.churn === true ? "72 10 8:1 /unrelated /mnt/" + ++reads + " rw - ext4 disk rw\n" : "")
        );
      }
      return fail("ENOENT");
    },
    list(path: string) {
      if (path === "/proc") return ["1", String(process.pid), leader];
      if (path === "/proc/1/task") return ["1"];
      if (path === base + "/task")
        return f.taskError !== undefined
          ? fail(f.taskError)
          : f.worker !== undefined
            ? [leader, "2150"]
            : [leader];
      if (path.endsWith("/fd"))
        return path.startsWith(base) ? (f.fds ?? []).map((_, i) => String(i)) : [];
      return fail("ENOENT");
    },
    link(path: string) {
      if (path.endsWith("/ns/pid")) return f.pidNamespace ?? "pid:[4026531836]";
      if (f.namespaceDenied === true && path.startsWith(base) && path.endsWith("/ns/mnt"))
        return fail("EACCES");
      if (path.endsWith("/ns/mnt"))
        return path.startsWith(base) && f.shared !== true ? "mnt:[2]" : "mnt:[1]";
      if (!path.startsWith(base)) return "/";
      if (path.endsWith("/root")) return f.rootDenied === true ? fail("EACCES") : (f.root ?? "/");
      if (path.endsWith("/cwd")) {
        if (f.vanished === true || (f.dead === true && path.startsWith(task + leader + "/")))
          return fail("ENOENT");
        return path.startsWith(worker + "/") ? (f.worker ?? "/") : (f.cwd ?? "/");
      }
      if (path.endsWith("/exe")) return f.exe ?? "/bin/example";
      if (path.includes("/fd/")) return f.fds?.[Number(path.split("/").at(-1))] ?? fail("ENOENT");
      return fail("ENOENT");
    },
    stat(path: string) {
      if (f.fault === "target" && path === topic) return fail("ENOENT");
      const bad =
        path.startsWith(base) &&
        f.mismatch !== undefined &&
        path.endsWith(f.mismatch) &&
        (f.transient !== true || misses++ === 0);
      const elsewhere = f.worker !== undefined && (path === worker + "/cwd" || path === f.worker);
      return {
        dev: bad && f.otherDevice === true ? 33n : 1n,
        ino: bad ? 999n : elsewhere ? 2n : 1n,
        uid: 1000,
        mode: f.privateDir === true ? 0o700 : 0o755,
      };
    },
    uid: 1000,
    privatePath: () => f.privateDir === true,
  };
  const row = candidate(
    await inspectStatic({ ownership: "none", processes: () => linuxPaths(fs) }),
  );
  if (f.churn === true) assert.ok(reads >= 4);
  if (f.transient === true) assert.ok(misses >= 2);
  return row;
}
const bind = (source: string, point = "/app") =>
  "61 10 8:1 " + source + " " + point + " rw - ext4 disk rw\n";
const cases: [string, DesignFixture, string][] = [
  ["01 root cwd", { cwd: topic }, used],
  ["02 nested cwd", { cwd: sub }, used],
  ["03 fd only", { fds: [sub + "/file"] }, used],
  ["04 O_PATH directory", { fds: [sub] }, used],
  ["05 running binary", { exe: topic + "/bin" }, used],
  ["05 deleted binary", { exe: topic + "/bin (deleted)" }, used],
  ["06 process root", { root: sub, shared: true }, used],
  ["07 mapped library", { maps: "7f0-7ff r-xp 00000000 08:01 100   " + topic + "/lib.so\n" }, used],
  ["08 private thread cwd", { worker: sub }, used],
  ["09 dead leader", { dead: true, worker: sub, fds: [sub + "/file"] }, used],
  ["10 deleted fd", { fds: [sub + "/x (deleted)"] }, used],
  ["11 full bind", { mount: bind(topic, "/mnt/work"), cwd: "/mnt/work/sub" }, used],
  ["12 subdirectory cwd", { mount: bindSub, cwd: "/app" }, used],
  ["12 subdirectory fd", { mount: bindSub, fds: ["/app/f"] }, used],
  ["13 shared namespace", { shared: true, mount: bindSub, cwd: "/app" }, used],
  ...[
    "lowerdir=" + topic,
    "upperdir=" + sub,
    "workdir=" + sub,
    "lowerdir+=" + topic,
    "datadir+=" + sub,
    "lowerdir=/base::" + topic,
    "lowerdir=" + sub + "/a\\134:b",
    "lowerdir=" + sub + "/a\\134\\054b",
  ].map((o, index): [string, DesignFixture, string] => [
    "14 overlay " + o.split("=")[0] + " " + index,
    { mount: overlay(o), cwd: "/app" },
    used,
  ]),
  ["15 relative layer", { mount: overlay("lowerdir=relative"), cwd: "/app/sub" }, uncertain],
  ["15 unknown layer", { mount: overlay("newdir=/example"), cwd: "/app" }, uncertain],
  [
    "16 nested bind",
    {
      mount: bind(topic, "/outer") + "63 61 8:1 " + sub + " /inner rw - ext4 disk rw\n",
      cwd: "/inner",
    },
    used,
  ],
  ["17 idmapped", { mount: bindSub.replace(" - ", " idmapped - "), cwd: "/app" }, used],
  [
    "18 chroot shared namespace",
    { shared: true, root: "/jail", mount: bind(sub, "/jail/work"), cwd: "/jail/work" },
    used,
  ],
  [
    "19 inherited fd after pivot",
    { foreign: "51 0 0:10 / / rw - tmpfs tmpfs rw\n", fds: [sub + "/file"] },
    used,
  ],
  ["20 detached cwd", { mismatch: "/cwd" }, uncertain],
  ["21 detached fd", { fds: ["/file"], mismatch: "/fd/0" }, uncertain],
  [
    "22 NFS same device",
    {
      own: nfs,
      foreign: ordinary + "32 10 0:43 / /shared rw - nfs4 other:/other rw\n",
      cwd: "/shared",
    },
    uncertain,
  ],
  [
    "22 NFS same export without references",
    { own: nfs, foreign: ordinary + "32 10 0:44 / /shared rw - nfs server:/export rw\n" },
    uncertain,
  ],
  [
    "23 btrfs subvolume",
    {
      own: "11 1 8:1 /@home / rw - btrfs disk rw,subvolid=9\n",
      mount: "61 10 8:1 / /mnt/top rw - btrfs disk rw,subvolid=5\n",
      cwd: "/mnt/top/@home" + sub,
    },
    used,
  ],
  ["24 mount change after retry", { churn: true }, uncertain],
  ["25 mount table unreadable", { nsFault: true }, uncertain],
  ["26 malformed table", { mount: "bad\n" }, uncertain],
  ["27 idle", {}, idle],
  ["28 sibling", { cwd: topic + "2" }, idle],
  [
    "29 pseudo files",
    {
      fds: [
        ...pseudoFiles,
        "/SYSV00000000 (deleted)",
        "/dev/zero (deleted)",
        "/drm mm object (deleted)",
        "anon_inode:[pidfd]",
        "mnt:[5]",
      ],
    },
    idle,
  ],
  ["30 vanished ENOENT", { taskError: "ENOENT" }, idle],
  ["30 vanished ESRCH", { taskError: "ESRCH" }, idle],
  ["30 vanished task", { vanished: true }, idle],
  [
    "31 procfs identity",
    { cwd: "/proc/123/fdinfo", fds: ["/proc/123/stat"], mismatch: "/cwd", otherDevice: true },
    idle,
  ],
  ["32 chroot with external exe", { shared: true, root: "/jail", exe: "/usr/bin/daemon" }, idle],
  ["32b chroot alone in foreign namespace", { root: "/jail", exe: "/usr/bin/daemon" }, uncertain],
  ["33 unrelated overlay", { mount: overlay("lowerdir=/elsewhere"), cwd: "/app/sub" }, idle],
  ["34 root bind", { mount: bind("/", "/sandbox"), cwd: "/sandbox/tmp" }, idle],
  ["35 transient identity mismatch", { mismatch: "/cwd", transient: true }, idle],
  ["36 unreferenced dedicated mount", { mount: bindSub }, idle],
  ["37 unreferenced parent bind", { mount: bind(root) }, idle],
  ["checkout vanishes during identity check", { fault: "target", mismatch: "/cwd" }, uncertain],
  ["shifted chroot bind", { root: "/jail", mount: bindSub, cwd: "/jail/app" }, used],
  ["NFS shared at same point", { own: nfs, foreign: nfs }, uncertain],
  [
    "unreadable maps on shared path",
    { fault: "maps", user: process.getuid?.() === 2000 ? "2001" : "2000", name: "ssh-agent" },
    uncertain,
  ],
  [
    "unreadable maps with alternate bind",
    {
      fault: "maps",
      user: process.getuid?.() === 2000 ? "2001" : "2000",
      privateDir: true,
      mount: bindSub,
    },
    uncertain,
  ],
  [
    "unreadable maps with similar name",
    { fault: "maps", user: String(process.getuid?.()), name: "ssh-agent-evil" },
    uncertain,
  ],
  ["unreadable maps", { fault: "maps", user: String(process.getuid?.()) }, uncertain],
  [
    "allowlisted unreadable maps",
    { fault: "maps", name: "ssh-agent", user: String(process.getuid?.()) },
    idle,
  ],
  [
    "private path unreadable maps",
    {
      fault: "maps",
      user: process.getuid?.() === 2000 ? "2001" : "2000",
      privateDir: true,
      shared: true,
    },
    idle,
  ],
];
void suite("simulated process designs", { concurrency: fixtureConcurrency }, () => {
  for (const [name, fixture, reason] of cases)
    void test(busy + "design " + name, async () => {
      const row = await design(fixture);
      assert.equal(row.reason, reason);
      if (name.startsWith("22")) assert.match(row.next, /\/shared/u);
    });

  void test("WL-process-same-user-unreadable rejects lookalikes of an allowlisted name", async () => {
    for (const name of ["ssh-agent-evil", "evil-ssh-agent"]) {
      const row = await design({
        fault: "maps",
        name,
        user: String(process.getuid?.()),
        privateDir: true,
      });
      assert.equal(row.reason, uncertain, name);
      assert.ok(row.next.includes(name));
    }
  });

  void test("WL-process-vanished tolerates process exit and keeps on permission denial", async () => {
    assert.equal((await design({ taskError: "ENOENT" })).reason, idle);
    assert.equal(
      (await design({ fault: "maps", user: String(process.getuid?.()) })).reason,
      uncertain,
    );
  });

  void test("WL-process-unknown-owner keeps even with a private path", async () => {
    const row = await design({ fault: "maps", privateDir: true, user: "" });
    assert.equal(row.reason, uncertain);
    assert.match(row.next, /lsof/u);
  });

  void test("WL-process-other-mount-namespace translates process references", async () => {
    const mount = bindSub;
    for (const fixture of [
      { cwd: "/app" },
      { root: sub },
      { exe: "/app/bin" },
      { fds: ["/app/file"] },
      { maps: "7f0-7ff r-xp 00000000 08:01 100   /app/lib.so\n" },
    ])
      assert.equal((await design({ mount, ...fixture })).reason, used, JSON.stringify(fixture));
    assert.equal((await design({ mount: bind(topic + "2"), cwd: "/app" })).reason, idle);
  });

  void test("WL-process-partial-view keeps when procfs hides processes or uses a nested PID namespace", async () => {
    for (const options of [
      "hidepid=1",
      "hidepid=2",
      "hidepid=invisible",
      "hidepid=noaccess",
      "hidepid=ptraceable",
      "hidepid=2,gid=1000",
      "subset=pid",
    ]) {
      const row = await design({ mountOptions: "rw," + options });
      assert.equal(row.reason, uncertain, options);
      assert.match(row.next, /lsof/u);
    }
    assert.equal((await design({ pidNamespace: "pid:[4026533000]" })).reason, uncertain);
    assert.equal((await design({})).reason, idle);
  });
});

void test(busy + "failed launch preserves the deadline reason through inventory", async () => {
  const view = await processObservation()([{ target: "/invalid\0argument" }]);
  const row = candidate(await inspect({}, { processes: () => view }));
  assert.equal(row.reason, "unknown-checkout-process");
  assert.match(
    row.next,
    /Process scan failed \(elapsed=\d+ms, budget=\d+ms, procs=\d+, targets=1\)/u,
  );
});

void test(
  busy + "T9: high-churn process stress scan stays accurate in same-uid-visible and strict modes",
  { skip: process.platform !== "linux" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "scan-churn-"));
    const idleDir = join(dir, "idle");
    const busyDir = join(dir, "busy");
    mkdirSync(idleDir);
    mkdirSync(busyDir);
    const holder = spawn("/bin/sleep", ["30"], { cwd: busyDir, stdio: "ignore" });
    const churn = spawn(
      "/bin/sh",
      ["-c", "i=0; while [ $i -lt 200 ]; do /bin/true; i=$((i+1)); done"],
      { cwd: dir, stdio: "ignore" },
    );
    t.after(() => {
      holder.kill("SIGKILL");
      churn.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    });

    const scopedView = await processObservation(
      undefined,
      undefined,
      "none",
      [],
      "same-uid-visible",
    )([{ target: idleDir }, { target: busyDir }]);
    assert.equal(scopedView.failure, undefined, scopedView.failure);
    assert.equal(scopedView.partial, false, scopedView.partialReason);
    assert.ok(scopedView.match);
    assert.equal(scopedView.match(idleDir).active, false);
    assert.equal(scopedView.match(busyDir).active, true);

    const strictView = await processObservation(
      undefined,
      undefined,
      "none",
      [],
      "strict",
    )([{ target: idleDir }, { target: busyDir }]);
    assert.equal(strictView.failure, undefined, strictView.failure);
    assert.ok(strictView.match);
    assert.equal(strictView.match(busyDir).active, true);
  },
);

// The supervisor itself must exit while the descendant still holds stdout.
void test(
  busy + "superviseProcess does not wait for descendants that keep the result pipe",
  async () => {
    const source = `
    const { superviseProcess } = await import(process.argv[1]);
    const { shellProgram } = await import(new URL("./git-program.ts", process.argv[1]));
    const result = await superviseProcess(shellProgram(), ["-c", "echo done; sleep 5 &"], 300);
    if (result !== undefined) process.exitCode = 1;
  `;
    const child = childProcess.spawnSync(
      process.execPath,
      ["-e", source, new URL("./supervise-process.ts", import.meta.url).href],
      { timeout: 3000, encoding: "utf8" },
    );
    assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  },
);

void test(unknown + "producer resolution rejects cwd-dependent commands", async () => {
  assert.equal(await resolveProgram("./producer", "/bin"), undefined);
  assert.equal(await resolveProgram("sh", ":/bin"), undefined);
  assert.equal(await resolveProgram("sh", ".:/bin"), undefined);
  assert.equal(programPath(requireProgram(await resolveProgram("sh", "/bin:."))), "/bin/sh");
  assert.equal(programPath(requireProgram(await resolveProgram("/bin/sh", "."))), "/bin/sh");
});

void test(busy + "malformed scan arguments give one usage line", () => {
  for (const args of [[], ["{"], ["{}"], ["[1]"], ['[""]'], ["null", "relative"]]) {
    const run = childProcess.spawnSync(
      process.execPath,
      [join(import.meta.dirname, "../cli.ts"), "--worktree-process-scan", ...args],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 2);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /^USAGE [^\r\n]*swarmready worktree inventory[^\r\n]*\n$/u);
  }
});

void test(busy + "empty process allowlist names fail before inventory", () => {
  for (const value of ["sshd,", ",sshd", "sshd,,agent"]) {
    const run = childProcess.spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, "../cli.ts"),
        "worktree",
        "inventory",
        "--process-allowlist",
        value,
      ],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 2);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /Empty name in --process-allowlist.*--process-allowlist none/u);
  }
});

void suite("simulated namespace faults", { concurrency: fixtureConcurrency }, () => {
  for (const privateDir of [true, false])
    for (const fault of [{ namespaceDenied: true }, { nsFault: true }, { rootDenied: true }])
      for (const actor of [
        { label: "other", user: "99999" },
        { label: "allowlisted", user: String(process.getuid?.()), name: "ssh-agent" },
      ])
        void test(
          "WL-process-unknown-mount-namespace " +
            JSON.stringify({ privateDir, ...fault, ...actor }),
          async () => {
            const row = await design({
              ...fault,
              privateDir,
              user: actor.user,
              ...(actor.name === undefined ? {} : { name: actor.name }),
            });
            assert.equal(row.reason, "unknown-checkout-process");
          },
        );

  void test("WL-checkout-process nested admin mount", async () => {
    const point = join(repo, ".git/worktrees/topic/cache");
    const row = await design({ shared: true, mount: bind("/else", point) });
    assert.equal(row.reason, "nested-mount");
    assert.ok(row.next.includes(point));
  });

  void test("WL-checkout-process bind mount directly on admin (F1)", async () => {
    const point = join(repo, ".git/worktrees/topic");
    const row = await design({ shared: true, mount: bind("/else", point) });
    assert.equal(row.reason, "nested-mount");
    assert.ok(row.next.includes(point));
  });
});

void test("WL-stalled-fuse nested mount precedes tree-walk and ignored", async (t) => {
  const walks = gates
    .filter((g) => g.order === 64 || g.order === 80)
    .map((g) => t.mock.method(g, "check"));
  assert.equal(walks.length, 2);
  const row = await design({ shared: true, mount: bind("/else", sub) });
  assert.equal(row.reason, "nested-mount");
  for (const walk of walks)
    assert.ok(walk.mock.calls.every((call) => call.arguments[0].target !== topic));
});

void test("WL-gate-agreement inventory and retirement keep every gate failure", async (t) => {
  for (const gate of gates) {
    const failure = { reason: gate.reasons[0] ?? "inspection-incomplete", next: "retry" };
    const stub = t.mock.method(gate, "check", () => failure);
    const row = (await inspect()).find((r) => r.path === topic);
    const context = stub.mock.calls.find((call) => call.arguments[0]?.target === topic)
      ?.arguments[0];
    assert.ok(context);
    const keep = (await gateVerdicts([context])).get(context);
    assert.deepEqual(keep, { verdict: "keep", ...failure });
    assert.deepEqual(
      [row?.verdict, row?.reason, row?.next],
      [keep.verdict, keep.reason, keep.next],
    );
    stub.mock.restore();
    const denied = t.mock.method(gate, "check", () => {
      throw Object.assign(new Error(), { code: "EACCES" });
    });
    const unknown = (await inspect()).find((r) => r.path === topic);
    assert.equal(unknown?.reason, "inspection-incomplete");
    const deniedVerdict = (await gateVerdicts([context])).get(context);
    assert.equal(deniedVerdict?.verdict, "keep");
    assert.equal(deniedVerdict.reason, unknown.reason);
    denied.mock.restore();
    t.mock.method(gate, "check", () => undefined);
  }
});

void test("WL-gate-agreement gateVerdicts sanitizes userinfo in next (F7)", async (t) => {
  const first = gates[0];
  assert.ok(first);
  const stub = t.mock.method(first, "check", () => ({
    reason: first.reasons[0] ?? "inspection-incomplete",
    next: "git fetch https://token@localhost/repo.git",
  }));
  await inspect();
  const context = stub.mock.calls.find((call) => call.arguments[0]?.target === topic)?.arguments[0];
  assert.ok(context);
  const decision = (await gateVerdicts([context])).get(context);
  assert.deepEqual(decision, {
    verdict: "keep",
    reason: first.reasons[0] ?? "inspection-incomplete",
    next: "swarmready help worktree",
  });
  stub.mock.restore();
  t.mock.method(first, "check", () => {
    throw new Error("boom");
  });
  const thrownContext = { ...context, retry: "git fetch https://token@localhost/repo.git" };
  const thrownDecision = (await gateVerdicts([thrownContext])).get(thrownContext);
  assert.deepEqual(thrownDecision, {
    verdict: "keep",
    reason: "inspection-incomplete",
    next: "swarmready help worktree",
  });
});

void test(
  unknown + "deduplicates and batches path and admin_dir claims via outsideBatch",
  async (t) => {
    const batchRoot = join(root, "batch-paths");
    mkdirSync(batchRoot, { recursive: true });
    const extraDirs = Array.from({ length: 15 }, (_, i) => {
      const dir = join(batchRoot, "dir-" + String(i));
      mkdirSync(dir, { recursive: true });
      return dir;
    });
    const uniquePaths = [topic, sub, detached, ...extraDirs];
    const uniqueAdmins = [admin(topic), admin(detached)];
    const claims200 = Array.from({ length: 200 }, (_, i) =>
      i % 10 === 0
        ? {
            ...active,
            owner_ref: "admin-" + String(i),
            admin_dir: uniqueAdmins[Math.floor(i / 10) % uniqueAdmins.length],
          }
        : {
            ...active,
            owner_ref: "path-" + String(i),
            path: uniquePaths[i % uniquePaths.length],
          },
    );

    let realSpawns = 0;
    let pathsSpawns = 0;
    let batchedPaths: string[][] = [];
    const realSpawn = childProcess.spawn.bind(childProcess);
    t.mock.method(childProcess, "spawn", (...spawnArgs: Parameters<typeof childProcess.spawn>) => {
      const argv = spawnArgs[1];
      if (Array.isArray(argv)) {
        if (argv.includes("real")) realSpawns++;
        const pathsIdx = argv.indexOf("paths");
        if (pathsIdx !== -1) {
          pathsSpawns++;
          const payload: unknown = argv[pathsIdx + 1];
          if (typeof payload === "string") batchedPaths.push(JSON.parse(payload) as string[]);
        }
      }
      return realSpawn(...spawnArgs);
    });
    syncBuiltinESMExports();

    const witnessScopes: string[] = [];
    const witness: StallWitnessProvider = {
      probeStalled: () => Promise.resolve("clear"),
      wrapHelper: <T>(scope: string, fn: () => Promise<T>) => {
        witnessScopes.push(scope);
        return fn();
      },
      handleTimeout: () => Promise.resolve(),
      gcStaleActive: () => Promise.resolve(),
    };

    try {
      // 1. 200 claims over 20 unique paths/admin_dirs -> <= 2 batched outsideBatch("paths") calls, 0 outside("real").
      writeFileSync(config, JSON.stringify(policy));
      writeFileSync(file, JSON.stringify({ ...snapshot, claims: claims200 }));
      const pass = await ownershipPass(options, head.length, witness, repo);
      assert.equal(pass.mode, "snapshot");
      assert.equal(realSpawns, 0);
      assert.ok(pathsSpawns >= 1 && pathsSpawns <= 2, "pathsSpawns=" + String(pathsSpawns));
      assert.equal(witnessScopes.filter((s) => s === repo).length, pathsSpawns);
      assert.deepEqual(batchedPaths.flat().sort(), [...uniquePaths, ...uniqueAdmins].sort());

      // 2. Syntactic pre-validation rejects in RAM with 0 path-resolution spawns (including >64 KiB single path).
      for (const badSnapshot of [
        {
          ...snapshot,
          claims: [...claims200.slice(0, 50), { ...active, branch: "refs/heads/a..b" }],
        },
        {
          ...snapshot,
          require_clear_pin: true,
          claims: [...claims200.slice(0, 50), { ...clear, path: topic }],
        },
        {
          ...snapshot,
          claims: [{ ...active, path: "/" + "a".repeat(65535) }],
        },
      ]) {
        realSpawns = 0;
        pathsSpawns = 0;
        batchedPaths = [];
        writeFileSync(file, JSON.stringify(badSnapshot));
        const rejected = await ownershipPass(options, head.length, witness, repo);
        assert.equal(rejected.mode, "unknown");
        assert.equal(realSpawns, 0);
        assert.equal(pathsSpawns, 0);
        assert.deepEqual(batchedPaths, []);
      }

      // 3. Single non-canonical or missing path among 200 claims rejects the whole snapshot.
      for (const badPath of [topic + "/.", join(root, "missing-batch-path")]) {
        realSpawns = 0;
        pathsSpawns = 0;
        writeFileSync(
          file,
          JSON.stringify({
            ...snapshot,
            claims: [...claims200.slice(0, 199), { ...active, path: badPath }],
          }),
        );
        const rejected = await ownershipPass(options, head.length, witness, repo);
        assert.equal(rejected.mode, "unknown");
        assert.equal(realSpawns, 0);
        assert.ok(pathsSpawns >= 1 && pathsSpawns <= 2);
      }

      // 4. > 64 KiB of unique paths splits across multiple outsideBatch("paths") chunks.
      const chunkRoot = join(root, "chunk-paths");
      mkdirSync(chunkRoot, { recursive: true });
      const pad = "x".repeat(160);
      const longPaths = Array.from({ length: 400 }, (_, i) => {
        const dir = join(chunkRoot, pad + "-" + String(i));
        mkdirSync(dir, { recursive: true });
        return dir;
      });
      realSpawns = 0;
      pathsSpawns = 0;
      writeFileSync(
        file,
        JSON.stringify({
          ...snapshot,
          claims: longPaths.map((p, i) => ({ ...active, owner_ref: "c-" + String(i), path: p })),
        }),
      );
      const chunked = await ownershipPass(options, head.length, witness, repo);
      assert.equal(chunked.mode, "snapshot");
      assert.equal(realSpawns, 0);
      assert.ok(pathsSpawns >= 2, "expected chunking across >64 KiB, got " + String(pathsSpawns));
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  },
);

void test(
  owned + "indexed inspect preserves nested paths, exact clear, checkout_pin, branch, and pr",
  async () => {
    const deep = join(sub, "deep", "leaf");
    mkdirSync(deep, { recursive: true });
    const sibling = topic + "-other";
    mkdirSync(sibling, { recursive: true });
    const [entry] = registrations(await cachedGit(repo, ["worktree", "list", "--porcelain", "-z"]));
    assert.ok(entry);
    const otherHead = (head[0] === "a" ? "b" : "a").repeat(head.length);
    const g1 = {
      target: { dev: "10", ino: "100", birthtimeNs: "1000" },
      gitFile: { dev: "10", ino: "101", birthtimeNs: "1001" },
      admin: { dev: "10", ino: "102", birthtimeNs: "1002" },
    };
    const g2 = {
      target: { dev: "10", ino: "200", birthtimeNs: "2000" },
      gitFile: { dev: "10", ino: "201", birthtimeNs: "2001" },
      admin: { dev: "10", ino: "202", birthtimeNs: "2002" },
    };
    const pinJson = (p: typeof g1) => ({
      target: { dev: p.target.dev, ino: p.target.ino, birthtime_ns: p.target.birthtimeNs },
      git_file: { dev: p.gitFile.dev, ino: p.gitFile.ino, birthtime_ns: p.gitFile.birthtimeNs },
    });
    const makePass = async (
      claims: object[],
      unclaimed: "clear" | "unknown" = "unknown",
      extraOptions: object = {},
    ) => {
      writeFileSync(config, JSON.stringify(policy));
      writeFileSync(file, JSON.stringify({ ...snapshot, unclaimed, claims }));
      const pass = await ownershipPass({ ...options, ...extraOptions }, head.length);
      assert.equal(pass.mode, "snapshot");
      return pass;
    };

    // Deep nested active and unknown claims match ancestor root; sibling does not.
    for (const st of ["active", "unknown"] as const) {
      const pass = await makePass([
        { ...active, state: st, path: deep },
        { ...active, path: sibling },
      ]);
      assert.equal(
        pass.check({
          entry: { ...entry, branch: null, head: otherHead },
          target: topic,
          admin: undefined,
        }),
        st,
      );
      assert.equal(
        pass.check({
          entry: { ...entry, branch: null, head: otherHead },
          target: detached,
          admin: undefined,
        }),
        "unknown",
      );
    }

    // Nested clear never clears parent; exact root clear with matching pin clears; mismatch fails closed.
    const pinPass = await makePass([
      { ...clear, path: deep },
      { ...clear, owner_ref: "stale", path: topic, checkout_pin: pinJson(g1) },
      { ...clear, owner_ref: "live", path: topic, checkout_pin: pinJson(g2) },
    ]);
    assert.deepEqual(
      pinPass.inspect({
        entry: { ...entry, branch: null, head: otherHead },
        target: topic,
        admin: admin(topic),
        pins: g2,
      }),
      { state: "clear", next: query },
    );
    assert.deepEqual(
      pinPass.inspect({
        entry: { ...entry, branch: null, head: otherHead },
        target: topic,
        admin: admin(topic),
        pins: g1,
      }),
      { state: "clear", next: query },
    );
    const mismatchPass = await makePass([{ ...clear, path: topic, checkout_pin: pinJson(g1) }]);
    assert.deepEqual(
      mismatchPass.inspect({
        entry: { ...entry, branch: null, head: otherHead },
        target: topic,
        admin: admin(topic),
        pins: g2,
      }),
      {
        state: "unknown",
        next: query + " # checkout_pin mismatch; attribute live checkout generation",
      },
    );

    // Branch + PR (head_sha and pendingPulls) + admin_dir indexed lookups.
    const forge = github(
      policy.repo,
      100,
      500,
      () => now,
      async () =>
        JSON.stringify({
          data: {
            repository: {
              p7: {
                number: 7,
                headRefName: "pr-branch",
                headRefOid: head.toUpperCase(),
                isCrossRepository: false,
                state: "OPEN",
              },
            },
          },
        }),
    );
    const mixedPass = await makePass(
      [
        { ...active, branch: "refs/heads/feat-x" },
        { ...active, pr: { ...pr, id: "9", head_sha: head.toUpperCase() } },
        { ...active, pr: { forge: "github", repo: policy.repo, id: 7 } },
        { ...active, pr: { ...pr, repo: "other/repo", head_sha: otherHead } },
        { ...clear, admin_dir: admin(detached) },
      ],
      "clear",
      { forge },
    );
    assert.equal(
      mixedPass.check({
        entry: { ...entry, branch: "feat-x", head: otherHead },
        target: undefined,
        admin: admin(topic),
      }),
      "active",
    );
    assert.equal(
      mixedPass.check({
        entry: { ...entry, branch: "pr-branch", head: otherHead },
        target: undefined,
        admin: admin(topic),
      }),
      "active",
    );
    assert.equal(
      mixedPass.check({
        entry: { ...entry, branch: null, head },
        target: undefined,
        admin: admin(topic),
      }),
      "active",
    );
    // Foreign PR at otherHead does not match; missing admin fails closed because an admin_dir claim exists.
    assert.equal(
      mixedPass.check({
        entry: { ...entry, branch: null, head: otherHead },
        target: undefined,
        admin: admin(topic),
      }),
      "clear",
    );
    assert.equal(
      mixedPass.check({
        entry: { ...entry, branch: null, head: otherHead },
        target: undefined,
        admin: undefined,
      }),
      "unknown",
    );
  },
);
