import assert from "node:assert/strict";
import type { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { execFileSync, testGitPath } from "../test/worktree-process.ts";
import type { Context, Gate, Pass } from "./gate.ts";
import { gates } from "./gates.generated.ts";
import { gate as edits } from "./gates/edits.ts";
import { gate as identity } from "./gates/git-identity.ts";
import {
  gitProgram,
  nodeProgram,
  programPath,
  requireProgram,
  resolveProgram,
  shellProgram,
  withGitSelection,
  type GitProgram,
} from "./git-program.ts";
import {
  discoverGit,
  inspectGit,
  inspectGitInput,
  inspectRemote,
  superviseIdentity,
  transportConfig,
} from "./git.ts";
import { gateVerdicts, inventory } from "./inventory.ts";

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

void test("supervised Git omits Darwin loader variables", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "git-child-env-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previous = {
    PATH: process.env.PATH,
    DYLD_SWARMREADY_FIXTURE: process.env.DYLD_SWARMREADY_FIXTURE,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  writeFileSync(join(dir, "git"), '#!/bin/sh\nprintf "%s" "${DYLD_SWARMREADY_FIXTURE-unset}"\n', {
    mode: 0o700,
  });
  process.env.PATH = dir;
  process.env.DYLD_SWARMREADY_FIXTURE = "fixture-value";
  await withGitSelection(async () => {
    const git = requireProgram(gitProgram());
    assert.equal((await inspectGit(git, dir, ["--version"])).toString(), "unset");
    assert.equal((await inspectRemote(git, dir, ["--version"], 2000)).toString(), "unset");
  });
  assert.equal((await discoverGit(undefined, dir, dir, "registrations")).toString(), "unset");
});

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "git-selection-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const topic = join(root, "topic");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=fixture@localhost", ...args], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
  git("init", "-q", "-b", "main", repo);
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "base");
  git("-C", repo, "worktree", "add", "-q", "-b", "topic", topic);
  return { root, repo, topic, options: { repo, cwd: repo, refs: [], patterns: [] } };
}

// Only the identity and edit gates run. Both pass on a clean checkout, so a
// verdict other than pass comes from the Git handle alone.
const original = new Map<Gate, Gate["check"]>(gates.map((gate) => [gate, gate.check.bind(gate)]));
function isolate(t: TestContext) {
  for (const gate of gates)
    if (gate !== identity && gate !== edits) t.mock.method(gate, "check", () => undefined);
}

// The callback runs once, inside the inventory pass, before the edit gate.
// gateVerdicts keeps a checkout when a gate throws, so a failed assertion in
// the callback is stored and rethrown after the pass.
async function capture(
  t: TestContext,
  f: ReturnType<typeof fixture>,
  during: (context: Context) => Promise<void> = async () => {},
) {
  isolate(t);
  const check = original.get(edits);
  assert.ok(check);
  let captured: Context | undefined;
  let failure: { error: unknown } | undefined;
  const spy = t.mock.method(edits, "check", async (context: Context, pass: Pass) => {
    if (context.target === f.topic && captured === undefined) {
      captured = context;
      try {
        await during(context);
      } catch (error) {
        failure = { error };
      }
    }
    return check(context, pass);
  });
  const rows = await inventory(f.options);
  spy.mock.restore();
  if (failure !== undefined) throw failure.error;
  assert.ok(captured);
  return { context: captured, rows };
}

const shared = (globalThis as Record<symbol, AsyncLocalStorage<object> | undefined>)[
  Symbol.for("@swarm-ax/swarmready-tools/worktree/git-selection")
];

function rebind(context: Context): Context {
  const fresh: Context = { ...context, program: gitProgram() };
  fresh.git = (cwd, args, ceiling) => inspectGit(requireProgram(fresh.program), cwd, args, ceiling);
  return fresh;
}

const kept = (context: Context) => ({
  verdict: "keep",
  reason: "inspection-incomplete",
  next: context.retry,
});

// The identity gate is the first to run Git. It keeps the checkout with its own reason.
const stale = (context: Context) => ({
  verdict: "keep",
  reason: "unreadable-git-identity",
  next: context.identityNext,
});

let stashed: GitProgram | undefined;

void test("a Git handle stashed past its pass is rejected and the checkout is kept", async (t) => {
  const f = fixture(t);
  const { context } = await capture(t, f);
  await withGitSelection(() => {
    stashed = gitProgram();
  });
  const handle = requireProgram(stashed);
  assert.throws(() => programPath(handle), /current inventory pass/u);
  await assert.rejects(inspectGit(handle, f.repo, ["--version"]), /current inventory pass/u);
  assert.throws(() => programPath(requireProgram(context.program)), /current inventory pass/u);
  // A store built around the stale handle is not its pass.
  assert.ok(shared);
  assert.throws(
    () => shared.run({ program: handle }, () => programPath(handle)),
    /current inventory pass/u,
  );
  assert.deepEqual((await gateVerdicts([context])).get(context), stale(context));
  // The same checkout passes with the handle of the running pass.
  const live = await withGitSelection(async () => {
    const fresh = rebind(context);
    return (await gateVerdicts([fresh])).get(fresh);
  });
  assert.deepEqual(live, { verdict: "pass" });
});

void test("a Git handle from a concurrent pass is rejected and the checkout is kept", async (t) => {
  const f = fixture(t);
  let ready = () => {};
  const started = new Promise<void>((resolve) => (ready = resolve));
  let give = (_job: () => Promise<unknown>) => {};
  const job = new Promise<() => Promise<unknown>>((resolve) => (give = resolve));
  let foreign: GitProgram | undefined;
  const other = withGitSelection(async () => {
    foreign = gitProgram();
    ready();
    return (await job)();
  });
  await started;
  let decision: unknown;
  const { context } = await capture(t, f, async (context) => {
    const own = requireProgram(gitProgram());
    const handle = requireProgram(foreign);
    assert.notEqual(handle, own);
    assert.throws(() => programPath(handle), /current inventory pass/u);
    await assert.rejects(inspectGit(handle, f.topic, ["--version"]), /current inventory pass/u);
    // The other pass checks this pass's context while both are open.
    give(async () => {
      assert.throws(() => programPath(own), /current inventory pass/u);
      return (await gateVerdicts([context])).get(context);
    });
    decision = await other;
    // The other pass has returned. This pass's handle still works; the other's does not.
    assert.match(programPath(own), /\/git$/u);
    assert.throws(() => programPath(handle), /current inventory pass/u);
  });
  assert.deepEqual(decision, stale(context));
});

void test("a store copied around an open pass's handle is not that pass", async () => {
  assert.ok(shared);
  await withGitSelection(() => {
    const handle = requireProgram(gitProgram());
    assert.match(programPath(handle), /\/git$/u);
    assert.throws(
      () => shared.run({ program: handle }, () => programPath(handle)),
      /current inventory pass/u,
    );
    // The pass object itself is frozen.
    const store = shared.getStore();
    assert.ok(store !== undefined && Object.isFrozen(store));
    assert.throws(() => Object.assign(store, { program: shellProgram() }), TypeError);
    assert.equal(gitProgram(), handle);
  });
});

void test("a continuation of a pass that threw cannot launch Git", async () => {
  let late: Promise<Buffer> | undefined;
  let fire = () => {};
  const timer = new Promise<void>((resolve) => (fire = resolve));
  await assert.rejects(
    withGitSelection(() => {
      const program = requireProgram(gitProgram());
      late = timer.then(() => inspectGit(program, "/", ["--version"]));
      throw new Error("pass failed");
    }),
    /pass failed/u,
  );
  fire();
  assert.ok(late);
  await assert.rejects(late, /current inventory pass/u);
});

// A resolved program that runs Git, and a shell, are not the pass's Git selection.
void test("Git launchers reject programs that are not the Git selection", async (t) => {
  const f = fixture(t);
  const git = (await testGitPath()) ?? assert.fail("Git is required");
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  symlinkSync(git, join(bin, "notgit"));
  const { context } = await capture(t, f);
  const aliased = requireProgram(await resolveProgram("notgit", bin));
  assert.equal(programPath(aliased), join(bin, "notgit"));
  const node = requireProgram(nodeProgram());
  for (const other of [aliased, shellProgram()]) {
    const program = other as unknown as GitProgram;
    const launches = {
      inspectGit: () => inspectGit(program, f.repo, ["--version"]),
      inspectGitInput: () => inspectGitInput(program, f.repo, ["--version"], "x"),
      discoverGit: () => discoverGit(program, f.repo, f.repo, "registrations"),
      transportConfig: () => transportConfig(program, f.repo, ["--version"]),
      inspectRemote: () => inspectRemote(program, f.repo, ["--version"], 2000),
      superviseIdentity: () => superviseIdentity(node, program, "", []),
    };
    for (const [name, launch] of Object.entries(launches)) {
      await assert.rejects(async () => launch(), /current inventory pass/u, name + " outside");
      await withGitSelection(() =>
        assert.rejects(async () => launch(), /current inventory pass/u, name + " inside"),
      );
    }
    // A context built on that program keeps the checkout, inside or outside a pass.
    const forged: Context = {
      ...context,
      program,
      git: (cwd, args, ceiling) => inspectGit(program, cwd, args, ceiling),
    };
    assert.deepEqual((await gateVerdicts([forged])).get(forged), stale(context));
    const inside = await withGitSelection(async () => (await gateVerdicts([forged])).get(forged));
    assert.deepEqual(inside, stale(context));
  }
});

void test("a detached continuation of a finished pass cannot launch Git", async () => {
  let late: Promise<Buffer> | undefined;
  let fire = () => {};
  const timer = new Promise<void>((resolve) => (fire = resolve));
  await withGitSelection(() => {
    const program = requireProgram(gitProgram());
    late = timer.then(() => inspectGit(program, "/", ["--version"]));
  });
  fire();
  assert.ok(late);
  await assert.rejects(late, /current inventory pass/u);
});

void test("nested Git selection is rejected", async () => {
  await assert.rejects(
    withGitSelection(() => withGitSelection(() => "nested")),
    /one Git selection per pass/u,
  );
  await assert.rejects(
    withGitSelection(() => inventory({ repo: "/", cwd: "/", refs: [], patterns: [] })),
    /one Git selection per pass/u,
  );
  // A rejected nesting leaves no selection behind.
  assert.equal(gitProgram(), undefined);
  assert.equal(await withGitSelection(() => "next"), "next");
});

// A pass that found no Git is still the running pass: test helpers join it.
void test("test helpers join a running pass that found no Git", async (t) => {
  const empty = realpathSync(mkdtempSync(join(tmpdir(), "git-selection-empty-")));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const path = process.env.PATH;
  t.after(() => {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  });
  process.env.PATH = empty;
  const seen = await withGitSelection(() => testGitPath());
  assert.equal(seen, undefined);
});

void test("a nested selection inside a gate is kept", async (t) => {
  const f = fixture(t);
  const { context } = await capture(t, f);
  t.mock.method(edits, "check", () => withGitSelection(() => undefined));
  const decision = await withGitSelection(async () => {
    const fresh = rebind(context);
    return (await gateVerdicts([fresh])).get(fresh);
  });
  assert.deepEqual(decision, kept(context));
});

void test("other resolver-issued programs outlive the pass", async () => {
  const shell = await withGitSelection(() => shellProgram());
  assert.equal(programPath(shell), "/bin/sh");
  const tool = requireProgram(await withGitSelection(() => resolveProgram("env", "/usr/bin:/bin")));
  assert.match(programPath(tool), /\/env$/u);
});

void test("gateVerdicts fails closed outside an active Git selection even with a custom runner (#424)", async (t) => {
  const f = fixture(t);
  const { context } = await capture(t, f);
  const head = execFileSync("git", ["-C", f.repo, "rev-parse", "HEAD"], { env }).toString().trim();
  const admin = realpathSync(
    execFileSync("git", ["-C", f.topic, "rev-parse", "--absolute-git-dir"], { env })
      .toString()
      .trim(),
  );
  // Synthetic Context with a custom runner that never calls inspectGit so both
  // isolated gates (identity + edits) would return undefined without a Git pass.
  const synthetic: Context = {
    ...context,
    program: undefined,
    git: (_cwd, args) => {
      if (args[0] === "rev-parse")
        return Buffer.from(
          [f.topic, admin, context.common, head, "refs/heads/topic", ""].join("\n"),
        );
      if (args[0] === "config") return Buffer.from("");
      if (args[0] === "status" || args[0] === "diff-files" || args[0] === "diff-index")
        return Buffer.from("");
      if (args[0] === "ls-files") return Buffer.from("");
      return Buffer.from("");
    },
  };
  // Outside withGitSelection, gateVerdicts must NEVER return { verdict: "pass" }.
  assert.deepEqual((await gateVerdicts([synthetic])).get(synthetic), kept(synthetic));
  // Inside withGitSelection, the same synthetic Context passes.
  const inside = await withGitSelection(async () =>
    (await gateVerdicts([synthetic])).get(synthetic),
  );
  assert.deepEqual(inside, { verdict: "pass" });
});

void test("a healthy repository keeps its inventory rows", async (t) => {
  const f = fixture(t);
  const head = execFileSync("git", ["-C", f.repo, "rev-parse", "HEAD"], { env }).toString().trim();
  isolate(t);
  const row = (id: string, path: string, reason: string, next: string) => ({
    id,
    path,
    head,
    branch: id === "repo" ? "main" : id,
    ownership: "unknown",
    verdict: "keep",
    reason,
    next,
  });
  assert.equal(
    JSON.stringify(await inventory(f.options)),
    JSON.stringify([
      row(
        "repo",
        f.repo,
        "unreadable-git-identity",
        "git -C " + f.repo + " rev-parse --absolute-git-dir",
      ),
      row("topic", f.topic, "inspection-incomplete", "swarmready worktree contract --json"),
    ]),
  );
});
