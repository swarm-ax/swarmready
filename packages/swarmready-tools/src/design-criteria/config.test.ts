import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test, type TestContext } from "node:test";

import { ToolError } from "../shared/output.ts";
import { loadDesignCriteria } from "./config.ts";
import { matchesGlob } from "./glob.ts";

const version = { schemaVersion: 1 };
const reason = "This project needs a more specific requirement.";
const add = {
  id: "offline-first",
  action: "add",
  category: "architecture",
  title: "Offline first",
  statement: "Core commands run offline.",
};
const override = { id: add.id, action: "override", reason };
const disable = { id: "agent-friendly", action: "disable", reason };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "design-criteria-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoDir = join(dir, "repo", "nested");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(dir, "repo", ".git"), "gitdir: elsewhere\n");
  const user = join(dir, "swarmready", "design-criteria.json");
  const repo = join(dir, "repo", ".swarmready", "design-criteria.json");
  const config = join(dir, "explicit.json");
  const options = { repoDir, environment: { XDG_CONFIG_HOME: dir } };
  return { config, options, repo, user };
}

function write(file: string, data: object) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ ...version, ...data }), { mode: 0o600 });
}

function rejectsConfig(run: () => unknown, message: RegExp, action = /\S/u) {
  assert.throws(
    run,
    (error: unknown) =>
      error instanceof ToolError &&
      error.code === "DESIGN_CRITERIA_CONFIG" &&
      message.test(error.message) &&
      action.test(error.nextAction),
  );
}

void test("applies base files and independent fragments in lexical order before higher layers", (t) => {
  const { config, options, repo, user } = fixture(t);
  write(user, { criteria: [add], minReasonLength: 15 });
  write(join(dirname(user), "design-criteria.d", "second.json"), {
    ...override,
    title: "User fragment",
  });
  write(repo, {
    criteria: [{ ...override, statement: "Repository base." }],
    designPaths: ["proposals/**/*.md"],
  });
  const fragments = join(dirname(repo), "design-criteria.d");
  write(join(fragments, "z.json"), { ...override, title: "Repository fragment" });
  write(join(fragments, "a.json"), { ...override, title: "Earlier fragment", order: 1 });
  write(join(fragments, "disabled.json"), disable);
  write(join(fragments, "ignored.tmp"), add);
  write(config, {
    hookPaths: ["external/**/*.md"],
    criteria: [{ ...override, statement: "Explicit config." }],
  });
  assert.equal(loadDesignCriteria(options).criteria[0]?.statement, "Repository base.");
  const result = loadDesignCriteria({ ...options, config });
  assert.deepEqual(result.criteria[0], {
    id: add.id,
    category: add.category,
    title: "Repository fragment",
    statement: "Explicit config.",
    order: 1,
  });
  assert.deepEqual(result.disabled, [
    { id: disable.id, reason, source: join(fragments, "disabled.json") },
  ]);
  assert.deepEqual(result.designPaths, ["proposals/**/*.md"]);
  assert.deepEqual(result.hookPaths, ["external/**/*.md"]);
  assert.equal(result.minReasonLength, 15);
});

void test("rejects invalid changes, unknown fields, and an empty active set", (t) => {
  const { options, repo, user } = fixture(t);
  write(user, { criteria: [add] });
  for (const [data, problem] of [
    [{ criteria: [add] }, /already active/u],
    [{ criteria: [{ ...override, id: "missing" }] }, /active criterion/u],
    [{ criteria: [{ ...disable, id: "missing" }] }, /active criterion/u],
    [{ criteria: [{ ...override, reason: "" }] }, /reason/u],
    [{ criteria: [{ ...override, reason: "todo" }] }, /reason/u],
    [{ criteria: [{ ...disable, reason: undefined }] }, /reason/u],
    [{ criteria: [{ ...disable, reason: "Too short" }] }, /reason.*at least 12/u],
    [{ criteria: [{ ...disable, title: "Invalid" }] }, /Allowed keys: .*reason/u],
    [{ extendsBuiltin: false }, /extendsBuiltinReason/u],
    [
      { extendsBuiltin: false, extendsBuiltinReason: reason, minReasonLength: 60, criteria: [add] },
      /extendsBuiltinReason.*at least 60/u,
    ],
    [{ unexpected: true }, /Allowed keys: .*schemaVersion/u],
  ] as const) {
    write(repo, data);
    rejectsConfig(() => loadDesignCriteria(options), problem);
  }
  write(user, {});
  write(repo, { extendsBuiltin: false, extendsBuiltinReason: reason });
  rejectsConfig(() => loadDesignCriteria(options), /active criterion/u);
  write(join(dirname(repo), "design-criteria.d", "add.json"), add);
  assert.deepEqual(
    loadDesignCriteria(options).criteria.map(({ id }) => id),
    [add.id],
  );
});

void test("ignores relative XDG paths and honors an absolute configured home", (t) => {
  const { user, options } = fixture(t);
  const xdg = dirname(dirname(user));
  const home = join(xdg, "home");
  write(user, { minReasonLength: 24 });
  write(join(home, ".config", "swarmready", "design-criteria.json"), { minReasonLength: 36 });
  for (const XDG_CONFIG_HOME of [undefined, relative(process.cwd(), xdg)]) {
    const environment = { XDG_CONFIG_HOME, HOME: home };
    assert.equal(loadDesignCriteria({ ...options, environment }).minReasonLength, 36);
  }
});

void test("re-adding a criterion clears its disabled entry", (t) => {
  const { config, options, repo, user } = fixture(t);
  const id = disable.id;
  write(user, { criteria: [disable] });
  write(repo, { criteria: [{ ...add, id }] });
  assert.deepEqual(loadDesignCriteria(options).disabled, []);
  const latest = "This criterion is disabled for the current invocation.";
  write(config, { criteria: [{ ...disable, reason: latest }] });
  assert.deepEqual(loadDesignCriteria({ ...options, config }).disabled, [
    { id, reason: latest, source: config },
  ]);
});

void test("points non-regular config diagnostics to inspection", (t) => {
  const { config, options } = fixture(t);
  mkdirSync(config);
  rejectsConfig(
    () => loadDesignCriteria({ ...options, config }),
    /regular JSON file/u,
    /^ls -ld -- /u,
  );
});

void test("requires explicit configs and honors config bypass flags", (t) => {
  const { config, options, repo, user } = fixture(t);
  const explicitUser = { ...options, environment: { SWARMREADY_DESIGN_CRITERIA_CONFIG: user } };
  rejectsConfig(() => loadDesignCriteria(explicitUser), /does not exist/u);
  rejectsConfig(() => loadDesignCriteria({ ...options, config }), /does not exist/u);
  write(repo, { criteria: [disable] });
  assert.equal(loadDesignCriteria({ ...explicitUser, noUserConfig: true }).criteria.length, 16);
  assert.equal(
    loadDesignCriteria({ ...explicitUser, noUserConfig: true, noRepoConfig: true }).criteria.length,
    17,
  );
  assert.equal(
    loadDesignCriteria({ ...explicitUser, config, builtinOnly: true }).criteria.length,
    17,
  );
});

void test("rejects user links, unsafe modes and oversized files", (t) => {
  const { config, options, user } = fixture(t);
  write(user, {});
  symlinkSync(user, config);
  for (const suffix of ["", "/"]) {
    const environment = { SWARMREADY_DESIGN_CRITERIA_CONFIG: config + suffix };
    rejectsConfig(() => loadDesignCriteria({ ...options, environment }), /symbolic link/u);
  }
  for (const mode of [0o666, 0o622]) {
    chmodSync(user, mode);
    rejectsConfig(() => loadDesignCriteria(options), /writable/u, /^chmod go-w -- /u);
  }
  chmodSync(user, 0o600);
  writeFileSync(user, " ".repeat((1 << 20) + 1));
  rejectsConfig(() => loadDesignCriteria(options), /1 MiB/u);
});

void test("matches POSIX segments without recursive backtracking", () => {
  assert.ok(matchesGlob("docs/**/plan?.md", "docs/plan1.md"));
  assert.ok(matchesGlob("docs/**/plan?.md", "docs/adr/v2/plan2.md"));
  assert.ok(matchesGlob("/notes/*.md", "/notes/draft.md"));
  assert.ok(matchesGlob("docs/**", "docs"));
  assert.ok(!matchesGlob("docs/*.md", "docs/adr/plan.md"));
  assert.ok(!matchesGlob("docs/?.md", "docs/.md"));
  assert.ok(matchesGlob("docs/?.md", "docs/📝.md"));
  assert.ok(!matchesGlob("**/a/".repeat(50) + "z", "a/".repeat(100) + "x"));
});
